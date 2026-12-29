// spawn_session (gcw-lfhh4): its limits, its input shapes and the reading of a create request's outcome. The write itself goes through
// WriteGate.spawn (writes.ts), the same pipeline as send_to_session: confirm hook, rate limits, kill switch, audit and the journaled Idempotency-Key.
import { z } from "zod";
import type { components } from "./api-types.js";
import { shellQuote } from "./text.js";

export const SPAWN_WAIT_MS = 12_000;          // the bounded outcome read
export const SPAWN_AGENTS_TIMEOUT_MS = 4_000;  // the one GET /agents a spawn makes (name resolution and the configured-template check)
export const SPAWN_STATUS_TIMEOUT_MS = 2_000;  // GET /status is informational (the suspended FYI), so it never holds a spawn up for long
// Worst case for one call: /agents 4 s + /status 2 s + the POST 8 s + the outcome read 12 s, about 26 s.
/**
 * How long a re-send under the journaled key is attempted: 25 min, a margin under the supervisor's 30 min idempotency TTL
 * (internal/api/server.go newIdempotencyCache). That cache is in memory, so a supervisor or city restart (or eviction past 1024
 * completed keys) forgets keys sooner; the answers say so rather than promising more.
 */
export const SPAWN_KEY_TTL_MS = 25 * 60_000;
export const SPAWN_POLL_MS = 1_000;
export const SEND_CHECK_POLLS = 4;             // how many times a send's outcome is read before it is reported as accepted only
export const SEND_CHECK_POLL_MS = 400;
export const SPAWN_TRACK_MS = 3_600_000;      // how long a spawn's request stays re-checkable with spawn_session{request_id}
export const MAX_TITLE = 200;
export const MAX_TEMPLATE = 128;
const ALIAS_MAX = 64;
// Gas City's own alias rule (internal/session/names.go ValidateAlias), so a name it would refuse is refused here before anything is spent.
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*(\/[A-Za-z0-9][A-Za-z0-9_.-]*)*$/;

export const validTemplate = (s: unknown): s is string => typeof s === "string" && s.length <= MAX_TEMPLATE && NAME.test(s);
/** A title stays on one line in the answer's gc command: no tab, newline, carriage return, NEL, line/paragraph separator or bidi control. */
export const TITLE_BREAK = /[\t\n\r\u0085\u2028\u2029\u202A-\u202E\u2066-\u2069]/;
export const validAlias = (s: unknown): s is string =>
  typeof s === "string" && s.length <= ALIAS_MAX && NAME.test(s) && s !== "human" && !s.startsWith("s-") && !/^gc-\d+$/.test(s);

/**
 * The gc CLI command that starts the same session, quoted for a POSIX shell, with --no-attach because spawn_session never attaches.
 * A message has no `gc session new` flag; it is the first turn.
 */
export function sessionNewCommand(template: string, alias?: string, title?: string): string {
  return ["gc session new", shellQuote(template), ...(alias ? ["--alias", shellQuote(alias)] : []), ...(title !== undefined ? ["--title", shellQuote(title)] : []), "--no-attach"].join(" ");
}

export interface SpawnArgs { template?: unknown; alias?: unknown; title?: unknown; message?: unknown; request_id?: unknown }

type RequestOutcome = components["schemas"]["RequestOutcome"];
/** What the request outcome says, read at the edge: the new session's identifiers, the typed failure, or still pending. */
export type SpawnOutcome =
  | { state: "pending" }
  | { state: "created"; session: { id: string; alias?: string; template?: string; session_name?: string } }
  | { state: "failed"; code: string; message: string; session?: string }
  | { state: "unknown"; why: "outcome_unknown" | "unreadable" };

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const created = z.object({
  state: z.literal("succeeded"),
  event: z.object({ type: z.literal("request.result.session.create"), payload: z.object({ request_id: z.string(),
    session: z.object({ id: z.string().regex(SESSION_ID), alias: z.string().optional(), template: z.string().optional(), session_name: z.string().optional() }) }) }),
});
const failed = z.object({
  state: z.literal("failed"),
  event: z.object({ type: z.literal("request.failed"), payload: z.object({ request_id: z.string(), error_code: z.string().min(1), error_message: z.string(), session_id: z.string().regex(SESSION_ID).optional() }) }),
});

/**
 * GET /request/{requestId} (get-request-outcome) for a session create: succeeded carries request.result.session.create with the session as GET /session/{id}
 * returns it, failed carries request.failed. A terminal answer whose event does not parse, or belongs to another request, is reported as unreadable.
 */
export function readOutcome(raw: unknown, requestId: string): SpawnOutcome {
  const state = (raw as Partial<RequestOutcome> | null)?.state;
  if (state === "pending") return { state: "pending" };
  if (state === "outcome_unknown") return { state: "unknown", why: "outcome_unknown" };
  const ok = created.safeParse(raw);
  if (ok.success && ok.data.event.payload.request_id === requestId) return { state: "created", session: ok.data.event.payload.session };
  const no = failed.safeParse(raw);
  if (no.success && no.data.event.payload.request_id === requestId) {
    const p = no.data.event.payload;
    return { state: "failed", code: p.error_code, message: p.error_message, ...(p.session_id ? { session: p.session_id } : {}) };
  }
  return { state: "unknown", why: "unreadable" };
}

/** A send's terminal request.failed, read from GET /request/{requestId}; anything else (pending, succeeded, unreadable) is not a failure. */
export function readSendFailure(raw: unknown, requestId: string): { code: string; message: string } | undefined {
  const no = failed.safeParse(raw);
  if (!no.success || no.data.event.payload.request_id !== requestId) return undefined;
  return { code: no.data.event.payload.error_code, message: no.data.event.payload.error_message };
}
