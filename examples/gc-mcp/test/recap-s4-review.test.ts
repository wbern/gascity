// Recap S4, first review (L1 to L8): where the reply's own turn begins, recaps the person heard, what earlier results told, tool traces, `more.last`, undated turns, and the branches no story test reaches.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NoticeStore } from "../src/notice-state.js";
import { replyId } from "../src/voice.js";
import { clean } from "../src/text.js";
import { a, cleanWorld, H, iso, MIN, OWNER, SESSION, T0, u, world, type T, type WorldOpts } from "./fixtures/recap-s4-world.js";

afterEach(cleanWorld);
const field = (r: { structured: unknown }) => (r.structured as Record<string, any>).earlier_unheard;
const texts = (r: { structured: unknown }) => (field(r)?.words ?? []).map((x: { text: string }) => x.text);
const TOOLS = ["latest_reply", "read_more", "wait_for_reply"] as const;
type Tool = (typeof TOOLS)[number];
/** One call of a reply tool; `sent` is how long ago the person's send was (a handle for the wait, the client's last-send marker for the others), or undefined for no send on record. */
async function call(w: ReturnType<typeof world>, tool: Tool, sent?: number, extra: Record<string, unknown> = {}) {
  const handle = sent === undefined ? undefined : w.send(sent);
  if (tool === "wait_for_reply") return w.tool(tool).handler(handle ? { handle, max_seconds: 1, ...extra } : { session: "devops", since: `m${T0 - 40 * MIN}`, max_seconds: 1, ...extra });
  return w.tool(tool).handler({ session: "devops", ...(tool === "read_more" ? { offset: 0 } : {}), ...extra });
}
const base = (o: WorldOpts = {}): WorldOpts => ({ on: true, markAgo: 20 * H, ...o });

describe.each(TOOLS)("L1 %s: where the reply's own turn begins", (tool) => {
  it("nudge, work, nudge, work, then the person sends and waits at once: the message reaches the log later, so both stretches of work are told", async () => {
    const turns = [u("go", T0 - 12 * H), a("Answer to go.", T0 - 11 * H), u("keep going", T0 - 8 * H), a("Work A.", T0 - 7 * H), u("and then?", T0 - 5 * H), a("Work B.", T0 - 4 * H), a("All green now.", T0 - 30_000)];
    const r = await call(world(base({ turns })), tool, MIN);
    expect(texts(r)).toEqual(["Work B.", "Work A.", "Answer to go."]);
  });
  it("the same, and the person's message is already in the log 0.7 s after the send: the same words, no floor", async () => {
    const turns = [a("Old.", T0 - 21 * H), u("keep going", T0 - 8 * H), a("Work A.", T0 - 7 * H), a("Work B.", T0 - 4 * H), u("status?", T0 - MIN + 700), a("Let me check.", T0 - 50_000), a("All green now.", T0 - 30_000)];
    const r = await call(world(base({ turns })), tool, MIN);
    expect(texts(r)).toEqual(["Work B.", "Work A."]);
    expect(field(r).turns_at_least).toBeUndefined();
  });
  it("a send 15 h ago whose answer was never heard, work overnight on nudges, then this reply: the answer, the night work, turns_at_least", async () => {
    const turns = [a("Old.", T0 - 21 * H), u("deploy", T0 - 15 * H), a("Deployed, all green.", T0 - 14 * H), u("keep going", T0 - 10 * H), a("Night work A.", T0 - 9 * H), u("and then?", T0 - 3 * H), a("Night work B.", T0 - 2 * H), u("status?", T0 - 10 * MIN), a("All green now.", T0 - 5 * MIN)];
    const r = await call(world(base({ turns })), tool, 15 * H);
    expect(texts(r)).toEqual(["Night work B.", "Night work A.", "Deployed, all green."]);
    expect(field(r).turns_at_least).toBe(true);
  });
  it("a send at or before the heard mark is over: the boundary is the last message of the person's", async () => {
    const turns = [a("Old.", T0 - 21 * H), u("deploy", T0 - 4 * H), a("Deployed.", T0 - 3.5 * H), a("Work after the mark.", T0 - 2.5 * H), u("status?", T0 - 20 * MIN), a("All green now.", T0 - 5 * MIN)];
    const r = await call(world(base({ turns, markAgo: 3 * H })), tool, 4 * H);
    expect(texts(r)).toEqual(["Work after the mark."]);
    expect(field(r).turns_at_least).toBeUndefined();   // the send is over: no floor from it
  });
  it("no send on record: the last message of the person's before the reply bounds the words", async () => {
    if (tool === "wait_for_reply") return;   // a wait always has a boundary: its handle or its since
    const turns = [a("Old.", T0 - 7 * H), a("Unheard work.", T0 - 5 * H), u("status?", T0 - 20 * MIN), a("Let me check.", T0 - 15 * MIN), a("All green now.", T0 - 5 * MIN)];
    expect(texts(await call(world(base({ turns, markAgo: 6 * H })), tool))).toEqual(["Unheard work."]);
  });
  it("a send after the reply belongs to a later answer: ignored, the last message of the person's before the reply bounds", async () => {
    if (tool === "wait_for_reply") return;
    const turns = [a("Old.", T0 - 7 * H), a("Unheard work.", T0 - 5 * H), u("status?", T0 - 3 * H), a("All green now.", T0 - 2 * H)];
    const w = world(base({ turns, markAgo: 6 * H }));
    w.send(MIN);
    expect(texts(await call(w, tool))).toEqual(["Unheard work."]);
  });
  it("a message of the person's that is only a tool result is not a boundary", async () => {
    if (tool === "wait_for_reply") return;
    const turns = [a("Old.", T0 - 7 * H), a("Unheard work.", T0 - 5 * H), u("go", T0 - 3 * H), a("Own-turn work.", T0 - 2.5 * H), u("[tool_result] ok", T0 - 2 * H), a("All green now.", T0 - 5 * MIN)];
    expect(texts(await call(world(base({ turns, markAgo: 6 * H })), tool))).toEqual(["Unheard work."]);
  });
  it("neither a send nor a message of the person's: no field", async () => {
    if (tool === "wait_for_reply") return;
    const turns = [a("Old.", T0 - 7 * H), a("Unheard work.", T0 - 5 * H), a("All green now.", T0 - 5 * MIN)];
    expect(field(await call(world(base({ turns, markAgo: 6 * H })), tool))).toBeUndefined();
  });
});

describe("L1 by name: a wait on a session with no handle uses the last send of this client", () => {
  it("wait_for_reply {session}: the words end at that send", async () => {
    const turns = [a("Old.", T0 - 7 * H), a("Unheard work.", T0 - 5 * H), a("Let me check.", T0 - 9 * MIN), a("All green now.", T0 - 5 * MIN)];
    const w = world(base({ turns, markAgo: 6 * H }));
    w.markers.set(OWNER, SESSION, T0 - 10 * MIN);
    const r = await w.tool("wait_for_reply").handler({ session: "devops", max_seconds: 1 });
    expect(texts(r)).toEqual(["Unheard work."]);
  });
});

describe.each(TOOLS)("L2 %s: a recap this very call confirms", (tool) => {
  it("a recap that read the night work (pending, given 2 min ago), then this call: the words it covered are not told again", async () => {
    const turns = [a("Old.", T0 - 7 * H), a("Night work.", T0 - 5 * H), ...[u("status?", T0 - 10 * MIN), a("All green now.", T0 - 5 * MIN)]];
    const r = await call(world(base({ turns, markAgo: 6 * H, bookmark: true, bookmarkPending: 3 * H })), tool, 10 * MIN);
    expect(field(r)).toBeUndefined();
  });
  it("and a catch_up call itself without a page does not confirm it (the store's own rule)", async () => {
    const w = world(base({ turns: [a("Old.", T0 - 7 * H)], markAgo: 6 * H, bookmark: true, bookmarkPending: 3 * H }));
    const cs = w.store!.scopeOf(OWNER)!;
    expect(w.store!.heardThrough(cs, { tool: "catch_up", page: false })).toBe(T0 - 6 * H);
    expect(w.store!.heardThrough(cs, { tool: "latest_reply", page: false })).toBe(T0 - 3 * H);
  });
});

describe.each(TOOLS)("L3 %s: a newer recap nobody confirmed does not cancel an older confirmed one", (tool) => {
  it("confirmed through 3 h ago, then a newer one 30 min ago that only the timer committed: the older bound holds", async () => {
    const turns = [a("Old.", T0 - 7 * H), a("Before the recap.", T0 - 5 * H), a("After the recap.", T0 - 2 * H), u("status?", T0 - 10 * MIN), a("All green now.", T0 - 5 * MIN)];
    const r = await call(world(base({ turns, markAgo: 6 * H, bookmark: true, bookmarkAgo: 3 * H, laterUnconfirmed: 30 * MIN })), tool, 10 * MIN);
    expect(texts(r)).toEqual(["After the recap."]);
  });
});

describe("L4: what these results told", () => {
  it("three long voice answers two minutes apart: the night work once, and no previous answer as unheard", async () => {
    const long = (n: number) => `Answer ${n}. ` + "word ".repeat(400);
    const w = world(base({ turns: [a("Old.", T0 - 7 * H), a("Night work.", T0 - 5 * H), u("one", T0 - 12 * MIN), a(long(1), T0 - 10 * MIN)], markAgo: 6 * H }));
    const seen: string[][] = [];
    for (let n = 1; n <= 3; n++) {
      if (n > 1) { w.clock.t += 2 * MIN; w.turns.push(u(`ask ${n}`, w.clock.t - MIN), a(long(n), w.clock.t - 30_000)); }
      const r = await w.tool("latest_reply").handler({ session: "devops" });
      expect((r.structured as any).done).toBe(false);   // the voice page never reached the end: the heard mark does not move
      seen.push(texts(r));
    }
    expect(seen).toEqual([["Night work."], [], []]);
  });
  it("what the last call told is settled by the next call", async () => {
    const w = world(base({ turns: [a("Old.", T0 - 7 * H), a("Night work.", T0 - 5 * H), u("one", T0 - 12 * MIN), a("Answer. " + "word ".repeat(400), T0 - 10 * MIN)], markAgo: 6 * H }));
    expect(texts(await w.tool("latest_reply").handler({ session: "devops" }))).toEqual(["Night work."]);
    expect(texts(await w.tool("latest_reply").handler({ session: "devops" }))).toEqual([]);   // this call is the "next call": it settles the first
  });
  it("a send_to_session-style wait (no mark moves) followed by another read: the night work is not repeated", async () => {
    const w = world(base({ turns: [a("Old.", T0 - 7 * H), a("Night work.", T0 - 5 * H), u("one", T0 - 12 * MIN), a("All green now.", T0 - 10 * MIN)], markAgo: 6 * H }));
    expect(texts(await w.tool("wait_for_reply").handler({ handle: w.send(12 * MIN), max_seconds: 1 }))).toEqual(["Night work."]);
    w.marks!.heard("owner", SESSION, T0 - 6 * H);   // what a wait that moved no mark leaves: the old mark
    expect(texts(await w.tool("latest_reply").handler({ session: "devops" }))).toEqual([]);
  });
});

describe.each(TOOLS)("L5 %s: tool traces are not words", (tool) => {
  it("turns made only of bracket markers are not given and not counted", async () => {
    const turns = [a("Old.", T0 - 7 * H), a("[Read]", T0 - 5 * H), a("[Read] [Grep]", T0 - 4.5 * H), a("[mcp__claude_ai_Gas_City__read_session]", T0 - 4 * H), a("Real words.", T0 - 3 * H), u("status?", T0 - 10 * MIN), a("All green now.", T0 - 5 * MIN)];
    const r = await call(world(base({ turns, markAgo: 6 * H })), tool, 10 * MIN);
    expect(texts(r)).toEqual(["Real words."]);
    expect(field(r).turns).toBe(1);
  });
  it("a turn that merely starts with a bracket is words", async () => {
    const turns = [a("Old.", T0 - 7 * H), a("[Note] the lock is gone.", T0 - 3 * H), u("status?", T0 - 10 * MIN), a("All green now.", T0 - 5 * MIN)];
    expect(texts(await call(world(base({ turns, markAgo: 6 * H })), tool, 10 * MIN))).toEqual(["[Note] the lock is gone."]);
  });
});

describe.each(TOOLS)("L6 %s: more.last reaches the turns that were not given", (tool) => {
  it("three long unheard turns, the oldest left out: last counts every message from it to the end of the segment", async () => {
    const big = (n: number, ago: number): T => a(`Step ${n}: ` + "x".repeat(1200), T0 - ago);
    const turns = [a("Old.", T0 - 7 * H), big(1, 5 * H), big(2, 4 * H), big(3, 3 * H), u("status?", T0 - 10 * MIN), a("Let me check.", T0 - 9 * MIN), a("All green now.", T0 - 5 * MIN)];
    const r = await call(world(base({ turns, markAgo: 6 * H })), tool, 10 * MIN);
    expect(texts(r).map((t: string) => t.slice(0, 7))).toEqual(["Step 3:", "Step 2:"]);
    expect(field(r).more).toEqual({ tool: "read_session", arguments: { session: SESSION, last: 6 } });   // step 1, step 2, step 3, the message, "let me check", the reply
  });
  it("one turn over 3,000 characters is clipped, marked cut, and more is there", async () => {
    const turns = [a("Old.", T0 - 7 * H), a("Long. " + "y".repeat(5000), T0 - 3 * H), u("status?", T0 - 10 * MIN), a("All green now.", T0 - 5 * MIN)];
    const r = await call(world(base({ turns, markAgo: 6 * H })), tool, 10 * MIN);
    expect(field(r).words).toHaveLength(1);
    expect(field(r).words[0]).toMatchObject({ cut: true });
    expect(field(r).words[0].text).toHaveLength(3000);
    expect(field(r).more).toBeDefined();
  });
  it("more.last never goes past what read_session takes", async () => {
    const turns: T[] = [a("Old.", T0 - 30 * H)];
    for (let i = 0; i < 60; i++) turns.push(a(`Step ${i}: ` + "z".repeat(900), T0 - 20 * H + i * MIN));
    turns.push(u("status?", T0 - 10 * MIN), a("All green now.", T0 - 5 * MIN));
    const r = await call(world(base({ turns, markAgo: 25 * H })), tool, 10 * MIN);
    expect(field(r).more.arguments.last).toBe(50);
  });
});

describe.each(TOOLS)("L7 %s: a turn that cannot be dated", (tool) => {
  it("an assistant turn without a time in the segment: turns_at_least", async () => {
    const turns = [a("Old.", T0 - 7 * H), { role: "assistant", text: "Undated work.", at: NaN } as T, a("Dated work.", T0 - 3 * H), u("status?", T0 - 10 * MIN), a("All green now.", T0 - 5 * MIN)];
    const r = await call(world(base({ turns, markAgo: 6 * H })), tool, 10 * MIN);
    expect(texts(r)).toEqual(["Dated work."]);
    expect(field(r).turns_at_least).toBe(true);
  });
});

describe("L8: the rest", () => {
  it("pacing one with the real notice store: the answered notice whose turn is among the words is flagged, and nothing is marked seen", async () => {
    const dir = fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "s4-notice-"));
    try {
      let now = T0;
      const store = new NoticeStore({ file: path.join(dir, "n.json"), now: () => now });
      const at = T0 - 4 * H, text = "Migration paused on a lock.";
      store.upsert({ id: "answered:h0", kind: "answered", rank: 0, agent: "devops", session: SESSION, handle: "h00000000-0000-4000-8000-000000000000", since: at, ref: replyId(iso(at), clean(text)), summary: text, untrusted: true } as never, T0 + 86_400_000);
      const w = world(base({ turns: [a("Old.", T0 - 7 * H), a(text, at), a("Other work.", T0 - 3 * H), u("status?", T0 - 10 * MIN), a("All green now.", T0 - 5 * MIN)], markAgo: 6 * H, deps: { noticeStore: store as never } }));
      const r = await call(w, "latest_reply", 10 * MIN);
      expect(field(r).words.map((x: any) => [x.text, x.earlier_answer])).toEqual([["Other work.", undefined], [text, true]]);
      expect(store.get("answered:h0")?.seen).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it("an external (tmux) agent's wait result: no field, and no transcript request", async () => {
    const w = world(base({ turns: [a("Old.", T0 - 7 * H), a("Unheard.", T0 - 5 * H)], markAgo: 6 * H,
      deps: { unified: { isExternalHandleKey: () => true, unlocked: () => true, wait: async () => ({ text: "It printed.", structured: { found: true, id: "ext:ken:1", reply_id: "abcabcabcabc", at: iso(T0 - 5 * MIN), offset: 0, page: "It printed.", source: "external", turn_complete: true } }) } as never } }));
    const h = w.markers.restore(OWNER, "ext:ken:1", T0 - 10 * MIN, "h00000000-0000-4000-8000-000000000007");
    const r = await w.tool("wait_for_reply").handler({ handle: h, max_seconds: 1 });
    expect(field(r)).toBeUndefined();
    expect(w.transcriptGets()).toBe(0);
  });
});
