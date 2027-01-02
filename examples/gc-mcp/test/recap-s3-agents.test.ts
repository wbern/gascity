// Recap S3 "agents, in their own words": candidates (G7), words and budgets, more, replied_to_you (P3), quiet (G6).
import { describe, expect, it } from "vitest";
import { agentCandidates, buildAgentsS3, AGENT_WORDS_MAX, AGENTS_WORDS_TOTAL, type AgentReads } from "../src/catch-up-s3-agents.js";
import { replyId } from "../src/voice.js";
import type { Deps } from "../src/tools.js";

const T = Date.parse("2026-12-27T12:00:00Z"), MIN = 60_000, FROM = T - 240 * MIN;
const d = (o: Partial<Deps> = {}) => ({ ...o }) as Deps;
const sess = (id: string, minAgo: number, extra: Record<string, unknown> = {}) => ({ id, alias: `rig/${id}`, state: "active", last_active: new Date(T - minAgo * MIN).toISOString(), ...extra });
const turn = (minAgo: number, text: string) => ({ role: "assistant", text, timestamp: new Date(T - minAgo * MIN).toISOString() });
const read = (s: ReturnType<typeof sess>, turns: ReturnType<typeof turn>[], from = FROM): AgentReads => ({ session: s, turns, window: { from, source: "city" } });
const run = (reads: AgentReads[], o: Partial<Parameters<typeof buildAgentsS3>[5]> = {}, over: ReturnType<typeof sess>[] = []) => buildAgentsS3(d(), undefined, reads, over, { through: T, cityFrom: FROM, answered: [], heardAt: () => undefined, sessionsComplete: true, ...o });

describe("candidates (G7)", () => {
  it("an asleep session active in the window is a candidate; a closed one is not", () => {
    const c = agentCandidates(d(), undefined, [sess("a", 30, { state: "asleep" }), sess("b", 30, { state: "closed" }), sess("c", 500)], FROM, () => undefined);
    expect(c.read.map((s) => s.id)).toEqual(["a"]);
  });
  it("newest first, 8 read, the rest over_limit; a read-denied agent is in neither", () => {
    const list = Array.from({ length: 11 }, (_, i) => sess(`s${i}`, 10 + i));
    const c = agentCandidates(d({ readDeny: ["rig/s3"] }), undefined, list, FROM, () => undefined);
    expect(c.read).toHaveLength(8); expect(c.overLimit).toHaveLength(2);
    expect([...c.read, ...c.overLimit].map((s) => s.id)).not.toContain("s3");
    const r = run([], {}, c.overLimit);
    expect(r.unchecked.map((u) => u.reason)).toEqual(["over_limit", "over_limit"]);
  });
  it("the window is the heard mark when it is later than the city window, else the city window", () => {
    const c = agentCandidates(d(), undefined, [sess("a", 30), sess("b", 30)], FROM, (id) => (id === "a" ? T - 20 * MIN : undefined));
    expect(c.windowOf.get("a")).toEqual({ from: T - 20 * MIN, source: "heard" }); expect(c.windowOf.get("b")).toEqual({ from: FROM, source: "city" });
    expect(agentCandidates(d(), undefined, [sess("a", 30)], FROM, () => T - 5 * MIN).read).toHaveLength(0);   // nothing since it was heard
  });
});

describe("words", () => {
  it("newest first, whole turns, cleaned and path-shortened", () => {
    const a = run([read(sess("a", 5), [turn(50, "old one"), turn(5, "Fixed /home/x/proj/file.ts and https://x.test/y")])]).agents[0];
    expect(a.words.map((w) => w.text)).toEqual(["Fixed file.ts and [link]", "old one"]);
    expect(a.turns).toBe(2); expect(a.untrusted).toBe(true);
  });
  it("3,000 characters per agent: older turns that do not fit are left out and `more` says so", () => {
    const a = run([read(sess("a", 5), [turn(50, "aa ".repeat(500)), turn(30, "bb ".repeat(500)), turn(5, "cc ".repeat(333))])]).agents[0];
    expect(a.words.map((w) => w.text.length)).toEqual([998, 1499]);
    expect(a.more).toEqual({ tool: "read_session", arguments: { session: "a", last: 3 } });
  });
  it("one turn over 3,000 is cut, marked cut, and has more", () => {
    const a = run([read(sess("a", 5), [turn(5, "w ".repeat(3000))])]).agents[0];
    expect(a.words[0].text.length).toBeLessThanOrEqual(AGENT_WORDS_MAX); expect(a.words[0].cut).toBe(true); expect(a.more).toBeDefined();
  });
  it("16,384 bytes across all agents, counted in UTF-8, later agents get more and no words", () => {
    const reads = Array.from({ length: 8 }, (_, i) => read(sess(`s${i}`, 5 + i), [turn(5 + i, "é ".repeat(1450))]));
    const r = run(reads);
    const bytes = r.agents.reduce((n, a) => n + a.words.reduce((m, w) => m + Buffer.byteLength(w.text), 0), 0);
    expect(bytes).toBeLessThanOrEqual(AGENTS_WORDS_TOTAL);
    expect(r.agents.filter((a) => a.words.length === 0).every((a) => a.more && a.turns === 1)).toBe(true);
    expect(r.agents.some((a) => a.words.length === 0)).toBe(true);
  });
  it("turns_at_least when the transcript segment began after the window", () => {
    expect(run([read(sess("a", 5), [turn(60, "x"), turn(5, "y")])]).agents[0].turns_at_least).toBe(true);
    expect(run([read(sess("a", 5), [turn(500, "before"), turn(5, "y")])]).agents[0].turns_at_least).toBe(false);
  });
});

describe("quiet and unchecked (G6)", () => {
  it("quiet only for a heard agent with no turns since, and only when the sessions leg was complete", () => {
    const reads = [read(sess("a", 5), [turn(500, "old")])];
    expect(run(reads, { heardAt: () => T - 100 * MIN }).quiet.map((q) => q.agent)).toEqual(["rig a"]);
    expect(run(reads, { heardAt: () => T - 100 * MIN, sessionsComplete: false }).quiet).toEqual([]);
    expect(run(reads).quiet).toEqual([]);
  });
  it("a transcript that failed or timed out is unchecked with its reason, never quiet", () => {
    const r = run([{ session: sess("a", 5), turns: { unchecked: "timed_out" }, window: { from: FROM, source: "city" } }], { heardAt: () => T - 100 * MIN });
    expect(r.unchecked).toEqual([{ agent: "rig a", reason: "timed_out" }]); expect(r.quiet).toEqual([]);
  });
});

describe("replied_to_you (P3)", () => {
  const reply = turn(5, "Here is the full answer to your question about the rollout plan.");
  const notice = (over: Record<string, unknown> = {}) => ({ id: "answered:h1", kind: "answered", agent: "rig/a", session: "a", handle: "h1", since: Date.parse(reply.timestamp), ref: replyId(reply.timestamp, reply.text), summary: "Here is the full answer to your question", ...over }) as never;
  it("matches on the reply id", () => {
    const a = run([read(sess("a", 5), [reply])], { answered: [notice()] }).agents[0];
    expect(a.replied_to_you).toBeDefined(); expect(a.repliedNotice).toEqual({ id: "answered:h1", turnAt: reply.timestamp, whole: true });
  });
  it("without an id match, time AND text start decide; a different turn never matches", () => {
    expect(run([read(sess("a", 5), [reply])], { answered: [notice({ ref: "zzzzzzzzzzzz" })] }).agents[0].replied_to_you).toBeDefined();
    expect(run([read(sess("a", 5), [reply])], { answered: [notice({ ref: "zzzzzzzzzzzz", summary: "Something else entirely here" })] }).agents[0].replied_to_you).toBeUndefined();
    expect(run([read(sess("a", 5), [reply])], { answered: [notice({ ref: "zzzzzzzzzzzz", since: Date.parse(reply.timestamp) + 1 })] }).agents[0].replied_to_you).toBeUndefined();
  });
  it("a reply that is not the turn shown (a newer turn won) is not replied_to_you", () => {
    const newer = turn(1, "Newer words");
    const a = run([read(sess("a", 1), [reply, newer])], { answered: [notice({ ref: "nomatch00000", since: 1, summary: "" })] }).agents[0];
    expect(a.replied_to_you).toBeUndefined();
  });
  it("a reply outside the agent's window is not listed", () => expect(run([read(sess("a", 5), [reply])], { answered: [notice({ since: FROM - 1 })] }).agents[0].replied_to_you).toBeUndefined());
  it("another agent's reply never attaches", () => expect(run([read(sess("a", 5), [reply])], { answered: [notice({ session: "other" })] }).agents[0].replied_to_you).toBeUndefined());
});

describe("review H13: created_in_window", () => {
  it("is true for a session created after the city window began, false for an older one, and absent when the created time is unknown", () => {
    const H = 60 * MIN;
    const createdAt = (s: { id: string }) => (s.id === "new" ? FROM + MIN : s.id === "old" ? FROM - H : undefined);
    const r = buildAgentsS3(d(), undefined, ["new", "old", "unknown"].map((id) => read(sess(id, 5), [turn(5, "words here")])), [], { through: T, cityFrom: FROM, answered: [], heardAt: () => undefined, sessionsComplete: true, createdAt });
    const by = Object.fromEntries(r.agents.map((a) => [a.session_id, a.created_in_window]));
    expect(by).toEqual({ new: true, old: false, unknown: undefined }); expect("created_in_window" in r.agents[2]).toBe(false);
  });
});

describe("review H2: the agents' own budget", () => {
  it("a reply turn cut by the 3,000 character budget is not whole, so it is never said or marked as the reply", () => {
    const long = turn(5, "Detail about the checks. ".repeat(200));
    const n = { id: "answered:h1", kind: "answered", agent: "rig/a", session: "a", handle: "h1", since: Date.parse(long.timestamp), ref: replyId(long.timestamp, long.text.trim().replace(/\s+/g, " ")), summary: "Detail about the checks." } as never;
    const a = run([read(sess("a", 5), [long])], { answered: [n] }).agents[0];
    expect(a.words[0].cut).toBe(true); expect(a.repliedNotice?.whole).toBe(false);
  });
});
