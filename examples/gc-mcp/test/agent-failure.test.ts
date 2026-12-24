// A crashed agent, a dead provider or a turn that never reached the log is reported at once, not as minutes of not_proven (gcw-d2qci).
import { describe, it, expect } from "vitest";
import { GcClient } from "../src/gc-client.js";
import { SendMarkers } from "../src/reply-state.js";
import { buildVoiceTools } from "../src/voice.js";
import { outcomeOf } from "../src/tasks.js";
import { trailingError } from "../src/agent-failure.js";

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const asst = (ms: number, text: string) => ({ role: "assistant", text, timestamp: iso(ms) });
const errorTurn = (ms: number, category: string, message: string, code = "") =>
  ({ role: "system", text: message, timestamp: iso(ms), system_event: { kind: "error", category, code, message } });
const USAGE = errorTurn(T0 + 2_000, "usage_limit", "You have hit your usage limit.", "usage_limit_exceeded");

interface Script {
  turns: (t: number) => Record<string, unknown>[];
  detail?: (t: number) => Record<string, unknown>;
  lastEntryAt?: (t: number) => string | undefined;
  /** From this fake time on, every session-record read also moves the clock by 500 ms, so a loop that stops sleeping still reaches its deadline. */
  tickFrom?: number;
}

/** One session, scripted by the fake clock. The default detail is a live, idle agent. */
function fixture(s: Script) {
  const clock = { t: T0, now() { return clock.t; }, async sleep(ms: number) { clock.t += ms; } };
  const idle = { running: true, state: "active", activity: "idle", last_active: iso(T0 - 5_000) };
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string) => {
    const p = new URL(url).pathname;
    if (p.endsWith("/sessions")) return new Response(JSON.stringify({ total: 1, items: [{ id: "s1", alias: "helper", state: "active", running: true }] }));
    if (p.endsWith("/transcript")) {
      const last = s.lastEntryAt?.(clock.t);
      return new Response(JSON.stringify({ format: "conversation", turns: s.turns(clock.t), ...(last ? { transcript_last_entry_at: last } : {}) }));
    }
    if (p.endsWith("/pending")) return new Response("{}", { status: 404 });
    if (/\/session\/s1$/.test(p)) {
      if (s.tickFrom !== undefined && clock.t >= s.tickFrom) clock.t += 500;
      return new Response(JSON.stringify({ id: "s1", ...idle, ...(s.detail?.(clock.t) ?? {}) }));
    }
    return new Response("{}");
  }) as unknown as typeof fetch });
  const markers = new SendMarkers({ now: () => clock.t });
  const handle = markers.create("client-a", "s1", T0);
  markers.set("client-a", "s1", T0);
  const d = { gc, markers, mailAgent: "human", now: () => new Date(clock.t), clock };
  const tool = (name = "wait_for_reply") => buildVoiceTools(d as any, { client: "c", principal: "client-a", scopes: ["gc:read"] }).find((t) => t.name === name)!;
  return { clock, handle, tool };
}

const OLD = asst(T0 - 5_000, "an older answer");

describe("(a) an error the agent reported after the send", () => {
  it("a Codex usage-limit error is reported once the transcript has been still for 15 s", async () => {
    const f = fixture({ turns: (t) => [OLD, ...(t >= T0 + 2_000 ? [USAGE] : [])] });
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 20 });
    expect(r.structured).toMatchObject({ reason: "agent_reported_error", complete: false, completion: "not_proven", reply_available: false, wait_stopped: true });
    expect(r.structured.agent_observation).toMatchObject({ state: "reporting an error", source: "transcript", category: "usage_limit", code: "usage_limit_exceeded" });
    expect(r.text).toMatch(/usage_limit/);
    expect(r.text).toMatch(/hit your usage limit/);
    expect(r.text.length).toBeLessThanOrEqual(280);
    expect(f.clock.t).toBe(T0 + 2_000 + 15_000);   // not before the settle window, and no later than it
    expect(r.structured.continue_wait).toEqual({ tool: "wait_for_reply", arguments: { handle: f.handle, max_seconds: 20 } });
    expect(r.structured.keep_following).toBeUndefined();
  });

  it("the same error completes a Task: its probe outcome is the error result", async () => {
    const f = fixture({ turns: () => [OLD, USAGE] });
    f.clock.t = T0 + 30_000;
    const probe = outcomeOf(await f.tool().handler({ handle: f.handle, max_seconds: 1 }));
    expect(probe.state).toBe("completed");
    expect((probe as any).result.structuredContent).toMatchObject({ reason: "agent_reported_error" });
  });

  it("an error inside the settle window is not yet reported", async () => {
    const f = fixture({ turns: () => [OLD, USAGE] });
    f.clock.t = T0 + 5_000;
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 1 });
    expect(r.structured.reason).not.toBe("agent_reported_error");
    expect(r.structured.continue_wait).toBeDefined();
  });

  it("agy retry: an error, then the reply within 5 s, gives no blocker and delivers the reply", async () => {
    const retry = errorTurn(T0 + 1_000, "provider_error", "503 no capacity available (attempt 1/2)", "503");
    const f = fixture({
      turns: (t) => [OLD, retry, ...(t >= T0 + 5_000 ? [asst(T0 + 5_000, "Here is your answer.")] : [])],
      detail: (t) => ({ last_active: iso(t >= T0 + 5_000 ? T0 + 5_000 : T0 + 1_000) }),
    });
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 20 });
    expect(r.structured.reason).toBeUndefined();
    expect(r.structured).toMatchObject({ reply_available: true, page: "Here is your answer." });
  });

  it("an error from before the send never counts", async () => {
    const f = fixture({ turns: () => [errorTurn(T0 - 60_000, "usage_limit", "old limit"), OLD] });
    f.clock.t = T0 + 40_000;
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 1 });
    expect(r.structured.reason).not.toBe("agent_reported_error");
  });

  it("an older core without system_event on turns reports nothing and keeps waiting", async () => {
    const plain = { role: "system", text: "You have hit your usage limit.", timestamp: iso(T0 + 2_000) };
    const f = fixture({ turns: () => [OLD, plain] });
    f.clock.t = T0 + 40_000;
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 1 });
    expect(r.structured.reason).not.toBe("agent_reported_error");
  });
});

describe("(b) the agent process is gone", () => {
  it("running flipping false mid-wait is a blocker, not an ended turn", async () => {
    const f = fixture({ turns: () => [OLD], detail: (t) => (t >= T0 + 4_000 ? { running: false } : {}) });
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 20 });
    expect(r.structured).toMatchObject({ reason: "agent_not_running", complete: false, completion: "not_proven", reply_available: false, wait_stopped: true });
    expect(r.text).toMatch(/is not running; the message was not answered/);
    expect(r.structured.continue_wait).toBeDefined();
    expect(f.clock.t).toBeLessThanOrEqual(T0 + 4_000 + 1_500);
  });

  it("a lifecycle state that is not open is the same blocker", async () => {
    const f = fixture({ turns: () => [OLD], detail: () => ({ state: "closed", running: true }) });
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 5 });
    expect(r.structured.reason).toBe("agent_not_running");
  });

  it("a reply written before the process exited is still delivered", async () => {
    const f = fixture({ turns: () => [OLD, asst(T0 + 1_000, "Done, then I exited.")], detail: () => ({ running: false }) });
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 5 });
    expect(r.structured).toMatchObject({ reply_available: true, page: "Done, then I exited." });
  });

  it("a Task probe completes with the blocker", async () => {
    const f = fixture({ turns: () => [OLD], detail: () => ({ running: false, last_nudge_delivered_at: iso(T0 + 500) }) });
    const probe = outcomeOf(await f.tool().handler({ handle: f.handle, max_seconds: 1 }));
    expect(probe.state).toBe("completed");
  });
});

describe("(b2) a session that is down is a blocker only when it will not answer", () => {
  const wait = (f: ReturnType<typeof fixture>, n = 30) => f.tool().handler({ handle: f.handle, max_seconds: n });
  it("an asleep session that wakes and replies gets no blocker", async () => {
    const f = fixture({
      turns: (t) => [OLD, ...(t >= T0 + 6_000 ? [asst(T0 + 6_000, "I am awake.")] : [])],
      detail: (t) => (t < T0 + 3_000 ? { state: "asleep", running: false } : t < T0 + 6_000 ? { state: "active", running: true, activity: "working" } : { state: "active", running: true }),
    });
    const r = await wait(f);
    expect(r.structured.reason).toBeUndefined();
    expect(r.structured).toMatchObject({ reply_available: true, page: "I am awake." });
  });
  it("an asleep session that has not woken keeps waiting and says its state", async () => {
    const f = fixture({ turns: () => [OLD], detail: () => ({ state: "asleep", running: false }) });
    const r = await wait(f, 5);
    expect(r.structured.reason).toBeUndefined();
    expect(r.structured).toMatchObject({ lifecycle_state: "asleep" });
    expect(r.structured.continue_wait).toBeDefined();
  });
  it("creating -> active -> reply is delivered with no blocker", async () => {
    const f = fixture({
      turns: (t) => [OLD, ...(t >= T0 + 8_000 ? [asst(T0 + 8_000, "Ready.")] : [])],
      detail: (t) => (t < T0 + 4_000 ? { state: "creating", running: false } : { state: "active", running: true }),
    });
    const r = await wait(f);
    expect(r.structured.reason).toBeUndefined();
    expect(r.structured).toMatchObject({ page: "Ready." });
  });
  it("draining with running true after delivery keeps waiting and delivers the reply", async () => {
    const f = fixture({
      turns: (t) => [OLD, ...(t >= T0 + 6_000 ? [asst(T0 + 6_000, "Finished while draining.")] : [])],
      detail: () => ({ state: "draining", running: true, last_nudge_delivered_at: iso(T0 + 500) }),
    });
    const r = await wait(f);
    expect(r.structured.reason).toBeUndefined();
    expect(r.structured).toMatchObject({ reply_available: true, page: "Finished while draining." });
  });
  it("creating with a stamped nudge and running true gets no blocker", async () => {
    const f = fixture({ turns: () => [OLD], detail: () => ({ state: "creating", running: true, last_nudge_delivered_at: iso(T0 + 500) }) });
    const r = await wait(f, 5);
    expect(r.structured.reason).toBeUndefined();
    expect(r.structured.continue_wait).toBeDefined();
  });
  it("draining that turns running false after delivery, with no reply, is a blocker", async () => {
    const f = fixture({ turns: () => [OLD], detail: (t) => ({ state: "draining", running: t < T0 + 3_000, last_nudge_delivered_at: iso(T0 + 500) }) });
    const r = await wait(f);
    expect(r.structured).toMatchObject({ reason: "agent_not_running" });
    expect(r.structured.continue_wait).toBeDefined();
  });
  it("a reply that landed just before the session slept is delivered, not called unanswered", async () => {
    const f = fixture({ turns: (t) => [OLD, ...(t >= T0 + 2_000 ? [asst(T0 + 2_000, "Done, going to sleep.")] : [])], detail: (t) => (t >= T0 + 2_000 ? { state: "asleep", running: false, last_nudge_delivered_at: iso(T0 + 500) } : {}) });
    const r = await wait(f);
    expect(r.structured.reason).toBeUndefined();
    expect(r.structured).toMatchObject({ page: "Done, going to sleep." });
  });
  it("running, then gone, is a blocker that offers continue_wait", async () => {
    const f = fixture({ turns: () => [OLD], detail: (t) => (t >= T0 + 4_000 ? { state: "asleep", running: false } : {}) });
    const r = await wait(f);
    expect(r.structured).toMatchObject({ reason: "agent_not_running" });
    expect(r.structured.continue_wait).toBeDefined();
  });
  it("delivered and since stopped is a blocker even if never seen running", async () => {
    const f = fixture({ turns: () => [OLD], detail: () => ({ state: "asleep", running: false, last_nudge_delivered_at: iso(T0 + 500) }) });
    expect((await wait(f, 5)).structured.reason).toBe("agent_not_running");
  });
  for (const state of ["quarantined", "failed", "failed-create", "closed", "archived", "orphaned", "expired", "canceled"]) {
    it(`${state} is reported at once, naming the state`, async () => {
      const f = fixture({ turns: () => [OLD], detail: () => ({ state, running: false }) });
      const r = await wait(f, 5);
      expect(r.structured).toMatchObject({ reason: "agent_not_running", wait_stopped: true });
      expect(r.text).toContain(state);
      expect(r.structured.continue_wait).toBeUndefined();
    });
  }
  it("session_state calls quarantined not running, not stuck", async () => {
    const f = fixture({ turns: () => [OLD], detail: () => ({ state: "quarantined", running: false }) });
    expect((await f.tool("session_state").handler({ session: "s1" })).structured.state).toBe("not running");
  });
});

describe("(a2) retries and interim text", () => {
  it("an error followed by a reply 30 s later while the turn runs gives no blocker", async () => {
    const retry = errorTurn(T0 + 1_000, "provider_error", "503 (attempt 1/2)", "503");
    const f = fixture({
      turns: (t) => [OLD, retry, ...(t >= T0 + 31_000 ? [asst(T0 + 31_000, "Back.")] : [])],
      detail: (t) => (t < T0 + 31_000 ? { activity: "working", turn: { state: "running" } } : {}),
    });
    let r = await f.tool().handler({ handle: f.handle, max_seconds: 20 });
    for (let i = 0; i < 3 && !r.structured.reply_available; i++) { expect(r.structured.reason).toBeUndefined(); r = await f.tool().handler({ handle: f.handle, max_seconds: 20 }); }
    expect(r.structured.reason).toBeUndefined();
    expect(r.structured).toMatchObject({ page: "Back." });
  });
  it("a stop carries the interim text already read", async () => {
    const f = fixture({ turns: () => [OLD, asst(T0 + 500, "Starting on it."), USAGE], detail: () => ({ running: true, state: "active", activity: "working", turn: { state: "running" } }) });
    f.clock.t = T0 + 70_000;
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 1 });
    expect(r.structured).toMatchObject({ reason: "agent_reported_error", page: "Starting on it.", interim: true });
  });
});

describe("(c) delivered, but nothing was ever logged", () => {
  const frozen: Script = {
    turns: () => [OLD],
    detail: () => ({ last_nudge_delivered_at: iso(T0 + 500) }),
    lastEntryAt: () => iso(T0 - 30 * 86_400_000),
  };

  it("is reported at about 60 s, with honest text and a continue_wait", async () => {
    const f = fixture(frozen);
    const early = await f.tool().handler({ handle: f.handle, max_seconds: 20 });
    expect(early.structured).toMatchObject({ reply_available: false });
    expect(early.structured.reason).toBeUndefined();
    f.clock.t = T0 + 61_000;   // 60 s after the delivery at T0+500
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 20 });
    expect(r.structured).toMatchObject({ reason: "no_transcript_after_send", complete: false, completion: "not_proven", reply_available: false });
    expect(r.text).toBe("helper received the message but its log shows no sign of working on it; it may have failed. Check session_state or peek.");
    expect(r.structured.continue_wait).toBeDefined();
    expect(r.structured.keep_following).toBeUndefined();
  });

  it("needs a confirmed delivery", async () => {
    const f = fixture({ ...frozen, detail: () => ({}) });
    f.clock.t = T0 + 120_000;
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 1 });
    expect(r.structured.reason).not.toBe("no_transcript_after_send");
  });

  it("does not apply while the agent is in a turn", async () => {
    const f = fixture({ ...frozen, detail: () => ({ last_nudge_delivered_at: iso(T0 + 500), activity: "working" }) });
    f.clock.t = T0 + 120_000;
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 1 });
    expect(r.structured.reason).not.toBe("no_transcript_after_send");
  });

  it("does not apply once the transcript moved after the send", async () => {
    const f = fixture({ ...frozen, turns: () => [OLD, asst(T0 + 3_000, "working on it")], lastEntryAt: () => iso(T0 + 3_000) });
    f.clock.t = T0 + 120_000;
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 1 });
    expect(r.structured.reason).not.toBe("no_transcript_after_send");
  });
});

describe("(d) a slow normal reply and a stale transcript", () => {
  it("a reply that takes 3 minutes never produces a false blocker", async () => {
    const f = fixture({
      turns: (t) => [OLD, asst(T0 + 500, "Looking into it."), ...(t >= T0 + 180_000 ? [asst(T0 + 180_000, "Finished.")] : [])],
      detail: (t) => (t < T0 + 180_000 ? { activity: "working", last_nudge_delivered_at: iso(T0 + 100) } : { activity: "idle", last_nudge_delivered_at: iso(T0 + 100) }),
      lastEntryAt: (t) => iso(Math.min(t, T0 + 180_000)),
    });
    for (let i = 0; i < 8; i++) {
      const r = await f.tool().handler({ handle: f.handle, max_seconds: 20 });
      expect(["agent_reported_error", "agent_not_running", "no_transcript_after_send"]).not.toContain(r.structured.reason);
      f.clock.t += 20_000;
    }
    f.clock.t = T0 + 181_000;
    const done = await f.tool().handler({ handle: f.handle, max_seconds: 5 });
    expect(done.structured).toMatchObject({ turn_complete: true, page: "Finished." });
  });

  it("a stale transcript from before the send is never a reply", async () => {
    const f = fixture({ turns: () => [OLD] });
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 3 });
    expect(r.structured).toMatchObject({ reply_available: false, page: "" });
    expect(r.structured.reason).toBeUndefined();
  });
});

describe("session_state shows the same observations without changing the state", () => {
  it("reports a post-send error once it has settled", async () => {
    const f = fixture({ turns: () => [OLD, USAGE] });
    f.clock.t = T0 + 20_000;
    const r = await f.tool("session_state").handler({ session: "s1" });
    expect(r.text).toMatch(/reporting an error: usage_limit/);
    expect(r.structured).toMatchObject({ state: "idle", observation: { kind: "agent_reported_error", category: "usage_limit" } });
  });

  it("reports that the message was not logged", async () => {
    const f = fixture({ turns: () => [OLD], detail: () => ({ last_nudge_delivered_at: iso(T0 + 500) }), lastEntryAt: () => iso(T0 - 86_400_000) });
    f.clock.t = T0 + 90_000;
    const r = await f.tool("session_state").handler({ session: "s1" });
    expect(r.text).toMatch(/has not logged your message/);
    expect(r.structured).toMatchObject({ state: "idle", observation: { kind: "no_transcript_after_send" } });
  });

  it("says nothing extra for a healthy session", async () => {
    const f = fixture({ turns: () => [OLD, asst(T0 + 1_000, "hi")], lastEntryAt: () => iso(T0 + 1_000) });
    f.clock.t = T0 + 90_000;
    const r = await f.tool("session_state").handler({ session: "s1" });
    expect(r.structured.observation).toBeUndefined();
  });
});

describe("session_state reports an error only once it has settled (the wait_for_reply window)", () => {
  const retry = errorTurn(T0 + 1_000, "provider_error", "503 no capacity available (attempt 1/2)", "503");
  it("says nothing about an error logged moments ago, which a provider retry may still answer", async () => {
    const f = fixture({ turns: () => [OLD, retry] });
    f.clock.t = T0 + 3_000;
    const r = await f.tool("session_state").handler({ session: "s1" });
    expect(r.text).not.toMatch(/error/);
    expect(r.structured.observation).toBeUndefined();
  });
  it("reports the same error after 15 s, so a persistent error is not hidden", async () => {
    const f = fixture({ turns: () => [OLD, retry] });
    f.clock.t = T0 + 16_000;
    const r = await f.tool("session_state").handler({ session: "s1" });
    expect(r.text).toMatch(/reporting an error: provider_error/);
    expect(r.structured.observation).toMatchObject({ kind: "agent_reported_error", category: "provider_error", code: "503" });
  });
  it("waits 60 s while the agent's turn still shows as running", async () => {
    const f = fixture({ turns: () => [OLD, retry], detail: () => ({ activity: "working", turn: { state: "running" } }) });
    f.clock.t = T0 + 30_000;
    expect((await f.tool("session_state").handler({ session: "s1" })).structured.observation).toBeUndefined();
    f.clock.t = T0 + 62_000;
    expect((await f.tool("session_state").handler({ session: "s1" })).structured.observation).toMatchObject({ kind: "agent_reported_error" });
  });
});

describe("an error with a blank message", () => {
  const blank = (message: string | undefined, text: string) => [{ role: "system", text, timestamp: iso(T0 + 1_000), system_event: { kind: "error", category: "provider_error", code: "", ...(message === undefined ? {} : { message }) } }];
  it("falls back to the turn text when the message is empty or only spaces", () => {
    expect(trailingError(blank("", "quota exhausted"), T0)?.message).toBe("quota exhausted");
    expect(trailingError(blank("   ", "quota exhausted"), T0)?.message).toBe("quota exhausted");
    expect(trailingError(blank(undefined, "quota exhausted"), T0)?.message).toBe("quota exhausted");
  });
  it("says that the provider reported an error when message and turn text are both blank", () => {
    expect(trailingError(blank("", "  "), T0)?.message).toBe("the provider reported an error");
  });
  it("keeps a message that is there", () => {
    expect(trailingError(blank("503 no capacity", "other"), T0)?.message).toBe("503 no capacity");
  });
  it("reaches the spoken report", async () => {
    const f = fixture({ turns: () => [OLD, ...blank("", "Provider said: out of credit")] });
    f.clock.t = T0 + 30_000;
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 1 });
    expect(r.structured.agent_observation).toMatchObject({ message: "Provider said: out of credit" });
    expect(r.text).toMatch(/Provider said: out of credit/);
  });
});

describe("the confirming read after the transcript fetch cap is spent", () => {
  it("a reply that landed just before the session slept is still delivered after three fetches", async () => {
    const f = fixture({
      turns: (t) => [OLD, ...(t >= T0 + 4_400 ? [asst(T0 + 4_400, "Done, going to sleep.")] : [])],
      detail: (t) => (t >= T0 + 4_400 ? { state: "asleep", running: false, last_active: iso(t), last_nudge_delivered_at: iso(T0 + 500) } : { last_active: iso(t) }),   // last_active moves every poll: each poll reads the transcript until the cap
      tickFrom: T0 + 4_400,
    });
    const r = await f.tool().handler({ handle: f.handle, max_seconds: 20 });
    expect(r.structured).toMatchObject({ reply_available: true, page: "Done, going to sleep.", fetches: 4 });
    expect(r.structured.reason).toBeUndefined();
  });
});

describe("a crash seen in one call is known to the next (carried by the send handle)", () => {
  const running = { running: true, state: "active", activity: "working", turn: { state: "running" } };
  it("reports agent_not_running when the process was seen running before and is gone now", async () => {
    const f = fixture({ turns: () => [OLD], detail: (t) => (t < T0 + 20_000 ? running : { running: false, state: "asleep" }) });
    const first = await f.tool().handler({ handle: f.handle, max_seconds: 5 });
    expect(first.structured.reason).toBeUndefined();   // still running: nothing to report yet
    expect(first.structured.continue_wait).toBeDefined();
    f.clock.t = T0 + 30_000;                         // the process died between the calls
    const second = await f.tool().handler({ handle: f.handle, max_seconds: 5 });
    expect(second.structured).toMatchObject({ reason: "agent_not_running", wait_stopped: true, reply_available: false });
    expect(second.structured.continue_wait).toBeDefined();   // an asleep session may still wake
  });
  it("carries it through a marker file, so a restart of the server keeps it", async () => {
    const file = `${(await import("node:os")).tmpdir()}/gcmcp-sawrunning-${process.pid}-${Date.now()}.json`;
    try {
      const clock = { t: T0 };
      const a = new SendMarkers({ file, now: () => clock.t });
      const handle = a.create("client-a", "s1", T0);
      expect(a.resolve("client-a", handle)?.sawRunning).toBe(false);
      a.noteRunning("client-a", handle);
      expect(new SendMarkers({ file, now: () => clock.t }).resolve("client-a", handle)?.sawRunning).toBe(true);
    } finally { (await import("node:fs")).rmSync(file, { force: true }); }
  });
  it("never invents a crash: a process never seen running is not reported down across calls", async () => {
    const f = fixture({ turns: () => [OLD], detail: () => ({ running: false, state: "asleep" }) });
    const first = await f.tool().handler({ handle: f.handle, max_seconds: 3 });
    f.clock.t += 20_000;
    const second = await f.tool().handler({ handle: f.handle, max_seconds: 3 });
    expect(first.structured.reason).toBeUndefined();
    expect(second.structured.reason).toBeUndefined();
    expect(second.structured.continue_wait).toBeDefined();
  });
  it("still delivers a reply that landed before the process went away", async () => {
    const f = fixture({ turns: (t) => [OLD, ...(t >= T0 + 25_000 ? [asst(T0 + 25_000, "Finished, then exited.")] : [])], detail: (t) => (t < T0 + 20_000 ? running : { running: false, state: "asleep" }) });
    await f.tool().handler({ handle: f.handle, max_seconds: 5 });
    f.clock.t = T0 + 30_000;
    const second = await f.tool().handler({ handle: f.handle, max_seconds: 5 });
    expect(second.structured).toMatchObject({ reply_available: true, page: "Finished, then exited." });
  });
});
