// Event pages that exceed the client's response cap: the page halves, the cursor stays, nothing is lost, skipped or read twice, and the time budgets still hold.
import { describe, it, expect, afterEach } from "vitest";
import { GcClient, GcError } from "../src/gc-client.js";
import { getEventsPage, newEventsWalk, projectEvent, setEventsPageObserver, type EventsPageTrace } from "../src/events-page.js";
import { hardBudget, readEventsBetween } from "../src/catch-up-read.js";
import { readWindow, type WindowEvent } from "../src/order-failures.js";

afterEach(() => setEventsPageObserver(undefined));

const T0 = Date.parse("2026-12-27T14:00:00Z");
const NOW = T0 + 60_000;
const closed = (seq: number): WindowEvent => ({
  seq, ts: new Date(T0 - seq * 1000).toISOString(), type: "bead.closed", actor: "worker", subject: `b-${seq}`,
  payload: { bead: { id: `b-${seq}`, title: `t ${seq}`, issue_type: "task", metadata: { pr_number: "7", other: "x" } } },
} as WindowEvent);
/** Newest first: seq n, n-1, ..., 1. Each event's ts is older as its seq falls. */
const log = (n: number, make: (seq: number) => WindowEvent = closed): WindowEvent[] => Array.from({ length: n }, (_, i) => make(n - i));

interface Served { limit: number; cursor: string | null; seqs: number[]; status: number }
interface CityOpts { eventBytes: number | ((seq: number) => number); maxBytes?: number; delayMs?: number; declare?: boolean; fail?: (call: number) => number | undefined }

/** A keyset API: `next_cursor` is the last seq served and the next page is seq < cursor, as in huma_handlers_events.go. A response is `eventBytes` per event, so its size follows the limit. */
function city(events: WindowEvent[], o: CityOpts) {
  const served: Served[] = [];
  const fetchImpl = (async (url: string, init?: { signal?: AbortSignal }) => {
    const u = new URL(url);
    const limit = Number(u.searchParams.get("limit")), cursor = u.searchParams.get("cursor");
    const below = cursor === null ? events : events.filter((e) => e.seq < Number(cursor));
    const items = below.slice(0, limit);
    const status = o.fail?.(served.length) ?? 200;
    served.push({ limit, cursor, seqs: items.map((e) => e.seq), status });
    if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    if (status !== 200) return new Response("{}", { status });
    const bytes = items.reduce((n, e) => n + (typeof o.eventBytes === "function" ? o.eventBytes(e.seq) : o.eventBytes), 0);
    const next_cursor = below.length > limit ? String(items[items.length - 1].seq) : undefined;
    const head = `{"next_cursor":${JSON.stringify(next_cursor ?? null)},"pad":"`, tail = `","items":${JSON.stringify(items)}}`;
    const pad = Math.max(0, bytes - head.length - tail.length);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (o.declare) headers["content-length"] = String(head.length + pad + tail.length);
    // synthetic bytes: the body is streamed in chunks so a response over the cap is cut off without ever being held whole
    const chunk = 256 * 1024;
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        const total = head.length + pad + tail.length;
        if (sent >= total) { ctl.close(); return; }
        const n = Math.min(chunk, total - sent);
        const text = (head + "x".repeat(pad) + tail).slice(sent, sent + n);
        sent += n;
        ctl.enqueue(new TextEncoder().encode(text));
      },
    });
    return new Response(body, { status: 200, headers });
  }) as unknown as typeof fetch;
  return { served, gc: new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl, ...(o.maxBytes ? { maxBytes: o.maxBytes } : {}) }) };
}

const range = (through: number) => ({ from: { seq: 0, at: T0 - 2 * 86_400_000 }, through: { seq: through, at: NOW } });
const walk = (gc: GcClient, through: number, o: Partial<{ maxEvents: number; budgetMs: number; hard: ReturnType<typeof hardBudget> }> = {}) => {
  const hard = o.hard ?? hardBudget();
  return readEventsBetween(gc, hard, { type: "bead.closed", ...range(through), now: NOW, maxEvents: o.maxEvents ?? 30_000, budgetMs: o.budgetMs ?? 8000 }).finally(() => hard.stop());
};

describe("the GC3 shape on the real 2 MB cap", () => {
  it("1000 events of 3.2 KB are too large; the closed leg halves to 500 and stays there, and reads every event once", async () => {
    const c = city(log(1400), { eventBytes: 3200 });   // 3.2 MB at 1000, 1.6 MB at 500
    const r = await walk(c.gc, 1400);
    expect(c.served.map((s) => s.limit)).toEqual([1000, 500, 500, 500]);
    expect(r.reachedFrom).toBe(true);
    expect(r.events.map((e) => e.seq)).toEqual(log(1400).map((e) => e.seq));
    expect(r.pages).toBe(3);
  }, 30_000);
});

describe("halving keeps the cursor", () => {
  it("a too-large page 3 retries page 3's cursor: the exact seq sequence has no duplicate and no gap across the boundary", async () => {
    const events = log(5000);
    const c = city(events, { eventBytes: (seq) => (seq <= 3000 ? 3000 : 1000), declare: true });   // pages 1 and 2 are 1 MB; page 3 would be 3 MB
    const r = await walk(c.gc, 5000);
    expect(c.served.map((s) => [s.limit, s.cursor])).toEqual([
      [1000, null], [1000, "4001"], [1000, "3001"], [500, "3001"], [500, "2501"], [500, "2001"], [500, "1501"], [500, "1001"], [500, "501"],
    ]);
    expect(r.events.map((e) => e.seq)).toEqual(events.map((e) => e.seq));
  });

  it("a later page that is too large at a limit above 1 halves and continues, it does not end the walk", async () => {
    const c = city(log(3000), { eventBytes: (seq) => (seq <= 1000 ? 4000 : 1000), declare: true });
    const r = await walk(c.gc, 3000);
    expect(r.reachedFrom).toBe(true);
    expect(r.events).toHaveLength(3000);
    expect(c.served.some((s) => s.cursor !== null && s.limit < 1000)).toBe(true);
  });
});

describe("coverage counts events, not pages", () => {
  it("500-event pages read up to the same event cap as 1000-event pages", async () => {
    const small = city(log(40_000), { eventBytes: 3200 });
    const r = await walk(small.gc, 40_000, { maxEvents: 30_000, budgetMs: 60_000 });
    expect(r.reachedFrom).toBe(false);
    expect(r.events).toHaveLength(30_000);   // 60 pages of 500 reach the same cap that 30 pages of 1000 do
    expect(r.unreadTo?.seq).toBe(40_000 - 30_000);
  }, 60_000);

  it("with no oversize the request sequence is today's: limit 1000, one page per 1000, same page count", async () => {
    const c = city(log(3500), { eventBytes: 100 });
    const r = await walk(c.gc, 3500);
    expect(c.served.map((s) => s.limit)).toEqual([1000, 1000, 1000, 1000]);
    expect(r.pages).toBe(4);
    const cap = city(log(40_000), { eventBytes: 100 });
    const capped = await walk(cap.gc, 40_000);
    expect(cap.served).toHaveLength(30);
    expect(capped.events).toHaveLength(30_000);
    expect(capped.reachedFrom).toBe(false);
  });

  it("in the gap leg, pages skipped after a halving count their requested limit toward the skip cap", async () => {
    const events = log(300_000, (seq) => ({ seq, ts: new Date(T0 - 1000).toISOString(), type: "bead.closed" }));
    const c = city(events, { eventBytes: 4000, maxBytes: 3_000_000 });   // 1000 * 4000 = 4 MB: halves to 500 (2 MB fits), 250 KB... 
    // the stretch being read (through 1000) lies below 299,000 newer events: every page up to there is skipped
    const r = await walk(c.gc, 1000, { budgetMs: 600_000 });
    const skippedLimits = c.served.filter((s) => s.status === 200).reduce((n, s) => n + s.limit, 0);
    expect(skippedLimits).toBeLessThanOrEqual(100_000 + 1000);
    expect(r.reachedFrom).toBe(false);
  }, 60_000);
});

describe("the floor and other errors", () => {
  it("one event over the cap at limit 1 fails the first page with too_large, as today", async () => {
    const c = city(log(10), { eventBytes: 3_000_000, declare: true });
    await expect(walk(c.gc, 10)).rejects.toMatchObject({ kind: "too_large" });
    expect(c.served.map((s) => s.limit)).toEqual([1000, 500, 250, 125, 62, 31, 15, 7, 3, 1]);
  }, 30_000);

  it("on a later page the same event ends the walk early and the result says so", async () => {
    const c = city(log(2000), { eventBytes: (seq) => (seq === 500 ? 3_000_000 : 100), declare: true });
    const r = await walk(c.gc, 2000);
    expect(r.reachedFrom).toBe(false);
    expect(r.unreadTo?.seq).toBe(500);
    expect(r.events.at(-1)?.seq).toBe(501);
    expect(c.served.at(-1)?.limit).toBe(1);
  });

  it("a declared content-length over the cap halves just like a streamed one", async () => {
    const c = city(log(1400), { eventBytes: 3200, declare: true });
    const r = await walk(c.gc, 1400);
    expect(c.served.map((s) => s.limit)).toEqual([1000, 500, 500, 500]);
    expect(r.reachedFrom).toBe(true);
  }, 30_000);

  it("a 503 on the first page throws and on a later page ends the walk, with no halving", async () => {
    const first = city(log(3000), { eventBytes: 10, fail: () => 503 });
    await expect(walk(first.gc, 3000)).rejects.toMatchObject({ kind: "unavailable" });
    expect(first.served).toHaveLength(1);
    const later = city(log(3000), { eventBytes: 10, fail: (n) => (n >= 1 ? 503 : undefined) });
    const r = await walk(later.gc, 3000);
    expect(r.reachedFrom).toBe(false);
    expect(r.events).toHaveLength(1000);
    expect(later.served.map((s) => s.limit)).toEqual([1000, 1000]);
  });
});

describe("the time budget bounds the retries", () => {
  it("an always-too-large fake under a short budget stops within the budget plus one response", async () => {
    const c = city(log(2000), { eventBytes: 3_000_000, delayMs: 300, declare: true });
    const hard = hardBudget(1000);
    const t = Date.now();
    await expect(walk(c.gc, 2000, { hard })).rejects.toBeInstanceOf(GcError);
    expect(Date.now() - t).toBeLessThanOrEqual(1000 + 300 + 200);
    expect(c.served.length).toBeLessThan(11);
  });

  it("a later page's retries stop at the leg budget and the walk ends truncated", async () => {
    const c = city(log(2000), { eventBytes: (seq) => (seq <= 1000 ? 3_000_000 : 100), declare: true, delayMs: 200 });
    const t = Date.now();
    const r = await walk(c.gc, 2000, { budgetMs: 700 });
    expect(r.reachedFrom).toBe(false);
    expect(r.events).toHaveLength(1000);
    expect(Date.now() - t).toBeLessThanOrEqual(700 + 200 + 200);
    expect(c.served.length).toBeLessThan(10);
  });
});

describe("readWindow, the whats_new window", () => {
  it("halves on too_large and reads every event once", async () => {
    const events = log(2500, (seq) => ({ seq, ts: new Date(T0 - seq * 1000).toISOString(), type: "mail.sent" }));
    const c = city(events, { eventBytes: 3200 });
    const r = await readWindow(c.gc, "4h");
    expect(c.served.map((s) => s.limit)).toEqual([1000, 500, 500, 500, 500, 500]);
    expect(r).toMatchObject({ pages: 5, truncated: false });
    expect(r.events.map((e) => e.seq)).toEqual(events.map((e) => e.seq));
  }, 30_000);

  it("keeps the 10,000-event cap whatever the page size", async () => {
    const events = log(14_000, (seq) => ({ seq, ts: new Date(T0 - seq).toISOString(), type: "mail.sent" }));
    const c = city(events, { eventBytes: 3200 });
    const r = await readWindow(c.gc, "4h");
    expect(r.truncated).toBe(true);
    expect(r.events).toHaveLength(10_000);   // 20 pages of 500 reach the cap that 10 pages of 1000 do
  }, 60_000);

  it("the floor: one oversize event at limit 1 throws on the first page", async () => {
    const huge = city(log(5), { eventBytes: 3_000_000, declare: true });
    await expect(readWindow(huge.gc, "4h")).rejects.toMatchObject({ kind: "too_large" });
  }, 30_000);

  it("a halving retry is bounded by the budget: an always-too-large first page ends within it", async () => {
    const c = city(log(500), { eventBytes: 3_000_000, delayMs: 300, declare: true });
    const t = Date.now();
    await expect(readWindow(c.gc, "4h", { budgetMs: 700 })).rejects.toBeInstanceOf(GcError);
    expect(Date.now() - t).toBeLessThanOrEqual(700 + 300 + 200);
    expect(c.served.length).toBeLessThan(11);
  });
});

describe("the diagnostic observer and the projection", () => {
  it("tells the observer each request's type, limit and outcome, and never any event content", async () => {
    const seen: EventsPageTrace[] = [];
    setEventsPageObserver((t) => seen.push(t));
    const c = city(log(1400), { eventBytes: 3200 });
    await walk(c.gc, 1400);
    expect(seen.slice(0, 2)).toEqual([{ type: "bead.closed", limit: 1000, outcome: "too_large" }, { type: "bead.closed", limit: 500, outcome: "ok" }]);
    expect(JSON.stringify(seen)).not.toContain("worker");
    expect(Object.keys(seen[0]).sort()).toEqual(["limit", "outcome", "type"]);
  }, 30_000);

  it("getEventsPage surfaces a non-size error as it is", async () => {
    const c = city(log(10), { eventBytes: 10, fail: () => 404 });
    await expect(getEventsPage(c.gc, newEventsWalk(), { since: "1h" }, () => undefined)).rejects.toMatchObject({ kind: "not_found" });
  });

  it("keeps only what the recap reads", () => {
    const e = projectEvent({ ...closed(5), payload: { bead: { id: "b", title: "t", description: "d".repeat(100), issue_type: "task", labels: ["a"], assignee: "x", no_history: false, ephemeral: true, pr_url: "u", branch: "br", status: "closed", metadata: { pr_number: "7", pr_repo: "r", gc: "noise" } }, other: 1 } } as WindowEvent & { extra?: number });
    expect(e).toEqual({
      seq: 5, ts: closed(5).ts, type: "bead.closed", actor: "worker", subject: "b-5",
      payload: { bead: { id: "b", title: "t", issue_type: "task", labels: ["a"], assignee: "x", no_history: false, ephemeral: true, pr_url: "u", branch: "br", metadata: { pr_number: "7", pr_repo: "r" } } },
    });
    expect(projectEvent({ seq: 1, ts: "t", type: "mail.sent" })).toStrictEqual({ seq: 1, ts: "t", type: "mail.sent" });
  });
});
