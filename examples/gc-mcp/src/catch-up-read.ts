// What catch_up reads from the city, one bounded read at a time: the watermark (the head of the event log), event pages between two marks, and the
// time budget that every leg of one answer shares. Nothing here decides what an answer says; catch-up-sections.ts and catch-up.ts do that.
import { GcError, type GcClient } from "./gc-client.js";
import type { Mark } from "./catch-up-state.js";
import { EVENT_PAGE_SIZE, type WindowEvent } from "./order-failures.js";

/** One answer never takes longer than this: a leg that has not finished is treated as one that failed. */
export const HARD_BUDGET_MS = 15_000;
/** bead.closed is the one read that can overflow: it stops at this many milliseconds or pages, and what it did not reach becomes a stored gap. */
export const CLOSED_BUDGET_MS = 8_000;
export const CLOSED_MAX_PAGES = 30;
export const FAILED_MAX_PAGES = 10;
/** The API lists newest first and cannot start below a seq, so reading a stretch that lies below newer events pages past them first. Those pages do not count toward `maxPages`, only toward this and the time budget. */
export const MAX_SKIP_PAGES = 100;
export const FAILED_BUDGET_MS = 10_000;
/** The API's `since` is the window plus this much, so the server over-reads and the seq bound cuts exactly. */
export const SINCE_SLACK_MS = 2 * 60_000;
export const MAX_WINDOW_MS = 7 * 86_400_000;
/** The window of a first recap, and of any recap whose bookmark cannot be used. */
export const FIRST_WINDOW_MS = 12 * 3_600_000;

/** The shared deadline of one answer. `expired` rejects when it passes; `signal` aborts every request still in flight. */
export interface Hard { signal: AbortSignal; expired: Promise<never>; left: () => number; stop: () => void }

export function hardBudget(ms: number = HARD_BUDGET_MS): Hard {
  const ctl = new AbortController();
  const deadline = Date.now() + ms;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => { ctl.abort(); reject(new GcError(0, "timed out", "timeout")); }, ms); });
  expired.catch(() => {});   // a budget nobody is waiting on any more must not be an unhandled rejection
  return { signal: ctl.signal, expired, left: () => Math.max(1, deadline - Date.now()), stop: () => { if (timer) clearTimeout(timer); } };
}

export type Leg<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** One leg of an answer: its value, or the reason it has none. A leg that outlives the shared budget fails with a timeout. */
export async function leg<T>(hard: Hard, run: () => Promise<T>): Promise<Leg<T>> {
  try { return { ok: true, value: await Promise.race([run(), hard.expired]) }; }
  catch (error) { return { ok: false, error }; }
}

/** The event log's newest position: its seq. Throws when the head cannot be read. A log with no events has seq 0. */
export async function readHead(gc: GcClient, hard: Hard): Promise<number> {
  const r = await gc.get<{ items?: { seq?: number }[] | null }>("/events", { limit: 1 }, hard.left(), undefined, hard.signal);
  const seq = r.items?.[0]?.seq;
  return typeof seq === "number" && Number.isInteger(seq) && seq >= 0 ? seq : 0;
}

/** Events of one type between two marks. `unreadTo` is where the unread stretch ends when the read stopped early. */
export interface EventRead {
  events: WindowEvent[];            // newest first, inside (from, through]
  reachedFrom: boolean;             // the read got down to `from`: nothing in the window is unread
  unreadTo?: Mark;                  // set when reachedFrom is false: everything above `from` and up to this mark was not read
  pages: number;
}

interface EventsPage { items?: WindowEvent[] | null; next_cursor?: string }

/**
 * Events of `type` with from < seq <= through (a `from` with seq 0 is bounded by time instead), newest first, read page by page until `from` is reached,
 * `maxPages` pages with events inside the window are read (pages of newer events only are skipped, up to MAX_SKIP_PAGES) or `budgetMs` has passed. A failure on the first page is thrown; on a later page it ends the walk early, which the result says.
 */
export async function readEventsBetween(gc: GcClient, hard: Hard, o: { type: string; from: Mark; through: Mark; now: number; maxPages: number; budgetMs: number }): Promise<EventRead> {
  const since = `${Math.max(60, Math.ceil((o.now - o.from.at + SINCE_SLACK_MS) / 1000))}s`;
  const started = Date.now();
  const events: WindowEvent[] = [];
  let cursor: string | undefined, pages = 0, skipped = 0, reached = false;
  while (pages < o.maxPages && skipped < MAX_SKIP_PAGES && !reached) {
    const left = Math.min(hard.left(), o.budgetMs - (Date.now() - started));
    if (pages + skipped > 0 && left <= 0) break;
    let page: EventsPage;
    try { page = await gc.get<EventsPage>("/events", { type: o.type, since, limit: EVENT_PAGE_SIZE, cursor }, pages + skipped === 0 ? hard.left() : Math.max(left, 1), undefined, hard.signal); }
    catch (e) { if (pages + skipped === 0) throw e; break; }
    let inside = false;
    for (const e of page.items ?? []) {
      if (e.seq > o.through.seq) continue;   // it arrived after the watermark (or lies above the stretch being read)
      inside = true;
      if (o.from.seq > 0 ? e.seq <= o.from.seq : Date.parse(e.ts) <= o.from.at) { reached = true; break; }
      events.push(e);
    }
    if (inside) pages++; else skipped++;
    cursor = page.next_cursor || undefined;
    if (!cursor) reached = true;
  }
  if (reached) return { events, reachedFrom: true, pages };
  const oldest = events[events.length - 1];
  const unreadTo: Mark = oldest ? { seq: oldest.seq - 1, at: Date.parse(oldest.ts) } : o.through;
  if (o.from.seq > 0 && unreadTo.seq <= o.from.seq) return { events, reachedFrom: true, pages };   // the next event down is `from` itself
  return { events, reachedFrom: false, unreadTo, pages };
}
