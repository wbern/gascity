// Catch-up bookmark, slice 2: the store and its transitions (pending, commit, the lazy ten-minute timer, the gap arithmetic), against a fake clock and a real catch-up-state.json.
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CatchUpStore, MAX_SCOPES, OWNER_SCOPE, PENDING_TTL_MS, scopeKey, type GapNext, type Mark, type PendingWindow } from "../src/catch-up-state.js";

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const MIN = 60_000;
const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-")); dirs.push(d); return d; };

const m = (seq: number, at = T0): Mark => ({ seq, at });
const win = (from: number, through: number, answeredAt = T0, gap_next?: GapNext): PendingWindow => ({ from: m(from), through: m(through), answered_at: answeredAt, ...(gap_next ? { gap_next } : {}) });

function setup(opts: { file?: string; ownerIds?: string[] } = {}) {
  const file = opts.file ?? path.join(tmp(), "catch-up-state.json");
  const clock = { t: T0 };
  const errors: string[] = [];
  const open = () => new CatchUpStore({ file, ownerIds: opts.ownerIds ?? ["claude", "gpt"], now: () => clock.t, onError: (e) => errors.push(e) });
  return { file, clock, errors, open, store: open() };
}

describe("catch-up store: commit transitions", () => {
  it("a touch commits the pending window as confirmed, and the committed seq is the window's through", () => {
    const { store } = setup();
    expect(store.begin("owner", win(10, 50))).toBe(true);
    expect(store.get("owner").pending).toEqual(win(10, 50));
    expect(store.get("owner").committed).toBeNull();
    store.touch("owner", { tool: "briefing", page: false });
    expect(store.get("owner")).toEqual({ committed: m(50), pending: null, last_recap: { from: m(10), through: m(50), confirmed: true }, gap: null });
  });

  it("a catch_up call without a page token commits nothing; with a page token it commits confirmed", () => {
    const { store } = setup();
    store.begin("owner", win(10, 50));
    store.touch("owner", { tool: "catch_up", page: false });
    expect(store.get("owner").pending).not.toBeNull();
    expect(store.get("owner").committed).toBeNull();
    store.touch("owner", { tool: "catch_up", page: true });
    expect(store.get("owner").committed).toEqual(m(50));
    expect(store.get("owner").last_recap?.confirmed).toBe(true);
  });

  it("a touch with nothing pending writes nothing", () => {
    const { store, file } = setup();
    store.touch("owner", { tool: "briefing", page: false });
    expect(fs.existsSync(file)).toBe(false);
  });

  it("with nothing else, the next access of any kind commits it unconfirmed after ten minutes, before doing anything else", () => {
    for (const access of ["get", "touch-catch-up", "begin"] as const) {
      const { store, clock } = setup();
      store.begin("owner", win(10, 50));
      clock.t += PENDING_TTL_MS - 1;
      expect(store.get("owner").pending).not.toBeNull();
      clock.t += 1;
      if (access === "touch-catch-up") store.touch("owner", { tool: "catch_up", page: false });
      else if (access === "begin") store.begin("owner", win(50, 90, clock.t));
      const s = store.get("owner");
      expect(s.committed, access).toEqual(m(50));
      expect(s.last_recap, access).toEqual({ from: m(10), through: m(50), confirmed: false });
      if (access === "begin") expect(s.pending).toEqual(win(50, 90, clock.t));
      else expect(s.pending, access).toBeNull();
    }
  });

  it("two overlapping begins keep the larger window, and a later smaller window never lowers committed", () => {
    const { store } = setup();
    store.begin("owner", win(10, 50));
    store.begin("owner", win(10, 40));
    expect(store.get("owner").pending).toEqual(win(10, 50));
    store.touch("owner", { tool: "x", page: false });
    expect(store.get("owner").committed).toEqual(m(50));
    store.begin("owner", win(10, 40));
    store.touch("owner", { tool: "x", page: false });
    const s = store.get("owner");
    expect(s.committed).toEqual(m(50));
    expect(s.last_recap).toEqual({ from: m(10), through: m(40), confirmed: true });
  });

  it("the larger window carries its own from and answered_at when the second begin is the larger", () => {
    const { store, clock } = setup();
    store.begin("owner", win(10, 40, T0));
    clock.t += MIN;
    store.begin("owner", win(30, 60, clock.t));
    expect(store.get("owner").pending).toEqual(win(30, 60, T0 + MIN));
  });

  it("scopes are independent", () => {
    const { store } = setup();
    store.begin("owner", win(10, 50));
    store.touch("client:x", { tool: "briefing", page: false });
    expect(store.get("owner").pending).not.toBeNull();
    expect(store.get("client:x")).toEqual({ committed: null, pending: null, last_recap: null, gap: null });
  });
});

describe("catch-up store: the gap on commit", () => {
  const committedGap = (initial: { from: Mark; to: Mark } | null, next: GapNext | undefined, clock?: (c: { t: number }) => void) => {
    const { store, clock: c } = setup();
    if (initial) { store.begin("owner", win(1, 2, T0, { add: initial })); store.touch("owner", { tool: "x", page: false }); }
    clock?.(c);
    store.begin("owner", win(2, 3, c.t, next));
    store.touch("owner", { tool: "x", page: false });
    return store.get("owner").gap;
  };
  const r = (a: number, b: number) => ({ from: m(a), to: m(b) });

  it("no gap and add: the gap is the added range", () => expect(committedGap(null, { add: r(100, 500) })).toEqual(r(100, 500)));
  it("read_through shrinks the gap's end", () => expect(committedGap(r(100, 500), { read_through: m(300) })).toEqual(r(100, 300)));
  it("read_through at the gap's start clears it", () => expect(committedGap(r(100, 500), { read_through: m(100) })).toBeNull());
  it("add merges with an existing gap into one range", () => expect(committedGap(r(100, 300), { add: r(800, 900) })).toEqual(r(100, 900)));
  it("shrink and clear first, then merge", () => expect(committedGap(r(100, 500), { read_through: m(100), add: r(800, 900) })).toEqual(r(800, 900)));
  it("a pending without gap_next leaves the gap unchanged", () => expect(committedGap(r(100, 500), undefined)).toEqual(r(100, 500)));
  it("read_through without a gap does nothing", () => expect(committedGap(null, { read_through: m(300) })).toBeNull());

  it("a gap whose end is more than seven days old is cleared", () => {
    expect(committedGap({ from: m(100, T0), to: m(500, T0) }, { read_through: m(500) }, (c) => { c.t += 7 * DAY + 1; })).toBeNull();
  });
  it("a gap whose start is more than seven days old is cut to seven days and keeps its seq", () => {
    const g = committedGap({ from: m(100, T0), to: m(500, T0 + 2 * DAY) }, { read_through: m(500, T0 + 2 * DAY) }, (c) => { c.t += 8 * DAY; });
    expect(g).toEqual({ from: { seq: 100, at: T0 + 8 * DAY - 7 * DAY }, to: m(500, T0 + 2 * DAY) });
  });
  it("a gap exactly seven days old stays", () => {
    expect(committedGap({ from: m(100, T0), to: m(500, T0) }, { read_through: m(500) }, (c) => { c.t += 7 * DAY; })).toEqual({ from: m(100, T0), to: m(500, T0) });
  });

  it("begin over a pending merges gap_next: the higher read_through, and one range for the adds; nothing commits", () => {
    const { store } = setup();
    store.begin("owner", win(10, 40, T0, { read_through: m(300), add: r(100, 200) }));
    store.begin("owner", win(10, 60, T0, { read_through: m(250), add: r(500, 600) }));
    const p = store.get("owner");
    expect(p.committed).toBeNull();
    expect(p.gap).toBeNull();
    expect(p.pending).toEqual(win(10, 60, T0, { read_through: m(300), add: r(100, 600) }));
  });
  it("begin over a pending: if either begin has no read_through the merged one has none, and a lone add is kept", () => {
    const { store } = setup();
    store.begin("owner", win(10, 40, T0, { read_through: m(300) }));
    store.begin("owner", win(10, 60, T0, { add: r(500, 600) }));
    expect(store.get("owner").pending).toEqual(win(10, 60, T0, { add: r(500, 600) }));
  });
  it("begin over a pending without any gap_next stays without one", () => {
    const { store } = setup();
    store.begin("owner", win(10, 40));
    store.begin("owner", win(10, 60));
    expect(store.get("owner").pending).toEqual(win(10, 60));
  });
  it("a non-committing access never changes the gap", () => {
    const { store } = setup();
    store.begin("owner", win(1, 2, T0, { add: r(100, 500) }));
    store.touch("owner", { tool: "x", page: false });
    store.begin("owner", win(2, 3, T0, { read_through: m(100) }));
    store.touch("owner", { tool: "catch_up", page: false });
    expect(store.get("owner").gap).toEqual(r(100, 500));
  });
});

describe("catch-up store: persistence and failure", () => {
  it("a restart between begin and the touch keeps the pending, gap_next included", () => {
    const { store, open, file } = setup();
    const w = win(10, 50, T0, { read_through: m(30), add: { from: m(60), to: m(90) } });
    store.begin("owner", w);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const again = open();
    expect(again.get("owner").pending).toEqual(w);
    again.touch("owner", { tool: "x", page: false });
    expect(again.get("owner").committed).toEqual(m(50));
  });

  it("an expired pending commits unconfirmed after a restart", () => {
    const { store, open, clock } = setup();
    store.begin("owner", win(10, 50));
    clock.t += PENDING_TTL_MS;
    expect(open().get("owner").last_recap).toEqual({ from: m(10), through: m(50), confirmed: false });
  });

  it("a corrupt file turns the store off, leaves the file alone and logs one line", () => {
    const file = path.join(tmp(), "catch-up-state.json");
    fs.writeFileSync(file, "{not json", { mode: 0o600 });
    const { store, errors } = setup({ file });
    expect(store.enabled).toBe(false);
    expect(store.begin("owner", win(1, 2))).toBe(false);
    store.touch("owner", { tool: "x", page: false });
    expect(store.get("owner")).toEqual({ committed: null, pending: null, last_recap: null, gap: null });
    expect(fs.readFileSync(file, "utf8")).toBe("{not json");
    expect(errors).toHaveLength(1);
  });

  it("a 0644 file is refused the same way", () => {
    const file = path.join(tmp(), "catch-up-state.json");
    fs.writeFileSync(file, JSON.stringify({ version: 1, scopes: [] }));
    fs.chmodSync(file, 0o644);
    const { store, errors } = setup({ file });
    expect(store.enabled).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify({ version: 1, scopes: [] }));
    expect(errors).toHaveLength(1);
  });

  it("a file that does not match the schema is refused, never repaired", () => {
    const file = path.join(tmp(), "catch-up-state.json");
    fs.writeFileSync(file, JSON.stringify({ version: 2, scopes: [] }), { mode: 0o600 });
    expect(setup({ file }).store.enabled).toBe(false);
  });

  // Rewritten for gcw-e2p74: a failed save no longer turns the store off; the bookmark stays in memory and the next change saves again.
  it("an unwritable file degrades the store to memory, keeps the earlier state on disk, logs once, and recovers with no restart", () => {
    const dir = tmp();
    const { store, errors, file, open } = setup({ file: path.join(dir, "catch-up-state.json") });
    store.begin("owner", win(1, 2));
    const before = fs.readFileSync(file, "utf8");
    const real = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (String(to) === file) throw Object.assign(new Error("EACCES"), { code: "EACCES" }); return real(from, to); });
    try {
      expect(store.begin("owner", win(2, 3))).toBe(true);
      expect(store.begin("owner", win(3, 4))).toBe(true);
      expect(store.enabled).toBe(true);
      expect(store.degraded).toBe(true);
      expect(store.get("owner").pending).not.toBeNull();
      expect(errors).toEqual(["catch up is memory-only: permission was denied (EACCES) writing catch-up-state.json"]);
      expect(fs.readFileSync(file, "utf8")).toBe(before);
      spy.mockImplementation(real);
      expect(store.begin("owner", win(4, 5))).toBe(true);
      expect(store.degraded).toBe(false);
      expect(errors).toEqual([errors[0], "catch up is saved again"]);
      expect(open().get("owner").pending).not.toBeNull();
    } finally { spy.mockRestore(); }
  });

  it("keeps the 32 most recently updated of 40 scopes, and the file stays under 10 KB", () => {
    const { store, clock, file, open } = setup();
    for (let i = 0; i < 40; i++) { clock.t += 1000; store.begin(`client:c${i}`, win(i, i + 1_000_000, clock.t, { add: { from: m(i), to: m(i + 5) } })); }
    expect(fs.statSync(file).size).toBeLessThan(10_000);
    const again = open();
    for (let i = 0; i < 8; i++) expect(again.get(`client:c${i}`).pending, `c${i}`).toBeNull();
    for (let i = 8; i < 40; i++) expect(again.get(`client:c${i}`).pending, `c${i}`).not.toBeNull();
    expect(JSON.parse(fs.readFileSync(file, "utf8")).scopes).toHaveLength(MAX_SCOPES);
  });

  it("rejects a malformed window instead of storing it", () => {
    const { store } = setup();
    expect(() => store.begin("owner", { from: m(1), through: m(-1), answered_at: T0 })).toThrow();
    expect(() => store.begin("owner", { ...win(1, 2), extra: 1 } as PendingWindow)).toThrow();
  });
});

describe("catch-up scope key", () => {
  const owners = ["claude-static", "chatgpt-static"];
  it("maps both static client ids to owner, so a rotation of one keeps the other's bookmark", () => {
    expect(scopeKey(owners, "claude-static")).toBe(OWNER_SCOPE);
    expect(scopeKey(owners, "chatgpt-static")).toBe(OWNER_SCOPE);
  });
  it("maps any other client id to client:<id>", () => expect(scopeKey(owners, "dcr-abc")).toBe("client:dcr-abc"));
  it("gives no scope to no id or to ?", () => {
    expect(scopeKey(owners, "")).toBeUndefined();
    expect(scopeKey(owners, undefined)).toBeUndefined();
    expect(scopeKey(owners, "?")).toBeUndefined();
  });
  it("is available on the store, which knows the owner's ids", () => {
    const { store } = setup({ ownerIds: owners });
    expect(store.scopeOf("chatgpt-static")).toBe(OWNER_SCOPE);
    expect(store.scopeOf("?")).toBeUndefined();
  });
  it("an unset owner id (no ChatGPT client) never matches", () => expect(scopeKey(["claude-static", undefined], "x")).toBe("client:x"));
});

describe("catch-up store: confirming a recap and an event log reset", () => {
  it("confirmRecap marks an unconfirmed recap heard, leaves a pending window alone, and does nothing else", () => {
    const { store, clock } = setup();
    store.begin("owner", win(10, 50, clock.t));
    clock.t += PENDING_TTL_MS;                                   // the timer commits it unconfirmed
    store.begin("owner", win(50, 80, clock.t));                  // a newer answer is now pending
    expect(store.get("owner").last_recap).toEqual({ from: m(10), through: m(50), confirmed: false });
    expect(store.confirmRecap("owner")).toBe(true);
    expect(store.get("owner")).toMatchObject({ last_recap: { through: m(50), confirmed: true }, committed: m(50), pending: { through: m(80) } });
    expect(store.confirmRecap("owner")).toBe(false);             // already heard
    expect(store.confirmRecap("nobody")).toBe(false);
  });

  it("confirmRecap runs the ten-minute timer first, so an expired pending becomes the recap that is confirmed", () => {
    const { store, clock } = setup();
    store.begin("owner", win(10, 50, clock.t));
    clock.t += PENDING_TTL_MS;
    expect(store.confirmRecap("owner")).toBe(true);
    expect(store.get("owner")).toMatchObject({ pending: null, committed: m(50), last_recap: { confirmed: true } });
  });

  it("an event log reset (a lower seq read strictly later) moves the bookmark to the new head; a lower seq read earlier never lowers it", () => {
    const { store } = setup();
    store.begin("owner", { from: m(0, 1), through: m(500, 1000), answered_at: T0 });
    store.touch("owner", { tool: "briefing", page: false });
    store.begin("owner", { from: m(0, 1), through: m(40, 2000), answered_at: T0 });   // the log restarted: seq 40, read later
    store.touch("owner", { tool: "briefing", page: false });
    expect(store.get("owner").committed).toEqual(m(40, 2000));
    store.begin("owner", { from: m(0, 1), through: m(30, 1500), answered_at: T0 });   // an older, concurrent answer
    store.touch("owner", { tool: "briefing", page: false });
    expect(store.get("owner").committed).toEqual(m(40, 2000));
  });
});
