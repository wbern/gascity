// wait_for_reply returns the turn's FINAL answer; text written while the turn is still running is interim progress, never the reply (gcw-pswkf A).
import { describe, it, expect } from "vitest";
import { GcClient } from "../src/gc-client.js";
import { SendMarkers } from "../src/reply-state.js";
import { buildVoiceTools, replyId } from "../src/voice.js";

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const asst = (ms: number, text: string) => ({ role: "assistant", text, timestamp: iso(ms) });
const INTERIM = "Before answering, I'll look at how briefing builds that text...";
const FINAL = "Briefing clips titles to 45 characters and drops ids; text mode will keep them.";

/** A session whose detail and transcript are scripted by the clock: the turn runs until `endsAt`, the final message lands then. */
function fixture(o: { endsAt: number; detail?: (running: boolean) => Record<string, unknown> | null }) {
  const clock = { t: T0, now() { return clock.t; }, async sleep(ms: number) { clock.t += ms; } };
  const running = () => clock.t < o.endsAt;
  const detailOf = o.detail ?? ((r: boolean) => (r ? { turn: { state: "running" }, activity: "working", last_active: iso(T0 + 500) } : { turn: { state: "ended" }, activity: "idle", last_active: iso(o.endsAt) }));
  const turns = () => [asst(T0 - 5_000, "an older answer"), asst(T0 + 500, INTERIM), ...(running() ? [] : [asst(o.endsAt, FINAL)])];
  let transcriptReads = 0;
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string) => {
    const p = new URL(url).pathname;
    if (p.endsWith("/sessions")) return new Response(JSON.stringify({ total: 1, items: [{ id: "s1", alias: "helper", state: "active", running: true }] }));
    if (p.endsWith("/transcript")) { transcriptReads++; return new Response(JSON.stringify({ format: "conversation", turns: turns() })); }
    if (/\/session\/s1$/.test(p)) { const d = detailOf(running()); return d ? new Response(JSON.stringify({ id: "s1", state: "active", running: true, ...d })) : new Response("{}", { status: 500 }); }
    return new Response("{}");
  }) as unknown as typeof fetch });
  const markers = new SendMarkers({ now: () => clock.t });
  const handle = markers.create("client-a", "s1", T0);
  const d = { gc, markers, mailAgent: "human", now: () => new Date(clock.t), clock };
  const tool = (name = "wait_for_reply") => buildVoiceTools(d as any, { client: "c", principal: "client-a", scopes: ["gc:read"] }).find((t) => t.name === name)!;
  return { clock, handle, tool, reads: () => transcriptReads };
}

describe("wait_for_reply: the turn's final answer, never its interim text (gcw-pswkf A)", () => {
  it("incident: interim text across 5 polls while the turn runs, then the final answer once it ends", async () => {
    const f = fixture({ endsAt: T0 + 60_000 });
    const wait = f.tool();
    for (let i = 0; i < 5; i++) {
      const r = await wait.handler({ handle: f.handle, max_seconds: 2 });
      expect(r.structured).toMatchObject({ interim: true, turn_complete: false, complete: false, completion: "not_proven" });
      expect(r.text).toMatch(/so far, progress rather than its answer/i);   // gcw-nlcd0 wording; still never the answer
      expect(r.text).not.toMatch(/ said after the send/);
      expect((r.structured as any).continue_wait).toEqual({ tool: "wait_for_reply", arguments: { handle: f.handle, max_seconds: 2 } });   // same boundary: never advance past interim text
    }
    f.clock.t = T0 + 60_000;
    const final = await wait.handler({ handle: f.handle, max_seconds: 2 });
    expect(final.structured).toMatchObject({ page: FINAL, interim: false, turn_complete: true, turn_state: "ended", reply_available: true, reply_id: replyId(iso(T0 + 60_000), FINAL) });
    expect(final.text).not.toContain("Before answering");
    // a lost response retried with the same handle returns the same final answer
    const retry = await wait.handler({ handle: f.handle, max_seconds: 2 });
    expect(retry.structured.reply_id).toBe(final.structured.reply_id);
  });

  it("a single wait spanning the end of the turn returns the final answer, within the transcript fetch cap", async () => {
    const f = fixture({ endsAt: T0 + 9_000 });
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 20 });
    expect(r.structured).toMatchObject({ page: FINAL, interim: false, turn_complete: true });
    expect((r.structured as any).fetches).toBeLessThanOrEqual(3);
    expect(f.reads()).toBeLessThanOrEqual(3);
  });

  it("an interim message is never pinned to the handle: the final one is", async () => {
    const f = fixture({ endsAt: T0 + 60_000 });
    const early = await f.tool().handler({ handle: f.handle, max_seconds: 1 });
    expect(early.structured).toMatchObject({ interim: true, page: INTERIM });
    f.clock.t = T0 + 61_000;
    const final = await f.tool().handler({ handle: f.handle, max_seconds: 1 });
    expect(final.structured).toMatchObject({ page: FINAL, turn_complete: true });
  });

  it("after_reply_id still advances: past the interim id it waits for the final answer", async () => {
    const f = fixture({ endsAt: T0 + 60_000 });
    const interimId = replyId(iso(T0 + 500), INTERIM);
    const still = await f.tool().handler({ session: "s1", since: `m${T0}`, after_reply_id: interimId, max_seconds: 1 });
    expect(still.structured).toMatchObject({ reply_available: false, page: "" });
    f.clock.t = T0 + 61_000;
    const r = await f.tool().handler({ session: "s1", since: `m${T0}`, after_reply_id: interimId, max_seconds: 1 });
    expect(r.structured).toMatchObject({ page: FINAL, turn_complete: true });
    const past = await f.tool().handler({ session: "s1", since: `m${T0}`, after_reply_id: r.structured.reply_id, max_seconds: 1 });
    expect(past.structured).toMatchObject({ reply_available: false, page: "" });
  });

  it("without any turn signal the first candidate is returned as today, marked turn_state unknown", async () => {
    const f = fixture({ endsAt: T0 + 60_000, detail: () => ({}) });
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 2 });
    expect(r.structured).toMatchObject({ page: INTERIM, turn_state: "unknown", reply_available: true });
    expect((r.structured as any).interim).toBeUndefined();
  });

  it("an unreadable session detail is unknown, not proof the turn ended", async () => {
    const f = fixture({ endsAt: T0 + 60_000, detail: () => null });
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 2 });
    expect(r.structured).toMatchObject({ turn_state: "unknown" });
    expect((r.structured as any).turn_complete).toBeUndefined();
  });

  it("the description names only fields the tools actually return", () => {
    const f = fixture({ endsAt: T0 });
    const desc = f.tool().description;
    for (const field of ["handle", "continue_wait", "after_reply_id", "reply_id", "interim", "turn_complete"]) expect(desc).toContain(field);
    expect(desc).toMatch(/send_to_session/);
  });
});
