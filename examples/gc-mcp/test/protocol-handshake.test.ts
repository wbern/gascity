// Both MCP handshakes against the real app (OAuth, bearer layer, write gate): the 2025-11-25 `initialize` handshake that ChatGPT and
// older clients use, and the 2026-07-28 `server/discover` handshake with the per-request `_meta` envelope that claude.ai negotiates.
// Each era must see the same tools and the same answers. A recording fetch proves which handshake each client actually sent.
import { describe, it, expect, afterEach } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { boot, CB, CLAUDE, GPT, GPT_CB, type Booted } from "./fixtures/e2e.js";
import { instructionsFor } from "../src/instructions.js";

const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";
const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const CLIENT_INFO_META_KEY = "io.modelcontextprotocol/clientInfo";
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; });

interface Sent { method: string; protocolHeader: string | null; meta: Record<string, unknown> | undefined }
/** A fetch that records the JSON-RPC method, the MCP-Protocol-Version header and the `_meta` envelope of every POST the client makes. */
function recordingFetch(sent: Sent[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof init?.body === "string") {
      const msg = JSON.parse(init.body) as { method?: string; params?: { _meta?: Record<string, unknown> } };
      const headers = new Headers(init.headers);
      if (msg.method) sent.push({ method: msg.method, protocolHeader: headers.get("mcp-protocol-version"), meta: msg.params?._meta });
    }
    return fetch(input, init);
  }) as typeof fetch;
}

async function connect(token: string, mode: "legacy" | { pin: string }, sent: Sent[]) {
  const client = new Client({ name: "handshake-test", version: "1" }, typeof mode === "string" ? {} : { versionNegotiation: { mode } });
  await client.connect(new StreamableHTTPClientTransport(new URL(s!.res), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: recordingFetch(sent),
  }));
  return client;
}

describe("2025-11-25 initialize handshake (ChatGPT and older clients)", () => {
  it("negotiates 2025-11-25 through initialize, lists the tools and calls a read tool", async () => {
    s = await boot({ writes: { enabled: true } });
    const { token } = await s.login(GPT, GPT_CB, "gc:read gc:write");
    const sent: Sent[] = [];
    const client = await connect(token.access_token, "legacy", sent);
    try {
      expect(sent[0]).toMatchObject({ method: "initialize" });
      expect(sent.map((m) => m.method)).not.toContain("server/discover");
      expect(client.getNegotiatedProtocolVersion()).toBe(LEGACY);
      expect(client.getServerVersion()).toMatchObject({ name: "gas-city", version: "0.3.0" });
      const listed = (await client.listTools()).tools;
      expect(listed).toEqual(await s.tools(token.access_token));   // the client re-serializes, so compare content, not bytes
      const r = await client.callTool({ name: "city_status", arguments: {} });
      expect((r.content as { text: string }[])[0].text).toMatch(/23 of 40 agents running/);
    } finally { await client.close(); }
  });

  it("answers a raw 2025-11-25 initialize with the same server identity, capabilities and instructions as before", async () => {
    s = await boot();
    const { token } = await s.login(CLAUDE, CB, "gc:read");
    const r = await s.rpc(token.access_token, "initialize", { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: "raw", version: "1" } });
    expect(r.result).toEqual({ protocolVersion: LEGACY, capabilities: { tools: { listChanged: true } }, serverInfo: { name: "gas-city", version: "0.3.0" }, instructions: instructionsFor() });
  });
});

describe("2026-07-28 server/discover handshake (claude.ai)", () => {
  it("negotiates 2026-07-28 through server/discover with the per-request envelope, lists the same tools and calls a read tool", async () => {
    s = await boot({ writes: { enabled: true } });
    const { token } = await s.login(CLAUDE, CB, "gc:read gc:write");
    const sent: Sent[] = [];
    const client = await connect(token.access_token, { pin: MODERN }, sent);
    try {
      expect(sent[0]).toMatchObject({ method: "server/discover" });
      expect(sent.map((m) => m.method)).not.toContain("initialize");
      expect(client.getNegotiatedProtocolVersion()).toBe(MODERN);
      const listed = (await client.listTools()).tools;
      const call = await client.callTool({ name: "city_status", arguments: {} });
      const afterHandshake = sent.slice(1);
      expect(afterHandshake.map((m) => m.method)).toEqual(["tools/list", "tools/call"]);
      for (const m of afterHandshake) {
        expect(m.protocolHeader).toBe(MODERN);
        expect(m.meta?.[PROTOCOL_VERSION_META_KEY]).toBe(MODERN);
        expect(m.meta?.[CLIENT_INFO_META_KEY]).toMatchObject({ name: "handshake-test" });
        expect(m.meta).toHaveProperty(CLIENT_CAPABILITIES_META_KEY);
      }
      expect(listed).toEqual(await s.tools(token.access_token));
      expect((call.content as { text: string }[])[0].text).toMatch(/23 of 40 agents running/);
      expect(call.content).toEqual((await s.call(token.access_token, "city_status", {})).content);
    } finally { await client.close(); }
  });

  it("server/discover advertises 2026-07-28, the tools capability and the same instructions", async () => {
    s = await boot();
    const { token } = await s.login(CLAUDE, CB, "gc:read");
    const r = await fetch(s.res, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token.access_token}`, "mcp-protocol-version": MODERN, "mcp-method": "server/discover" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: {
        [PROTOCOL_VERSION_META_KEY]: MODERN, [CLIENT_INFO_META_KEY]: { name: "raw", version: "1" }, [CLIENT_CAPABILITIES_META_KEY]: {},
      } } }),
    });
    expect(r.status).toBe(200);
    const text = await r.text();
    const body = JSON.parse(text.includes("data:") ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).pop()! : text);
    // discover lists the modern revisions only; 2025-era clients negotiate through initialize (first describe block)
    expect(body.result.supportedVersions).toEqual([MODERN]);
    expect(body.result.capabilities).toMatchObject({ tools: {} });
    expect(body.result.instructions).toBe(instructionsFor());
  });

  it("a write tool a read-only token was never shown is a JSON-RPC -32602 error in both eras (SDK v2; v1 sent an isError result)", async () => {
    s = await boot({ writes: { enabled: true } });
    const { token } = await s.login(CLAUDE, CB, "gc:read");
    const legacy = await s.rpc(token.access_token, "tools/call", { name: "send_to_session", arguments: { session: "mayor", text: "hi" } });
    expect(legacy.error).toMatchObject({ code: -32602, message: "Tool send_to_session not found" });
    const client = await connect(token.access_token, { pin: MODERN }, []);
    try {
      await expect(client.callTool({ name: "send_to_session", arguments: { session: "mayor", text: "hi" } })).rejects.toMatchObject({ code: -32602 });
    } finally { await client.close(); }
    expect(s.sup.posts()).toEqual([]);
  });

  it("refuses server/discover without a bearer token, pointing at the resource metadata", async () => {
    s = await boot();
    const r = await fetch(s.res, { method: "POST", headers: { "content-type": "application/json", "mcp-protocol-version": MODERN }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }) });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("resource_metadata=");
  });
});
