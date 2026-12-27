import { describe, it, expect } from "vitest";
import { checkRecovered, groupFailures, readWindow, scrubReason, type FailureGroup, type WindowEvent } from "../src/order-failures.js";
import { replay, WINDOW_END, type HistoryRow } from "./fixtures/catch-up-replay.js";
import { fakeCity } from "./fixtures/fake-city.js";

const ev = (n: number): WindowEvent[] => Array.from({ length: n }, (_, i) => ({ seq: n - i, ts: new Date(WINDOW_END - i * 1000).toISOString(), type: "mail.sent" }));

describe("scrubReason", () => {
  it("drops the seq prefix, exit status and order name, keeps the first line, shortens paths and speaks durations", () => {
    expect(scrubReason("seq=14: order timeout of 5m0s exceeded: context deadline exceeded", "deps-check", 300)).toBe("order timeout of 5 minutes exceeded: context deadline exceeded");
    expect(scrubReason("exit status 78: rig-a/backup-job: /home/x/a/b: not a git repository\nmore", "rig-a/backup-job", 300)).toBe("b: not a git repository");
    expect(scrubReason("exit status 1: audit-job: STALLED — items=6", "audit-job", 300)).toBe("STALLED — items=6");
    expect(scrubReason("took 1h30m", "x", 300)).toBe("took 1 hour 30 minutes");
  });
  it("redacts secrets and cuts at a word within the limit", () => {
    expect(scrubReason("failed with token=abcd1234efgh5678", "x", 300)).not.toContain("abcd1234");
    const s = scrubReason("one two three four five six seven eight nine ten", "x", 20);
    expect(s.length).toBeLessThanOrEqual(20);
    expect(s).toMatch(/…$/);
    expect(s).not.toMatch(/\bthre…/);
  });
  it("is empty for no message", () => { expect(scrubReason(undefined, "x", 60)).toBe(""); });
});

describe("readWindow", () => {
  it("reads every page of a 5,000 event window", async () => {
    const pageCalls: number[] = [];
    const r = await readWindow(fakeCity(ev(5000), {}, { pageCalls }), "4h");
    expect(r).toMatchObject({ pages: 5, truncated: false });
    expect(r.events).toHaveLength(5000);
    expect(pageCalls).toEqual([0, 1, 2, 3, 4]);
  });
  it("stops at 10,000 events and says it was cut", async () => {
    const r = await readWindow(fakeCity(ev(12_000)), "4h");
    expect(r).toMatchObject({ pages: 10, truncated: true });
    expect(r.events).toHaveLength(10_000);
    expect(r.oldest).toBe(r.events[9999].ts);
  });
  it("stops at the time budget", async () => {
    let t = 0;
    const r = await readWindow(fakeCity(ev(5000)), "4h", { budgetMs: 2500, now: () => (t += 1000) });
    expect(r.truncated).toBe(true);
    expect(r.pages).toBeLessThan(5);
  });
  it("keeps what it read when a later page fails, and throws when the first does", async () => {
    const r = await readWindow(fakeCity(ev(3000), {}, { failFromPage: 1 }), "4h");
    expect(r).toMatchObject({ pages: 1, truncated: true });
    await expect(readWindow(fakeCity(ev(3000), {}, { failFromPage: 0 }), "4h")).rejects.toThrow();
  });
});

describe("groupFailures", () => {
  it("groups by order with count, first, last and the newest reason, most failures first", () => {
    const { events } = replay();
    const g = groupFailures(events);
    expect(g.map((x) => [x.subject, x.count])).toEqual([["rig-a/deps-check", 57], ["audit-job", 8], ["env-job", 1], ["sweep-job", 1], ["backup-job", 1]]);
    expect(g[0].reason).toBe("order timeout of 5 minutes exceeded: context deadline exceeded");
    expect(Date.parse(g[0].first)).toBeLessThan(Date.parse(g[0].last));
    expect(g.every((x) => !x.success_checked)).toBe(true);
  });
});

const group = (subject: string, last: string): FailureGroup => ({ subject, count: 1, first: last, last, reason: "r", success_checked: false });
const T = new Date("2026-12-27T14:02:00Z");

describe("checkRecovered", () => {
  it("drops an order whose newest labelled run succeeded after its last failure, and keeps the rest", async () => {
    const { events, history } = replay();
    const { failing, recovered } = await checkRecovered(fakeCity([], history), groupFailures(events), T);
    expect(recovered.map((g) => g.subject)).toEqual(["sweep-job"]);
    expect(failing.map((g) => g.subject)).toEqual(["rig-a/deps-check", "audit-job", "env-job", "backup-job"]);
    expect(failing.every((g) => g.success_checked)).toBe(true);
  });
  it("skips a run with no outcome label (still in flight): the next labelled one decides", async () => {
    const h: Record<string, HistoryRow[]> = { x: [{ created_at: "2026-12-27T13:00:00Z", labels: ["order-run:x"] }, { created_at: "2026-12-27T12:30:00Z", labels: ["exec"] }] };
    const r = await checkRecovered(fakeCity([], h), [group("x", "2026-12-27T12:00:00Z")], T);
    expect(r.recovered.map((g) => g.subject)).toEqual(["x"]);
  });
  it("does not count a success that started before the last failure, nor a canceled or failed wisp run (which carry the wisp label too)", async () => {
    const h: Record<string, HistoryRow[]> = {
      early: [{ created_at: "2026-12-27T11:00:00Z", labels: ["exec"] }],
      canceled: [{ created_at: "2026-12-27T13:00:00Z", labels: ["wisp", "wisp-canceled"] }],
      wispFailed: [{ created_at: "2026-12-27T13:00:00Z", labels: ["wisp", "wisp-failed"] }],
      none: [],
    };
    const r = await checkRecovered(fakeCity([], h), ["early", "canceled", "wispFailed", "none"].map((s) => group(s, "2026-12-27T12:00:00Z")), T);
    expect(r.recovered).toEqual([]);
    expect(r.failing.map((g) => [g.subject, g.success_checked])).toEqual([["early", true], ["canceled", true], ["wispFailed", true], ["none", true]]);
  });
  it("keeps a group whose history could not be read, marked unchecked", async () => {
    const r = await checkRecovered(fakeCity([], { x: "fail" }), [group("x", "2026-12-27T12:00:00Z")], T);
    expect(r.failing).toEqual([expect.objectContaining({ subject: "x", success_checked: false })]);
  });
  it("reads the history of at most 12 groups, with before set, and lists the rest unchecked", async () => {
    const historyCalls: string[] = [];
    const groups = Array.from({ length: 15 }, (_, i) => group(`o${i}`, "2026-12-27T12:00:00Z"));
    const r = await checkRecovered(fakeCity([], {}, { historyCalls }), groups, T);
    expect(historyCalls).toHaveLength(12);
    expect(r.failing).toHaveLength(15);
    expect(r.failing.slice(12).every((g) => !g.success_checked)).toBe(true);
  });
});
