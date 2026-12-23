// "Anything back?" (gcw-lads7) through the real app: OAuth, the write gate and the static clients. The owner's two static apps (Claude and
// ChatGPT) share one scope, so a send from one is news for the other; a dynamically registered client is a scope of its own in both directions.
import { describe, it, expect, afterEach } from "vitest";
import { GcClient } from "../src/gc-client.js";
import { encodeCursor } from "../src/anything-back.js";
import { boot, CB, CLAUDE, GPT, GPT_CB, type Booted } from "./fixtures/e2e.js";

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const HELPER = "Helper: the deploy finished.";
const BUILDER = "Builder: tests are green.";

let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; });

function supervisor() {
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const p = new URL(url).pathname;
    if (init?.method === "POST") return Response.json({ request_id: "req-1", status: "accepted" }, { status: 202 });
    if (p.endsWith("/sessions")) return Response.json({ total: 2, items: [{ id: "s1", alias: "helper", state: "active", running: true }, { id: "s2", alias: "builder", state: "active", running: true }] });
    if (p.endsWith("/s1/transcript")) return Response.json({ id: "s1", format: "conversation", turns: [{ role: "assistant", text: HELPER, timestamp: iso(T0 + 1_000) }] });
    if (p.endsWith("/s2/transcript")) return Response.json({ id: "s2", format: "conversation", turns: [{ role: "assistant", text: BUILDER, timestamp: iso(T0 + 1_000) }] });
    const m = /\/session\/(s[12])$/.exec(p);
    if (m) return Response.json({ id: m[1], alias: m[1] === "s1" ? "helper" : "builder", state: "active", running: true, turn: { state: "ended" }, activity: "idle", last_active: iso(T0 + 1_000) });
    return Response.json({});
  }) as unknown as typeof fetch;
  return { gc: new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl }), mailAgent: "human", now: () => new Date(T0) };
}

async function registered(b: Booted): Promise<string> {
  const r = await fetch(`${b.base}/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [CB], client_name: "Some App", token_endpoint_auth_method: "none" }) });
  expect(r.status).toBe(201);
  return ((await r.json()) as { client_id: string }).client_id;
}

describe("anything back through OAuth and HTTP MCP", () => {
  it("the owner's static apps share sends; a registered client sees neither and is seen by neither", async () => {
    s = await boot({ writes: { enabled: true }, allowDcr: true, now: () => T0, callsPerMinute: 1000, deps: supervisor() });
    const claude = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const gpt = (await s.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token;
    const dcrId = await registered(s);
    const dcr = (await s.login(dcrId, CB, "gc:read gc:write")).token.access_token;

    const fromClaude = (await s.call(claude, "send_to_session", { session: "helper", text: "Deploy please" })).structuredContent;
    expect(fromClaude).toMatchObject({ sent: true });
    const fromDcr = (await s.call(dcr, "send_to_session", { session: "builder", text: "Run the tests" })).structuredContent;
    expect(fromDcr).toMatchObject({ sent: true });

    // ChatGPT asks "anything back?" and hears about the send Claude made
    const seenByGpt = await s.call(gpt, "latest_reply", {});
    expect(seenByGpt.structuredContent).toMatchObject({ aggregate: true, news: true });
    expect(seenByGpt.structuredContent.agents).toEqual([expect.objectContaining({ name: "helper", handle: fromClaude.handle, status: "answered", preview: HELPER })]);
    expect(JSON.stringify(seenByGpt)).not.toContain(fromDcr.handle);
    expect(JSON.stringify(seenByGpt)).not.toContain(BUILDER);
    const waitedByGpt = await s.call(gpt, "wait_for_reply", {});
    expect(waitedByGpt.structuredContent.agents.map((a: any) => a.handle)).toEqual([fromClaude.handle]);

    // Claude sees its own send and nothing of the registered client's
    const seenByClaude = await s.call(claude, "latest_reply", {});
    expect(seenByClaude.structuredContent.agents.map((a: any) => a.handle)).toEqual([fromClaude.handle]);
    expect(JSON.stringify(seenByClaude)).not.toContain(fromDcr.handle);

    // the registered client sees only its own send, even when its cursor names the owner's handle
    const foreignCursor = encodeCursor({ v: 1, seen: { [fromClaude.handle]: "abcdefabcdef" }, at: { [fromClaude.handle]: T0 } });
    for (const args of [{}, { cursor: foreignCursor }]) {
      const seenByDcr = await s.call(dcr, "latest_reply", args);
      expect(seenByDcr.structuredContent.agents).toEqual([expect.objectContaining({ name: "builder", handle: fromDcr.handle, status: "answered", preview: BUILDER })]);
      expect(JSON.stringify(seenByDcr)).not.toContain(fromClaude.handle);
      expect(JSON.stringify(seenByDcr)).not.toContain(HELPER);
    }

    // per-handle reads stay per client: ChatGPT cannot follow Claude's handle directly
    const direct = await s.call(gpt, "wait_for_reply", { handle: fromClaude.handle, max_seconds: 1 });
    expect(direct.structuredContent).toMatchObject({ found: false, reason: "unknown_handle" });
  });
});
