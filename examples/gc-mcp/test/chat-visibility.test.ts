// gcw-pswkf: a text-only chat client (claude.ai) saw only the `content` text of each result. Every handle, cursor and list lived in
// structuredContent alone, so "use the send handle" pointed at nothing, read_session returned "N passages" with no passages, and read_more
// could only reach the newest reply. These tests hold the wire to what a text-only client can actually read.
import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GcClient } from "../src/gc-client.js";
import { createMcpServer } from "../src/server.js";
import { buildTools, type Deps } from "../src/tools.js";
import { SendMarkers, WRITE_SCOPE, WriteGate } from "../src/writes.js";

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const asst = (ms: number, text: string) => ({ role: "assistant", text, timestamp: iso(ms) });
const SESS = [{ id: "gc2-wisp-www", alias: "claude-william", template: "claude-william", state: "active", running: true }];

function world(turns: any[] = []) {
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const p = new URL(url).pathname.replace(/^\/v0\/city\/[^/]+/, "");
    if (String(init?.method) === "POST") return Response.json({ request_id: "req-1", status: "accepted" }, { status: 202 });
    if (p === "/status") return Response.json({ name: "gc2", agents: { running: 1, total: 1 }, work: { in_progress: 0, ready: 0 }, mail: { unread: 0 } });
    if (p === "/sessions") return Response.json({ total: SESS.length, items: SESS });
    if (/\/transcript$/.test(p)) return Response.json({ id: "gc2-wisp-www", format: "conversation", turns });
    if (/^\/session\/[^/]+$/.test(p)) return Response.json({ ...SESS[0], last_active: iso(T0) });
    return Response.json({});
  }) as unknown as typeof fetch;
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl });
  const markers = new SendMarkers();
  const writes = new WriteGate(gc, { enabled: true, defaultSession: "claude-william" }, () => undefined, () => T0, markers);
  const d: Deps = { gc, mailAgent: "human", now: () => new Date(T0), writes, markers, defaultSession: "claude-william" };
  return { d };
}
const W = { client: "Claude", principal: "p1", scopes: ["gc:read", WRITE_SCOPE] };

async function connect(d: Deps) {
  const server = createMcpServer(d, undefined, W);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "text-only chat", version: "1" });
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}
const texts = (r: any): string[] => (r.content as { type: string; text: string }[]).filter((c) => c.type === "text").map((c) => c.text);

describe("a text-only client can read every structured field (MCP: structured content SHOULD also be serialized in a text block)", () => {
  it("each result carries the spoken text first, then the structured content as JSON text", async () => {
    const client = await connect(world().d);
    const r: any = await client.callTool({ name: "city_status", arguments: {} });
    const [spoken, json] = texts(r);
    expect(spoken).toMatch(/^gc2: 1 of 1 agents running/);
    expect(JSON.parse(json)).toEqual(r.structuredContent);
    await client.close();
  });
  it("send_to_session's handle, which wait_for_reply's description tells the client to use, is in the text the client reads", async () => {
    const client = await connect(world().d);
    const r: any = await client.callTool({ name: "send_to_session", arguments: { text: "status please" } });
    const handle = r.structuredContent.handle as string;
    expect(handle).toBeTruthy();
    expect(texts(r).join("\n")).toContain(handle);
    const wait = (await client.listTools()).tools.find((t) => t.name === "wait_for_reply")!;
    expect(wait.description).toMatch(/handle/);
    await client.close();
  });
  it("read_session's passages are in the text the client reads, not only a count of them", async () => {
    const client = await connect(world([asst(T0 - 1000, "The migration is done; PR #42 is ready for review.")]).d);
    const r: any = await client.callTool({ name: "read_session", arguments: { last: 1 } });
    expect(texts(r).join("\n")).toContain("The migration is done; PR #42 is ready for review.");
    await client.close();
  });
});

describe("earlier replies are reachable (gcw-pswkf C)", () => {
  const turns = [asst(T0 - 30_000, "First answer: the build is green."), asst(T0 - 20_000, "Second answer: the deploy is queued."), asst(T0 - 10_000, "Third answer: the deploy finished.")];
  const tool = (d: Deps, name: string) => buildTools(d, { client: "c", scopes: ["gc:read"] }).find((t) => t.name === name)!;
  it("latest_reply lists recent reply ids, newest first, each with when and a short preview", async () => {
    const { d } = world(turns);
    const r = await tool(d, "latest_reply").handler({});
    const recent = (r.structured as any).recent_replies as { reply_id: string; at: string; preview: string }[];
    expect(recent.map((x) => x.preview)).toEqual(["Third answer: the deploy finished.", "Second answer: the deploy is queued.", "First answer: the build is green."]);
    expect(recent[0].reply_id).toBe((r.structured as any).reply_id);
    for (const x of recent) expect(x.reply_id).toMatch(/^[0-9a-f]{12}$/);
  });
  it("read_more reads any listed reply, not just the newest", async () => {
    const { d } = world(turns);
    const recent = ((await tool(d, "latest_reply").handler({})).structured as any).recent_replies;
    const r = await tool(d, "read_more").handler({ offset: 0, reply_id: recent[2].reply_id });
    expect((r.structured as any).page).toBe("First answer: the build is green.");
    expect(tool(d, "read_more").description).toMatch(/recent_replies/);
  });
});
