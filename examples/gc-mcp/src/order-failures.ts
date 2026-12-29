// Order failures read from the city's event log: the paged window reader, grouping of order.failed events by order, the one-line reason
// scrub, and the check that drops an order whose newest finished run succeeded after its last failure (orders/history outcome labels).
import { redactText } from "./redact.js";
import type { GcClient } from "./gc-client.js";
import { EVENT_PAGE_SIZE, getEventsPage, newEventsWalk, projectEvent } from "./events-page.js";

export { EVENT_PAGE_SIZE };

/** The fields of one event that the recap reads. */
export interface WindowEvent {
  seq: number; ts: string; type: string;
  actor?: string; subject?: string; message?: string;
  payload?: { bead?: { no_history?: boolean; ephemeral?: boolean } } | null;
}

export const WINDOW_MAX_EVENTS = 10_000;      // at most this many events are requested, however the pages are sized
export const WINDOW_BUDGET_MS = 5_000;
export const REASON_SPOKEN_MAX = 60;
export const REASON_STRUCTURED_MAX = 300;
export const RECOVERY_CHECK_MAX = 12;         // groups whose order history is read
const HISTORY_ENTRIES = 5;
const HISTORY_PARALLEL = 4;

/** Outcome labels of an order run (internal/orders/store.go): a run with none of these is still in flight. */
const SUCCESS_LABELS = ["exec", "wisp"];
/** Failed and canceled wisp runs carry "wisp" too (["wisp", "wisp-failed"]), so a failure label outranks a success one, as in outcomeFromLabels. */
const FAILURE_LABELS = ["exec-failed", "exec-env-failed", "wisp-failed", "trigger-env-failed", "wisp-canceled"];
const OUTCOME_LABELS = [...SUCCESS_LABELS, ...FAILURE_LABELS];

export interface WindowRead {
  events: WindowEvent[];           // newest first
  pages: number;
  truncated: boolean;              // events older than the oldest one returned are in the window but were not read
  oldest?: string;                 // ts of the oldest event read
}

/**
 * Every event in `since` (a Go duration), newest first, up to 1,000 to a page, until the window is read, `maxEvents` events have been requested or `budgetMs` has passed.
 * A page too large for the client's response cap is halved and retried at the same cursor (events-page.ts), and each page counts the limit it asked for.
 * A failure on the first page is thrown; a failure on a later page ends the walk as truncated, so what was read still counts.
 * Every attempt after the first, a halving retry of the first page included, is bounded by what is left of `budgetMs`.
 */
export async function readWindow(gc: GcClient, since: string, o: { maxEvents?: number; budgetMs?: number; now?: () => number } = {}): Promise<WindowRead> {
  const maxEvents = o.maxEvents ?? WINDOW_MAX_EVENTS, budgetMs = o.budgetMs ?? WINDOW_BUDGET_MS, now = o.now ?? Date.now;
  const started = now(), walk = newEventsWalk();
  const events: WindowEvent[] = [];
  let cursor: string | undefined, pages = 0, requested = 0, truncated = false;
  while (requested < maxEvents) {
    const left = budgetMs - (now() - started);
    if (pages > 0 && left <= 0) { truncated = true; break; }
    let read: Awaited<ReturnType<typeof getEventsPage>>;
    try { read = await getEventsPage(gc, walk, { since, cursor }, (attempt) => (pages === 0 && attempt === 0 ? undefined : attempt === 0 ? left : budgetMs - (now() - started))); }
    catch (e) { if (pages === 0) throw e; truncated = true; break; }
    pages++;
    requested += read.limit;
    for (const e of read.page.items ?? []) events.push(projectEvent(e));
    cursor = read.page.next_cursor || undefined;
    if (!cursor) break;
  }
  if (cursor) truncated = true;
  return { events, pages, truncated, oldest: events.length ? events[events.length - 1].ts : undefined };
}

/** Go durations in a message ("5m0s", "1h30m") read aloud ("5 minutes", "1 hour 30 minutes"). */
function speakDurations(s: string): string {
  return s.replace(/\b\d+(?:\.\d+)?(?:ms|h|m|s)(?:\d+(?:\.\d+)?(?:ms|h|m|s))*\b/g, (run) => {
    const parts: string[] = [];
    for (const [, n, unit] of run.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
      if (Number(n) === 0) continue;
      const word = { ms: "millisecond", h: "hour", m: "minute", s: "second" }[unit as "ms" | "h" | "m" | "s"];
      parts.push(`${n} ${word}${Number(n) === 1 ? "" : "s"}`);
    }
    return parts.length ? parts.join(" ") : run;
  });
}

const cutAtWord = (s: string, max: number): string => {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return (space > max / 2 ? cut.slice(0, space) : cut).trimEnd() + "…";
};

/**
 * The reason an order failed, as one line: the first line of the message without the `seq=N:` prefix, `exit status N:` and `<order>:`, absolute
 * paths reduced to their last element, Go durations spoken, redacted, and cut at a word.
 */
export function scrubReason(message: string | undefined, subject: string | undefined, max: number): string {
  let s = String(message ?? "").split(/\r?\n/, 1)[0].trim();
  const names = [subject, subject?.split("/").pop()].filter((n): n is string => !!n);
  for (let changed = true; changed;) {
    const before = s;
    s = s.replace(/^seq=\d+:\s*/, "").replace(/^exit status \d+:\s*/i, "");
    for (const n of names) if (s.startsWith(`${n}:`)) s = s.slice(n.length + 1).trimStart();
    changed = s !== before;
  }
  s = s.replace(/(?<![\w./-])\/(?:[\w.@+-]+\/)*([\w.@+-]+)\/?/g, "$1");
  return cutAtWord(speakDurations(redactText(s)).replace(/\s+/g, " ").trim(), max);
}

/** One order's failures in a window. */
export interface FailureGroup {
  subject: string; count: number; first: string; last: string;
  reason: string;                  // the structured form, from the newest failure
  success_checked: boolean;        // false until orders/history has been read for this group
}

/** order.failed events grouped by order: most failures first, then the most recent. */
export function groupFailures(events: readonly WindowEvent[]): FailureGroup[] {
  const by = new Map<string, { count: number; first: string; last: string; seq: number; message?: string }>();
  for (const e of events) {
    if (e.type !== "order.failed" || !e.subject) continue;
    const g = by.get(e.subject);
    if (!g) { by.set(e.subject, { count: 1, first: e.ts, last: e.ts, seq: e.seq, message: e.message }); continue; }
    g.count++;
    if (Date.parse(e.ts) < Date.parse(g.first)) g.first = e.ts;
    if (e.seq > g.seq) { g.seq = e.seq; g.last = e.ts; g.message = e.message; }
  }
  return [...by].map(([subject, g]): FailureGroup => ({ subject, count: g.count, first: g.first, last: g.last, reason: scrubReason(g.message, subject, REASON_STRUCTURED_MAX), success_checked: false }))
    .sort((a, b) => b.count - a.count || Date.parse(b.last) - Date.parse(a.last) || a.subject.localeCompare(b.subject));
}

interface HistoryEntry { created_at: string; labels?: string[] | null }

/**
 * Splits groups into those still failing and those that recovered. For the first RECOVERY_CHECK_MAX groups the order's history before `before` is read:
 * runs without an outcome label are in flight and skipped, and the newest labelled run decides. It recovered only when that run succeeded and started
 * after the group's last failure; any other label is a failure. A group whose history could not be read, or that was not checked, stays with success_checked false.
 */
export async function checkRecovered(gc: GcClient, groups: readonly FailureGroup[], before: Date): Promise<{ failing: FailureGroup[]; recovered: FailureGroup[] }> {
  const failing: FailureGroup[] = [], recovered: FailureGroup[] = [];
  const verdicts = new Map<string, boolean | undefined>();   // subject -> recovered, undefined = unknown
  const checked = groups.slice(0, RECOVERY_CHECK_MAX);
  for (let i = 0; i < checked.length; i += HISTORY_PARALLEL) {
    await Promise.all(checked.slice(i, i + HISTORY_PARALLEL).map(async (g) => {
      try {
        const r = await gc.get<{ entries?: HistoryEntry[] | null }>("/orders/history", { scoped_name: g.subject, limit: HISTORY_ENTRIES, before: before.toISOString() });
        const decided = (r.entries ?? []).find((en) => (en.labels ?? []).some((l) => OUTCOME_LABELS.includes(l)));
        const ok = !!decided && (decided.labels ?? []).some((l) => SUCCESS_LABELS.includes(l)) && !(decided.labels ?? []).some((l) => FAILURE_LABELS.includes(l)) && Date.parse(decided.created_at) > Date.parse(g.last);
        verdicts.set(g.subject, ok);
      } catch { verdicts.set(g.subject, undefined); }
    }));
  }
  for (const g of groups) {
    const v = verdicts.get(g.subject);
    if (v === true) recovered.push({ ...g, success_checked: true });
    else failing.push({ ...g, success_checked: v === false });
  }
  return { failing, recovered };
}
