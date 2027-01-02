// Recap S2 (gcw-y4n74), catch_up at GC_MCP_RECAP_LEVEL 2: the window starts where the newest absence began, not at an old bookmark.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { vi } from "vitest";
import { sinceFor } from "../src/catch-up-window.js";
import { CatchUpStore } from "../src/catch-up-state.js";
import { RecapMarks } from "../src/recap-marks.js";
import { BOOKMARK } from "./fixtures/catch-up-city.js";
import { cleanup, harness, OWNER_CLIENT, SCOPE, type HarnessOpts } from "./fixtures/catch-up-harness.js";

afterEach(cleanup);
const MIN = 60_000, H = 3_600_000, D = 24 * H;
const B = BOOKMARK.at;

function setup(o: HarnessOpts = {}, level = 2) {
  const deps: Record<string, unknown> = { recapLevel: level };
  const h = harness({ ...o, deps: deps as never });
  const lines: string[] = [];
  const marks = new RecapMarks({ file: path.join(h.dir, "recap-marks.json"), ownerIds: [OWNER_CLIENT], now: () => h.clock.t, onError: (m) => lines.push(m) });
  deps.recapMarks = marks;
  /** Any other tool call: goes through the same wrapper as catch_up. */
  const other = async () => { await h.named("mail_inbox")!.handler({}); };
  const st = (r: { structured: Record<string, unknown> }) => r.structured as any;
  /** Present without a break (a call every 25 minutes) from `from` to `to`, the last call exactly at `to`: the person's tracked time, with no absence in it. */
  const stay = async (from: number, to: number) => { for (let t = from; ; t += 25 * MIN) { h.clock.t = Math.min(t, to); await other(); if (t >= to) break; } };
  return { h, marks, lines, other, st, stay, deps };
}

describe("level 2 window", () => {
  it("bookmark 2d18h old, absence 3h: the window starts at the absence, not at the bookmark (acceptance 1)", async () => {
    const { h, stay, st } = setup();
    await stay(B - H, B + 2 * D + 15 * H);           // present the whole time since before the bookmark, the last call before the absence
    const left = h.clock.t;
    h.clock.t += 3 * H;
    const r = st(await h.call({ format: "text" }));  // the first call after it
    expect(r.window.source).toBe("away");
    expect(r.window.from.at).toBe(left);
    expect(r.window.from.seq).toBe(0);               // read by time
    expect(r.covers.from).toBe(new Date(left).toISOString());
    expect(r.not_covered).toEqual([]);
    expect(r.headline).toMatch(/^Since you stepped away 3 hours ago/);
  });
  it("a bookmark newer than the absence wins", async () => {
    const { h, stay, st } = setup();
    await stay(B - 6 * H, B - 5 * H);
    await stay(B - 3 * H, B + H);                    // an absence that ended before the bookmark, then present
    const r = st(await h.call({ format: "text" }));
    expect(r.window.source).toBe("bookmark");
    expect(r.window.from.at).toBe(B);
  });
  it("a 48 hour weekend is fully covered and the answer says where it starts (acceptance 2)", async () => {
    const { h, stay, st } = setup();
    await stay(B - H, B + 2 * H);
    const left = h.clock.t;
    h.clock.t += 48 * H;
    const r = st(await h.call({ format: "voice" }));
    expect(r.window.from.at).toBe(left);
    expect(r.covers).toEqual({ from: new Date(left).toISOString(), to: new Date(h.clock.t).toISOString(), complete: true });
    expect(r.cut).toBeUndefined();
    expect(r.headline).toContain("Since you stepped away 2 days ago");
  });
  it("send, then catch_up two minutes later after a night: the window covers the night", async () => {
    const { h, other, stay, st } = setup();
    await stay(B - H, B + 50 * MIN);
    const left = h.clock.t;
    h.clock.t += 10 * H; await other();              // the send in the morning: the wrapper pushes the night here
    h.clock.t += 2 * MIN;
    const r = st(await h.call({}));
    expect(r.window.source).toBe("away");
    expect(r.window.from.at).toBe(left);
  });
  it("night, a morning call, then 35 minutes with no request at all: the window is the 35 minutes and the night is named as not covered (acceptance 3)", async () => {
    const { h, other, stay, st } = setup();
    await stay(B - H, B + 50 * MIN);
    const night = h.clock.t;
    h.clock.t += 10 * H; await other();
    const morning = h.clock.t;
    h.clock.t += 35 * MIN;
    const r = await h.call({ format: "text" });
    const s = st(r);
    expect(s.window.from.at).toBe(morning);
    expect(s.not_covered).toEqual([{ from: new Date(night).toISOString(), to: new Date(morning).toISOString(), kind: "away" }]);
    expect(r.text).toMatch(/I didn't cover when you were away from 10 hours 35 minutes ago to 35 minutes ago; say since 11h for that\./);
    // said aloud as well, and never cut from the spoken answer
    const voice = await h.call({ format: "voice" });
    expect(voice.text).toContain("I didn't cover when you were away from");
    expect(voice.text).toContain("say since 11h for that");
  });
  it("four absences after a night: the evicted night is merged into one range, never dropped (G3)", async () => {
    const { h, other, stay, st } = setup();
    await stay(B - H, B + 50 * MIN);
    h.clock.t += 10 * H; await other();              // the night
    for (let i = 0; i < 5; i++) { h.clock.t += 40 * MIN; await other(); }
    h.clock.t += 5 * MIN;
    const s = st(await h.call({}));
    expect(s.not_covered.filter((n: any) => n.kind === "away")).toHaveLength(3);
    const earlier = s.not_covered.find((n: any) => n.kind === "earlier_away");
    expect(earlier).toMatchObject({ merged: 2 });
    // the night is inside the merged range
    expect(Date.parse(earlier.from)).toBeLessThanOrEqual(B + 50 * MIN);
  });
  it("no absence on record and a bookmark older than 12 hours: the window is the last 12 hours and the stretch since the bookmark is named (G3)", async () => {
    const { h, st } = setup();
    h.clock.t = B + 2 * D + 18 * H;
    const r = await h.call({ format: "text" });
    const s = st(r);
    expect(s.window.source).toBe("recent");
    expect(s.window.from.at).toBe(h.clock.t - 12 * H);
    expect(s.not_covered).toEqual([{ from: new Date(B).toISOString(), to: new Date(h.clock.t - 12 * H).toISOString(), kind: "since_bookmark" }]);
    expect(r.text).toContain("say since 3d for that");
  });
  it("more than seven days away: cut at seven days and the answer says so", async () => {
    const { h, stay, st } = setup();
    await stay(B - H, B + H);
    h.clock.t += 9 * D;
    const r = await h.call({ format: "text" });
    const s = st(r);
    expect(s.window.capped_at_week).toBe(true);
    expect(s.window.from.at).toBe(h.clock.t - 7 * D);
    expect(s.cut).toMatchObject({ reason: "week_cap" });
    expect(r.text).toContain("Anything older than a week isn't covered.");
  });
  it("since overrides the marks", async () => {
    const { h, stay, st } = setup();
    await stay(B - H, B + H); h.clock.t += 5 * H;
    const s = st(await h.call({ since: "30m" }));
    expect(s.window.source).toBe("since");
    expect(s.window.from.at).toBe(h.clock.t - 30 * MIN);
  });
  it("sets a pending for an away window; commit moves the bookmark to its end (E4)", async () => {
    const { h, stay, st } = setup();
    await stay(B - H, B + 2 * H); h.clock.t += 3 * H;
    const s = st(await h.call({}));
    expect(s.bookmark.pending_set).toBe(true);
    expect(h.state().pending).toMatchObject({ through: { at: h.clock.t } });
    h.touch();
    expect(h.state().committed!.at).toBe(h.clock.t);
  });
  it("the unconfirmed prefix applies to an away window", async () => {
    const { h, stay } = setup({ bookmark: "unconfirmed" });
    await stay(B - H, B + 2 * H); h.clock.t += 3 * H;
    expect((await h.call({ format: "text" })).text).toMatch(/Earlier recap may be unheard/);
  });
  it("a stored gap is cleared on commit, with a note when part of it lay before the window (E4)", async () => {
    const { h, stay, st } = setup();
    h.store.begin(SCOPE, { from: { seq: 0, at: B - H }, through: { seq: 120, at: B + H }, answered_at: h.clock.t, gap_next: { add: { from: { seq: 100, at: B }, to: { seq: 110, at: B + 30 * MIN } } } });
    h.touch();
    expect(h.state().gap).not.toBeNull();
    await stay(B - H, B + 3 * H); h.clock.t += 2 * H;
    const r = await h.call({ format: "text" });
    expect(r.text).toMatch(/Earlier closed work before .* ago isn't covered\./);
    expect(st(r).bookmark.pending_set).toBe(true);
    h.touch();
    expect(h.state().gap).toBeNull();
  });
  it("marks off (a corrupt file): today's window, and the answer says it could not read when the person was last here", async () => {
    const deps: Record<string, unknown> = { recapLevel: 2 };
    const h = harness({ deps: deps as never });
    const file = path.join(h.dir, "recap-marks.json");
    fs.writeFileSync(file, "garbage", { mode: 0o600 });
    deps.recapMarks = new RecapMarks({ file, ownerIds: [OWNER_CLIENT], now: () => h.clock.t, onError: () => {} });
    h.clock.t = B + 2 * D;
    const r = await h.call({ format: "text" });
    expect((r.structured as any).window.source).toBe("bookmark");
    expect(r.text).toContain("I couldn't read when you were last here.");
    expect(fs.readFileSync(file, "utf8")).toBe("garbage");
  });
  it("a marks save failure never changes the result (acceptance 6)", async () => {
    const a = setup(), b = setup();
    fs.chmodSync(b.h.dir, 0o500);
    try {
      for (const x of [a, b]) { await x.stay(B - H, B + 2 * H); x.h.clock.t += 3 * H; }
      const ra = await a.h.call({ format: "text" }), rb = await b.h.call({ format: "text" });
      expect(rb.text).toBe(ra.text.replace(a.h.dir, b.h.dir));
      expect(JSON.stringify(rb.structured)).toBe(JSON.stringify(ra.structured));
    } finally { fs.chmodSync(b.h.dir, 0o700); }
  });
  it("a clock that steps back does not invent an absence", async () => {
    const { h, other, stay, st } = setup();
    await stay(B - H, B + H);
    h.clock.t -= 6 * H; await other(); h.clock.t += 5 * MIN;
    expect(st(await h.call({})).window.source).toBe("bookmark");
  });
});

describe("level 1 is untouched by level 2", () => {
  it("at level 1 nothing changes: no covers, no not_covered, the bookmark window", async () => {
    const { h, st } = setup({}, 1);
    h.clock.t = B + 2 * D;
    const s = st(await h.call({ format: "text" }));
    expect(s.window.source).toBe("bookmark");
    expect(s.covers).toBeUndefined(); expect(s.not_covered).toBeUndefined();
  });
});

describe("review T1-T14 (each fails on 4263e3af28)", () => {
  it("T1: level 2 just turned on, bookmark 2d18h old, one call, a 40 min pause, catch_up: the window is the 40 min and the stretch from the bookmark to the first call is named", async () => {
    const { h, other, st } = setup();
    h.clock.t = B + 2 * D + 18 * H; await other();
    const first = h.clock.t;
    h.clock.t += 40 * MIN;
    const s = st(await h.call({ format: "text" }));
    expect(s.window.source).toBe("away");
    expect(s.window.from.at).toBe(first);
    expect(s.not_covered).toEqual([{ from: new Date(B).toISOString(), to: new Date(first).toISOString(), kind: "since_bookmark" }]);
  });
  it("T1: no bookmark, level 2 just turned on, one call, a 40 min pause, catch_up: the 12 hours shrink to 40 min and the stretch from 12 hours back to the first call is named", async () => {
    const { h, other, st } = setup({ bookmark: "none" });
    await other();
    const first = h.clock.t;
    h.clock.t += 40 * MIN;
    const s = st(await h.call({ format: "text" }));
    expect(s.window.from.at).toBe(first);
    expect(s.not_covered).toEqual([{ from: new Date(h.clock.t - 12 * H).toISOString(), to: new Date(first).toISOString(), kind: "before_tracking" }]);
  });
  it("U2: no bookmark: the stretch before the first recorded call is not called 'the time since you last caught up'", async () => {
    const { h, other } = setup({ bookmark: "none" });
    await other(); h.clock.t += 40 * MIN;
    const r = await h.call({ format: "text" });
    expect(r.text).toContain("before I started noting when you were here");
    expect(r.text).not.toContain("since you last caught up");
  });
  it("U1: night, the first call after it, a 3 s clock correction, a second call 1 s later, catch_up: the window still starts at the night", async () => {
    const { h, other, stay, st } = setup();
    await stay(B - H, B + 50 * MIN);
    const night = h.clock.t;
    h.clock.t += 10 * H; await other();
    h.clock.t -= 3_000; await other();
    h.clock.t += 1_000;
    const s = st(await h.call({}));
    expect(s.window.source).toBe("away");
    expect(s.window.from.at).toBe(night);
  });
  it("U3: a repeat 1 hour later rebuilds the closed-work note with the time it is said, not the time it was first said", async () => {
    const { h, stay } = setup();
    h.store.begin(SCOPE, { from: { seq: 0, at: B - H }, through: { seq: 120, at: B + H }, answered_at: h.clock.t, gap_next: { add: { from: { seq: 100, at: B }, to: { seq: 110, at: B + 30 * MIN } } } });
    h.touch();
    await stay(B - H, B + 3 * H); h.clock.t += 2 * H;
    const first = await h.call({ format: "text" });
    expect(first.text).toContain("Earlier closed work before 2 hours ago isn't covered.");
    h.clock.t += H;
    const again = await h.call({ repeat: true, format: "text" });
    expect(again.text).toContain("Earlier closed work before 3 hours ago isn't covered.");
  });
  it("T2: catch_up is the last call for 10 s before leaving (bookmark at the catch_up, absence starts 10 s later): the window starts at the bookmark and keeps its seq", async () => {
    const { h, other, stay, st } = setup();
    await stay(B - H, B + 10_000);
    h.clock.t += 3 * H;
    const s = st(await h.call({}));
    expect(s.window.source).toBe("bookmark");
    expect(s.window.from).toMatchObject({ seq: 100, at: B });
  });
  it("T2: the last call 29 min after the bookmark still starts at the bookmark; 31 min after it starts at the absence", async () => {
    const a = setup(), b = setup();
    await a.stay(B - H, B + 29 * MIN); a.h.clock.t += 3 * H;
    expect(a.st(await a.h.call({})).window.from).toMatchObject({ seq: 100, at: B });
    await b.stay(B - H, B + 31 * MIN); b.h.clock.t += 3 * H;
    const s = b.st(await b.h.call({}));
    expect(s.window.source).toBe("away");
    expect(s.window.from.at).toBe(B + 31 * MIN);
  });
  it("T3: a night not covered is named, the answer is not delivered, then repeat: the repeat names the night too; after a restart it says it cannot tell", async () => {
    const deps: Record<string, unknown> = { recapLevel: 2 };
    const h = harness({ deps: deps as never });
    const marks = new RecapMarks({ file: path.join(h.dir, "recap-marks.json"), ownerIds: [OWNER_CLIENT], now: () => h.clock.t, onError: () => {} });
    deps.recapMarks = marks;
    const other = async () => { await h.named("mail_inbox")!.handler({}); };
    for (let t = B - H; t <= B + 50 * MIN; t += 25 * MIN) { h.clock.t = t; await other(); }
    h.clock.t = B + 50 * MIN; await other();
    h.clock.t += 10 * H; await other();
    h.clock.t += 35 * MIN;
    const first = await h.call({ format: "text" });
    expect(first.text).toContain("I didn't cover when you were away");
    const again = await h.call({ repeat: true, format: "text" });
    expect(again.text).toContain("I didn't cover when you were away");
    expect((again.structured as any).not_covered).toHaveLength(1);
    deps.catchUp = new CatchUpStore({ file: h.file, ownerIds: [OWNER_CLIENT], now: () => h.clock.t, onError: () => {} });   // a restart: the memory of the answer is gone
    const after = await h.call({ repeat: true, format: "text" });
    expect(after.text).toContain("I can't tell what was left out of that recap.");
  });
  it("T4: absences from before the bookmark are cut at it: day 1's stretch that straddles the bookmark starts at the bookmark and drops its count", async () => {
    const { h, other, st } = setup();
    for (const t of [B - 2 * H, B + H, B + 2 * H, B + 3 * H, B + 4 * H, B + 5 * H]) { h.clock.t = t; await other(); }
    h.clock.t += 5 * MIN;
    const s = st(await h.call({}));
    const earlier = s.not_covered.find((n: any) => n.kind === "earlier_away");
    expect(earlier).toEqual({ from: new Date(B).toISOString(), to: new Date(B + H).toISOString(), kind: "earlier_away", clamped: true });
  });
  it("T5: four absences after a night and three items: voice says ONE sentence for all of them and still speaks the top item; text keeps every stretch", async () => {
    const { h, other, stay, st } = setup();
    await stay(B - H, B + 50 * MIN);
    for (let i = 0; i < 5; i++) { h.clock.t += 40 * MIN; await other(); }   // five breaks of 40 min: four are kept, the oldest is merged
    h.clock.t += MIN;
    const voice = await h.call({ format: "voice" });
    expect(voice.text.match(/I didn't cover/g)).toHaveLength(1);
    expect(voice.text).toMatch(/I didn't cover \d+ earlier stretches, back to [^;]+; say since \d+h for that\./);
    expect(voice.text).toContain("deps-check");
    const text = await h.call({ format: "text" });
    expect(text.text.match(/I didn't cover/g)!.length).toBe((st(text).not_covered as unknown[]).length);
    expect(text.text).not.toContain("1 earlier times");
  });
  it("T7: bookmark 10 days old and no absence: the week limit is said, the stretch is not presented as all the time since the bookmark", async () => {
    const { h, st } = setup();
    h.clock.t = B + 10 * D;
    const r = await h.call({ format: "text" });
    expect(r.text).toContain("Anything older than a week isn't covered.");
    expect(r.text).not.toContain("the time since you last caught up");
    expect(st(r).not_covered).toEqual([{ from: new Date(h.clock.t - 7 * D).toISOString(), to: new Date(h.clock.t - 12 * H).toISOString(), kind: "since_bookmark", clamped: true }]);
  });
  it("T10: covers says complete false when a read failed, true when none did", async () => {
    const ok = setup(), bad = setup({ fail: ["/mail"] });
    for (const x of [ok, bad]) { await x.stay(B - H, B + 2 * H); x.h.clock.t += 3 * H; }
    expect(ok.st(await ok.h.call({})).covers.complete).toBe(true);
    const b = bad.st(await bad.h.call({}));
    expect(b.unavailable.length).toBeGreaterThan(0);
    expect(b.covers.complete).toBe(false);
  });
  it("T11: an away window after an event-log reset keeps log_reset and logs it", async () => {
    const { h, stay, st } = setup();
    h.store.begin(SCOPE, { from: { seq: 0, at: B - H }, through: { seq: 99_999, at: B }, answered_at: h.clock.t }); h.touch();
    await stay(B - H, B + 2 * H); h.clock.t += 3 * H;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = st(await h.call({}));
      expect(s.window.source).toBe("away");
      expect(s.window.log_reset).toBe(true);
      expect(s.bookmark.reason).toBe("event log reset");
      expect(spy.mock.calls.some((c) => /event log was reset/.test(String(c[0])))).toBe(true);
    } finally { spy.mockRestore(); }
  });
  it("T13: the 48 hour weekend says where it starts in the text (absolute UTC) and in voice (relative)", async () => {
    const { h, stay } = setup();
    await stay(B - H, B + 2 * H);
    h.clock.t += 48 * H;
    const text = await h.call({ format: "text" }), voice = await h.call({ format: "voice" });
    expect(text.text).toMatch(/This covers (Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d+ [A-Z][a-z]{2} \d\d:\d\d UTC to now\./);
    expect(voice.text).toContain("Since you stepped away 2 days ago");
  });
  it("V2a: answer 1 is not delivered, 11 min later answer 2 is given, a repeat picks answer 1 and still names the night", async () => {
    const { h, other, stay } = setup();
    await stay(B - H, B + 50 * MIN);
    h.clock.t += 10 * H; await other();
    h.clock.t += 35 * MIN;
    const one = await h.bare({ format: "text" });                        // not delivered: nothing touches the scope
    expect(one.text).toContain("I didn't cover when you were away");
    h.clock.t += 11 * MIN;
    await h.bare({ format: "text" });                                    // answer 2 (answer 1 committed unconfirmed by the timer)
    const again = await h.bare({ repeat: true, format: "text" });
    expect(again.text).toContain("I didn't cover when you were away");
    expect(again.text).not.toContain("I can't tell what was left out");
  });
  it("V2b: two catch_ups 2 min apart with no new events: the pending keeps the old window, and a repeat still names the night", async () => {
    const { h, other, stay } = setup();
    await stay(B - H, B + 50 * MIN);
    h.clock.t += 10 * H; await other();
    h.clock.t += 35 * MIN;
    await h.bare({ format: "text" });
    h.clock.t += 2 * MIN;
    await h.bare({ format: "text" });
    const again = await h.bare({ repeat: true, format: "text" });
    expect(again.text).toContain("I didn't cover when you were away");
    expect(again.text).not.toContain("I can't tell what was left out");
  });
  it("V3: covers.complete is false when an agent's transcript could not be read", async () => {
    const { h, stay, st } = setup({ fail: ["/transcript"] });
    await stay(B - H, B + 2 * H); h.clock.t += 3 * H;
    const s = st(await h.call({}));
    expect(s.truncated.moving_unchecked.length).toBeGreaterThan(0);
    expect(s.covers.complete).toBe(false);
  });
  it("V4: a 9 day old bookmark, a calm week of presence and one recent absence: the week limit is said", async () => {
    const { h, deps, st } = setup();
    h.clock.t = B + 9 * D;
    const now = h.clock.t;
    fs.writeFileSync(path.join(h.dir, "recap-marks.json"), JSON.stringify({ version: 1, scopes: [{ key: "owner", last_call_at: now - 3 * H, tracking_from: B - H, absences: [], heard: {}, updated_at: now }] }), { mode: 0o600 });
    const fresh = new RecapMarks({ file: path.join(h.dir, "recap-marks.json"), ownerIds: [OWNER_CLIENT], now: () => h.clock.t, onError: () => {} });
    deps.recapMarks = fresh;
    const r = await h.call({ format: "text" });
    expect(st(r).window.source).toBe("away");
    expect(r.text).toContain("Anything older than a week isn't covered.");
  });
  it("V6: the since said for a stretch reaches it when asked 3 minutes later, and the 7 day limit holds", () => {
    const now = B;
    expect(sinceFor(now, now - 10 * H)).toBe("11h");
    expect(sinceFor(now, now - 7 * D + 5 * MIN)).toBe("7d");
    expect(sinceFor(now, now - 7 * D - MIN)).toBeUndefined();
    expect(sinceFor(now, now - 2 * D - 20 * H)).toBe("3d");
  });
  it("V7: a bookmark window capped at a week has cut (week_cap) at level 2, with the marks off", async () => {
    const { h, deps } = setup();
    const file = path.join(h.dir, "recap-marks.json");
    fs.writeFileSync(file, "garbage", { mode: 0o600 });
    deps.recapMarks = new RecapMarks({ file, ownerIds: [OWNER_CLIENT], now: () => h.clock.t, onError: () => {} });
    h.clock.t = B + 10 * D;
    const s = (await h.call({ format: "text" })).structured as any;
    expect(s.window.capped_at_week).toBe(true);
    expect(s.cut).toMatchObject({ reason: "week_cap" });
  });
});
