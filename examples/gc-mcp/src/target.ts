// Finding the session a read tool is about: the live list first, then a closed session by its exact ID, then the read-access check.
// Lives apart from voice.ts so that tools.ts and guide.ts can share it without an import cycle.
import { readVerdict } from "./access.js";
import { disambiguation, labelOf, readSessionById, resolveSession, type Resolution, type SessionRef } from "./sessions.js";
import { clean, clip, type ToolResult } from "./text.js";
import type { Deps } from "./tools.js";
import type { WriteCtx } from "./writes.js";

export const SPOKEN_MAX = 280;          // every spoken text stays at or under this

export type Found = { hit: SessionRef } | { say: ToolResult };

/**
 * Resolve a name, ID or the default against the live list. A closed session is not in the list but is still readable by its exact ID:
 * its reply, or the fact that it is gone, must not read as "no such session". A closed session is never reached by alias or name.
 */
export async function locate(d: Deps, session?: string, readBudgetMs?: () => number, readSignal?: AbortSignal): Promise<Resolution> {
  const res = await resolveSession(d.gc, session, d.defaultSession, readBudgetMs, readSignal);
  if (res.kind !== "none") return res;
  const closed = await readSessionById(d.gc, res.query, readBudgetMs, readSignal);
  return closed ? { kind: "one", hit: closed } : res;
}

/** Resolve a spoken name (or the default) and check that this token may READ it. */
export async function target(d: Deps, who: WriteCtx | undefined, session?: string, readBudgetMs?: () => number, readSignal?: AbortSignal): Promise<Found> {
  const res = await locate(d, session, readBudgetMs, readSignal);
  if (res.kind === "incomplete") return { say: { text: "The session list is incomplete, so I cannot safely choose an agent.", structured: { found: false, reason: "incomplete_sessions" } } };
  if (res.kind === "nodefault") return { say: { text: "Which session? No default session is set.", structured: { found: false, reason: "no_session" } } };
  if (res.kind === "bad") return { say: { text: "That is not a valid session name.", structured: { found: false, reason: "bad_name" } } };
  if (res.kind === "many") return { say: { text: clip(disambiguation(res.hits), SPOKEN_MAX), structured: { found: false, ambiguous: true, candidates: res.hits.slice(0, 6).map(labelOf) } } };
  if (res.kind === "none") return { say: { text: clip(`No session matches "${clean(res.query).slice(0, 40)}".`, SPOKEN_MAX), structured: { found: false } } };
  // Who may read what is decided in access.ts, which also says WHY when the answer is no (protected list, read list, scope, writes off).
  const v = readVerdict(d, who, res.hit);
  if (!v.ok) return { say: { text: v.text, structured: v.structured } };
  return { hit: res.hit };
}
