// Transcript freshness (gcw-etnyx): whether what a transcript read shows can be
// the agent's newest state. Only facts the API reports are used: the
// transcript's last write and the conversation it was read under (#324), the
// session's open interaction, and its last_active.
import type { GcClient } from "./gc-client.js";
import type { ToolResult } from "./text.js";

/** last_active this far past the transcript's last write marks a read possibly stale. last_active also ticks on screen repaints (gcw-u9nt4), so it is only ever "possibly". */
export const POSSIBLY_STALE_AFTER_MS = 120_000;

const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface Freshness {
  /** An interaction (an approval or question prompt) is open: the agent is waiting on something the transcript does not show yet. */
  stale: boolean;
  /** Nothing is pending, but the session was active well after the transcript's last write. */
  possibly_stale: boolean;
  transcript_last_entry_at?: string;
  provider_session_id?: string;
  pending_interaction?: string;
  /** The open interaction could not be read, so stale is not known. */
  pending_unknown?: boolean;
  session_last_active?: string;
}

/** pending: the open interaction, null when none is open, undefined when it could not be read. */
export function freshnessOf(input: { transcript: any; pending: { kind?: string } | null | undefined; lastActive?: unknown }): Freshness {
  const t = input.transcript ?? {};
  const written = typeof t.transcript_last_entry_at === "string" && ISO.test(t.transcript_last_entry_at) ? t.transcript_last_entry_at : undefined;
  const active = typeof input.lastActive === "string" && ISO.test(input.lastActive) ? input.lastActive : undefined;
  const f: Freshness = { stale: input.pending != null, possibly_stale: false };
  if (written) f.transcript_last_entry_at = written;
  if (typeof t.provider_session_id === "string" && ID.test(t.provider_session_id)) f.provider_session_id = t.provider_session_id;
  if (input.pending) f.pending_interaction = String(input.pending.kind || "interaction").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "interaction";
  if (input.pending === undefined) f.pending_unknown = true;
  if (active) f.session_last_active = active;
  if (!f.stale && written && active && Date.parse(active) - Date.parse(written) > POSSIBLY_STALE_AFTER_MS) f.possibly_stale = true;
  return f;
}

/** One sentence for the reply text when the read may not show the newest state; undefined when it does. */
export function freshnessHint(f: Freshness): string | undefined {
  if (f.stale) return "The agent is waiting on a prompt that is not in its transcript yet; the transcript shows what came before it.";
  if (f.possibly_stale) return "The agent may be newer than this transcript (its last write was earlier than its last activity).";
  return undefined;
}

/** Freshness for a transcript response of session id: reads the open interaction once. A failed read leaves it unknown rather than failing the transcript read. */
export async function readFreshness(gc: GcClient, id: string, transcript: any, lastActive: unknown, timeoutMs?: number): Promise<Freshness> {
  let pending: { kind?: string } | null | undefined;
  try {
    const r = await gc.get<{ pending?: { request_id?: string; kind?: string } }>(`/session/${encodeURIComponent(id)}/pending`, undefined, timeoutMs);
    pending = r?.pending?.request_id ? { kind: r.pending.kind } : null;
  } catch {
    pending = undefined;
  }
  return freshnessOf({ transcript, pending, lastActive });
}

/** result with freshness in its structured output. When the read may not show the newest state, the hint is in structured.freshness_hint and is appended to the text if the text stays within maxChars (a spoken reply's limit). */
export function withFreshness(result: ToolResult, f: Freshness, maxChars = Number.POSITIVE_INFINITY): ToolResult {
  const hint = freshnessHint(f);
  const structured = { ...(result.structured ?? {}), freshness: f, ...(hint ? { freshness_hint: hint } : {}) };
  const text = hint && result.text.length + 1 + hint.length <= maxChars ? `${result.text} ${hint}` : result.text;
  return { ...result, text, structured };
}
