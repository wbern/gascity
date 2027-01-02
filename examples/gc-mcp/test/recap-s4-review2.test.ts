// Recap S4, second review (M1 to M6): regex cost, more.last through the real read_session, clocks that run ahead, several messages after a send, and the guards the mutations found missing.
import { afterEach, describe, expect, it } from "vitest";
import { toldSizes, withEarlierUnheard } from "../src/earlier-unheard.js";
import { a, cleanWorld, H, iso, MIN, OWNER, SESSION, T0, u, world, type T, type WorldOpts } from "./fixtures/recap-s4-world.js";
import { replyId } from "../src/voice.js";
import { clean } from "../src/text.js";

afterEach(cleanWorld);
const field = (r: { structured: unknown }) => (r.structured as Record<string, any>).earlier_unheard;
const texts = (r: { structured: unknown }) => (field(r)?.words ?? []).map((x: { text: string }) => x.text);
const base = (o: WorldOpts = {}): WorldOpts => ({ on: true, markAgo: 20 * H, ...o });
const TOOLS = ["latest_reply", "read_more", "wait_for_reply"] as const;
type Tool = (typeof TOOLS)[number];
async function call(w: ReturnType<typeof world>, tool: Tool, sent?: number, extra: Record<string, unknown> = {}) {
  if (tool === "wait_for_reply") return w.tool(tool).handler({ handle: w.send(sent ?? 10 * MIN), max_seconds: 1, ...extra });
  if (sent !== undefined) w.send(sent);
  return w.tool(tool).handler({ session: "devops", ...(tool === "read_more" ? { offset: 0 } : {}), ...extra });
}
const own = (): T[] => [u("status?", T0 - 10 * MIN), a("All green now.", T0 - 5 * MIN)];

describe.each(TOOLS)("M1 %s: no input makes the recap expensive", (tool) => {
  it("one turn of 5,000 [Bash] lines and then text: well under 100 ms", async () => {
    const trace = "[Bash]\n".repeat(5000) + "and then it wrote this.";
    const w = world(base({ turns: [a("Old.", T0 - 30 * H), a(trace, T0 - 5 * H), ...own()] }));
    const t = Date.now();
    const r = await call(w, tool);
    expect(Date.now() - t).toBeLessThan(1000);   // the whole call, file writes included; the regex alone is checked below
    expect(texts(r)).toHaveLength(1);
  });
  it("26 marker lines and then text (the exponential case) does not stall the call", async () => {
    const w = world(base({ turns: [a("Old.", T0 - 30 * H), a("[Bash]\n".repeat(26) + "text", T0 - 5 * H), ...own()] }));
    const t = Date.now();
    await call(w, tool);
    expect(Date.now() - t).toBeLessThan(1000);
  });
});
describe("M1: the marker expression itself", () => {
  it("is linear on lists of markers ending in text, with spaces, and on long paths", async () => {
    const { MARKERS_ONLY } = await import("../src/earlier-unheard.js");
    const time = (s: string) => { const t = process.hrtime.bigint(); MARKERS_ONLY.test(s); return Number(process.hrtime.bigint() - t) / 1e6; };
    expect(time("[Bash]\n".repeat(5000) + "text")).toBeLessThan(100);
    expect(time("[x] ".repeat(20000) + "y")).toBeLessThan(100);
    expect(time("[x]" + " ".repeat(100000) + "y")).toBeLessThan(100);
    expect(MARKERS_ONLY.test("[Read] [Grep]\n[mcp__a__b]")).toBe(true);
    expect(MARKERS_ONLY.test("[Read] then words")).toBe(false);
  });
  it("the path shortener the words go through is linear as well", async () => {
    const { wordsOf } = await import("../src/catch-up-s3-agents.js");
    const t = Date.now();
    wordsOf("/" + "a".repeat(200000));
    wordsOf("/a".repeat(100000) + " ");
    expect(Date.now() - t).toBeLessThan(500);
  });
});

describe.each(TOOLS)("M2 %s: more.last counts what read_session counts", (tool) => {
  it("tool-only turns between the unheard ones count: following `more` through the real read_session returns the left-out turn", async () => {
    const big = (n: number, ago: number): T => a(`Step ${n}: ` + "x".repeat(1200), T0 - ago);
    const turns: T[] = [a("Old.", T0 - 30 * H), big(1, 5 * H), a("[Read]", T0 - 4.9 * H), a("[Grep]", T0 - 4.8 * H), a("[Bash]", T0 - 4.7 * H), big(2, 4 * H), big(3, 3 * H), ...own()];
    const w = world(base({ turns }));
    const r = await call(w, tool, 10 * MIN);
    expect(texts(r).map((t: string) => t.slice(0, 7))).toEqual(["Step 3:", "Step 2:"]);
    const more = field(r).more;
    expect(more.tool).toBe("read_session");
    const read = await w.tool("read_session").handler(more.arguments);
    expect(JSON.stringify(read.structured)).toContain("Step 1:");
  });
  it("where 50 is not enough, last is 50", async () => {
    const turns: T[] = [a("Old.", T0 - 30 * H)];
    for (let i = 0; i < 80; i++) turns.push(a(`Step ${i}: ` + "z".repeat(900), T0 - 20 * H + i * MIN));
    turns.push(...own());
    expect(field(await call(world(base({ turns })), tool, 10 * MIN)).more.arguments.last).toBe(50);
  });
});
describe("M2: a wait whose segment grew after its first read", () => {
  it("counts from the newest read it has; where that read does not reach back, last is 50", async () => {
    const turns: T[] = [a("Old.", T0 - 30 * H), a("Unheard work. " + "x".repeat(2000), T0 - 6 * H), a("More unheard work. " + "x".repeat(2000), T0 - 5 * H), u("status?", T0 - 10 * MIN), a("Let me check.", T0 - 9 * MIN), a("All green now.", T0 - 5 * MIN)];
    const w = world(base({ turns, turnState: "running", endTurnAfterSleeps: 1, onSleep: () => { for (let i = 0; i < 4; i++) w.turns.push(a(`More progress ${i}`, T0 - 4 * MIN + i * 1000)); } }));
    const r = await w.tool("wait_for_reply").handler({ handle: w.send(10 * MIN), max_seconds: 10 });
    expect(w.structured(r).polls).toBeGreaterThan(1);
    expect(field(r).more.arguments.last).toBe(50);
  });
});

describe.each(TOOLS)("M3 %s: a clock that runs ahead", (tool) => {
  it("a reply dated in the future, told, does not hide later work", async () => {
    const w = world(base({ turns: [a("Old.", T0 - 30 * H), a("Night work.", T0 - 5 * H), u("go", T0 - 10 * MIN), a("Fast-clock answer. " + "word ".repeat(400), T0 + H)] }));
    const first = await call(w, "latest_reply", 10 * MIN);
    expect(texts(first)).toEqual(["Night work."]);
    w.clock.t += 3 * MIN;
    w.turns.push(u("again", T0 + 20 * MIN), a("Later work.", T0 + 30 * MIN), u("and now?", T0 + 40 * MIN), a("Second answer.", T0 + 2 * H));
    const second = await call(w, "latest_reply", 3 * MIN);
    expect(texts(second)).toContain("Later work.");
  });
});

describe.each(TOOLS)("M4 %s: two messages after the send", (tool) => {
  it("two messages of the person's within 30 s of the send: turns_at_least", async () => {
    const turns = [a("Old.", T0 - 30 * H), a("Unheard work.", T0 - 5 * H), u("status?", T0 - 10 * MIN), u("and the tests?", T0 - 10 * MIN + 20_000), a("All green now.", T0 - 5 * MIN)];
    const r = await call(world(base({ turns })), tool, 10 * MIN);
    expect(texts(r)).toEqual(["Unheard work."]);
    expect(field(r).turns_at_least).toBe(true);
  });
  it("one message within 30 s of the send: no floor", async () => {
    const turns = [a("Old.", T0 - 30 * H), a("Unheard work.", T0 - 5 * H), u("status?", T0 - 10 * MIN + 2000), a("All green now.", T0 - 5 * MIN)];
    expect(field(await call(world(base({ turns })), tool, 10 * MIN)).turns_at_least).toBeUndefined();
  });
});

describe("M6: guards", () => {
  it("told memory is per agent: a reply told for one agent does not hide another agent's work", async () => {
    const sessions = [{ id: SESSION, alias: "devops", template: "devops", state: "active", running: true }, { id: "gc2-wisp-ops", alias: "ops", template: "ops", state: "active", running: true }] as never;
    const w = world(base({ sessions, turns: [a("Old.", T0 - 30 * H), a("Night work.", T0 - 5 * H), ...own()] }));
    const one = await w.tool("latest_reply").handler({ session: "devops" });
    const two = await w.tool("latest_reply").handler({ session: "ops" });
    expect(texts(one)).toEqual(["Night work."]);
    expect(texts(two)).toEqual(["Night work."]);   // its own work, though devops's was told
  });
  it("the memory is bounded: 100 agents per scope, 32 scopes", async () => {
    const sessions = Array.from({ length: 101 }, (_, i) => ({ id: `gc2-wisp-${i}`, alias: `agent-${i}`, template: `agent-${i}`, state: "active", running: true })) as never;
    const w = world(base({ sessions, turns: [a("Old.", T0 - 30 * H), a("Night work.", T0 - 5 * H), ...own()] }));
    const read = w.tool("latest_reply");   // one tool for all 101 reads: building tools is the cost
    for (let i = 0; i < 101; i++) await read.handler({ session: `agent-${i}` });
    expect(toldSizes(w.marks!).sessions).toBe(100);   // 101 agents were told; the oldest was forgotten
    for (let i = 0; i < 33; i++) await w.tool("latest_reply", `other-client-${i}`).handler({ session: "agent-0" });
    expect(toldSizes(w.marks!).scopes).toBe(32);   // 34 scopes were told; the oldest were forgotten
  });
  it("a reply's second page never carries the field", async () => {
    const long = a("word ".repeat(1500), T0 - 5 * MIN);
    const w = world(base({ turns: [a("Old.", T0 - 30 * H), a("Unheard.", T0 - 4 * H), u("status?", T0 - 10 * MIN), long] }));
    const first = await w.tool("latest_reply").handler({ session: "devops" });
    const next = await w.tool("read_more").handler({ session: "devops", offset: (first.structured as any).next_offset, reply_id: (first.structured as any).reply_id });
    expect(field(next)).toBeUndefined();
    const again = await w.tool("read_more").handler({ session: "devops", offset: (first.structured as any).next_offset });
    expect(field(again)).toBeUndefined();
  });
  it("read_more at an offset into an EARLIER reply (chosen by reply_id): only its first page carries the field", async () => {
    const olderText = "Older answer. " + "word ".repeat(200), olderAt = T0 - 3 * H;
    const w = world(base({ turns: [a("Old.", T0 - 30 * H), a("Unheard work.", T0 - 5 * H), u("status?", T0 - 3.1 * H), a(olderText, olderAt), u("again", T0 - 10 * MIN), a("Newest answer.", T0 - 5 * MIN)] }));
    const id = replyId(iso(olderAt), clean(olderText));
    const second = await w.tool("read_more").handler({ session: "devops", reply_id: id, offset: 100 });
    expect((second.structured as any).offset).toBe(100);
    expect(field(second)).toBeUndefined();
    const w2 = world(base({ turns: [a("Old.", T0 - 30 * H), a("Unheard work.", T0 - 5 * H), u("status?", T0 - 3.1 * H), a(olderText, olderAt), u("again", T0 - 10 * MIN), a("Newest answer.", T0 - 5 * MIN)] }));
    const first = await w2.tool("read_more").handler({ session: "devops", reply_id: id, offset: 0 });
    expect(texts(first)).toEqual(["Unheard work."]);
  });
  it("a turn with nothing left to say after cleaning is not counted (the transcript filter already drops most; this is the last guard)", async () => {
    const w = world(base({ turns: [a("Old.", T0 - 30 * H)] }));
    const at = iso(T0 - 5 * MIN);
    const res = { text: "x", structured: { found: true, id: SESSION, reply_id: "abcabcabcabc", at, offset: 0, page: "x" } };
    const all = [{ role: "assistant", text: "Old.", timestamp: iso(T0 - 30 * H) }, { role: "assistant", text: "\u00a0\ufeff ", timestamp: iso(T0 - 6 * H) }, { role: "assistant", text: "Real words.", timestamp: iso(T0 - 5 * H) }, { role: "user", text: "status?", timestamp: iso(T0 - 10 * MIN) }];
    const out = withEarlierUnheard(w.deps(), w.who() as never, res as never, () => ({ all } as never));
    expect((out.structured as any).earlier_unheard.turns).toBe(1);
  });
  it("an answered notice of ANOTHER agent with the same reply id does not flag the word", async () => {
    const text = "Migration paused on a lock.", at = T0 - 4 * H;
    const item = { id: "answered:h0", kind: "answered", agent: "other", session: "gc2-wisp-other", handle: "h0", since: at, ref: replyId(iso(at), clean(text)) };
    const store = { enabled: true, unseen: () => [item], markSeen: () => true, retireSession: () => undefined, peekRetired: () => [], clearRetired: () => undefined };
    const w = world(base({ turns: [a("Old.", T0 - 30 * H), a(text, at), ...own()], deps: { noticeStore: store as never } }));
    const r = await call(w, "latest_reply", 10 * MIN);
    expect(field(r).words.map((x: any) => x.earlier_answer)).toEqual([undefined]);
  });
});
