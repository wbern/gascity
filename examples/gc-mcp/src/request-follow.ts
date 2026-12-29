// Following an accepted (202) async request to its outcome with GET /request/{requestId}?after_seq=<event_cursor>. spawn_session and send_to_session share it.
import { GcError, type GcClient } from "./gc-client.js";
import { clip } from "./text.js";
import { redactText } from "./redact.js";
import type { Clock } from "./tools.js";

export const SEND_WAIT_MS = 3_000;
export const SEND_POLL_MS = 150;
const READ_CAP_MS = 8_000;
const SINGLE_READ_MS = 2_000;

/** What reading a request's outcome found. succeeded and failed carry the response as served so a caller can parse its own event. */
export type FollowOutcome =
  | { state: "pending" }
  | { state: "succeeded"; raw: unknown; payload: unknown }
  | { state: "failed"; raw: unknown; code: string; message: string }
  | { state: "outcome_unknown" }
  | { state: "gone" }
  | { state: "error"; message: string };

interface RawOutcome { state?: unknown; event?: { payload?: Record<string, unknown> } }

/** Classifies one GET /request answer. An answer that is terminal but has no readable event is still succeeded or failed, with no detail. */
export function classifyOutcome(raw: unknown): FollowOutcome {
  const r = (raw ?? {}) as RawOutcome;
  const payload = r.event?.payload;
  if (r.state === "pending") return { state: "pending" };
  if (r.state === "outcome_unknown") return { state: "outcome_unknown" };
  if (r.state === "succeeded") return { state: "succeeded", raw, payload };
  if (r.state === "failed") return { state: "failed", raw, code: typeof payload?.error_code === "string" ? payload.error_code : "", message: typeof payload?.error_message === "string" ? payload.error_message : "" };
  return { state: "error", message: "unreadable outcome" };
}

/**
 * Reads the request's outcome until it is terminal or waitMs has passed (waitMs 0 reads once). A 404 is gone. A read error does not end the
 * wait: the last one is returned if nothing better arrives before the deadline. A pending answer at the deadline is returned as pending.
 */
export async function followRequest(gc: GcClient, requestId: string, cursor: string, o: { waitMs: number; pollMs: number; clock: Clock }): Promise<FollowOutcome> {
  const deadline = o.clock.now() + o.waitMs;
  let out: FollowOutcome = { state: "pending" };
  for (;;) {
    try { out = classifyOutcome(await gc.get(`/request/${encodeURIComponent(requestId)}`, { after_seq: cursor }, o.waitMs > 0 ? Math.max(1, Math.min(READ_CAP_MS, deadline - o.clock.now())) : SINGLE_READ_MS)); }
    catch (err) {
      if (err instanceof GcError && err.status === 404) return { state: "gone" };
      out = { state: "error", message: err instanceof GcError ? clip(redactText(err.message), 80) : "unexpected error" };
    }
    if (out.state !== "pending" && out.state !== "error") return out;
    if (o.clock.now() + o.pollMs > deadline) return out;
    await o.clock.sleep(o.pollMs);
  }
}
