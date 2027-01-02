// Recap S2: where a catch_up window starts when the person's absences are known (GC_MCP_RECAP_LEVEL 2). Pure: the bookmark and the marks go in, a window and what it does not cover come out.
import type { Mark } from "./catch-up-state.js";
import type { MarksView } from "./recap-marks.js";

export const RECENT_MS = 12 * 3_600_000;
export const WEEK_MS = 7 * 86_400_000;

/** A stretch the answer does not cover, said aloud with the `since` that would. */
export interface NotCovered { from: number; to: number; kind: "away" | "earlier_away" | "since_bookmark"; merged?: number }
export interface AwayPlan {
  from: Mark;
  /** away: the window starts where the newest absence began; recent: no absence on record and a bookmark older than 12 h, so it starts 12 h back. */
  source: "away" | "recent";
  cappedAtWeek: boolean;
  /** When the week cap cut it: where the window would have started. */
  cutFrom?: number;
  notCovered: NotCovered[];
}

/**
 * The window of a default answer at level 2, or undefined when the bookmark rule (today's) applies unchanged.
 * `base` is the committed bookmark (already restarted from a reset log) or null. An absence counts only when it ends after the bookmark: what the person did before it, they saw.
 */
export function planAway(now: number, base: Mark | null, view: MarksView | undefined): AwayPlan | undefined {
  if (!view) return undefined;
  const newer = view.absences.filter((a) => a.to <= now && (!base || a.to > base.at));
  const earlier = view.earlier && (!base || view.earlier.to > base.at) ? view.earlier : undefined;
  let start: number, source: AwayPlan["source"];
  const list: NotCovered[] = [];
  if (newer.length && (!base || newer[0].from > base.at)) {
    start = newer[0].from; source = "away";
    for (const a of newer.slice(1)) if (a.to <= start) list.push({ from: a.from, to: a.to, kind: "away" });
    if (earlier) list.push({ from: earlier.from, to: earlier.to, kind: "earlier_away", merged: earlier.merged });
  } else if (!newer.length && !earlier && base && base.at < now - RECENT_MS) {
    start = now - RECENT_MS; source = "recent";
    list.push({ from: base.at, to: start, kind: "since_bookmark" });
  } else return undefined;   // the bookmark is newer than every absence (or nothing else is known): today's rule
  const limit = now - WEEK_MS, capped = start < limit;
  const notCovered = list.filter((n) => n.to > limit).map((n) => (n.from < limit ? { ...n, from: limit } : n));
  return { from: { seq: 0, at: capped ? limit : start }, source, cappedAtWeek: capped, ...(capped ? { cutFrom: start } : {}), notCovered };
}

/** The `since` value that reaches back to `at`, or undefined past the week cap. */
export function sinceFor(now: number, at: number): string | undefined {
  const hours = Math.max(1, Math.ceil((now - at) / 3_600_000));
  if (hours <= 48) return `${hours}h`;
  const days = Math.ceil(hours / 24);
  return days <= 7 ? `${days}d` : undefined;
}
