// ask_for_recap (GC_MCP_RECAP_AGENT): after a catch_up, one configured agent, or the one the person names, is asked to dig deeper. The names here are neutral on purpose:
// the knob is `overseer`, the spoken override `ops/worker-3`. "The POST" is the body the fake city captured.
import { describe, it, expect, afterEach } from "vitest";
import { buildTools } from "../src/tools.js";
import { encodePage } from "../src/catch-up-shape.js";
import { NOW, transcriptsFor } from "./fixtures/catch-up-city.js";
import { cleanup, harness, OWNER, WRITER, type HarnessOpts } from "./fixtures/catch-up-harness.js";

afterEach(cleanup);
const MIN = 60_000;
const IDLE = { state: "active", running: true, turn: { state: "ended" }, submission_capabilities: { supports_follow_up: true, supports_default: true } };
const WORKING = { ...IDLE, turn: { state: "running" } };
const noFollowUp = (d: Record<string, unknown>) => ({ ...d, submission_capabilities: { supports_default: true } });
const BRIEF_START = "The owner asks for a deeper recap of Gas City from ";

/** The harness with writes on, the knob set to overseer and a state for overseer and ops/worker-3. */
const setup = (overseer: Record<string, unknown> = IDLE, o: HarnessOpts = {}) => harness({
  writes: {}, deps: { recapAgent: "overseer" }, detail: { "s-ov": overseer, "s-w3": IDLE }, ...o,
});
type H = ReturnType<typeof setup>;
const ask = (h: H, args: Record<string, unknown> = {}, who = WRITER) => h.named("ask_for_recap", who)!.handler(args);
const detailReads = (h: H, id = "s-ov") => h.city.calls.filter((c) => c.path === `/session/${id}` || c.path === `/session/${id}/pending`);
const bodyOf = (h: H, i = 0) => h.city.posts[i].body as { message: string; intent: string };
const isoBounds = (m: string) => [...m.matchAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g)].map((x) => x[0]);

describe("1. the knob unset", () => {
  it("lists no ask_for_recap, makes no offer, adds no dig_deeper field, and reads no session state", async () => {
    const h = harness({ writes: {}, detail: { "s-ov": IDLE } });
    expect(buildTools(h.deps(), WRITER).map((t) => t.name)).not.toContain("ask_for_recap");
    const voice = await h.bare({ format: "voice" }, WRITER), text = await h.bare({ format: "text" }, WRITER);
    for (const r of [voice, text]) { expect(r.structured).not.toHaveProperty("dig_deeper"); expect(r.text).not.toMatch(/dig deeper|ask_for_recap/); }
    expect(detailReads(h)).toEqual([]);
  });

  it("changes nothing in the tool list: the same tools with the same descriptions and schemas as with no knob at all", () => {
    const h = harness({ writes: {} });
    const listed = (deps: object) => JSON.stringify(buildTools({ ...h.deps(), ...deps } as never, WRITER).map((t) => [t.name, t.description, Object.keys(t.inputShape)]));
    expect(listed({ recapAgent: undefined })).toBe(listed({}));
    expect(listed({ recapAgent: "overseer" })).not.toBe(listed({}));
  });
});

describe("2. the default target, idle", () => {
  it("sends one follow_up to it with the catch_up's ISO bounds, returns a handle, and a later latest_reply gives its answer", async () => {
    const transcripts = transcriptsFor();
    const h = setup(IDLE, { transcripts });
    await h.call({ format: "voice" }, WRITER);
    const pending = h.state().pending!;
    h.clock.t += 2 * MIN;
    const r = await ask(h);
    expect(h.city.posts).toHaveLength(1);
    expect(h.city.posts[0].path).toBe("/session/s-ov/submit");
    expect(bodyOf(h).intent).toBe("follow_up");
    expect(bodyOf(h).message.startsWith(BRIEF_START)).toBe(true);
    expect(isoBounds(bodyOf(h).message)).toEqual([new Date(pending.from.at).toISOString(), new Date(pending.through.at).toISOString()]);
    expect(r.structured).toMatchObject({ sent: true, intent: "follow_up", name: "overseer" });
    expect(typeof r.structured.handle).toBe("string");
    expect(r.text.startsWith("I've asked overseer; ask me for its answer in a minute or two.")).toBe(true);

    const ANSWER = "Two jobs timed out overnight and one decision is waiting on you.";
    transcripts["s-ov"].push({ role: "assistant", text: ANSWER, timestamp: new Date(h.clock.t + 30_000).toISOString() });
    h.clock.t += MIN;
    const later = await h.named("latest_reply", WRITER)!.handler({});
    expect(later.text).toContain(ANSWER);
    expect(JSON.stringify(later.structured)).toContain(r.structured.handle as string);
  });

  it("is the same gate as send_to_session: audited, provenance-free of any role name, and the brief asks for dated sources in the fixed order", async () => {
    const h = setup();
    await h.call({}, WRITER);
    await ask(h);
    expect(h.audit.at(-1)).toMatchObject({ kind: "write", result: "sent", ok: true, intent: "follow_up", target: "s-ov" });
    const m = bodyOf(h).message;
    expect(m).toContain("Use only dated sources");
    expect(m.indexOf("what needs the owner")).toBeLessThan(m.indexOf("what broke, with each failure's reason"));
    expect(m.indexOf("what broke")).toBeLessThan(m.indexOf("what landed"));
    expect(m.indexOf("what landed")).toBeLessThan(m.indexOf("who moved what"));
    expect(m).toContain("At most 150 words");
    expect(m).not.toMatch(/mayor/i);
  });

  it("2a. an idle target without supports_follow_up is sent intent default, because core rejects follow_up there", async () => {
    const h = setup(noFollowUp(IDLE));
    await ask(h);
    expect(h.city.posts).toHaveLength(1);
    expect(bodyOf(h).intent).toBe("default");
    expect(h.audit.at(-1)).toMatchObject({ result: "sent", intent: "default" });
  });
});

describe("3. a spoken override", () => {
  it("sends to the session the gate resolves for that name, never to the default target", async () => {
    const h = setup();
    const r = await ask(h, { agent: "ops/worker-3" });
    expect(h.city.posts.map((p) => p.path)).toEqual(["/session/s-w3/submit"]);
    expect(r.text.startsWith("I've asked ops slash worker-3; ask me for its answer in a minute or two.")).toBe(true);
    expect(r.structured.cli_equivalent).toBe("gc session submit ops/worker-3 <message> --intent follow_up");
    expect(detailReads(h)).toEqual([]);   // overseer's state was never read
  });

  it("an ambiguous name gets the gate's disambiguation and nothing is sent", async () => {
    const h = setup();
    const r = await ask(h, { agent: "rig" });
    expect(h.city.posts).toEqual([]);
    expect(r.structured).toMatchObject({ sent: false, reason: "ambiguous_session" });
    expect(r.text).toMatch(/which one\?/);
  });

  it("an override that is on the do-not-write list is refused by the gate before any state is read", async () => {
    const h = setup(IDLE, { writes: { deny: ["ops/worker-3"] } });
    const r = await ask(h, { agent: "ops/worker-3" });
    expect(r.structured).toMatchObject({ sent: false, reason: "denied_session" });
    expect(h.city.posts).toEqual([]);
    expect(detailReads(h, "s-w3")).toEqual([]);
  });
});

describe("4. a working or unknown target that supports follow_up", () => {
  for (const [label, detail] of [["working", WORKING], ["unknown", { ...IDLE, turn: undefined }]] as const) {
    it(`${label}: without queue nothing is sent and it says so, audited, and the rate bucket is untouched`, async () => {
      const h = setup(detail, { writes: { perMinute: 1, globalPerMinute: 1 } });
      const r = await ask(h);
      expect(h.city.posts).toEqual([]);
      expect(r.structured).toMatchObject({ sent: false, reason: "busy", busy: true, state: label });
      expect(r.text).toBe("overseer is busy right now. I can queue it for after its current step, or ask someone else.");
      expect(h.audit.at(-1)).toMatchObject({ kind: "write", result: "busy", ok: false, target: "s-ov", intent: "follow_up" });
      // the single token of the bucket is still there: a queued request now goes
      const q = await ask(h, { queue: true });
      expect(q.structured).toMatchObject({ sent: true, intent: "follow_up" });
      expect(h.city.posts).toHaveLength(1);
      expect(bodyOf(h).intent).toBe("follow_up");
    });
  }

  it("with queue: true exactly one follow_up is sent, and interrupt_now is never in any request", async () => {
    const h = setup(WORKING);
    await ask(h, { queue: true });
    await ask(h, { queue: false });
    expect(h.city.posts).toHaveLength(1);
    expect(JSON.stringify(h.city.posts)).not.toContain("interrupt_now");
    expect(bodyOf(h).intent).toBe("follow_up");
  });
});

describe("5. working, without supports_follow_up", () => {
  it("offers no queue; with queue: true nothing is sent and it says it can't take a queued request", async () => {
    const h = setup(noFollowUp(WORKING));
    const plain = await ask(h);
    expect(plain.structured).toMatchObject({ sent: false, reason: "busy", can_queue: false });
    expect(plain.text).not.toMatch(/queue/i);
    const queued = await ask(h, { queue: true });
    expect(queued.structured).toMatchObject({ sent: false, busy: true });
    expect(queued.text).toBe("overseer can't take a queued request; ask someone else.");
    expect(h.city.posts).toEqual([]);
  });
});

describe("6 and 7. a target that is waiting, stuck, in error or not running", () => {
  const cases: [string, Record<string, unknown>, Record<string, unknown> | undefined, string, string][] = [
    ["waiting for input", IDLE, { request_id: "r1", prompt: "Allow the change?" }, "waiting_for_input", "overseer is waiting on you."],
    ["stuck", { ...IDLE, state: "stranded" }, undefined, "stuck", "overseer is stuck."],
    ["reporting an error", { ...IDLE, program_status: { state: "error" } }, undefined, "reporting_error", "overseer is reporting an error."],
    ["not running", { ...IDLE, running: false }, undefined, "not_running", "overseer isn't running."],
  ];
  for (const [state, detail, pending, reason, say] of cases) {
    it(`${state}: with or without queue nothing is sent, and the words are its own`, async () => {
      const h = setup(detail, { sessionPending: pending ? { "s-ov": pending } : undefined });
      for (const args of [{}, { queue: true }]) {
        const r = await ask(h, args);
        expect(r.structured).toMatchObject({ sent: false, reason, state });
        expect(r.text).toBe(say);
      }
      expect(h.city.posts).toEqual([]);
    });
  }
});

describe("8 to 10. the gates answer first", () => {
  it("8. locked and busy: the locked answer comes back, the state is never read, nothing is sent", async () => {
    const h = setup(WORKING, { writes: { confirm: async () => ({ allow: false, code: "locked", say: "Writes are locked. Say your code first." }) } });
    const r = await ask(h);
    expect(r.structured).toMatchObject({ sent: false, reason: "locked" });
    expect(r.text).toBe("Writes are locked. Say your code first.");
    expect(detailReads(h)).toEqual([]);
    expect(h.city.posts).toEqual([]);
  });

  it("9. denied and busy: the gate's deny answer comes back, the state is never read, nothing is sent", async () => {
    const h = setup(WORKING, { writes: { deny: ["overseer"] } });
    const r = await ask(h);
    expect(r.structured).toMatchObject({ sent: false, reason: "denied_session" });
    expect(detailReads(h)).toEqual([]);
    expect(h.city.posts).toEqual([]);
  });

  it("10. writable but read-denied: it says it can't read the state and nothing about whether the agent is busy", async () => {
    const h = setup(WORKING, { deps: { recapAgent: "overseer", readDeny: ["overseer"] } });
    const r = await ask(h);
    expect(r.structured).toMatchObject({ sent: false, reason: "read_denied" });
    expect(r.text).toBe("I can't read overseer's state, so nothing was sent.");
    expect(r.text).not.toMatch(/busy|idle|working/);
    expect(r.structured).not.toHaveProperty("state");
    expect(detailReads(h)).toEqual([]);
    expect(h.city.posts).toEqual([]);
  });

  it("an unreadable state sends nothing and says so", async () => {
    const h = setup(IDLE, { failDetail: ["s-ov"] });
    const r = await ask(h);
    expect(r.structured).toMatchObject({ sent: false, reason: "state_unreadable" });
    expect(h.city.posts).toEqual([]);
  });

  it("a token without gc:write has no tool at all", async () => {
    const h = setup();
    expect(h.named("ask_for_recap", OWNER)).toBeUndefined();
    expect(h.named("ask_for_recap", WRITER)).toBeDefined();
  });
});

describe("11. which window the brief covers", () => {
  it("is the pending's, and still the recap just heard once an intervening call has committed it", async () => {
    const h = setup();
    await h.call({}, WRITER);
    const heard = h.state().pending!;
    h.touch("city_status");   // a later tool result reached the person: the pending commits
    expect(h.state().pending).toBeNull();
    expect(h.state().last_recap).toMatchObject({ from: heard.from, through: heard.through });
    h.clock.t += 5 * MIN;
    await ask(h);
    expect(isoBounds(bodyOf(h).message)).toEqual([new Date(heard.from.at).toISOString(), new Date(heard.through.at).toISOString()]);
  });

  it("is the last 12 hours when no recap was ever given", async () => {
    const h = setup(IDLE, { bookmark: "none" });
    await ask(h);
    expect(isoBounds(bodyOf(h).message)).toEqual([new Date(NOW.getTime() - 12 * 3_600_000).toISOString(), NOW.toISOString()]);
  });

  it("is a valid page token's bounds when one is given, ahead of the pending", async () => {
    const h = setup();
    await h.call({}, WRITER);
    const from = { seq: 0, at: NOW.getTime() - 3 * 3_600_000 }, through = { seq: h.city.head(), at: NOW.getTime() - 3_600_000 };
    await ask(h, { window: encodePage({ v: 1, from, through, offset: 0 }) });
    expect(isoBounds(bodyOf(h).message)).toEqual([new Date(from.at).toISOString(), new Date(through.at).toISOString()]);
  });

  it("a bad token, one past the head of the log or one longer than a week is a typed error and nothing is sent", async () => {
    const h = setup();
    const past = encodePage({ v: 1, from: { seq: 0, at: 1 }, through: { seq: h.city.head() + 50, at: 2 }, offset: 0 });
    const long = encodePage({ v: 1, from: { seq: 0, at: 1 }, through: { seq: 5, at: 8 * 86_400_000 }, offset: 0 });
    for (const window of ["not-a-token", past, long]) {
      const r = await ask(h, { window });
      expect(r.structured).toMatchObject({ error: true, kind: "invalid_window", sent: false });
    }
    expect(h.city.posts).toEqual([]);
  });
});

describe("12. the offer at the end of catch_up", () => {
  it("an idle default target is offered by name, last, within 400 characters, and the structured result says who and in what state", async () => {
    const h = setup();
    const r = await h.bare({ format: "voice" }, WRITER);
    expect(r.text.endsWith("Want overseer to dig deeper?")).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(400);
    expect(r.structured.dig_deeper).toEqual({ agent: "overseer", state: "idle", queue: false });
    const text = await h.bare({ format: "text" }, WRITER);
    expect(text.text.endsWith("Want overseer to dig deeper? Use ask_for_recap.")).toBe(true);
  });

  it("a busy target that supports follow_up gets the busy-and-queue line instead", async () => {
    const h = setup(WORKING);
    const r = await h.bare({ format: "voice" }, WRITER);
    expect(r.text.endsWith("overseer is busy; queue it?")).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(400);
    expect(r.structured.dig_deeper).toEqual({ agent: "overseer", state: "working", queue: true });
  });

  for (const [label, detail] of [["working without follow-up support", noFollowUp(WORKING)], ["stuck", { ...IDLE, state: "stranded" }], ["not running", { ...IDLE, running: false }]] as const) {
    it(`a target that is ${label} is not offered`, async () => {
      const r = await setup(detail).bare({ format: "voice" }, WRITER);
      expect(r.structured).not.toHaveProperty("dig_deeper");
      expect(r.text).not.toMatch(/dig deeper|deeper look/);
    });
  }

  it("a state read that fails leaves the offer out and the pending still set", async () => {
    const h = setup(IDLE, { failDetail: ["s-ov"] });
    const r = await h.bare({ format: "voice" }, WRITER);
    expect(r.text).not.toMatch(/dig deeper/);
    expect(r.structured.bookmark).toMatchObject({ pending_set: true });
    expect(h.state().pending).not.toBeNull();
  });

  it("a read-denied default target gets no offer and its state is never read", async () => {
    const h = setup(IDLE, { deps: { recapAgent: "overseer", readDeny: ["overseer"] } });
    const r = await h.bare({ format: "voice" }, WRITER);
    expect(r.structured).not.toHaveProperty("dig_deeper");
    expect(detailReads(h)).toEqual([]);
  });

  it("a write-denied default target and a missing one get no offer", async () => {
    const denied = await setup(IDLE, { writes: { deny: ["overseer"] } }).bare({ format: "voice" }, WRITER);
    const missing = await setup(IDLE, { deps: { recapAgent: "no-such-agent" } }).bare({ format: "voice" }, WRITER);
    for (const r of [denied, missing]) expect(r.structured).not.toHaveProperty("dig_deeper");
  });

  it("a token that cannot write is not offered something it cannot do", async () => {
    const r = await setup().bare({ format: "voice" }, OWNER);
    expect(r.structured).not.toHaveProperty("dig_deeper");
    expect(r.text).not.toMatch(/dig deeper/);
  });

  it("the offer's state read runs alongside the window's reads, not after them", async () => {
    const h = setup();
    await h.bare({ format: "voice" }, WRITER);
    const at = (p: string) => h.city.calls.findIndex((c) => c.path === p);
    expect(at("/session/s-ov")).toBeGreaterThanOrEqual(0);
    expect(at("/session/s-ov")).toBeLessThan(h.city.calls.findIndex((c) => c.path.endsWith("/transcript")));
  });
});

describe("13. configuration", () => {
  it("with writes off the tool is not listed and no offer is made", async () => {
    const h = harness({ deps: { recapAgent: "overseer" }, detail: { "s-ov": IDLE } });
    expect(buildTools(h.deps(), WRITER).map((t) => t.name)).not.toContain("ask_for_recap");
    expect((await h.bare({ format: "voice" }, WRITER)).structured).not.toHaveProperty("dig_deeper");
  });

  it("with catch-up off the tool is not listed", () => {
    const h = setup(IDLE, { deps: { recapAgent: "overseer", catchUpOn: false } });
    expect(buildTools(h.deps(), WRITER).map((t) => t.name)).not.toContain("ask_for_recap");
  });

  it("with the kill switch thrown the tool is not listed, and a stale call sends nothing", async () => {
    const h = setup();
    const tool = h.named("ask_for_recap", WRITER)!;
    (await import("node:fs")).writeFileSync(`${h.dir}/WRITES_DISABLED`, "");
    expect(buildTools(h.deps(), WRITER).map((t) => t.name)).not.toContain("ask_for_recap");
    expect((await tool.handler({})).structured).toMatchObject({ sent: false, reason: "writes_disabled" });
    expect(h.city.posts).toEqual([]);
  });
});
