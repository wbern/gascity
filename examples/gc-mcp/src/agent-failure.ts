// Mechanical signs that an agent will not answer a message (gcw-d2qci): an error it logged after the send, a process that is gone, or a delivery
// its log never shows. Every check is measured from the send boundary and reads only facts the supervisor exposes; none is a guess about the model.
import { clean, clip } from "./text.js";

/** The transcript must stay still this long after an error before it is reported: it absorbs a provider's back-to-back retry attempts. */
export const ERROR_SETTLE_S = 15;
/** A delivered message whose log has not moved for this long is reported as not logged. */
export const NO_LOG_S = 60;
const MAX_ERROR_MESSAGE = 300;

/** The reasons a wait stops at once because the agent will not answer. */
export const FAILURE_REASONS = ["agent_reported_error", "agent_not_running", "no_transcript_after_send"] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];
export const isFailureReason = (reason: unknown): reason is FailureReason => FAILURE_REASONS.includes(reason as FailureReason);

/** A turn as the conversation transcript serves it; system_event is typed on turns that record an error. */
export interface FailureTurn { role?: string; text?: string; timestamp?: string; system_event?: { kind?: string; category?: string; code?: string; message?: string } }

export interface ErrorObservation { category: string; code: string; message: string; at: string; atMs: number }

/** The error the transcript ENDS on after the boundary: the newest turn since the send, when that turn records an error. An older core serves no system_event, so none is seen. */
export function trailingError(turns: readonly FailureTurn[], sinceMs: number): ErrorObservation | undefined {
  const after = turns.filter((t) => Date.parse(String(t.timestamp ?? "")) > sinceMs);
  const last = after.at(-1);
  if (last?.system_event?.kind !== "error") return undefined;
  const e = last.system_event;
  return { category: clean(String(e.category ?? "")) || "error", code: clean(String(e.code ?? "")), message: clip(clean(String(e.message ?? last.text ?? "")), MAX_ERROR_MESSAGE), at: String(last.timestamp), atMs: Date.parse(String(last.timestamp)) };
}

/** When the error becomes reportable, in epoch ms. */
export const errorSettledAt = (e: ErrorObservation): number => e.atMs + ERROR_SETTLE_S * 1000;

/** What the agent's record and transcript show about a message that was delivered at `sinceMs`. */
export interface DeliveryFacts {
  /** The session record: last_nudge_delivered_at proves delivery. */
  detail: any;
  /** transcript_last_entry_at from the conversation read. */
  lastEntryAt: string | undefined;
  /** Whether the agent is in a turn, from the session record. */
  inTurn: boolean;
  sinceMs: number;
  nowMs: number;
}

/** Delivered, yet the log has not moved since before the send for NO_LOG_S, and the agent is not in a turn. Unknown facts never qualify. */
export function deliveredButNotLogged(f: DeliveryFacts): boolean {
  if (f.inTurn || f.nowMs - f.sinceMs < NO_LOG_S * 1000) return false;
  const delivered = Date.parse(String(f.detail?.last_nudge_delivered_at ?? ""));
  const last = Date.parse(String(f.lastEntryAt ?? ""));
  return Number.isFinite(delivered) && delivered >= f.sinceMs && Number.isFinite(last) && last < f.sinceMs;
}

/** The spoken report of an error, with the category first so the cause is the first thing heard. */
export function errorText(name: string, e: ErrorObservation): string {
  return `${name} reported an error (${e.category}): ${e.message} The message was not answered.`;
}
export const notRunningText = (name: string): string => `${name} is not running; the message was not answered.`;
export const notLoggedText = (name: string): string => `${name} received the message but its log shows no sign of working on it; it may have failed. Check session_state or peek.`;
