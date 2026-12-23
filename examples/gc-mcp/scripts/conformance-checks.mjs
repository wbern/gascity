// Protocol conformance checks for a gc-mcp endpoint, used by scripts/conformance.mjs and test/conformance.test.ts.
//
// edgeChecks(mcpUrl)               needs no token: OAuth discovery documents and the 401 challenge for BOTH handshakes, as a client
//                                  meets them before it has signed in. Safe against a deployed server.
// protocolChecks(mcpUrl, token)    needs a READ-ONLY (gc:read) token: the 2025-11-25 initialize handshake and the 2026-07-28
//                                  server/discover handshake each list the tools, call one read tool and find the write tools refused.
//                                  It never calls a tool that the token is shown as writable.
//
// Every check returns { step, ok, detail }; a failure (including an unreachable server) is a failed step, never a throw.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export const LEGACY_VERSION = "2025-11-25";
export const MODERN_VERSION = "2026-07-28";
const READ_TOOL = "city_status";
const WRITE_TOOL = "send_to_session";
const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const CLIENT_INFO_META_KEY = "io.modelcontextprotocol/clientInfo";
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";
const CLIENT_INFO = { name: "gc-mcp-conformance", version: "1" };

function must(cond, message) { if (!cond) throw new Error(message); }
async function check(step, fn) {
  try { return { step, ok: true, detail: (await fn()) ?? "" }; }
  catch (e) { return { step, ok: false, detail: e instanceof Error ? e.message : String(e) }; }
}
const failed = (step, detail) => ({ step, ok: false, detail });

/** RFC 9728 path insertion: the protected-resource document for https://host/mcp is https://host/.well-known/oauth-protected-resource/mcp. */
export function protectedResourceUrl(mcpUrl) {
  const u = new URL(mcpUrl);
  return `${u.origin}/.well-known/oauth-protected-resource${u.pathname === "/" ? "" : u.pathname}`;
}
/** RFC 8414 path insertion for an issuer, which may carry a path. */
export function authorizationServerMetadataUrl(issuer) {
  const u = new URL(issuer);
  const p = u.pathname.replace(/\/$/, "");
  return `${u.origin}/.well-known/oauth-authorization-server${p}`;
}

async function getJson(url) {
  const r = await fetch(url, { headers: { accept: "application/json" } });
  must(r.status === 200, `GET ${url} answered ${r.status}`);
  try { return await r.json(); } catch { throw new Error(`GET ${url} is not JSON`); }
}

function expectChallenge(r, prm) {
  must(r.status === 401, `answered ${r.status}, expected 401`);
  const www = r.headers.get("www-authenticate") ?? "";
  must(/^Bearer\b/i.test(www), `WWW-Authenticate is ${JSON.stringify(www.slice(0, 80))}, expected a Bearer challenge`);
  must(www.includes(`resource_metadata="${prm}"`), `WWW-Authenticate lacks resource_metadata="${prm}"`);
  return `401, Bearer challenge points at ${prm}`;
}

/** Checks a client can make before signing in. */
export async function edgeChecks(mcpUrl) {
  const prmUrl = protectedResourceUrl(mcpUrl);
  let prm;
  const steps = [];
  steps.push(await check("prm", async () => {
    prm = await getJson(prmUrl);
    must(prm.resource === mcpUrl, `resource is ${JSON.stringify(prm.resource)}, expected ${mcpUrl}`);
    must(Array.isArray(prm.authorization_servers) && prm.authorization_servers.length > 0, "no authorization_servers");
    return `resource ${prm.resource}, authorization server ${prm.authorization_servers[0]}`;
  }));
  steps.push(!prm?.authorization_servers?.[0] ? failed("as-metadata", "no authorization server to check (protected-resource document failed)") : await check("as-metadata", async () => {
    const issuer = prm.authorization_servers[0];
    const as = await getJson(authorizationServerMetadataUrl(issuer));
    must(as.issuer === issuer, `issuer is ${JSON.stringify(as.issuer)}, expected ${issuer} (RFC 8414)`);
    must(typeof as.authorization_endpoint === "string" && typeof as.token_endpoint === "string", "authorization_endpoint or token_endpoint missing");
    must(Array.isArray(as.code_challenge_methods_supported) && as.code_challenge_methods_supported.includes("S256"), "PKCE S256 not advertised");
    // gc-mcp's consent redirect carries no iss, so claiming RFC 9207 support would make strict clients refuse every login (gcw-hmbuc).
    must(as.authorization_response_iss_parameter_supported !== true, "claims RFC 9207 iss support, but the consent redirect sends no iss");
    return `issuer ${as.issuer}, PKCE S256, scopes ${(as.scopes_supported ?? []).join(" ")}`;
  }));
  const post = (body, headers = {}) => fetch(mcpUrl, { method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } });
  steps.push(await check("legacy-401", async () => expectChallenge(await post({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: CLIENT_INFO } }), prmUrl)));
  steps.push(await check("modern-401", async () => expectChallenge(await post({ jsonrpc: "2.0", id: 1, method: "server/discover",
    params: { _meta: { [PROTOCOL_VERSION_META_KEY]: MODERN_VERSION, [CLIENT_INFO_META_KEY]: CLIENT_INFO, [CLIENT_CAPABILITIES_META_KEY]: {} } } },
  { "mcp-protocol-version": MODERN_VERSION, "mcp-method": "server/discover" }), prmUrl)));
  steps.push(await check("get-405", async () => {
    const r = await fetch(mcpUrl);
    must(r.status === 405, `answered ${r.status}, expected 405 (no GET stream)`);
    must((r.headers.get("allow") ?? "").includes("POST"), "405 without Allow: POST");
    return "405, Allow: POST";
  }));
  return steps;
}

/** A fetch that records, for every JSON-RPC POST, its method, MCP-Protocol-Version header and `_meta` envelope. */
function recordingFetch(sent) {
  return async (input, init) => {
    if (typeof init?.body === "string") {
      try {
        const msg = JSON.parse(init.body);
        if (msg?.method) sent.push({ method: msg.method, header: new Headers(init.headers).get("mcp-protocol-version"), meta: msg.params?._meta });
      } catch { /* not JSON-RPC: nothing to record */ }
    }
    return fetch(input, init);
  };
}

const canonical = (v) => Array.isArray(v) ? v.map(canonical)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v;

async function readTool(client) {
  const r = await client.callTool({ name: READ_TOOL, arguments: {} });
  const text = r.content?.find((c) => c.type === "text")?.text ?? "";
  must(!r.isError, `${READ_TOOL} returned an error result: ${text.slice(0, 120)}`);
  must(text.length > 0, `${READ_TOOL} returned no text`);
  return `${READ_TOOL} answered (${text.length} chars)`;
}

async function writeRefused(client, tools) {
  const writable = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
  must(writable.length === 0, `the token is shown write tools (${writable.join(", ")}); run with a read-only gc:read token`);
  try {
    const r = await client.callTool({ name: WRITE_TOOL, arguments: { text: "conformance probe: must be refused" } });
    must(r.isError === true, `${WRITE_TOOL} was accepted without gc:write`);
    return `${WRITE_TOOL} refused: isError result (pre-SDK-v2 server)`;
  } catch (e) {
    must(e?.code === -32602, `${WRITE_TOOL} failed unexpectedly: ${e instanceof Error ? e.message : String(e)}`);
    return `${WRITE_TOOL} refused: JSON-RPC -32602 (${e.message})`;
  }
}

async function connect(mcpUrl, token, sent, options) {
  const client = new Client(CLIENT_INFO, options);
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { authorization: `Bearer ${token}` } }, fetch: recordingFetch(sent),
  }));
  return client;
}

async function eraChecks(era, mcpUrl, token, options, handshake, expectVersion, onTools) {
  const names = ["handshake", ...(era === "modern" ? ["envelope"] : []), "tools", "read-tool", "write-refused"].map((n) => `${era}-${n}`);
  const sent = [];
  let client;
  try { client = await connect(mcpUrl, token, sent, options); }
  catch (e) { return names.map((n) => failed(n, `connect failed: ${e instanceof Error ? e.message : String(e)}`)); }
  try {
    const steps = { handshake: await check(`${era}-handshake`, async () => {
      const other = handshake === "initialize" ? "server/discover" : "initialize";
      must(sent[0]?.method === handshake, `first request was ${sent[0]?.method}, expected ${handshake}`);
      must(!sent.some((m) => m.method === other), `the client also sent ${other}`);
      must(client.getNegotiatedProtocolVersion() === expectVersion, `negotiated ${client.getNegotiatedProtocolVersion()}, expected ${expectVersion}`);
      const v = client.getServerVersion();
      return `${handshake} -> ${expectVersion}, server ${v?.name} ${v?.version}`;
    }) };
    let tools = [];
    steps.tools = await check(`${era}-tools`, async () => {
      tools = (await client.listTools()).tools;
      must(tools.length > 0, "tools/list is empty");
      for (const t of tools) must(t.name && t.description && t.inputSchema?.type === "object", `tool ${t.name} lacks a description or an object inputSchema`);
      return `${tools.length} tools${await onTools(tools)}`;
    });
    steps.read = await check(`${era}-read-tool`, () => readTool(client));
    steps.write = await check(`${era}-write-refused`, () => writeRefused(client, tools));
    if (era === "modern") steps.envelope = await check("modern-envelope", async () => {
      const after = sent.slice(1);
      must(after.length > 0, "no request after the handshake");
      for (const m of after) {
        must(m.header === MODERN_VERSION, `${m.method} sent MCP-Protocol-Version ${m.header}`);
        must(m.meta?.[PROTOCOL_VERSION_META_KEY] === MODERN_VERSION && m.meta?.[CLIENT_INFO_META_KEY] && m.meta?.[CLIENT_CAPABILITIES_META_KEY],
          `${m.method} lacks the per-request _meta envelope`);
      }
      return `${after.length} requests carried the 2026-07-28 header and _meta clientInfo/clientCapabilities`;
    });
    return [steps.handshake, ...(steps.envelope ? [steps.envelope] : []), steps.tools, steps.read, steps.write];
  } finally { await client.close().catch(() => {}); }
}

/** Both handshakes with a read-only token. The 2026-07-28 tool list must equal the 2025-11-25 one. */
export async function protocolChecks(mcpUrl, readToken) {
  let legacyTools;
  const legacy = await eraChecks("legacy", mcpUrl, readToken, {}, "initialize", LEGACY_VERSION, async (t) => { legacyTools = t; return ""; });
  const modern = await eraChecks("modern", mcpUrl, readToken, { versionNegotiation: { mode: { pin: MODERN_VERSION } } }, "server/discover", MODERN_VERSION,
    async (t) => {
      must(legacyTools, "no 2025-11-25 tool list to compare with");
      must(JSON.stringify(canonical(t)) === JSON.stringify(canonical(legacyTools)), "the 2026-07-28 tool list differs from the 2025-11-25 one");
      return ", identical to the 2025-11-25 list";
    });
  return [...legacy, ...modern];
}

/** The JSON report: counts plus every step. */
export function summarize(target, mode, steps) {
  const passed = steps.filter((x) => x.ok).length;
  return { target, mode, passed, failed: steps.length - passed, ok: passed === steps.length, steps };
}
