// Voice dialogue (gcw-ijh0a): a reply_words send's whole short answer from wait_for_reply (S1), send_to_session's wait in the same call (S2),
// and send_to_session's standard voice line (S3). Each switch off leaves its tool exactly as before.
import { describe, it, expect } from "vitest";
import { GcClient } from "../src/gc-client.js";
import { SendMarkers } from "../src/reply-state.js";
import { buildTools, type Deps } from "../src/tools.js";
import { SPEAK_AS_IS, SPOKEN_MAX, VOICE_BUDGET_MAX, VOICE_BUDGET_MIN, voiceBudget } from "../src/voice.js";
import { VOICE_LINE, VOICE_REPLY_WORDS, WRITE_SCOPE, WriteGate, withReplyWords } from "../src/writes.js";

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const asst = (ms: number, text: string) => ({ role: "assistant", text, timestamp: iso(ms) });
const WHO = { client: "c", principal: "client-a", scopes: ["gc:read", WRITE_SCOPE] };
/** A reply of exactly n characters made of words. */
const replyOf = (n: number) => ("Word ".repeat(Math.ceil(n / 5))).slice(0, n - 1) + ".";

/** One session, helper (s1), whose turn runs until endsAt; its final message, `final`, lands then. Sends are accepted with 202. */
function fixture(o: { endsAt: number; final: string; deps?: Partial<Deps> }) {
  const clock = { t: T0, now() { return clock.t; }, async sleep(ms: number) { clock.t += ms; } };
  const running = () => clock.t < o.endsAt;
  const posts: { path: string; body: any }[] = [];
  let transcriptReads = 0;
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string, init?: RequestInit) => {
    const p = new URL(url).pathname;
    if (init?.method === "POST") { posts.push({ path: p, body: JSON.parse(String(init.body)) }); return new Response(JSON.stringify({ request_id: "req-1", status: "accepted" }), { status: 202 }); }
    if (p.endsWith("/sessions")) return new Response(JSON.stringify({ total: 1, items: [{ id: "s1", alias: "helper", template: "helper", state: "active", running: true }] }));
    if (p.endsWith("/transcript")) {
      transcriptReads++;
      const turns = [asst(T0 - 5_000, "an older answer"), asst(T0 + 500, "Looking into it..."), ...(running() ? [] : [asst(o.endsAt, o.final)])];
      return new Response(JSON.stringify({ format: "conversation", turns }));
    }
    if (p.endsWith("/pending")) return new Response(JSON.stringify({ supported: true, pending: null }));
    if (/\/session\/s1$/.test(p)) return new Response(JSON.stringify({ id: "s1", alias: "helper", state: "active", running: true,
      ...(running() ? { turn: { state: "running" }, activity: "working", last_active: iso(clock.t) } : { turn: { state: "ended" }, activity: "idle", last_active: iso(o.endsAt) }) }));
    return new Response("{}");
  }) as unknown as typeof fetch });
  const markers = new SendMarkers({ now: () => clock.t });
  const gate = new WriteGate(gc, { enabled: true, defaultSession: "helper" }, () => {}, () => clock.t, markers);
  const d: Deps = { gc, mailAgent: "human", now: () => new Date(clock.t), writes: gate, markers, clock, defaultSession: "helper", ...o.deps };
  const tool = (name: string) => buildTools(d, WHO).find((t) => t.name === name)!;
  return { clock, markers, posts, tool, reads: () => transcriptReads };
}

describe("S1 voiceBudget: clamp(reply_words*8, 280, 1200)", () => {
  it("clamps to the spoken length below and 1200 above; no reply_words is no budget", () => {
    expect(voiceBudget(undefined)).toBeUndefined();
    expect(voiceBudget(5)).toBe(VOICE_BUDGET_MIN);
    expect(VOICE_BUDGET_MIN).toBe(SPOKEN_MAX);
    expect(voiceBudget(35)).toBe(280);
    expect(voiceBudget(36)).toBe(288);
    expect(voiceBudget(100)).toBe(800);
    expect(voiceBudget(150)).toBe(VOICE_BUDGET_MAX);
    expect(voiceBudget(500)).toBe(1200);
  });
});

describe("S1 wait_for_reply: a reply_words send's final reply comes back whole when it fits", () => {
  const sendAndWait = async (final: string, words: number | undefined, deps: Partial<Deps> = {}) => {
    const f = fixture({ endsAt: T0 + 3_000, final, deps });
    const sent = await f.tool("send_to_session").handler({ text: "status?", ...(words === undefined ? {} : { reply_words: words }) });
    expect(sent.structured.sent).toBe(true);
    return { f, r: await f.tool("wait_for_reply").handler({ handle: sent.structured.handle, max_seconds: 10 }) };
  };

  it("at the budget: the whole reply, speak it as-is, done", async () => {
    const final = replyOf(800);
    const { r } = await sendAndWait(final, 100);
    expect(r.structured).toMatchObject({ page: final, done: true, total_chars: 800, next_offset: 800, voice_budget: 800, speak_as_is: true, turn_complete: true });
    expect(r.text.startsWith(SPEAK_AS_IS)).toBe(true);
    expect(r.text).toContain(final);
  });

  it("below the budget: whole too", async () => {
    const final = "Deploy is green; two flaky tests were retried and passed.";
    const { r } = await sendAndWait(final, 60);
    expect(r.structured).toMatchObject({ page: final, done: true, speak_as_is: true, voice_budget: 480 });
  });

  it("above the budget: the spoken page and read_more, as today", async () => {
    const final = replyOf(801);
    const { r } = await sendAndWait(final, 100);
    expect(r.structured).toMatchObject({ done: false, total_chars: 801 });
    expect(r.structured.speak_as_is).toBeUndefined();
    expect(r.text.length).toBeLessThanOrEqual(SPOKEN_MAX);
  });

  it("a handle sent without reply_words keeps the 280-character spoken page", async () => {
    const final = replyOf(300);
    const { r } = await sendAndWait(final, undefined);
    expect(r.structured).toMatchObject({ done: false, total_chars: 300 });
    expect(r.structured.speak_as_is).toBeUndefined();
    expect(r.text.length).toBeLessThanOrEqual(SPOKEN_MAX);
  });

  it("the handle remembers its reply_words", async () => {
    const f = fixture({ endsAt: T0 + 3_000, final: "ok" });
    const sent = await f.tool("send_to_session").handler({ text: "status?", reply_words: 40 });
    expect(f.markers.resolve("client-a", sent.structured.handle)?.replyWords).toBe(40);
  });

  it("interim progress keeps the spoken page even when it would fit", async () => {
    const f = fixture({ endsAt: T0 + 60_000, final: "done" });
    const sent = await f.tool("send_to_session").handler({ text: "status?", reply_words: 100 });
    const r = await f.tool("wait_for_reply").handler({ handle: sent.structured.handle, max_seconds: 2 });
    expect(r.structured).toMatchObject({ interim: true, turn_complete: false });
    expect(r.structured.speak_as_is).toBeUndefined();
  });

  it("GC_MCP_VOICE_REPLY_BUDGET=0: the spoken page, as before", async () => {
    const final = replyOf(300);
    const { r } = await sendAndWait(final, 100, { voiceReplyBudget: false });
    expect(r.structured).toMatchObject({ done: false, total_chars: 300 });
    expect(r.structured.speak_as_is).toBeUndefined();
  });
});

describe("S2 send_to_session wait: send, then wait for the answer in the same call", () => {
  it("returns the final answer of the new handle, with the send's result under send", async () => {
    const final = "All three services are up.";
    const f = fixture({ endsAt: T0 + 4_000, final });
    const r = await f.tool("send_to_session").handler({ text: "status?", wait: 10 });
    expect(f.posts).toHaveLength(1);
    expect(r.structured).toMatchObject({ sent: true, page: final, turn_complete: true, interim: false, handle: r.structured.send.handle });
    expect(r.structured.send).toMatchObject({ sent: true, status: "accepted" });
    expect(r.text).toContain(final);
  });

  it("a wait that ends first: the same continue_wait as wait_for_reply, on the send's handle", async () => {
    const f = fixture({ endsAt: T0 + 60_000, final: "later" });
    const r = await f.tool("send_to_session").handler({ text: "status?", wait: 2 });
    expect(r.structured).toMatchObject({ sent: true, complete: false, completion: "not_proven", interim: true, turn_complete: false });
    expect(r.structured.continue_wait).toEqual({ tool: "wait_for_reply", arguments: { handle: r.structured.send.handle, max_seconds: 2 } });
    expect(r.structured.next).toEqual({ tool: "wait_for_reply", handle: r.structured.send.handle, max_seconds: 2 });
    expect(r.text).toMatch(/sent.*no reply yet/i);
    expect(f.posts).toHaveLength(1);
  });

  it("without wait the send returns a continuation without reading the transcript", async () => {
    const f = fixture({ endsAt: T0 + 1_000, final: "x" });
    const r = await f.tool("send_to_session").handler({ text: "status?" });
    expect(Object.keys(r.structured).sort()).not.toContain("turn_complete");
    expect(r.structured).toMatchObject({ sent: true, completion: "not_proven" });
    expect(f.reads()).toBe(0);
  });

  it("a refused send is returned as it is, with no wait", async () => {
    const f = fixture({ endsAt: T0 + 1_000, final: "x" });
    const r = await f.tool("send_to_session").handler({ session: "nobody-here", text: "status?", wait: 10 });
    expect(r.structured.sent).toBe(false);
    expect(f.posts).toHaveLength(0);
    expect(f.reads()).toBe(0);
  });

  it("a wait out of range sends nothing", async () => {
    const f = fixture({ endsAt: T0 + 1_000, final: "x" });
    for (const wait of [0, 21, 2.5]) {
      const r = await f.tool("send_to_session").handler({ text: "status?", wait });
      expect(r.structured).toMatchObject({ sent: false, reason: "bad_wait" });
    }
    expect(f.posts).toHaveLength(0);
  });

  it("GC_MCP_SEND_WAIT=0: no wait argument, and a stray one is ignored", async () => {
    const f = fixture({ endsAt: T0 + 1_000, final: "x", deps: { sendWait: false } });
    const t = f.tool("send_to_session");
    expect(Object.keys(t.inputShape)).not.toContain("wait");
    const r = await t.handler({ text: "status?", wait: 10 });
    expect(r.structured.turn_complete).toBeUndefined();
    expect(f.reads()).toBe(0);
  });
});

describe("S3 send_to_session voice: one standard line, reply_words 60 by default", () => {
  it("appends the voice line exactly once, and 60 words", async () => {
    const f = fixture({ endsAt: T0 + 1_000, final: "x" });
    const r = await f.tool("send_to_session").handler({ text: "how is the deploy?", voice: true });
    expect(f.posts[0].body.message).toBe(withReplyWords(`how is the deploy?\n${VOICE_LINE}`, VOICE_REPLY_WORDS));
    expect(f.posts[0].body.message.split(VOICE_LINE)).toHaveLength(2);
    expect(r.structured).toMatchObject({ sent: true, next: { tool: "wait_for_reply" } });
    expect(r.text).not.toContain("how is the deploy?");
    expect(f.markers.resolve("client-a", r.structured.handle)?.replyWords).toBe(VOICE_REPLY_WORDS);
  });

  it("an explicit reply_words wins over the default", async () => {
    const f = fixture({ endsAt: T0 + 1_000, final: "x" });
    await f.tool("send_to_session").handler({ text: "hi", voice: true, reply_words: 25 });
    expect(f.posts[0].body.message).toBe(withReplyWords(`hi\n${VOICE_LINE}`, 25));
  });

  it("without voice nothing is added", async () => {
    const f = fixture({ endsAt: T0 + 1_000, final: "x" });
    await f.tool("send_to_session").handler({ text: "hi", voice: false });
    expect(f.posts[0].body.message).toBe("hi");
  });

  it("voice and wait together: one call, the whole short answer to speak", async () => {
    const final = "The deploy finished at noon and every check passed.";
    const f = fixture({ endsAt: T0 + 4_000, final });
    const r = await f.tool("send_to_session").handler({ text: "how did the deploy go?", voice: true, wait: 10 });
    expect(r.structured).toMatchObject({ sent: true, page: final, speak_as_is: true, voice_budget: 480, turn_complete: true });
    expect(r.text.startsWith(SPEAK_AS_IS)).toBe(true);
  });

  it("GC_MCP_VOICE_LINE=0: no voice argument, and a stray one is ignored", async () => {
    const f = fixture({ endsAt: T0 + 1_000, final: "x", deps: { voiceLine: false } });
    const t = f.tool("send_to_session");
    expect(Object.keys(t.inputShape)).not.toContain("voice");
    await t.handler({ text: "hi", voice: true });
    expect(f.posts[0].body.message).toBe("hi");
  });
});
