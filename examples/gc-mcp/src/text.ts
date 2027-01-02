// Shared text helpers for every tool: clip, untrusted-content cleaning, and the guard that maps supervisor errors to speakable text.
import { ReplyStateError } from "./reply-state.js";
import { GcError } from "./gc-client.js";
import { redactDeep, redactText } from "./redact.js";
import { carrySaid } from "./catch-up-said.js";

export interface ToolResult { text: string; structured: Record<string, unknown> }
export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
// Free text from transcripts/mail/beads is attacker-influenceable: redact FIRST (a clipped
// secret can fall under a pattern threshold), drop links, collapse whitespace, then clip.
export const clean = (s: unknown) => redactText(String(s ?? "")).replace(/https?:\/\/\S+/gi, "[link]").replace(/\s+/g, " ").trim();
export const untrusted = (s: unknown, n: number) => clip(clean(s), n);
export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
/** Say a name aloud: "crm/steve" is read "crm slash steve". */
export const speakName = (s: string) => s.replace(/\//g, " slash ");

/** One honest sentence per kind of failure, never "unavailable" for everything. */
export function gcErrorResult(e: GcError): ToolResult {
  const detail = redactText(e.message).slice(0, 120);
  const text = e.kind === "not_found" ? "Gas City has no such thing: it was not found."
    : e.kind === "too_large" ? "That is too large to read in one go, so I did not read it."
    : e.kind === "timeout" ? "Gas City took too long to answer, so I stopped waiting."
    : e.kind === "unavailable" ? `Gas City is not responding right now${e.status ? ` (${e.status})` : ""}.`
    : `Gas City refused that (${e.status}: ${detail}).`;
  return { text, structured: { error: true, kind: e.kind, status: e.status } };
}

// Every handler goes through guard(): redaction + speakable error mapping.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function guard(fn: (a: any) => Promise<ToolResult>): (a: any) => Promise<ToolResult> {
  return async (args) => {
    try {
      const r = await fn(args);
      return carrySaid(r, { text: redactText(r.text), structured: redactDeep(r.structured) });
    } catch (e) {
      if (e instanceof GcError) return gcErrorResult(e);
      if (e instanceof ReplyStateError) return { text: "Reply tracking is unavailable, so automatic continuation stopped. Do not resend automatically.", structured: { error: true, kind: "reply_state_unavailable", automatic_retry: false, completion: "not_proven" } };
      throw e;
    }
  };
}

/** A value as one shell word: left bare when plainly safe, else in single quotes with embedded quotes escaped. */
export function shellQuote(v: string): string {
  return /^[A-Za-z0-9._/:@-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`;
}

/** "30m", "2h", "1d" as a Go duration for the API's since parameter ("1d" is "24h"). */
export function toGoDuration(s: string): string {
  const m = /^(\d+)\s*([smhd])$/.exec(s.trim());
  if (!m) throw new Error("since must look like 30m, 2h or 1d");
  const n = Number(m[1]);
  return m[2] === "d" ? `${n * 24}h` : `${n}${m[2]}`;
}

/** A reply-state READ that could not be made. Never an answer about the send: it may have landed, so the caller is told not to resend and to try again. */
export const CANT_CHECK_SEND = "I can't check that send right now. Don't resend; try again shortly.";
export function cantCheckSend(): ToolResult {
  return { text: CANT_CHECK_SEND, structured: { found: false, reason: "reply_state_unavailable", complete: false, completion: "not_proven" } };
}
