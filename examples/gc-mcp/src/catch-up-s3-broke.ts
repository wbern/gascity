// Recap S3 (level 3), "broke": each failing order is `new`, `ongoing` (it was already failing before the window) or `unknown`. The verdict comes from the order's failures in the
// 48 hours before the window (the lookback) and its run history before the window. A read that failed, was cut or hit its cap is never "nothing": it makes the order `unknown`
// ("failed N times; I couldn't check whether that is new"), never `new` (G6).
import type { GcClient } from "./gc-client.js";
import { scrubReason, REASON_STRUCTURED_MAX, type FailureGroup, type WindowEvent } from "./order-failures.js";

export const LOOKBACK_MS = 48 * 3_600_000;
export const LOOKBACK_MAX_EVENTS = 5_000;
export const LOOKBACK_BUDGET_MS = 3_000;
const EDGE_MS = 3_600_000;
const HISTORY_CHECK_MAX = 12, HISTORY_PARALLEL = 4, HISTORY_ENTRIES = 5, HISTORY_MS = 2_000;
const SUCCESS = ["exec", "wisp"], FAILURE = ["exec-failed", "exec-env-failed", "wisp-failed", "trigger-env-failed", "wisp-canceled"];

/** The order.failed events in the 48 hours before the window, newest first. `complete` is false when the read was cut or capped. Undefined (at the call site) means it failed. */
export interface Lookback { events: readonly WindowEvent[]; complete: boolean }
/** What an order's history before the window says: the newest success, or that it could not be read. */
/** `horizon` is the time of the oldest run read: without a success on record, an unbroken run is known only back to it (fewer rows than asked for does not prove the history ends there: it is pruned). */
export type HistoryFact = "unreadable" | { lastOk?: number; horizon?: number };

export interface BrokeNew { order: string; count: number; first: string; last: string; reason: string; last_ok_before?: string; history_checked: boolean }
export interface BrokeOngoing { order: string; count_in_window: number; failing_since: string; since_at_least: boolean; reason: string; reason_changed: boolean; history_checked: boolean }
export interface BrokeUnknown { order: string; count: number; why: "not_checked" | "history_unreadable" }
/** An order nobody asked the history about (past the first 12): neither new nor ongoing. */
export interface BrokeUnchecked { order: string; count: number; last: string }
export interface BrokeFacts { new: BrokeNew[]; ongoing: BrokeOngoing[]; unknown: BrokeUnknown[]; unchecked: BrokeUnchecked[]; recovered: string[] }

/** The newest success and whether each order's history could be read, for the orders in `groups` (at most 12, four at a time, 2 s each); the rest are not checked. */
export async function readHistoryFacts(gc: GcClient, groups: readonly FailureGroup[], signal?: AbortSignal): Promise<Map<string, HistoryFact>> {
  const out = new Map<string, HistoryFact>();
  const list = groups.slice(0, HISTORY_CHECK_MAX);
  for (let i = 0; i < list.length; i += HISTORY_PARALLEL) {
    await Promise.all(list.slice(i, i + HISTORY_PARALLEL).map(async (g) => {
      try {
        const r = await gc.get<{ entries?: { created_at: string; labels?: string[] | null }[] | null }>("/orders/history", { scoped_name: g.subject, limit: HISTORY_ENTRIES, before: g.first }, HISTORY_MS, undefined, signal);
        const ok = (r.entries ?? []).find((e) => (e.labels ?? []).some((l) => SUCCESS.includes(l)) && !(e.labels ?? []).some((l) => FAILURE.includes(l)));
        const at = ok ? Date.parse(ok.created_at) : NaN;
        const rows = r.entries ?? [], oldest = rows.length ? Date.parse(rows[rows.length - 1].created_at) : NaN;
        out.set(g.subject, { ...(Number.isFinite(at) ? { lastOk: at } : {}), ...(Number.isFinite(oldest) ? { horizon: oldest } : {}) });
      } catch { out.set(g.subject, "unreadable"); }
    }));
  }
  return out;
}

/** Sorts the failing groups of the window into new, ongoing and unknown. `fromAt` is where the window starts. */
export function classifyBroke(o: { failing: readonly FailureGroup[]; recovered: readonly FailureGroup[]; /** The orders whose history was asked about; absent means all. */ asked?: ReadonlySet<string>; lookback: Lookback | undefined; history: ReadonlyMap<string, HistoryFact>; fromAt: number }): BrokeFacts {
  const out: BrokeFacts = { new: [], ongoing: [], unknown: [], unchecked: [], recovered: o.recovered.map((g) => g.subject) };
  const edge = o.fromAt - LOOKBACK_MS;
  for (const g of o.failing) {
    if (o.asked && !o.asked.has(g.subject)) { out.unchecked.push({ order: g.subject, count: g.count, last: g.last }); continue; }
    const before = (o.lookback?.events ?? []).filter((e) => e.type === "order.failed" && e.subject === g.subject);   // newest first
    const h = o.history.get(g.subject);
    const fact = h !== undefined && h !== "unreadable" ? h : undefined;
    const checked = !!fact && g.success_checked !== false;   // the window's own history check (checkRecovered) must have been read too
    const lastOk = fact?.lastOk;
    let since = before.filter((e) => lastOk === undefined || Date.parse(e.ts) > lastOk);        // failures after the newest known success
    // No success on record and the history read stopped short: an unbroken run is known only back to the oldest run that was really read. A single older failure proves nothing about what lay between.
    let capped = false;
    if (fact && lastOk === undefined) {
      const within = fact.horizon === undefined ? [] : since.filter((e) => Date.parse(e.ts) >= fact.horizon!);
      capped = true; since = within.length ? within : since.slice(0, 1);
    }
    if (!before.length && (!o.lookback || !o.lookback.complete)) { out.unknown.push({ order: g.subject, count: g.count, why: "not_checked" }); continue; }
    if (since.length) {
      const oldest = since[since.length - 1], at = Date.parse(oldest.ts);
      const newestReason = scrubReason(before[0].message, g.subject, REASON_STRUCTURED_MAX);
      out.ongoing.push({ order: g.subject, count_in_window: g.count, failing_since: oldest.ts, since_at_least: at - edge < EDGE_MS || !o.lookback!.complete || capped, reason: g.reason, reason_changed: g.reason !== newestReason, history_checked: checked });
      continue;
    }
    out.new.push({ order: g.subject, count: g.count, first: g.first, last: g.last, reason: g.reason, ...(lastOk !== undefined ? { last_ok_before: new Date(lastOk).toISOString() } : {}), history_checked: checked });
  }
  return out;
}
