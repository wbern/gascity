// Recap S3 (level 3), "landed": one entry per closed bead, with what the bead itself records (generic keys, and the optional GC_MCP_RECAP_LANDED_KEYS). Who did it is said only
// when it is known: `worker` is the close event's actor, and only when that actor is a session of this city; `assignee` and `filed_by` are labelled as such. The bead's `owner`
// (an e-mail address) is never read. The close reason and every metadata value are an agent's own words: redacted, clipped and untrusted. "Merged" and "live" are never claimed.
import { isReadDenied, readDenyList, readVerdict } from "./access.js";
import { redactText } from "./redact.js";
import { spokenName, type SessionRef } from "./sessions.js";
import { clean, clip } from "./text.js";
import type { WindowEvent } from "./order-failures.js";
import type { Deps } from "./tools.js";

const LANDED_TYPES = new Set(["task", "bug", "feature", "epic"]);
export const CLOSE_REASON_MAX = 400;
const VALUE_MAX = 200, TITLE_MAX = 300;
/** The bead and metadata keys the level 3 read keeps from a close event, for the optional keys too. */
export const landedKeep = (extra: readonly string[]) => ({ bead: ["created_by", "close_reason"], metadata: ["gc.work_outcome", "gc.work_commit", "gc.work_branch", "gc.work_verification", "gc.pr_number", "gc.session_name", "gc.session_id", ...extra] });

export interface LandedItem {
  bead: string; title: string; type: string; closed_at: string; worker?: string; assignee?: string; filed_by?: string;
  landed: { outcome?: string; commit?: string; branch?: string; pr?: { number: string; repo?: string; url?: string }; verification?: string; extra: Record<string, string> };
  close_reason: string; heard_worker_since: boolean; earlier?: boolean; untrusted: true;
  /** Internal, not in the wire shape: the name the person hears, and the session of the worker. */
  spoken: { worker?: string; assignee?: string; filedBy?: string }; workerSession?: string;
}
export interface LandedRead { items: LandedItem[]; not_work: number }

interface Bead { id?: string; title?: string; issue_type?: string; assignee?: string; created_by?: string; close_reason?: string; labels?: unknown; no_history?: boolean; ephemeral?: boolean; metadata?: Record<string, unknown>; pr_number?: unknown; pr_repo?: unknown; pr_url?: unknown; branch?: unknown }
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const beadOf = (e: WindowEvent): Bead => ((e.payload as { bead?: Bead } | null | undefined)?.bead ?? {}) as Bead;
const value = (v: unknown, max = VALUE_MAX): string => clip(clean(str(v)), max);
const asRef = (name: string): SessionRef => ({ id: name, alias: name, agent_name: name });
const norm = (s: string): string => s.toLowerCase().trim();

/** Every session an actor name could be: by alias, template, agent name or id. */
export function sessionsNamed(actor: string, sessions: readonly SessionRef[]): SessionRef[] {
  const a = norm(actor);
  if (!a || a === "cache-reconcile") return [];
  return sessions.filter((s) => [s.alias, s.template, s.agent_name, s.id, s.session_name].some((x) => typeof x === "string" && norm(x) === a));
}

/** The one session an actor is: an alias or id names one session; a template or agent name counts only when exactly one session has it. Otherwise undefined (see `known`). */
export function resolveActor(actor: string, sessions: readonly SessionRef[]): SessionRef | undefined {
  const all = sessionsNamed(actor, sessions);
  if (all.length === 1) return all[0];
  const a = norm(actor), exact = all.filter((s) => [s.alias, s.id].some((x) => typeof x === "string" && norm(x) === a));
  return exact.length === 1 ? exact[0] : undefined;
}

/**
 * The closed beads of the window (and of the stored gap, flagged `earlier`), newest first, deduped by bead id. Where a close appears twice (the agent's and the cache's echo),
 * the one whose actor resolves to a session wins, by resolution and not by name. A bead whose actor or assignee may not be read is not listed, is not counted anywhere, and its words are never sent.
 */
export function buildLandedS3(d: Deps, who: Parameters<typeof readVerdict>[1], events: readonly WindowEvent[], earlier: readonly WindowEvent[], sessions: readonly SessionRef[], o: { keys: readonly string[]; heardAt: (session: string) => number | undefined }): LandedRead {
  const seen = new Set<string>(), items: LandedItem[] = [];
  let dropped = 0;
  // A bead is gone, with its words and every count, when ANY copy of it (either list) was closed by or assigned to an agent that may not be read: the name as written, or any session it could be.
  const mayRead = (name: string): boolean => { if (!name || name === "cache-reconcile") return true; if (isReadDenied(d, asRef(name))) return false; const hit = sessionsNamed(name, sessions); return hit.length ? hit.every((x) => readVerdict(d, who, x).ok) : readVerdict(d, who, asRef(name)).ok; };
  // The session that did the work (gc.session_name, gc.session_id): when no listed session carries it (the worker session is gone), it only removes the bead if the deny list matches it; an allow list that does not name a raw session id is no reason.
  const mayReadWorker = (name: string): boolean => (!name || sessionsNamed(name, sessions).length ? mayRead(name) : !isReadDenied(d, asRef(name)));
  // With a read deny or allow list set, a bead is gone when any copy names an agent that may not be read (the closer, the assignee, the filer, the session that did the work), and its words
  // are given only when some copy names a closer who may be read: a cache copy alone says nobody. The title stays, as at levels 0 to 2. With no list set nothing here changes.
  const listSet = readDenyList(d).length > 0 || (d.peekAllow?.length ?? 0) > 0;
  const denied = new Set<string>(), closerKnown = new Set<string>();
  for (const e of [...events, ...earlier]) {
    const b = beadOf(e), id = str(b.id) || str(e.subject), actor = str(e.actor);
    if (!id) continue;
    if (![actor, str(b.assignee), str(b.created_by)].every(mayRead) || ![str(b.metadata?.["gc.session_name"]), str(b.metadata?.["gc.session_id"])].every(mayReadWorker)) denied.add(id);
    if (actor && actor !== "cache-reconcile" && mayRead(actor)) closerKnown.add(id);
  }
  for (const [list, isEarlier] of [[events, false], [earlier, true]] as const) {
    const by = new Map<string, WindowEvent>();
    for (const e of list) {
      const id = str(beadOf(e).id) || str(e.subject);
      if (!id) continue;
      const hit = by.get(id);
      if (!hit || (!resolveActor(str(hit.actor), sessions) && resolveActor(str(e.actor), sessions))) by.set(id, hit && resolveActor(str(hit.actor), sessions) ? hit : e);
    }
    for (const [id, e] of [...by].sort((a, b) => Date.parse(b[1].ts) - Date.parse(a[1].ts) || b[1].seq - a[1].seq)) {
      if (seen.has(id) || denied.has(id)) continue;   // nothing of a denied agent, not even a count
      const b = beadOf(e), actor = str(e.actor), assignee = str(b.assignee);
      const labels = Array.isArray(b.labels) ? b.labels.map(String) : [];
      if (b.no_history === true || b.ephemeral === true || labels.includes("order-tracking") || !LANDED_TYPES.has(str(b.issue_type))) { dropped++; continue; }
      seen.add(id);
      const worker = resolveActor(actor, sessions);
      const shared = !worker && sessionsNamed(actor, sessions).length > 1;   // a template several sessions share: a known agent, but not one session
      const workerOk = worker && readVerdict(d, who, worker).ok ? worker : undefined;
      const filedBy = str(b.created_by);
      const filedOk = filedBy && readVerdict(d, who, asRef(filedBy)).ok ? filedBy : undefined;
      const meta = (k: string): unknown => b.metadata?.[k];
      const prNumber = str(meta("gc.pr_number")) || str(meta("pr_number")) || str(b.pr_number);
      const repo = str(meta("pr_repo")) || str(b.pr_repo), url = str(meta("pr_url")) || str(b.pr_url);
      const branch = str(meta("gc.work_branch")) || str(meta("branch")) || str(b.branch);
      const wordsOk = !listSet || closerKnown.has(id);
      const extra = !wordsOk ? {} : Object.fromEntries(o.keys.map((k) => [k, str(meta(k))]).filter(([, v]) => v).map(([k, v]) => [k, value(v)]));
      const landed: LandedItem["landed"] = {
        ...(str(meta("gc.work_outcome")) ? { outcome: value(meta("gc.work_outcome")) } : {}),
        ...(str(meta("gc.work_commit")) ? { commit: value(meta("gc.work_commit")) } : {}),
        ...(branch ? { branch: value(branch) } : {}),
        ...(str(meta("gc.work_verification")) ? { verification: value(meta("gc.work_verification")) } : {}),
        ...(prNumber ? { pr: { number: value(prNumber, 20), ...(repo ? { repo: value(repo, 100) } : {}), ...(url ? { url: clip(redactText(url), VALUE_MAX) } : {}) } } : {}),
        extra,
      };
      const closedAt = Date.parse(e.ts), heard = workerOk ? o.heardAt(workerOk.id) : undefined;
      items.push({
        bead: id, title: value(b.title, TITLE_MAX), type: str(b.issue_type), closed_at: e.ts,
        ...(workerOk ? { worker: clip(clean(workerOk.alias || workerOk.template || workerOk.agent_name || workerOk.id), 120) } : shared ? { worker: clip(clean(actor), 120) } : {}),
        ...(assignee ? { assignee: clip(clean(assignee), 120) } : {}), ...(filedOk ? { filed_by: clip(clean(filedOk), 120) } : {}),
        landed, close_reason: wordsOk ? value(b.close_reason, CLOSE_REASON_MAX) : "", heard_worker_since: heard !== undefined && heard > closedAt,
        ...(isEarlier ? { earlier: true } : {}), untrusted: true,
        spoken: { ...(workerOk ? { worker: spokenName(workerOk) } : shared ? { worker: spokenName(asRef(actor)) } : {}), ...(assignee ? { assignee: spokenName(asRef(assignee)) } : {}), ...(filedOk ? { filedBy: spokenName(asRef(filedOk)) } : {}) },
        ...(workerOk ? { workerSession: workerOk.id } : {}),
      });
    }
  }
  return { items, not_work: dropped };
}

/** The item as the wire carries it: without the internal fields. */
export function landedView(i: LandedItem): Record<string, unknown> {
  const { spoken: _s, workerSession: _w, ...view } = i;
  return view;
}
