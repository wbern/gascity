// Recap S2 (gcw-y4n74), catch_up at GC_MCP_RECAP_LEVEL 2: the window starts where the newest absence began, not at an old bookmark.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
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
  return { h, marks, lines, other, st };
}

describe("level 2 window", () => {
  it("bookmark 2d18h old, absence 3h: the window starts at the absence, not at the bookmark (acceptance 1)", async () => {
    const { h, other, st } = setup();
    h.clock.t = B + 2 * D + 18 * H - 3 * H;
    await other();                                   // the last call before the absence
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
    const { h, other, st } = setup();
    h.clock.t = B - 5 * H; await other();
    h.clock.t = B - 3 * H; await other();            // an absence that ended before the bookmark
    h.clock.t = B + H;
    const r = st(await h.call({ format: "text" }));
    expect(r.window.source).toBe("bookmark");
    expect(r.window.from.at).toBe(B);
  });
  it("a 48 hour weekend is fully covered and the answer says where it starts (acceptance 2)", async () => {
    const { h, other, st } = setup();
    h.clock.t = B + 10 * MIN; await other();
    const left = h.clock.t;
    h.clock.t += 48 * H;
    const r = st(await h.call({ format: "voice" }));
    expect(r.window.from.at).toBe(left);
    expect(r.covers).toEqual({ from: new Date(left).toISOString(), to: new Date(h.clock.t).toISOString() });
    expect(r.cut).toBeUndefined();
    expect(r.headline).toContain("Since you stepped away 2 days ago");
  });
  it("send, then catch_up two minutes later after a night: the window covers the night", async () => {
    const { h, other, st } = setup();
    h.clock.t = B + 20 * MIN; await other();
    const left = h.clock.t;
    h.clock.t += 10 * H; await other();              // the send in the morning: the wrapper pushes the night here
    h.clock.t += 2 * MIN;
    const r = st(await h.call({}));
    expect(r.window.source).toBe("away");
    expect(r.window.from.at).toBe(left);
  });
  it("night, a morning call, then 35 minutes with no request at all: the window is the 35 minutes and the night is named as not covered (acceptance 3)", async () => {
    const { h, other, st } = setup();
    h.clock.t = B + 20 * MIN; await other();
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
    expect(st(await h.call({ format: "voice" })).window.from.at).toBeGreaterThan(0);
  });
  it("four absences after a night: the evicted night is merged into one range, never dropped (G3)", async () => {
    const { h, other, st } = setup();
    h.clock.t = B + 20 * MIN; await other();
    h.clock.t += 10 * H; await other();              // the night
    for (let i = 0; i < 5; i++) { h.clock.t += 40 * MIN; await other(); }
    h.clock.t += 5 * MIN;
    const s = st(await h.call({}));
    expect(s.not_covered.filter((n: any) => n.kind === "away")).toHaveLength(3);
    const earlier = s.not_covered.find((n: any) => n.kind === "earlier_away");
    expect(earlier).toMatchObject({ merged: 2 });
    // the night is inside the merged range
    expect(Date.parse(earlier.from)).toBeLessThanOrEqual(B + 20 * MIN);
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
    const { h, other, st } = setup();
    h.clock.t = B + H; await other();
    h.clock.t += 9 * D;
    const r = await h.call({ format: "text" });
    const s = st(r);
    expect(s.window.capped_at_week).toBe(true);
    expect(s.window.from.at).toBe(h.clock.t - 7 * D);
    expect(s.cut).toMatchObject({ reason: "week_cap" });
    expect(r.text).toContain("Anything older than a week isn't covered.");
  });
  it("since overrides the marks", async () => {
    const { h, other, st } = setup();
    h.clock.t = B + H; await other(); h.clock.t += 5 * H;
    const s = st(await h.call({ since: "30m" }));
    expect(s.window.source).toBe("since");
    expect(s.window.from.at).toBe(h.clock.t - 30 * MIN);
  });
  it("sets a pending for an away window; commit moves the bookmark to its end (E4)", async () => {
    const { h, other, st } = setup();
    h.clock.t = B + 2 * H; await other(); h.clock.t += 3 * H;
    const s = st(await h.call({}));
    expect(s.bookmark.pending_set).toBe(true);
    expect(h.state().pending).toMatchObject({ through: { at: h.clock.t } });
    h.touch();
    expect(h.state().committed!.at).toBe(h.clock.t);
  });
  it("the unconfirmed prefix applies to an away window", async () => {
    const { h, other } = setup({ bookmark: "unconfirmed" });
    h.clock.t = B + 2 * H; await other(); h.clock.t += 3 * H;
    expect((await h.call({ format: "text" })).text).toMatch(/Earlier recap may be unheard/);
  });
  it("a stored gap is cleared on commit, with a note when part of it lay before the window (E4)", async () => {
    const { h, other, st } = setup();
    h.store.begin(SCOPE, { from: { seq: 0, at: B - H }, through: { seq: 120, at: B + H }, answered_at: h.clock.t, gap_next: { add: { from: { seq: 100, at: B }, to: { seq: 110, at: B + 30 * MIN } } } });
    h.touch();
    expect(h.state().gap).not.toBeNull();
    h.clock.t = B + 3 * H; await other(); h.clock.t += 2 * H;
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
      for (const x of [a, b]) { x.h.clock.t = B + 2 * H; await x.other(); x.h.clock.t += 3 * H; }
      const ra = await a.h.call({ format: "text" }), rb = await b.h.call({ format: "text" });
      expect(rb.text).toBe(ra.text.replace(a.h.dir, b.h.dir));
      expect(JSON.stringify(rb.structured)).toBe(JSON.stringify(ra.structured));
    } finally { fs.chmodSync(b.h.dir, 0o700); }
  });
  it("a clock that steps back does not invent an absence", async () => {
    const { h, other, st } = setup();
    h.clock.t = B + H; await other();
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
