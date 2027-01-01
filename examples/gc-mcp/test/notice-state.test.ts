// Attention notices, slice 0: the notice-state store and the item contract. The store is its own file (notice-state.json), never reply-state.json,
// so a rolled-back binary keeps loading reply state; a corrupt or unwritable file disables notices only.
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NoticeStore, compareItems, answeredId, needsYouId, NOTICE_RANK, MAX_SUMMARY_CHARS, MAX_OPTIONS, MAX_OPTION_CHARS, type NoticeItem } from "../src/notice-state.js";
import { SendMarkers } from "../src/reply-state.js";
import { PRIVATE_JSON_MAX_BYTES } from "../src/private-json.js";

const T0 = 1_800_000_000_000;
const H1 = `h${"1".repeat(8)}-1111-1111-1111-${"1".repeat(12)}`, H2 = `h${"2".repeat(8)}-2222-2222-2222-${"2".repeat(12)}`, H3 = `h${"3".repeat(8)}-3333-3333-3333-${"3".repeat(12)}`;
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "notice-state-")), "notice-state.json");
const item = (o: Partial<NoticeItem> & Pick<NoticeItem, "handle">): NoticeItem => ({
  id: answeredId(o.handle), kind: "answered", rank: NOTICE_RANK.answered, agent: "Luna", session: "s1", since: T0, ref: "aaaaaaaaaaaa", summary: "the build is green", words: 4, untrusted: true, ...o });
const DAY = 86_400_000;
// The largest-payload eviction test writes ~1000 maximum-size items; CI runners need more than vitest's 5 s default.
const LARGEST_PAYLOAD_TEST_TIMEOUT_MS = 30_000;

describe("item contract", () => {
  it("ids are stable per handle (answered) and per event (needs_you)", () => {
    expect(answeredId(H1)).toBe(`answered:${H1}`);
    expect(needsYouId(42)).toBe("needs_you:42");
  });
  it("needs_you ranks above answered; oldest first within a kind", () => {
    const a = item({ handle: H1, since: T0 + 5 }), b = item({ handle: H2, since: T0 + 1 });
    const q = item({ handle: H3, id: needsYouId(9), kind: "needs_you", rank: NOTICE_RANK.needs_you, since: T0 + 9 });
    expect([a, b, q].sort(compareItems).map((i) => i.id)).toEqual([q.id, b.id, a.id]);
  });
});

describe("NoticeStore", () => {
  it("creates an item unannounced and unseen, and lists it", () => {
    const s = new NoticeStore({ file: tmp(), now: () => T0 });
    expect(s.enabled).toBe(true);
    expect(s.upsert(item({ handle: H1 }), T0 + DAY)).toBe("created");
    expect(s.get(answeredId(H1))).toMatchObject({ announced: false, seen: false, summary: "the build is green" });
    expect(s.unannounced().map((i) => i.id)).toEqual([answeredId(H1)]);
  });

  it("replaces the payload on each refresh until announced, then freezes it", () => {
    const s = new NoticeStore({ file: tmp(), now: () => T0 });
    s.upsert(item({ handle: H1, summary: "first", ref: "111111111111" }), T0 + DAY);
    expect(s.upsert(item({ handle: H1, summary: "second", ref: "222222222222", since: T0 + 10 }), T0 + DAY)).toBe("updated");
    expect(s.get(answeredId(H1))).toMatchObject({ summary: "second", ref: "222222222222", since: T0 + 10 });
    s.announce(answeredId(H1));
    expect(s.upsert(item({ handle: H1, summary: "third", ref: "333333333333" }), T0 + DAY)).toBe("frozen");
    expect(s.get(answeredId(H1))).toMatchObject({ summary: "second", announced: true });
  });

  it("seen implies announced, and a seen item leaves both queues", () => {
    const s = new NoticeStore({ file: tmp(), now: () => T0 });
    s.upsert(item({ handle: H1 }), T0 + DAY);
    s.markSeen(answeredId(H1));
    expect(s.get(answeredId(H1))).toMatchObject({ announced: true, seen: true });
    expect(s.unannounced()).toEqual([]);
    expect(s.unseen()).toEqual([]);
  });

  it("an announced item stays in the unseen queue (the whos_next recovery path)", () => {
    const s = new NoticeStore({ file: tmp(), now: () => T0 });
    s.upsert(item({ handle: H1 }), T0 + DAY);
    s.announce(answeredId(H1));
    expect(s.unannounced()).toEqual([]);
    expect(s.unseen().map((i) => i.id)).toEqual([answeredId(H1)]);
  });

  it("a new send to the same session drops the older handle's unannounced item, never an announced one", () => {
    const s = new NoticeStore({ file: tmp(), now: () => T0 });
    s.upsert(item({ handle: H1 }), T0 + DAY);
    s.upsert(item({ handle: H2, session: "s2" }), T0 + DAY);
    s.announce(answeredId(H2));
    s.supersedeOlder("s1", H3, () => true);
    expect(s.get(answeredId(H1))).toBeUndefined();
    s.supersedeOlder("s2", H3, () => true);
    expect(s.get(answeredId(H2))).toBeDefined();
  });

  it("restart keeps announced and seen", () => {
    const file = tmp();
    const a = new NoticeStore({ file, now: () => T0 });
    a.upsert(item({ handle: H1 }), T0 + DAY);
    a.upsert(item({ handle: H2, session: "s2" }), T0 + DAY);
    a.announce(answeredId(H1));
    a.markSeen(answeredId(H2));
    const b = new NoticeStore({ file, now: () => T0 });
    expect(b.get(answeredId(H1))).toMatchObject({ announced: true, seen: false });
    expect(b.get(answeredId(H2))).toMatchObject({ announced: true, seen: true });
  });

  it("writes atomically with mode 0600 and leaves no temp file behind", () => {
    const file = tmp();
    new NoticeStore({ file, now: () => T0 }).upsert(item({ handle: H1 }), T0 + DAY);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["notice-state.json"]);
  });

  it("entries expire with their handle", () => {
    let t = T0;
    const file = tmp();
    const s = new NoticeStore({ file, now: () => t });
    s.upsert(item({ handle: H1 }), T0 + 1000);
    s.advanceCursor(H1, "aaaaaaaaaaaa", T0, T0 + 1000);
    t = T0 + 1000;
    expect(s.get(answeredId(H1))).toBeUndefined();
    expect(s.cursor(H1)).toBeUndefined();
    expect(new NoticeStore({ file, now: () => t }).unseen()).toEqual([]);
  });

  it("is capped at 1000 entries, evicting the oldest", () => {
    const s = new NoticeStore({ file: tmp(), now: () => T0 });
    for (let i = 0; i < 1005; i++) s.upsert(item({ handle: `h${String(i).padStart(8, "0")}-0000-0000-0000-000000000000`, since: T0 + i }), T0 + DAY);
    expect(s.size).toBe(1000);
    expect(s.get(answeredId(`h${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}`))).toBeUndefined();
    expect(s.get(answeredId(`h${String(1004).padStart(8, "0")}-0000-0000-0000-000000000000`))).toBeDefined();
  });

  it("a corrupt file disables notices and is left untouched; nothing throws", () => {
    const file = tmp();
    fs.writeFileSync(file, "{not json", { mode: 0o600 });
    const errors: string[] = [];
    const s = new NoticeStore({ file, now: () => T0, onError: (m) => errors.push(m) });
    expect(s.enabled).toBe(false);
    expect(s.upsert(item({ handle: H1 }), T0 + DAY)).toBe("disabled");
    expect(s.unannounced()).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe("{not json");
    expect(errors).toHaveLength(1);
  });

  it("a file with a wrong shape or loose permissions disables notices", () => {
    const shape = tmp();
    fs.writeFileSync(shape, JSON.stringify({ version: 1, items: [{ id: 1 }], cursors: [] }), { mode: 0o600 });
    expect(new NoticeStore({ file: shape, onError: () => {} }).enabled).toBe(false);
    const loose = tmp();
    fs.writeFileSync(loose, JSON.stringify({ version: 1, items: [], cursors: [] }), { mode: 0o644 });
    expect(new NoticeStore({ file: loose, onError: () => {} }).enabled).toBe(false);
  });

  // Rewritten for gcw-e2p74: a failed SAVE used to turn notices off until a restart; now it degrades to memory and the next commit saves again.
  // A bad LOAD (above) still turns them off and never writes.
  it("a failed save keeps notices working from memory, logs once, and recovers on the next commit with no restart", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notice-state-"));
    const file = path.join(dir, "notice-state.json");
    const errors: string[] = [];
    const s = new NoticeStore({ file, now: () => T0, onError: (m) => errors.push(m) });
    const real = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (String(to) === file) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); return real(from, to); });
    try {
      expect(s.enabled).toBe(true);
      expect(s.upsert(item({ handle: H1 }), T0 + DAY)).toBe("created");
      expect(s.upsert(item({ handle: H2 }), T0 + DAY)).toBe("created");
      expect(s.enabled).toBe(true);
      expect(s.degraded).toBe(true);
      expect(s.get(answeredId(H1))).toBeDefined();
      expect(errors).toEqual(["attention notices are memory-only: the disk is full (ENOSPC) writing notice-state.json"]);
      spy.mockImplementation(real);
      expect(s.markSeen(answeredId(H1))).toBe(true);
      expect(s.degraded).toBe(false);
      expect(errors).toHaveLength(2);
      expect(errors[1]).toBe("attention notices are saved again");
      const restored = new NoticeStore({ file, now: () => T0, onError: () => {} });
      expect(restored.get(answeredId(H1))).toMatchObject({ seen: true });
      expect(restored.get(answeredId(H2))).toBeDefined();
    } finally { spy.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("a corrupt notice-state.json leaves reply-state.json (and a rolled-back binary) untouched", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notice-state-"));
    const replyFile = path.join(dir, "reply-state.json"), noticeFile = path.join(dir, "notice-state.json");
    const markers = new SendMarkers({ file: replyFile, now: () => T0 });
    const handle = markers.create("claude", "s1", T0);
    fs.writeFileSync(noticeFile, "garbage", { mode: 0o600 });
    expect(new NoticeStore({ file: noticeFile, onError: () => {} }).enabled).toBe(false);
    expect(new SendMarkers({ file: replyFile, now: () => T0 }).resolve("claude", handle)).toMatchObject({ session: "s1" });
    const saved = JSON.parse(fs.readFileSync(replyFile, "utf8"));
    expect(Object.keys(saved)).toEqual(["version", "handles"]);   // no notice fields were ever written into it
  });

  it("keeps a server-side cursor per handle that advances when an item is created, not when announced", () => {
    const file = tmp();
    const s = new NoticeStore({ file, now: () => T0 });
    expect(s.cursor(H1)).toBeUndefined();
    s.advanceCursor(H1, "aaaaaaaaaaaa", T0 + 5, T0 + DAY);
    expect(s.cursor(H1)).toEqual({ replyId: "aaaaaaaaaaaa", at: T0 + 5, closed: true });
    expect(new NoticeStore({ file, now: () => T0 }).cursor(H1)).toEqual({ replyId: "aaaaaaaaaaaa", at: T0 + 5, closed: true });
  });

  it("never writes a file its own loader would refuse: at the schema's largest, the oldest entries are evicted to stay under the load limit", () => {
    const file = tmp();
    const s = new NoticeStore({ file, now: () => T0 });
    const big = { summary: "é".repeat(MAX_SUMMARY_CHARS), options: Array.from({ length: MAX_OPTIONS }, () => "ö".repeat(MAX_OPTION_CHARS)) };
    const handleN = (i: number) => `h${String(i).padStart(8, "0")}-0000-0000-0000-000000000000`;
    for (let i = 0; i < 1000; i++) expect(s.upsert(item({ handle: handleN(i), since: T0 + i, ...big }), T0 + DAY)).not.toBe("disabled");
    expect(fs.statSync(file).size).toBeLessThan(PRIVATE_JSON_MAX_BYTES);
    expect(s.enabled).toBe(true);
    const reloaded = new NoticeStore({ file, now: () => T0 });
    expect(reloaded.enabled).toBe(true);                       // the next start still loads it
    expect(reloaded.get(answeredId(handleN(999)))).toBeDefined();   // the newest survives
    expect(reloaded.get(answeredId(handleN(0)))).toBeUndefined();  // the oldest went first
    expect(reloaded.size).toBeLessThan(1000);
  }, LARGEST_PAYLOAD_TEST_TIMEOUT_MS);

  it("refuses an item whose text is over the schema's caps instead of storing it", () => {
    const s = new NoticeStore({ file: tmp(), now: () => T0 });
    expect(() => s.upsert(item({ handle: H1, summary: "x".repeat(MAX_SUMMARY_CHARS + 1) }), T0 + DAY)).toThrow();
    expect(() => s.upsert(item({ handle: H1, options: Array.from({ length: MAX_OPTIONS + 1 }, () => "o") }), T0 + DAY)).toThrow();
    expect(() => s.upsert(item({ handle: H1, options: ["o".repeat(MAX_OPTION_CHARS + 1)] }), T0 + DAY)).toThrow();
  });
});

describe("scoped supersede and cursor closing (merge gate B1, B2)", () => {
  it("supersedeOlder leaves items the caller does not own", () => {
    const s = new NoticeStore({ file: tmp(), now: () => T0 });
    s.upsert(item({ handle: H1 }), T0 + DAY);
    s.upsert(item({ handle: H2 }), T0 + DAY);
    expect(s.supersedeOlder("s1", H3, (i) => i.handle === H1)).toBe(1);
    expect(s.get(answeredId(H1))).toBeUndefined();
    expect(s.get(answeredId(H2))).toBeDefined();
  });
  it("supersedeOlder keeps the items the keep rule names, and only those", () => {
    const s = new NoticeStore({ file: tmp(), now: () => T0 });
    s.upsert(item({ handle: H1 }), T0 + DAY);
    s.upsert(item({ handle: H2 }), T0 + DAY);
    expect(s.supersedeOlder("s1", H3, () => true, (i) => i.handle === H2)).toBe(1);
    expect(s.get(answeredId(H1))).toBeUndefined();
    expect(s.get(answeredId(H2))).toBeDefined();
  });
  it("an open cursor can be closed once and a closed one stays closed", () => {
    const s = new NoticeStore({ file: tmp(), now: () => T0 });
    s.advanceCursor(H1, "aaaaaaaaaaaa", T0 + 5, T0 + DAY, false);
    expect(s.cursor(H1)).toMatchObject({ closed: false });
    expect(s.closeCursor(H1)).toBe(true);
    expect(s.closeCursor(H1)).toBe(false);
    s.advanceCursor(H1, "bbbbbbbbbbbb", T0 + 6, T0 + DAY, false);
    expect(s.cursor(H1)).toMatchObject({ replyId: "bbbbbbbbbbbb", closed: true });
  });
});
