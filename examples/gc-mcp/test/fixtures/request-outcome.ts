// What a fake supervisor needs for an accepted send_to_session to read as delivered: a 202 that carries an event_cursor, and GET /request/{id} answering succeeded.
export const ACCEPTED_CURSOR = "41";

/** The 202 body of an accepted /submit, with the cursor its outcome is read from. */
export const acceptedBody = (requestId: string, extra: Record<string, unknown> = {}) => ({ request_id: requestId, event_cursor: ACCEPTED_CURSOR, status: "accepted", ...extra });

/** A GET /request/{id} answer for a submit that was delivered; undefined for any other path. `payload` adds to request.result.session.submit. */
export function submitOutcomeResponse(pathname: string, payload: Record<string, unknown> = {}): Response | undefined {
  const m = /\/request\/([^/]+)$/.exec(pathname);
  if (!m) return undefined;
  return Response.json({ state: "succeeded", operation: "session.submit", request_id: m[1],
    event: { type: "request.result.session.submit", payload: { request_id: m[1], session_id: "s", queued: false, intent: "default", ...payload } } });
}
