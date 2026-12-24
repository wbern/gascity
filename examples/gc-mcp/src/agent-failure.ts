// Mechanical signs that an agent will not answer a message (gcw-d2qci): an error it logged after the send, a process that is gone, or a delivery
// its log never shows. Every check is measured from the send boundary and reads only facts the supervisor exposes; none is a guess about the model.
import { clean, clip } from "./text.js";

/** The transcript must stay still this long after an error before it is reported: it absorbs a provider's back-to-back retry attempts. */
export const ERROR_SETTLE_S = 15;
/** The same window while the agent's turn still shows as running: a provider that retries after an error may take longer than ERROR_SETTLE_S to log again. */
export const ERROR_SETTLE_RUNNING_S = 60;
/** A delivered message whose log has not moved for this long is reported as not logged. */
export const NO_LOG_S = 60;
const MAX_ERROR_MESSAGE = 300;
/** Said when an error carries neither a message nor turn text. */
const NO_ERROR_MESSAGE = "the provider reported an error";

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
  const message = clean(String(e.message ?? "")) || clean(String(last.text ?? "")) || NO_ERROR_MESSAGE;   // blank, not only missing: ?? would keep an empty message
  return { category: clean(String(e.category ?? "")) || "error", code: clean(String(e.code ?? "")), message: clip(message, MAX_ERROR_MESSAGE), at: String(last.timestamp), atMs: Date.parse(String(last.timestamp)) };
}

/** When the error becomes reportable, in epoch ms; later while the turn is still running. */
export const errorSettledAt = (e: ErrorObservation, turnRunning = false): number => e.atMs + (turnRunning ? ERROR_SETTLE_RUNNING_S : ERROR_SETTLE_S) * 1000;

/** Lifecycle states in which no further answer will come (internal/session: closed, archived, failed-create, quarantined; plus failed, orphaned, canceled and expired as the wait store spells them). */
const TERMINAL_STATE = /^(closed|archived|failed|failed-create|quarantined|orphaned|canceled|cancelled|expired)$/i;
/** Lifecycle states of a session that is not running yet or any more but may wake and answer: the controller wakes an asleep session that was sent a message. */
const DORMANT_STATE = /^(asleep|creating|start-pending|draining|drained|suspended|stopped|stopping|closing|desired-.*)$/i;
export const isTerminalState = (state: unknown): boolean => TERMINAL_STATE.test(String(state ?? ""));
export const isDormantState = (state: unknown): boolean => DORMANT_STATE.test(String(state ?? ""));

/** Whether the record shows no live process: a terminal state always, otherwise only running === false. A dormant state (draining, creating, ...) with running true is a live agent finishing or waking. A missing record shows nothing. */
export function processDown(detail: any): boolean {
  if (!detail || typeof detail !== "object") return false;
  return detail.running === false || isTerminalState(detail.state);
}

/** Why a session that is down will not answer, or undefined while it may still wake or start (observed per poll from the session record). */
export function notRunningVerdict(detail: any, sawRunning: boolean, sinceMs: number): { terminal: boolean; state: string } | undefined {
  if (!processDown(detail)) return undefined;
  const raw = String(detail?.state ?? "");
  const state = isTerminalState(raw) || isDormantState(raw) ? raw : "";   // an "active" record with running false names no state worth saying
  if (isTerminalState(state)) return { terminal: true, state };
  const delivered = Date.parse(String(detail?.last_nudge_delivered_at ?? ""));
  // It was seen running at or after the send and is now gone, or the message was delivered and it has since stopped.
  if (sawRunning || (Number.isFinite(delivered) && delivered >= sinceMs)) return { terminal: false, state };
  return undefined;
}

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
  const delivered = Date.parse(String(f.detail?.last_nudge_delivered_at ?? ""));
  const last = Date.parse(String(f.lastEntryAt ?? ""));
  if (f.inTurn || !Number.isFinite(delivered) || f.nowMs - delivered < NO_LOG_S * 1000) return false;   // the window counts from delivery
  return delivered >= f.sinceMs && Number.isFinite(last) && last < f.sinceMs;
}

/** The spoken report of an error, with the category first so the cause is the first thing heard. */
export function errorText(name: string, e: ErrorObservation): string {
  return `${name} reported an error (${e.category}): ${e.message} The message was not answered.`;
}
export const notRunningText = (name: string, state?: string): string => `${name} is not running${state ? ` (${clean(state)})` : ""}; the message was not answered.`;
export const notLoggedText = (name: string): string => `${name} received the message but its log shows no sign of working on it; it may have failed. Check session_state or peek.`;
