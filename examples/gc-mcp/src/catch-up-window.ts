// Recap S2: where a catch_up window starts when the person's absences are known (GC_MCP_RECAP_LEVEL 2). Pure: the bookmark and the marks go in, a window and what it does not cover come out.
import type { Mark, Range } from "./catch-up-state.js";
import { FIRST_WINDOW_MS, MAX_WINDOW_MS } from "./catch-up-read.js";
import { AWAY_GAP_MS, type MarksView } from "./recap-marks.js";

export const RECENT_MS = 12 * 3_600_000;
export const WEEK_MS = 7 * 86_400_000;

/** A stretch the answer does not cover, said aloud with the `since` that would. */
export interface NotCovered { from: number; to: number; kind: "away" | "earlier_away" | "since_bookmark" | "before_tracking"; merged?: number; clamped?: boolean }
export interface AwayPlan {
  from: Mark;
  /** away: the window starts where the newest absence began; recent: no absence on record and a bookmark older than 12 h, so it starts 12 h back. */
  source: "away" | "recent";
  cappedAtWeek: boolean;
  /** Something older than the week limit was cut or dropped, so the answer says nothing older than a week is covered. */
  weekCut: boolean;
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
  const earlier = view.earlier && view.earlier.to <= now && (!base || view.earlier.to > base.at) ? view.earlier : undefined;
  // The bookmark is set when a catch_up call starts and an absence starts when the person's last call ends: an absence that begins less than AWAY_GAP_MS after the bookmark
  // would skip that stretch, so it is the bookmark's window (with its seq), as today.
  if (base && newer.length && newer[0].from - base.at < AWAY_GAP_MS) return undefined;
  let start: number, source: AwayPlan["source"];
  const list: NotCovered[] = [];
  /** A stretch cut at the bookmark: what lay before it was recapped already. */
  const clampAt = (n: NotCovered): NotCovered => (base && n.from < base.at ? { ...n, from: base.at, merged: undefined, clamped: true } : n);
  if (newer.length) {
    start = newer[0].from; source = "away";
    for (const a of newer.slice(1)) if (a.to <= start) list.push(clampAt({ from: a.from, to: a.to, kind: "away" }));
    if (earlier) list.push(clampAt({ from: earlier.from, to: earlier.to, kind: "earlier_away", merged: earlier.merged }));
    // Tracking began late: what happened between the bookmark (or 12 hours back) and the first call ever seen is unknown to the marks, so it is named.
    const ref = base ? base.at : now - RECENT_MS;
    if (view.trackingFrom !== undefined && view.trackingFrom > ref && ref < start) list.push({ from: ref, to: Math.min(view.trackingFrom, start), kind: base ? "since_bookmark" : "before_tracking" });
  } else if (!earlier && base && base.at < now - RECENT_MS) {
    start = now - RECENT_MS; source = "recent";
    list.push({ from: base.at, to: start, kind: "since_bookmark" });
  } else return undefined;   // the bookmark is newer than every absence (or nothing else is known): today's rule
  const limit = now - WEEK_MS, capped = start < limit;
  let weekCut = capped || (!!base && base.at < limit);
  const notCovered = list.filter((n) => { if (n.to > limit) return true; weekCut = true; return false; }).map((n) => { if (n.from < limit) { weekCut = true; return { ...n, from: limit, merged: undefined, clamped: true }; } return n; });
  return { from: { seq: 0, at: capped ? limit : start }, source, cappedAtWeek: capped, weekCut, ...(capped ? { cutFrom: start } : {}), notCovered };
}

/** The `since` value that reaches back to `at` (10 minutes of slack, so asking a little later still reaches it), or undefined past the week cap. */
export function sinceFor(now: number, at: number): string | undefined {
  const need = now - at + 10 * 60_000, hours = Math.max(1, Math.ceil(need / 3_600_000));
  if (hours <= 48) return `${hours}h`;
  const days = Math.ceil(hours / 24);
  if (days <= 7) return `${days}d`;
  return now - at <= WEEK_MS ? "7d" : undefined;
}

/** Where a window came from. `repeat` (an earlier window read again) is not decided here. */
export type StartSource = "bookmark" | "first_use" | "unavailable" | "no_bookmark" | "since" | "away" | "recent";
/** Everything that decides where a default catch_up window starts. Nothing here is read from the city except `head`, and the start TIME never depends on it. */
export interface StartInput {
  now: number;
  /** The store is on and the caller has a scope: a bookmark can be used. */
  usable: boolean;
  /** A store exists but proved unreadable (its file was corrupt): "I couldn't read where you left off". */
  storeOff: boolean;
  /** The committed bookmark, null when none (or when not usable). */
  committed: Mark | null;
  /** The event log's head when known. Unknown (undefined) only changes whether a reset is noticed, which changes how the window is read (by seq or by time), never where it starts. */
  head?: number;
  /** The marks view (recap level 2+); undefined at lower levels, with marks off, or for a `since` window. */
  marksView?: MarksView;
  /** The caller's own `since`, in milliseconds (already parsed). */
  sinceMs?: number;
  /** The stored closed-work gap. */
  gap?: Range | null;
}
export interface StartDecision {
  from: Mark;
  source: StartSource;
  cappedAtWeek: boolean;
  logReset: boolean;
  bookmark: "committed" | "first_use" | "unavailable" | "none";
  plan?: AwayPlan;
  /** On the away/recent path: closed work before this time is not covered (the stored gap reaches back past the window's start). */
  gapBeforeAt?: number;
}

/**
 * The window of a catch_up call, by the one rule both catch_up and catch_up_status use: the caller's `since`, else the newest absence (level 2+), else the bookmark (cut at seven days,
 * restarted from its time when the event log was reset), else the last 12 hours. Pure.
 */
export function decideWindow(i: StartInput): StartDecision {
  const { now, usable, committed } = i;
  const resetLog = !!committed && i.head !== undefined && i.head < committed.seq;
  const plan = usable && i.marksView ? planAway(now, committed ? (resetLog ? { seq: 0, at: committed.at } : committed) : null, i.marksView) : undefined;
  if (i.sinceMs !== undefined) return { from: { seq: 0, at: now - i.sinceMs }, source: "since", cappedAtWeek: false, logReset: false, bookmark: usable ? (committed ? "committed" : "first_use") : i.storeOff ? "unavailable" : "none" };
  if (plan) {
    const gapBeforeAt = i.gap && i.gap.from.at < plan.from.at ? plan.from.at : undefined;
    return { from: plan.from, source: plan.source, cappedAtWeek: plan.cappedAtWeek, logReset: resetLog, bookmark: committed ? "committed" : "first_use", plan, ...(gapBeforeAt !== undefined ? { gapBeforeAt } : {}) };
  }
  if (committed) {
    const base: Mark = resetLog ? { seq: 0, at: committed.at } : committed;
    const capped = base.at < now - MAX_WINDOW_MS;
    return { from: capped ? { seq: 0, at: now - MAX_WINDOW_MS } : base, source: "bookmark", cappedAtWeek: capped, logReset: resetLog, bookmark: "committed" };
  }
  const source: StartSource = usable ? "first_use" : i.storeOff ? "unavailable" : "no_bookmark";
  return { from: { seq: 0, at: now - FIRST_WINDOW_MS }, source, cappedAtWeek: false, logReset: false, bookmark: usable ? "first_use" : source === "unavailable" ? "unavailable" : "none" };
}
