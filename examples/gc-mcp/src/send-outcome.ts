// What Gas City's outcome for an accepted send_to_session means, and what may be said about it (gcw-egwly).
import { z } from "zod";
import { clip } from "./text.js";
import { redactText } from "./redact.js";

/**
 * Codes (internal/api/huma_handlers_sessions_command.go sendSubmit, handler_session_errors.go) that prove nothing was written to the session:
 * the target did not resolve, or the runtime cannot interrupt a turn so the send stopped before it began. submit_failed proves it only when it wraps
 * runtime.ErrRuntimeUnavailable raised before any write; the same code also wraps session.ErrInterruptOutcomeUnknown (which wraps the same error),
 * the interrupt having been sent or perhaps sent. Anything else (timeout, internal_error, an unreadable code) may have partly landed.
 */
const NOTHING_LANDED = new Set(["resolve_failed", "turn_interrupt_unsupported"]);
const RUNTIME_UNAVAILABLE = "runtime unavailable";
const INTERRUPT_OUTCOME_UNKNOWN = "the interrupt was sent, or may have been, and its outcome is unknown";

/** True only when the failure proves the message was neither sent nor queued, so the same text may be sent again. */
export function provesNothingLanded(code: string, message: string): boolean {
  if (NOTHING_LANDED.has(code)) return true;
  if (code !== "submit_failed") return false;
  const m = message.toLowerCase();
  return m.includes(RUNTIME_UNAVAILABLE) && !m.includes(INTERRUPT_OUTCOME_UNKNOWN);
}

const submitSucceeded = z.object({
  queued: z.boolean().optional(),
  intent: z.string().optional(),
  will_start: z.boolean().optional(),
  will_not_start_reason: z.string().optional(),
  interrupt: z.object({ outcome: z.string() }).optional(),
}).passthrough();
/** The parts of request.result.session.submit that decide the wording. An unreadable payload is treated as absent. */
export type SubmitSuccess = { queued: boolean; willStart?: boolean; whyNot?: string; interrupt?: string };
export function readSubmitSuccess(payload: unknown): SubmitSuccess | undefined {
  const p = submitSucceeded.safeParse(payload);
  if (!p.success) return undefined;
  return { queued: p.data.queued === true, ...(p.data.will_start !== undefined ? { willStart: p.data.will_start } : {}), ...(p.data.will_not_start_reason ? { whyNot: p.data.will_not_start_reason } : {}), ...(p.data.interrupt ? { interrupt: p.data.interrupt.outcome } : {}) };
}

const INTERRUPT_TEXT: Record<string, string> = {
  settled: "Interrupted {n} and sent your message.",
  no_turn: "{n} wasn't mid-turn, so your message was sent normally.",
  stale: "{n}'s turn had already moved on, so nothing was interrupted; your message was sent normally.",
  unsettled: "Interrupted {n}, but its turn was not seen to end in time. Your message was sent.",
  unavailable: "I could not interrupt {n}, but your message was sent normally.",
};

/** The spoken text and delivery word for a confirmed send. "queued" means Gas City holds it for the session's next turn or run. */
export function confirmedSay(s: SubmitSuccess | undefined, name: string, intent: string, asFollowUp: boolean): { text: string; delivery: "confirmed" | "queued" } {
  if (s?.queued) {
    const text = s.willStart === false ? `Queued for ${name}, but Gas City will not start it${s.whyNot ? `: ${clip(redactText(s.whyNot), 140).replace(/[.\s]+$/, "")}` : ""}.` : `Queued for ${name}; it goes in when its current turn ends.`;
    return { text, delivery: "queued" };
  }
  if (intent === "interrupt_now") {
    const known = s?.interrupt ? INTERRUPT_TEXT[s.interrupt] : undefined;
    if (known) return { text: known.replaceAll("{n}", name), delivery: "confirmed" };
  }
  return { text: `Sent to ${name}${asFollowUp ? " as a follow-up" : ""}.`, delivery: "confirmed" };
}

/** Spoken text for a failure Gas City reported after accepting the send. */
export function failureSay(code: string, message: string, name: string, intent: string, proven: boolean): string {
  if (!proven) return `Gas City reported that delivery to ${name} failed; part of it may have landed. Check before sending again.`;
  const why = clip(redactText(message || code), 120).replace(/[.\s]+$/, "");
  if (intent === "interrupt_now" && code === "turn_interrupt_unsupported") return `I couldn't interrupt ${name}, so your message was not sent or queued.`;
  return `Gas City could not deliver that to ${name}: ${why}. Nothing was sent.`;
}

export const PENDING_SAY = (name: string) => `Gas City accepted it for ${name} and is still delivering it. Use wait_for_reply to hear back; it will tell you if delivery fails.`;
export const UNCONFIRMED_SAY = (name: string) => `Gas City accepted it for ${name}; delivery isn't confirmed.`;
