// Recap S2: the recap-marks store (src/recap-marks.ts): bounds, absences, eviction merge, resilience, scope keys.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AWAY_GAP_MS, MAX_ABSENCES, MAX_HEARD, RecapMarks } from "../src/recap-marks.js";

const MIN = 60_000, H = 3_600_000, T0 = Date.UTC(2027, 0, 1, 12, 0, 0);
const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
function make(o: { file?: string; clock?: { t: number } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marks-")); dirs.push(dir);
  const file = o.file ?? path.join(dir, "recap-marks.json");
  const clock = o.clock ?? { t: T0 }, lines: string[] = [];
  const open = () => new RecapMarks({ file, ownerIds: ["owner-client", "chatgpt-client"], now: () => clock.t, onError: (m) => lines.push(m) });
  return { marks: open(), open, file, clock, lines, dir };
}

describe("absences", () => {
  it("a gap of 30 minutes or more between two calls is an absence; a shorter one is not", () => {
    const { marks } = make();
    marks.present("owner", T0);
    marks.present("owner", T0 + AWAY_GAP_MS - 1);
    expect(marks.view("owner")!.absences).toEqual([]);
    marks.present("owner", T0 + AWAY_GAP_MS - 1 + AWAY_GAP_MS);
    expect(marks.view("owner")!.absences).toEqual([{ from: T0 + AWAY_GAP_MS - 1, to: T0 + 2 * AWAY_GAP_MS - 1 }]);
  });
  it("an end of a long call only moves the last call forward: a long wait is presence", () => {
    const { marks } = make();
    marks.present("owner", T0);
    marks.present("owner", T0 + 40 * MIN, true);
    marks.present("owner", T0 + 50 * MIN);
    expect(marks.view("owner")!.absences).toEqual([]);
  });
  it("a clock that steps back resyncs and never records an absence", () => {
    const { marks } = make();
    marks.present("owner", T0);
    marks.present("owner", T0 - 5 * H);
    marks.present("owner", T0 - 5 * H + MIN);
    expect(marks.view("owner")!.absences).toEqual([]);
  });
  it("keeps four absences newest first and merges the evicted ones into one earlier range (G3)", () => {
    const { marks } = make();
    let t = T0; marks.present("owner", t);
    for (let i = 0; i < MAX_ABSENCES + 2; i++) { t += (i === 0 ? 8 : 1) * H; marks.present("owner", t); }
    const v = marks.view("owner")!;
    expect(v.absences).toHaveLength(MAX_ABSENCES);
    expect(v.absences[0].to).toBe(t);
    expect(v.earlier).toEqual({ from: T0, to: T0 + 9 * H, merged: 2 });
  });
  it("one scope never reads another", () => {
    const { marks } = make();
    marks.present("client:other", T0); marks.present("client:other", T0 + H);
    marks.present("owner", T0);
    expect(marks.view("owner")!.absences).toEqual([]);
    expect(marks.view("client:other")!.absences).toHaveLength(1);
    expect(marks.scopeOf("owner-client")).toBe("owner"); expect(marks.scopeOf("chatgpt-client")).toBe("owner"); expect(marks.scopeOf("x")).toBe("client:x"); expect(marks.scopeOf("?")).toBeUndefined();
  });
  it("T14: a clock that was hours ahead: an absence that starts after the corrected time is dropped, one that straddles it is cut there, and the next save is not throttled", () => {
    const { marks, file } = make();
    marks.present("owner", T0); marks.present("owner", T0 + 2 * H); marks.present("owner", T0 + 4 * H);   // two absences, the newest ends at T0 + 4 h
    expect(marks.view("owner")!.absences).toHaveLength(2);
    marks.present("owner", T0 + H);                                                                     // the clock stepped back to T0 + 1 h
    expect(marks.view("owner")!.absences).toEqual([{ from: T0, to: T0 + H }]);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).scopes[0]).toMatchObject({ last_call_at: T0 + H, absences: [{ from: T0, to: T0 + H }] });
    marks.present("owner", T0 + H + 45 * MIN);                                                           // an absence after the step is recorded and saved at once
    expect(JSON.parse(fs.readFileSync(file, "utf8")).scopes[0].absences).toEqual([{ from: T0 + H, to: T0 + H + 45 * MIN }, { from: T0, to: T0 + H }]);
  });
  it("U1: night, first call, a 3 s step back, a second call 1 s later: the night is kept (cut at the corrected time), never dropped; so is an earlier range", () => {
    const { marks } = make();
    marks.present("owner", T0);
    marks.present("owner", T0 + 10 * H);                                   // the first call after the night records it, to = T0 + 10 h
    marks.present("owner", T0 + 10 * H - 2_000);                           // the clock was corrected back by 3 s; this call comes 1 s later
    expect(marks.view("owner")!.absences).toEqual([{ from: T0, to: T0 + 10 * H - 2_000 }]);
    const m = make();
    let t = T0; m.marks.present("owner", t);
    for (let i = 0; i < 6; i++) { t += (i === 0 ? 8 : 1) * H; m.marks.present("owner", t); }   // six absences: two merge into `earlier`
    m.marks.present("owner", t - 2_000);
    expect(m.marks.view("owner")!.earlier).toMatchObject({ from: T0, merged: 2 });
  });
  it("prunes what is older than seven days", () => {
    const { marks, clock } = make();
    marks.present("owner", T0); marks.present("owner", T0 + H); marks.heard("owner", "s1", T0);
    clock.t = T0 + 8 * 86_400_000;
    expect(marks.view("owner")!.absences).toEqual([]);
    marks.present("owner", clock.t);
    expect(marks.heardAt("owner", "s1")).toBeUndefined();
  });
});

describe("heard", () => {
  it("only moves forward and keeps at most 100 sessions, evicting the oldest", () => {
    const { marks } = make();
    marks.heard("owner", "s1", T0 + 10); marks.heard("owner", "s1", T0 + 5);
    expect(marks.heardAt("owner", "s1")).toBe(T0 + 10);
    for (let i = 0; i < MAX_HEARD + 5; i++) marks.heard("owner", `x${i}`, T0 + 100 + i);
    expect(marks.heardAt("owner", "s1")).toBeUndefined();
    expect(marks.heardAt("owner", `x${MAX_HEARD + 4}`)).toBe(T0 + 100 + MAX_HEARD + 4);
  });
});

describe("file", () => {
  it("is 0600, survives a restart, stays bounded (32 scopes x 100 marks under 300 KB)", () => {
    const m = make();
    // A prepared worst-case file, loaded, then one real save: 32 x 100 synced writes would time the test out.
    const heard = (s: number) => Object.fromEntries(Array.from({ length: MAX_HEARD }, (_, i) => [`session-${"x".repeat(30)}${i}`, T0 + s + i]));
    const scopes = Array.from({ length: 32 }, (_, s) => ({ key: `client:c${s}`, last_call_at: T0 + s, tracking_from: T0, absences: [], heard: heard(s), updated_at: T0 + s }));
    fs.writeFileSync(m.file, JSON.stringify({ version: 1, scopes }), { mode: 0o600 });
    const marks = m.open();
    expect(marks.enabled).toBe(true);
    marks.present("owner", T0); marks.present("owner", T0 + H);
    expect(fs.statSync(m.file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(m.file).size).toBeLessThan(300_000);
    const saved = JSON.parse(fs.readFileSync(m.file, "utf8")).scopes;
    expect(saved.length).toBe(32);
    expect(m.open().view("owner")!.absences).toHaveLength(1);
  });
  it("a corrupt file turns the marks off: untouched, one line, no writes", () => {
    const m = make(); fs.writeFileSync(m.file, "{not json", { mode: 0o600 });
    const marks = m.open();
    expect(marks.enabled).toBe(false);
    marks.present("owner", T0); marks.present("owner", T0 + H); marks.heard("owner", "s", T0);
    expect(marks.view("owner")).toBeUndefined();
    expect(fs.readFileSync(m.file, "utf8")).toBe("{not json");
    expect(m.lines.filter((l) => /recap marks are off/.test(l))).toHaveLength(1);
  });
  it("a wrongly permissioned file turns the marks off", () => {
    const m = make(); fs.writeFileSync(m.file, JSON.stringify({ version: 1, scopes: [] }), { mode: 0o644 });
    expect(m.open().enabled).toBe(false);
  });
  it("a save failure keeps memory, logs once, and logs the recovery once", () => {
    const m = make();
    const dir = path.join(m.dir, "sub"); fs.mkdirSync(dir);
    const file = path.join(dir, "recap-marks.json");
    const mm = make({ file, clock: m.clock });
    fs.chmodSync(dir, 0o500);
    mm.marks.present("owner", T0); mm.marks.present("owner", T0 + H); mm.marks.present("owner", T0 + 3 * H);
    if (process.getuid?.() !== 0) { expect(mm.marks.degraded).toBe(true); expect(mm.lines.filter((l) => /memory-only/.test(l))).toHaveLength(1); }
    expect(mm.marks.view("owner")!.absences).toHaveLength(2);
    fs.chmodSync(dir, 0o700);
    mm.marks.present("owner", T0 + 5 * H);
    expect(mm.marks.degraded).toBe(false);
    expect(mm.lines.filter((l) => /saved again/.test(l))).toHaveLength(process.getuid?.() === 0 ? 0 : 1);
  });
  it("coalesces: a call a minute later does not rewrite the file, a new absence does", () => {
    const m = make();
    m.marks.present("owner", T0);
    const a = fs.statSync(m.file).mtimeMs;
    m.marks.present("owner", T0 + 10_000);
    expect(JSON.parse(fs.readFileSync(m.file, "utf8")).scopes[0].last_call_at).toBe(T0);
    m.marks.present("owner", T0 + 2 * H);
    expect(JSON.parse(fs.readFileSync(m.file, "utf8")).scopes[0].absences).toHaveLength(1);
    expect(a).toBeGreaterThan(0);
  });
});

describe("the save clocks stay bounded (memory only, between restarts)", () => {
  it("a session id or client id seen once does not stay in memory: both clocks are capped", () => {
    const { marks } = make();
    const clocks = marks as unknown as { heardSavedAt: Map<string, number>; savedAt: Map<string, number>; write: () => void };
    clocks.write = () => {};   // not about the disk: 8,000 real saves took over a minute
    for (let i = 0; i < 4_000; i++) marks.heard("owner", `session-${i}`, T0 + i);
    expect(clocks.heardSavedAt.size).toBeLessThanOrEqual(3_200);
    for (let i = 0; i < 4_000; i++) marks.present(`client-${i}`, T0 + i);
    expect(clocks.savedAt.size).toBeLessThanOrEqual(3_200);
    expect(marks.view("client-3999")?.lastCallAt).toBe(T0 + 3_999);   // the marks themselves are unchanged
  });
});
