// whats_new with GC_MCP_WHATS_NEW_FULL: the whole window is walked and counted (never the API's total), routine events fold into one count,
// and failing orders are named with their count and reason.
import type { GcClient } from "./gc-client.js";
import { checkRecovered, groupFailures, readWindow, REASON_SPOKEN_MAX, scrubReason, type FailureGroup, type WindowEvent } from "./order-failures.js";
import { plural, type ToolResult } from "./text.js";

const TOP_TYPES = 5;
const NAMED_FAILURES = 4;

/** Order and wisp bookkeeping that happens all day: order.fired, order.completed and bead events for wisps. */
export function isRoutine(e: WindowEvent): boolean {
  if (e.type === "order.fired" || e.type === "order.completed") return true;
  const b = e.payload?.bead;
  return e.type.startsWith("bead.") && (b?.no_history === true || b?.ephemeral === true);
}

/** "5 minutes ago", "3 hours ago", "2 days ago". */
export function ago(fromMs: number, toMs: number): string {
  const min = Math.max(0, Math.round((toMs - fromMs) / 60_000));
  if (min < 60) return `${plural(min, "minute")} ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${plural(h, "hour")} ago` : `${plural(Math.round(h / 24), "day")} ago`;
}

const failureText = (g: FailureGroup): string => `${g.subject} failed ${plural(g.count, "time")}${g.reason ? `: ${scrubReason(g.reason, g.subject, REASON_SPOKEN_MAX)}` : ""}${g.success_checked ? "" : " (not checked for a later success)"}`;

/** The counted summary of `since` (a Go duration) that whats_new gives when the full window is on; `label` is the window as the person said it. */
export async function whatsNewFull(gc: GcClient, since: string, label: string, now: Date): Promise<ToolResult> {
  const w = await readWindow(gc, since);
  const counted = w.events.length;
  if (!counted) return { text: `Nothing new in the last ${label}.`, structured: { counted: 0, truncated: false, by_type: {}, routine: 0, failing_orders: [], recovered_orders: [] } };
  const by: Record<string, number> = {};
  let routine = 0;
  for (const e of w.events) { if (isRoutine(e)) routine++; else by[e.type] = (by[e.type] ?? 0) + 1; }
  const { failing, recovered } = await checkRecovered(gc, groupFailures(w.events), now);
  const top = Object.entries(by).filter(([k]) => k !== "order.failed").sort((x, y) => y[1] - x[1]).slice(0, TOP_TYPES);
  const backTo = w.truncated && w.oldest ? ago(Date.parse(w.oldest), now.getTime()) : undefined;
  const parts = [`In the last ${label}, ${backTo ? `counted the newest ${counted} events, back to ${backTo}` : `${counted} events`}`];
  const notable = top.map(([k, v]) => `${v} ${k}`);
  if (routine) notable.push(`${routine} routine order and wisp`);
  let text = parts[0] + (notable.length ? `: ${notable.join(", ")}.` : ".");
  if (failing.length) {
    const named = failing.slice(0, NAMED_FAILURES).map(failureText).join("; ");
    text += ` Failing: ${named}${failing.length > NAMED_FAILURES ? `; and ${failing.length - NAMED_FAILURES} more` : ""}.`;
  }
  return {
    text,
    structured: {
      counted, truncated: w.truncated, pages: w.pages, back_to: w.truncated ? w.oldest : undefined, by_type: by, routine,
      failing_orders: failing, recovered_orders: recovered.map((g) => g.subject),
    },
  };
}
