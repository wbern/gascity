// One page of the city's event log, read so that a page larger than the client's response cap shrinks instead of failing the read. Shared by the two
// event walkers (readEventsBetween in catch-up-read.ts, readWindow in order-failures.ts) and the projection that bounds what they keep in memory.
import { GcError, type GcClient } from "./gc-client.js";
import type { WindowEvent } from "./order-failures.js";

/** The API's most events per page. */
export const EVENT_PAGE_SIZE = 1000;

/** The state one walk keeps across its pages: a page size that was too large for the response cap stays reduced for the rest of the walk. */
export interface EventsWalk { limit: number }
export const newEventsWalk = (): EventsWalk => ({ limit: EVENT_PAGE_SIZE });

/** The raw shape of one page. */
export interface EventsPage { items?: WindowEvent[] | null; next_cursor?: string }

/** What a diagnostic observer is told about one request: the type asked for, the limit requested and how it ended. Never any event content. */
export interface EventsPageTrace { type: string; limit: number; outcome: "ok" | GcError["kind"] | "error" }
type Observer = (t: EventsPageTrace) => void;
let observer: Observer | undefined;

/** Diagnostic hook: an in-process caller sees each events request's limit and outcome (for example the `too_large` that halved a page), so a live read can be proved without printing events. Pass undefined to remove it. */
export function setEventsPageObserver(fn: Observer | undefined): void { observer = fn; }

/**
 * Reads one page of events at the cursor. A response over the client's cap (`too_large`) halves the walk's limit (1000, 500, 250, ... 1) and retries the
 * same cursor, so no event is skipped or read twice; any other error is thrown as it is. `timeoutFor(attempt)` is evaluated before every attempt, a retry
 * included, so retries stay inside the caller's time budgets: a value of zero or less ends the read with a `timeout`. Returns the page and the limit it was read at.
 *
 * Accepted limit: one event larger than the cap, read at limit 1, is a `too_large` the walk cannot get past; it fails the leg until the event ages out
 * of the window (the largest event measured on GC3 over 7 days is 86 KB, against a 2 MB cap).
 */
export async function getEventsPage(gc: GcClient, walk: EventsWalk, q: { type?: string; since: string; cursor?: string }, timeoutFor: (attempt: number) => number | undefined, signal?: AbortSignal): Promise<{ page: EventsPage; limit: number }> {
  for (let attempt = 0; ; attempt++) {
    const timeoutMs = timeoutFor(attempt);
    if (timeoutMs !== undefined && timeoutMs <= 0) throw new GcError(0, "timed out", "timeout");
    const limit = walk.limit, type = q.type ?? "all";
    try {
      const page = await gc.get<EventsPage>("/events", { type: q.type, since: q.since, limit, cursor: q.cursor }, timeoutMs, undefined, signal);
      observer?.({ type, limit, outcome: "ok" });
      return { page, limit };
    } catch (e) {
      observer?.({ type, limit, outcome: e instanceof GcError ? e.kind : "error" });
      if (!(e instanceof GcError) || e.kind !== "too_large" || limit <= 1) throw e;
      walk.limit = Math.max(1, Math.floor(limit / 2));
    }
  }
}

/** The ref keys a closed bead carries its pull request in; catch-up-sections.ts reads them from the bead and from its metadata. */
const REF_KEYS = ["pr_number", "pr_repo", "pr_url", "branch"] as const;
const BEAD_KEYS = ["id", "title", "issue_type", "labels", "assignee", "no_history", "ephemeral"] as const;

type Bag = Record<string, unknown>;
const isBag = (v: unknown): v is Bag => typeof v === "object" && v !== null && !Array.isArray(v);

function pick(from: Bag, keys: readonly string[]): Bag {
  const out: Bag = {};
  for (const k of keys) if (from[k] !== undefined) out[k] = from[k];
  return out;
}

/**
 * The event as the recap reads it, and nothing more: a close event carries the whole bead (about 3 KB), and a week of them is tens of thousands.
 * Keeps seq, ts, type, actor, subject and message, and of `payload.bead` the fields buildLanded and isRoutine read.
 */
export function projectEvent(e: WindowEvent, more?: { bead: readonly string[]; metadata: readonly string[] }): WindowEvent {
  const out = pick(e as unknown as Bag, ["seq", "ts", "type", "actor", "subject", "message"]) as unknown as WindowEvent;
  const bead = isBag(e.payload) ? (e.payload as Bag).bead : undefined;
  if (isBag(bead)) {
    const kept = pick(bead, [...BEAD_KEYS, ...REF_KEYS, ...(more?.bead ?? [])]);
    if (isBag(bead.metadata)) kept.metadata = pick(bead.metadata, [...REF_KEYS, ...(more?.metadata ?? [])]);
    out.payload = { bead: kept };
  }
  return out;
}
