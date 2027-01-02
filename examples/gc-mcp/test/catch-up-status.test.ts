// catch_up_status (gcw-hd28c): where catch_up would start, read-only. Every test names its timeline. The tools are the real ones from buildTools (so the marks wrapper and every other hook is in the
// path), the state files are real temporary files, and the clock is the test's.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { buildTools, type Deps } from "../src/tools.js";
import { CatchUpStore, PENDING_TTL_MS } from "../src/catch-up-state.js";
import { excluded, NOTICE_EXCLUDED_TOOLS } from "../src/notices.js";
import { CATCH_UP_STATUS_DEF, CATCH_UP_STATUS_DESCRIPTION } from "../src/catch-up-status.js";
import { cleanWorld, H, MIN, OWNER, SESSION, T0, world, type WorldOpts } from "./fixtures/recap-s4-world.js";

afterEach(cleanWorld);
type W = ReturnType<typeof world>;
const status = async (w: W, format: "voice" | "text" = "voice", client = OWNER, d?: Deps) => (await w.tool("catch_up_status", client, d ?? w.deps()).handler({ format }));
const catchUp = async (w: W, client = OWNER, d?: Deps) => w.structured(await w.tool("catch_up", client, d ?? w.deps()).handler({ format: "voice" }));
const files = (w: W): Record<string, string | undefined> => Object.fromEntries(["catch-up-state.json", "recap-marks.json", "notices.json", "reply-state.json"].map((n) => [n, fs.existsSync(path.join(w.dir, n)) ? fs.readFileSync(path.join(w.dir, n), "utf8") : undefined]));
const startOf = (cu: Record<string, any>): number => cu.window.from?.at ?? Date.parse(cu.window.covers.from);
const sentences = (t: string): number => t.split(/(?<=[.!?])\s+/).filter(Boolean).length;

/** Every case the words cover. `expect` is what catch_up's own window says, and what the tool's voice text must contain. */
interface Case { name: string; o: WorldOpts; client?: string; source: string; says: string; ahead?: number }
const CASES: Case[] = [
  { name: "L0: bookmark 5 h old, asked now", o: { level: 0, bookmark: true, bookmarkAgo: 5 * H }, source: "bookmark", says: "from your last recap, 5 hours ago" },
  { name: "L1: bookmark 5 h old, asked now", o: { level: 1, bookmark: true, bookmarkAgo: 5 * H }, source: "bookmark", says: "from your last recap, 5 hours ago" },
  { name: "L3: bookmark 5 h old, asked now", o: { level: 3, bookmark: true, bookmarkAgo: 5 * H }, source: "bookmark", says: "from your last recap, 5 hours ago" },
  { name: "L0: bookmark 9 days old: the limit", o: { level: 0, bookmark: true, bookmarkAgo: 9 * 24 * H }, source: "bookmark", says: "7 days back, its limit" },
  { name: "L0: first use, no bookmark yet", o: { level: 0, store: true }, source: "first_use", says: "haven't had a recap yet" },
  { name: "L0: caller with no client id has no bookmark", o: { level: 0, bookmark: true, bookmarkAgo: 5 * H }, client: "", source: "no_bookmark", says: "I don't keep a catch up position for this app" },
  { name: "L0: catch-up-state.json unreadable", o: { level: 0, corruptStore: true }, source: "unavailable", says: "I couldn't read where you left off" },
  { name: "L2: away 3 h ago, bookmark 5 h old", o: { level: 2, bookmark: true, bookmarkAgo: 5 * H, absenceAgo: 3 * H }, source: "away", says: "from when you stepped away, 3 hours 10 minutes ago" },
  { name: "L3: away 3 h ago, bookmark 5 h old", o: { level: 3, bookmark: true, bookmarkAgo: 5 * H, absenceAgo: 3 * H }, source: "away", says: "from when you stepped away, 3 hours 10 minutes ago" },
  { name: "L2: no absence, bookmark 20 h old: 12 hours back", o: { level: 2, bookmark: true, bookmarkAgo: 20 * H }, source: "recent", says: "12 hours back; your last recap was 20 hours ago" },
  { name: "L2: first use with an absence 3 h ago (no bookmark)", o: { level: 2, store: true, absenceAgo: 3 * H }, source: "away", says: "from when you stepped away" },
  { name: "L2: absence began 9 days ago: the limit", o: { level: 2, bookmark: true, bookmarkAgo: 10 * 24 * H, absenceAgo: 9 * 24 * H }, source: "away", says: "7 days back, its limit: you stepped away 9 days" },
  { name: "L2: recap marks unreadable: the bookmark rule", o: { level: 2, bookmark: true, bookmarkAgo: 5 * H, corruptMarks: true }, source: "bookmark", says: "from your last recap, 5 hours ago" },
];

describe("catch_up_status: ask, then catch_up gives the same start", () => {
  for (const c of CASES) {
    it(`${c.name}: asked at T0, catch_up right after`, async () => {
      const w = world(c.o);
      const before = files(w);
      const r = await status(w, "voice", c.client ?? OWNER);
      const s = w.structured(r);
      expect(r.text).toContain(c.says);
      expect(s.source).toBe(c.source);
      expect(sentences(r.text)).toBeLessThanOrEqual(2);
      expect(r.text).not.toContain("_");   // the voice says "catch up", never "catch_up"
      expect(files(w)).toEqual(before);
      const cu = await catchUp(w, c.client ?? OWNER);
      expect(cu.window.source).toBe(c.source);
      expect(Date.parse(s.starts_at)).toBe(startOf(cu));
    });
  }

  it("L0: the event log was reset (head 0, bookmark seq 10): the start TIME is still catch_up's", async () => {
    const w = world({ level: 0, bookmark: true, bookmarkAgo: 5 * H });
    const s = w.structured(await status(w));
    const cu = await catchUp(w);
    expect(cu.window.log_reset).toBe(true);
    expect(Date.parse(s.starts_at)).toBe(startOf(cu));
    expect(JSON.stringify(s)).not.toMatch(/reset/);
  });

  it("L2: closed work that a stored gap leaves out is said like catch_up says it (away path, gap older than the window)", async () => {
    const w = world({ level: 2, bookmark: true, bookmarkAgo: 5 * H, absenceAgo: 3 * H });
    w.store!.begin("owner", { from: { seq: 10, at: T0 - 5 * H }, through: { seq: 12, at: T0 - 4 * H }, answered_at: T0, gap_next: { add: { from: { seq: 1, at: T0 - 30 * H }, to: { seq: 5, at: T0 - 20 * H } } } });
    w.store!.touch("owner", { tool: "city_status", page: false });
    const s = w.structured(await status(w));
    expect(s.closed_work_not_covered_before).toBe(s.starts_at);
    expect((await status(w, "text")).text).toMatch(/Earlier closed work before .* ago isn't covered/);
  });
});

describe("catch_up_status: changes nothing", () => {
  it("L2: bookmark 5 h old, recap 15 minutes ago past its 10 minutes (timer not yet run): state files byte for byte, and the recap stays pending on disk", async () => {
    let commits = 0;
    const w = world({ level: 2, bookmark: true, bookmarkAgo: 5 * H, markAgo: 4 * H, absenceAgo: 3 * H, onCommit: () => { commits++; } });
    await catchUp(w);   // leaves a pending window at T0
    w.clock.t += PENDING_TTL_MS + 5 * MIN;
    const before = files(w), base = commits;
    const r = await status(w, "text");
    expect(commits).toBe(base);
    expect(files(w)).toEqual(before);
    expect(JSON.parse(before["catch-up-state.json"]!).scopes[0].pending).not.toBeNull();
    expect(w.structured(r).last_recap_confirmed).toBe(false);   // the settled view: the timer commit is unconfirmed
    expect(r.text).toContain("may not have been heard");
    // a real access still commits it (the timer path is unchanged)
    w.store!.get("owner");
    expect(commits).toBe(base + 1);
  });

  it("L2: away since 12:00, asked at 15:00, catch_up at 15:31: the question did not shorten it (recap-marks.json byte for byte; same start as without the question)", async () => {
    const run = async (ask: boolean) => {
      const w = world({ level: 2, store: true });
      w.marks!.present("owner", T0 - 3 * H - 5 * MIN);   // the last call, 12:00 on the timeline
      w.clock.t = T0 + 0;   // 15:00
      const marksBefore = files(w)["recap-marks.json"];
      if (ask) {
        const r = await status(w);
        expect(files(w)["recap-marks.json"]).toEqual(marksBefore);
        // the gap that is still open (no call since 12:00) counts in the answer too: it is where catch_up will start
        expect(w.structured(r).source).toBe("away");
        expect(Date.parse(w.structured(r).starts_at)).toBe(T0 - 3 * H - 5 * MIN);
      }
      w.clock.t = T0 + 31 * MIN;   // 15:31
      return { start: startOf(await catchUp(w)), ago: w.clock.t - (T0 - 3 * H - 5 * MIN) };
    };
    const asked = await run(true), plain = await run(false);
    expect(asked.start).toBe(plain.start);
    expect(asked.start).toBe(T0 - 3 * H - 5 * MIN);
  });

  it("L2: an unknown scope is not created by asking (no marks file, no record)", async () => {
    const w = world({ level: 2, store: true });
    const r = await status(w);
    expect(fs.existsSync(path.join(w.dir, "recap-marks.json"))).toBe(false);
    expect(w.marks!.view("owner")).toBeUndefined();
    expect(r.text).toContain("haven't had a recap yet");
  });

  it("L2: away 3 h ago: a call of the tool is not presence, a briefing call is (the marks file changes only for the second)", async () => {
    const w = world({ level: 2, bookmark: true, bookmarkAgo: 5 * H, absenceAgo: 3 * H });
    w.clock.t += 2 * H;   // nobody has called for 2 h
    const before = files(w)["recap-marks.json"];
    await status(w);
    expect(files(w)["recap-marks.json"]).toEqual(before);
    expect(w.marks!.view("owner")!.lastCallAt).toBe(T0 - 5 * MIN);
    await w.tool("city_status").handler({});
    expect(w.marks!.view("owner")!.lastCallAt).toBe(T0 + 2 * H);
  });

  it("the tool is in NOTICE_EXCLUDED_TOOLS: no notice rides on it and none is announced (the set has 7)", () => {
    expect(NOTICE_EXCLUDED_TOOLS.has("catch_up_status")).toBe(true);
    expect(excluded({} as Deps, { name: "catch_up_status" }, { text: "", structured: {} })).toBe(true);
  });
});

describe("catch_up_status: a pending recap", () => {
  const cases: { name: string; pending: number; confirm: "timer" | "call" }[] = [
    { name: "recap 2 minutes ago, the timer commits it 8 minutes later", pending: 40 * MIN, confirm: "timer" },
    { name: "recap 2 minutes ago, another tool call commits it", pending: 40 * MIN, confirm: "call" },
  ];
  for (const c of cases) {
    it(`L2: away 3 h ago, ${c.name}: start_if_confirmed is where catch_up then starts`, async () => {
      const w = world({ level: 2, bookmark: true, bookmarkAgo: 5 * H, absenceAgo: 3 * H, bookmarkPending: c.pending });
      const r = await status(w);
      const s = w.structured(r);
      expect(s.pending).toMatchObject({ start_if_confirmed: expect.any(String) });
      expect(Date.parse(s.pending.start_if_confirmed)).not.toBe(Date.parse(s.starts_at));
      expect(r.text).toMatch(/so it includes the recap you got 2 minutes ago\. After another question, or in 8 minutes, it starts from that recap instead\./);
      // catch_up now: the recap is still pending, so the start is the one told first
      expect(startOf(await catchUp(w))).toBe(Date.parse(s.starts_at));
      if (c.confirm === "timer") w.clock.t += 9 * MIN; else w.store!.touch("owner", { tool: "city_status", page: false });
      // the recap the catch_up above left pending is newer; use a fresh world for the comparison
      const w2 = world({ level: 2, bookmark: true, bookmarkAgo: 5 * H, absenceAgo: 3 * H, bookmarkPending: c.pending });
      const s2 = w2.structured(await status(w2));
      if (c.confirm === "timer") w2.clock.t += 9 * MIN; else w2.store!.touch("owner", { tool: "city_status", page: false });
      expect(startOf(await catchUp(w2))).toBe(Date.parse(s2.pending.start_if_confirmed));
    });
  }
  it("L0: a pending recap that ends exactly where the bookmark is moves nothing: no 'after another question' sentence, pending still reported", async () => {
    const w = world({ level: 0, bookmark: true, bookmarkAgo: 5 * H });
    w.store!.begin("owner", { from: { seq: 10, at: T0 - 6 * H }, through: { seq: 20, at: T0 - 5 * H }, answered_at: T0 - 2 * MIN });
    const r = await status(w), s = w.structured(r);
    expect(s.pending.start_if_confirmed).toBe(s.starts_at);
    expect(r.text).not.toContain("After another question");
    expect(r.text).not.toContain("so it includes");
  });
});

describe("catch_up_status: a pending recap and the first sentence (review W1, W2)", () => {
  const two = (t: string) => expect(t.split(/(?<=[.!?])\s+/).filter(Boolean).length).toBeLessThanOrEqual(2);
  for (const level of [0, 2]) {
    it(`L${level}: first recap ever, given 4 minutes ago and still pending, then the question: never 'haven't had a recap yet'; source stays first_use`, async () => {
      const w = world({ level, store: true });
      await catchUp(w);
      w.clock.t += 4 * MIN;
      const v = await status(w, "voice"), t = await status(w, "text"), s = w.structured(v);
      expect(v.text).toBe("Catch up would cover the last 12 hours, including the recap you got 4 minutes ago. After another question, or in 6 minutes, it starts from that recap instead.");
      expect(t.text).not.toMatch(/haven't had a recap yet/);
      expect(t.text).toContain("Catch up would cover the last 12 hours, including the recap you got 4 minutes ago.");
      expect(s.source).toBe("first_use");
      two(v.text);
    });
  }
  it("L0: first recap ever, pending, that moves nothing is still not 'haven't had a recap yet'", async () => {
    const w = world({ level: 0, store: true });
    w.store!.begin("owner", { from: { seq: 0, at: T0 - 12 * H }, through: { seq: 5, at: T0 - 12 * H }, answered_at: T0 - 2 * MIN });
    for (const f of ["voice", "text"] as const) expect((await status(w, f)).text).not.toMatch(/haven't had a recap yet/);
  });
  it("L0: bookmark 9 days old, recap pending since 8 minutes: one short first sentence and the same second sentence; the text keeps when the last recap was", async () => {
    const w = world({ level: 0, bookmark: true, bookmarkAgo: 9 * 24 * H, bookmarkPending: 40 * MIN });
    w.clock.t += 6 * MIN;
    const v = await status(w, "voice"), t = await status(w, "text"), s = w.structured(v);
    expect(v.text).toBe("Catch up would start 7 days back, its limit, so it includes the recap you got 8 minutes ago. After another question, or in 2 minutes, it starts from that recap instead.");
    two(v.text);
    expect(t.text).toMatch(/Your last recap ended 9 days/);
    expect(s.capped).toBe(true);
    expect(s.committed_at).toBe(new Date(T0 - 9 * 24 * H).toISOString());
  });
  it("L2: away 9 days ago, recap pending since 8 minutes: the same first sentence; the text and structured keep when they stepped away", async () => {
    const w = world({ level: 2, bookmark: true, bookmarkAgo: 10 * 24 * H, absenceAgo: 9 * 24 * H, bookmarkPending: 40 * MIN });
    w.clock.t += 6 * MIN;
    const v = await status(w, "voice"), t = await status(w, "text"), s = w.structured(v);
    expect(v.text).toMatch(/^Catch up would start 7 days back, its limit, so it includes the recap you got 8 minutes ago\. After another question, or in 2 minutes, it starts/);
    two(v.text);
    expect(t.text).toMatch(/You stepped away 9 days/);
    expect(s.source).toBe("away");
    expect(s.stepped_away_at).toBe(new Date(T0 - 9 * 24 * H - 10 * MIN).toISOString());
  });
});

describe("catch_up_status: words", () => {
  it("L2: the last recap only the timer committed 5 hours ago: may be unheard, said in text, and last_recap_confirmed false", async () => {
    const w = world({ level: 2, bookmark: true, bookmarkAgo: 5 * H, bookmarkUnconfirmed: true });
    const r = await status(w, "text");
    expect(w.structured(r).last_recap_confirmed).toBe(false);
    expect(r.text).toMatch(/may not have been heard/);
  });
  it("L0: a confirmed recap has no such flag", async () => {
    const w = world({ level: 0, bookmark: true, bookmarkAgo: 5 * H });
    expect("last_recap_confirmed" in w.structured(await status(w, "text"))).toBe(false);
  });
  it("L0 and L1: one position covers all agents (voice second sentence); L2 names agents instead", async () => {
    for (const level of [0, 1]) { const w = world({ level, bookmark: true, bookmarkAgo: 5 * H }); expect((await status(w)).text).toContain("One position covers all agents."); }
    const w = world({ level: 2, store: true });
    w.marks!.heard("owner", SESSION, T0 - 3 * H);
    const t = (await status(w)).text;
    expect(t).not.toContain("One position covers all agents.");
    expect(t).toContain("You've heard devops up to 3 hours ago");
  });
  it("L0: a store that is only in memory (degraded) says a restart may start earlier, after the start", async () => {
    const w = world({ level: 0, bookmark: true, bookmarkAgo: 5 * H });
    (w.store as unknown as { health: { degraded: boolean } }).health = { degraded: true } as never;
    const r = await status(w);
    expect(r.text).toContain("only kept in memory");
    expect(w.structured(r).degraded).toBe(true);
    expect(sentences(r.text)).toBe(2);
  });
  it("L2: the recap marks unreadable says so, never 'no absence'", async () => {
    const w = world({ level: 2, bookmark: true, bookmarkAgo: 5 * H, corruptMarks: true });
    const r = await status(w);
    expect(r.text).toContain("I couldn't read when you were last here");
    expect(w.structured(r).unavailable).toEqual(["when you were last here"]);
  });
  it("L2: the first sentence carries the start, the second is chosen in order: pending, then not covered, then agents", async () => {
    const w = world({ level: 2, bookmark: true, bookmarkAgo: 5 * H, absenceAgo: 3 * H, markAgo: 4 * H });
    const r = await status(w);
    expect(r.text).toMatch(/^Catch up would start from when you stepped away, 3 hours 10 minutes ago\. I didn't cover/);
    expect(r.text).not.toContain("You've heard");
  });
});

describe("catch_up_status: per agent at level 2+", () => {
  const ref = (id: string, alias: string) => ({ id, alias, template: alias, state: "active", running: true }) as never;
  const opts = (extra: Partial<WorldOpts> = {}): WorldOpts => ({ level: 2, store: true, sessions: [ref(SESSION, "devops"), ref("s-rev", "reviewer"), ref("s-spy", "secret-spy")], ...extra });

  it("words from 3 h ago, read 5 minutes ago: 'up to 3 hours ago', heard_up_to, never 'last heard' (C1)", async () => {
    const w = world(opts());
    w.clock.t = T0 + 5 * MIN; w.marks!.heard("owner", SESSION, T0 - 3 * H);   // the person read it at T0+5min; the words are from T0-3h
    const r = await status(w, "voice");
    const s = w.structured(r);
    expect(s.agents).toEqual([{ name: "devops", heard_up_to: new Date(T0 - 3 * H).toISOString() }]);
    expect(r.text).toMatch(/You've heard devops up to 3 hours 5 minutes ago/);
    expect(JSON.stringify(s)).not.toContain("heard_at");
    expect(r.text).not.toContain("last heard");
  });
  it("newest first; a denied agent is neither named nor counted, nor is a mark whose session is not listed", async () => {
    const w = world(opts({ deps: { readDeny: ["secret-spy"] } }));
    w.marks!.heard("owner", SESSION, T0 - 3 * H); w.marks!.heard("owner", "s-rev", T0 - 1 * H); w.marks!.heard("owner", "s-spy", T0 - 2 * H); w.marks!.heard("owner", "gone-1", T0 - 30 * MIN);
    const r = await status(w, "text"), s = w.structured(r);
    expect(s.agents.map((a: { name: string }) => a.name)).toEqual(["reviewer", "devops"]);
    expect("agents_more" in s).toBe(false);
    expect(JSON.stringify([r.text, s])).not.toMatch(/spy|gone-1/);
    expect(s.untrusted).toBe(true);
  });
  it("10 readable agents: 8 in structured and agents_more 2 (readable, resolved ones only); by voice two and 'and 8 more'", async () => {
    const many = Array.from({ length: 10 }, (_, i) => ref(`s-${i}`, `agent${i}`));
    const w = world(opts({ sessions: [...many, ref("s-spy", "secret-spy")], deps: { readDeny: ["secret-spy"] } }));
    many.forEach((m, i) => w.marks!.heard("owner", (m as { id: string }).id, T0 - (i + 1) * 10 * MIN)); w.marks!.heard("owner", "s-spy", T0 - 5 * MIN); w.marks!.heard("owner", "ghost", T0 - 1 * MIN);
    const s = w.structured(await status(w));
    expect(s.agents).toHaveLength(8);
    expect(s.agents_more).toBe(2);   // not 3 (denied) and not 4 (unresolved)
    const v = (await status(w, "voice")).text;
    expect(v).toMatch(/agent0 up to .*and agent1 up to .*, and 8 more agents\./);
  });
  it("a readable agent with no mark is not listed and is never called 'never heard'", async () => {
    const w = world(opts());
    const r = await status(w, "text");
    expect(JSON.stringify([r.text, w.structured(r)])).not.toMatch(/reviewer|never/i);
  });
  it("the session list failing is said, and the start is still given", async () => {
    const w = world(opts({ failSessions: true }));
    w.marks!.heard("owner", SESSION, T0 - 3 * H);
    const r = await status(w, "text"), s = w.structured(r);
    expect(s.unavailable).toEqual(["the agents"]);
    expect(r.text).toContain("I couldn't read the agents");
    expect(s.starts_at).toBeDefined();
    expect(s.agents).toBeUndefined();
  });
  it("L0: no agents list at all, and no request for the session list", async () => {
    const w = world({ level: 0, bookmark: true, bookmarkAgo: 5 * H });
    await status(w);
    expect(w.calls.filter((c) => c.path.endsWith("/sessions"))).toHaveLength(0);
  });
});

describe("catch_up_status: listing and definition", () => {
  it("not listed when GC_MCP_CATCH_UP is off, listed when on", () => {
    const w = world({ level: 0, bookmark: true });
    const names = (d: Deps) => buildTools(d, { client: OWNER, principal: OWNER, scopes: ["gc:read"] } as never).map((t) => t.name);
    expect(names({ ...w.deps(), catchUpOn: false })).not.toContain("catch_up_status");
    expect(names({ ...w.deps(), catchUpOn: true })).toContain("catch_up_status");
  });
  it("read-only annotations, its own description, and catch_up's definition untouched", () => {
    expect(CATCH_UP_STATUS_DEF.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(CATCH_UP_STATUS_DESCRIPTION).toMatch(/^Use only when the person asks how far back catch up will go, when they last caught up, or where catch up starts from\. It is read-only: it gives no recap and does not move where catch up starts\./);
    expect(CATCH_UP_STATUS_DESCRIPTION).toContain("use catch_up");
  });
});
