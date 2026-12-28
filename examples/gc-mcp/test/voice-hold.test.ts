// GC_MCP_VOICE_HOLD_S and GC_MCP_VOICE_QUIET_FOLLOW: a legacy-era (no Tasks) client may hold one wait longer and gets a silent-follow directive;
// a Tasks-era request, and any request with both unset, is exactly as it was.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { GcClient } from "../src/gc-client.js";
import { buildTools, type Deps } from "../src/tools.js";
import { MAX_WAIT_S, QUIET_FOLLOW_TEXT, VOICE_HOLD_MAX_S, VOICE_HOLD_MIN_S } from "../src/voice.js";
import { contentBlocks } from "../src/tasks.js";
import { SendMarkers, WRITE_SCOPE, WriteGate } from "../src/writes.js";
import { boot, CB, CLAUDE, digestTools, modernTools as modernList, type Booted } from "./fixtures/e2e.js";

const T0 = 1_800_000_000_000;
const W = { client: "Claude (owner client)", scopes: ["gc:read", WRITE_SCOPE] };
const iso = (ms: number) => new Date(ms).toISOString();

function world() {
  const clock = { t: T0, now() { return clock.t; }, async sleep(ms: number) { clock.t += ms; } };
  const transcripts: Record<string, unknown[]> = {};
  const sessions = [{ id: "s1", alias: "claude-william", template: "claude-william", state: "active", running: true }];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const p = new URL(url).pathname;
    if (init?.method === "POST") return new Response(JSON.stringify({ request_id: "req-1", status: "accepted" }), { status: 202 });
    if (p.endsWith("/sessions")) return new Response(JSON.stringify({ total: 1, items: sessions }), { status: 200 });
    if (/\/session\/s1\/transcript$/.test(p)) return new Response(JSON.stringify({ format: "conversation", turns: transcripts.s1 ?? [] }), { status: 200 });
    if (/\/session\/s1\/pending$/.test(p)) return new Response(JSON.stringify({ supported: true, pending: null }), { status: 200 });
    if (/\/session\/s1$/.test(p)) return new Response(JSON.stringify({ ...sessions[0], last_active: iso(clock.t) }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl });
  const markers = new SendMarkers();
  const mk = (deps: Partial<Deps> = {}) => {
    const gate = new WriteGate(gc, { enabled: true, defaultSession: "claude-william" }, () => {}, () => clock.t, markers);
    const d: Deps = { gc, mailAgent: "human", now: () => new Date(clock.t), writes: gate, markers, clock, defaultSession: "claude-william", ...deps };
    return { gate, d };
  };
  const tool = (d: Deps, name: string) => buildTools(d, W).find((t) => t.name === name)!;
  return { clock, transcripts, mk, tool };
}

describe("hold flag: wait_for_reply may be held longer, legacy era only", () => {
  it("the definition never changes with the hold: no maximum in the description, the schema maximum is the constant 120, max_seconds has one constant describe", () => {
    const w = world();
    const defs = [undefined, 21, 60, 120].map((voiceHoldS) => w.tool(w.mk({ voiceHoldS }).d, "wait_for_reply"));
    for (const t of defs) {
      expect(t.description).not.toMatch(/\bmax\b/i);
      expect(t.description).toContain("default 10 s");
      const shape = z.object(t.inputShape);
      expect(shape.safeParse({ max_seconds: VOICE_HOLD_MAX_S }).success).toBe(true);
      expect(shape.safeParse({ max_seconds: VOICE_HOLD_MAX_S + 1 }).success).toBe(false);
      expect((t.inputShape.max_seconds as any).description).toBe("Seconds to wait. The server may cap it lower; continue_wait then says what to ask for.");
    }
    for (const t of defs) expect(JSON.stringify(z.toJSONSchema(z.object(t.inputShape)))).toBe(JSON.stringify(z.toJSONSchema(z.object(defs[0]!.inputShape))));
    expect(defs.map((t) => t.description)).toEqual(defs.map(() => defs[0]!.description));
  });
  it("unset: a wait asked for more than the cap is clamped to 20 s, not refused by the schema", async () => {
    const w = world(); const { gate, d } = w.mk();
    const sent = await gate.submit(W, undefined, "x");
    const r = await w.tool(d, "wait_for_reply").handler({ handle: sent.structured.handle, max_seconds: 100 });
    expect((r.structured as any).waited_ms).toBeLessThanOrEqual(MAX_WAIT_S * 1000);
  });
  it("set to 60: a wait is held for the asked seconds, and an empty window carries on with max_seconds 60", async () => {
    const w = world(); const { gate, d } = w.mk({ voiceHoldS: 60 });
    const sent = await gate.submit(W, undefined, "do something long");
    const r = await w.tool(d, "wait_for_reply").handler({ handle: sent.structured.handle, max_seconds: 45 });
    const s = r.structured as any;
    expect(s.waited_ms).toBeGreaterThan(20_000);
    expect(s.waited_ms).toBeLessThanOrEqual(45_000);
    expect(s.keep_following).toBeDefined();
    expect(s.continue_wait.arguments.max_seconds).toBe(60);
  });
  it("set to 60: a wait asked for more than the hold is clamped to the hold", async () => {
    const w = world(); const { gate, d } = w.mk({ voiceHoldS: 60 });
    const sent = await gate.submit(W, undefined, "x");
    const r = await w.tool(d, "wait_for_reply").handler({ handle: sent.structured.handle, max_seconds: 9999 });
    expect((r.structured as any).waited_ms).toBeLessThanOrEqual(60_000);
  });
  it("set to 60: the continuation of a send's wait carries 60, with the send's own schema unchanged", async () => {
    const w = world(); const { d } = w.mk({ voiceHoldS: 60 });
    const send = w.tool(d, "send_to_session");
    expect(z.object(send.inputShape).safeParse({ text: "hi", wait: MAX_WAIT_S }).success).toBe(true);
    expect(z.object(send.inputShape).safeParse({ text: "hi", wait: MAX_WAIT_S + 1 }).success).toBe(false);
    const r = await send.handler({ text: "do something long", wait: 20 });
    expect((r.structured as any).continue_wait.arguments.max_seconds).toBe(60);
  });
  it("unset: the send's continuation carries the send's wait, as before", async () => {
    const w = world(); const { d } = w.mk();
    const r = await w.tool(d, "send_to_session").handler({ text: "do something long", wait: 20 });
    expect((r.structured as any).continue_wait.arguments.max_seconds).toBe(20);
  });
  it("set: a reply already in hand keeps its own continuation untouched", async () => {
    const w = world(); const { gate, d } = w.mk({ voiceHoldS: 60 });
    const sent = await gate.submit(W, undefined, "do something long");
    w.transcripts.s1 = [{ role: "assistant", text: "Halfway: the suite passes locally.", timestamp: iso(T0 + 1_000) }];
    const r = await w.tool(d, "wait_for_reply").handler({ handle: sent.structured.handle, max_seconds: 2 });
    expect((r.structured as any).reply_available).toBe(true);
    expect((r.structured as any).continue_wait.arguments.max_seconds).toBe(2);
  });
});

describe("quiet follow flag: a keep_following result carries a directive, not speech", () => {
  it("on: an empty window's text is the directive, so it is the first content block", async () => {
    const w = world(); const { gate, d } = w.mk({ voiceQuietFollow: true });
    const sent = await gate.submit(W, undefined, "do something long");
    const r = await w.tool(d, "wait_for_reply").handler({ handle: sent.structured.handle, max_seconds: 2 });
    expect((r.structured as any).keep_following).toBeDefined();
    expect(r.text).toBe(QUIET_FOLLOW_TEXT);
    expect(contentBlocks(r)[0]!.text).toBe(QUIET_FOLLOW_TEXT);
    expect((r.structured as any).keep_following.instruction).toContain(`never "timed out".`);
  });
  it("on: a reply in hand has no directive", async () => {
    const w = world(); const { gate, d } = w.mk({ voiceQuietFollow: true });
    const sent = await gate.submit(W, undefined, "do something long");
    w.transcripts.s1 = [{ role: "assistant", text: "Halfway: the suite passes locally.", timestamp: iso(T0 + 1_000) }];
    const r = await w.tool(d, "wait_for_reply").handler({ handle: sent.structured.handle, max_seconds: 2 });
    expect(r.text).toContain("suite passes");
    expect(r.text).not.toContain(QUIET_FOLLOW_TEXT);
  });
  it("on: the end of the budget has no directive", async () => {
    const w = world(); const { gate, d } = w.mk({ voiceQuietFollow: true });
    const sent = await gate.submit(W, undefined, "do something long");
    w.clock.t += 300_000;
    const r = await w.tool(d, "wait_for_reply").handler({ handle: sent.structured.handle, max_seconds: 2 });
    expect((r.structured as any).keep_following).toBeUndefined();
    expect(r.text).toBe("");
  });
  it("unset: the text stays empty", async () => {
    const w = world(); const { gate, d } = w.mk();
    const sent = await gate.submit(W, undefined, "do something long");
    const r = await w.tool(d, "wait_for_reply").handler({ handle: sent.structured.handle, max_seconds: 2 });
    expect((r.structured as any).keep_following).toBeDefined();
    expect(r.text).toBe("");
  });
});

describe("era gating over the wire", () => {
  let b: Booted | undefined;
  const dirs: string[] = [];
  afterEach(() => { b?.close(); b = undefined; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
  const boot1 = async (deps: Partial<Deps>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-hold-")); dirs.push(dir);
    return boot({ writes: { enabled: true }, replyStateFile: path.join(dir, "reply-state.json"), sendJournalFile: path.join(dir, "send-journal.json"), tasksFile: path.join(dir, "tasks.json"), noticeStateFile: path.join(dir, "notice-state.json"), callsPerMinute: 1000, deps } as any, dir);
  };
  const modernTools = async (bb: Booted) => modernList(bb, (await bb.login(CLAUDE, CB, "gc:read gc:write")).token.access_token);
  it("a Tasks-era tools/list is byte-identical with both settings on", async () => {
    b = await boot1({}); const off = await modernTools(b); b.close();
    b = await boot1({ voiceHoldS: 60, voiceQuietFollow: true }); const on = await modernTools(b);
    expect(digestTools(on)).toBe(digestTools(off));
    expect(JSON.stringify(on)).not.toContain("max 60");
  });
  it("a legacy-era tools/list is the same with the hold set and unset: the maximum is 120 either way, and no description names a maximum", async () => {
    b = await boot1({ voiceHoldS: 60 });
    const tok = (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const held = (await b.tools(tok)).find((t) => t.name === "wait_for_reply");
    expect(held.inputSchema.properties.max_seconds.maximum).toBe(VOICE_HOLD_MAX_S);
    b.close();
    b = await boot1({});
    const tok2 = (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const plain = (await b.tools(tok2)).find((t) => t.name === "wait_for_reply");
    expect(plain).toEqual(held);
    expect(held.description).not.toMatch(/\(max /);
  });
});

describe("hold bounds", () => {
  it("the allowed range is 21 to 120", () => {
    expect(VOICE_HOLD_MIN_S).toBe(21);
    expect(VOICE_HOLD_MAX_S).toBe(120);
  });
});
