// catch_up (GC_MCP_CATCH_UP): "what did I miss?" Recaps what changed since the person last caught up, remembered per owner across their apps, as four fixed sections
// (needs you, broken, landed, moving) from dated sources only. An answer never moves the bookmark by itself: it leaves a pending window that commits when something later
// shows it was delivered (src/catch-up-state.ts). Everything is read up to a watermark taken first, so what arrives mid-answer belongs to the next one.
import { z } from "zod";
import { GcError, type GcClient } from "./gc-client.js";
import { listPages, type Page, type SessionRef } from "./sessions.js";
import { readPending } from "./pending.js";
import { isExtKey } from "./external-route.js";
import type { StoredNotice } from "./notice-state.js";
import { readVerdict } from "./access.js";
import { clean, clip, guard, plural, type ToolResult } from "./text.js";
import { callerScope, visibleTo } from "./notices.js";
import { ConversationUnavailable } from "./wait-transcript.js";
import { assistantTurnsOf, type Turn } from "./voice.js";
import { checkRecovered, groupFailures, RECOVERY_CHECK_MAX, type FailureGroup } from "./order-failures.js";
import { type CatchUpStore, type CatchUpState, type GapNext, type Mark, type Range } from "./catch-up-state.js";
import {
  CLOSED_BUDGET_MS, CLOSED_MAX_EVENTS, FAILED_BUDGET_MS, FAILED_MAX_EVENTS, FIRST_WINDOW_MS, MAX_WINDOW_MS, hardBudget, leg, readEventsBetween, readHead, type Hard, type Leg,
} from "./catch-up-read.js";
import {
  TRANSCRIPT_PARALLEL, TRANSCRIPT_TIMEOUT_MS, buildBroken, buildLanded, buildMoving, buildNeedsYou, itemsOf, movingCandidates, sectionViews,
  type MovingRead, type PendingDetail, type Section,
} from "./catch-up-sections.js";
import { saidIds, withSaid } from "./catch-up-said.js";
import { classifyBroke, LOOKBACK_BUDGET_MS, LOOKBACK_MAX_EVENTS, LOOKBACK_MS, readHistoryFacts } from "./catch-up-s3-broke.js";
import { agentCandidates, buildAgentsS3, type AgentReads } from "./catch-up-s3-agents.js";
import { buildLandedS3, landedKeep } from "./catch-up-s3-landed.js";
import { composeS3, decodePageS3, encodePageS3, listNames, type S3Facts } from "./catch-up-s3.js";
import { rememberReplies } from "./catch-up-replies.js";
import { SECTION_LIST_MAX } from "./catch-up-sections.js";
import {
  NO_EARLIER_RECAP, TOP_ITEMS, utcLabel, UNCONFIRMED_SENTENCE, andList, decodePage, encodePage, fitVoice, headlineParts, pageVoice, ranked, relative, textBody, EXPAND_HINT, type Missing,
} from "./catch-up-shape.js";
import { planAway, sinceFor, type AwayPlan, type NotCovered } from "./catch-up-window.js";
import type { Deps, ToolDef, ToolDefinition } from "./tools.js";
import type { WriteCtx } from "./writes.js";

export const CATCH_UP_FORMATS = ["text", "voice"] as const;
const MIN_SINCE_MS = 60_000;
/** The last answer of a scope is kept this long, so a page or a repeat does not read the city again. */
export const CACHE_TTL_MS = 15 * 60_000;
const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

export const CATCH_UP_DESCRIPTION = "Use when the person asks what did I miss, how's it going, how are things, how have things been, is anything going on, anything new, what's up, catch me up, or what happened while I was away. Recaps what changed since they last caught up, remembered across their apps: what needs them, what broke, what closed, who worked. Pass format voice when speaking. page from the result gives more; since (like 2h) sets the window; repeat says the last recap again.";

/** Where the window started: what the answer says about the bookmark. */
type Source = "bookmark" | "first_use" | "unavailable" | "no_bookmark" | "since" | "repeat" | "away" | "recent";

interface Window { from: Mark; through: Mark; source: Source; cappedAtWeek: boolean; logReset: boolean }

/** Everything one window read, kept for a page or a repeat of the same window. */
interface Gathered {
  sections: Section[];
  blocked: string[];                   // blocking legs that failed: no pending is set
  unavailable: string[];               // every leg that failed, blocking or not
  missing: Missing;
  closed: { truncated: boolean; unreadTo?: Mark };
  gap: { read: boolean; failed: boolean; partialTo?: Mark; olderThanWeek: boolean };
  gapNext?: GapNext;
  /** Level 3 only: broke, landed and agents as recap S3 builds them. */
  s3?: S3Facts & { unchecked: number; lookbackFailing: boolean; sessionsComplete: boolean; unverified: string[] };
}
interface Cached { key: string; at: number; gathered: Gathered }
const caches = new WeakMap<CatchUpStore, Map<string, Cached>>();
/** Per scope, the retired replies the last pending answer reported and the seq its window ends at (memory only: a restart loses them, and the runbook says so). */
const reports = new WeakMap<CatchUpStore, Map<string, { through: number; ids: string[] }>>();
const reported = (s: CatchUpStore): Map<string, { through: number; ids: string[] }> => reports.get(s) ?? reports.set(s, new Map()).get(s)!;

const iso = (ms: number): string => new Date(ms).toISOString();
const markView = (m: Mark) => ({ seq: m.seq, at: m.at, iso: iso(m.at) });
const windowKey = (w: { from: Mark; through: Mark }): string => `${w.from.seq}.${w.from.at}-${w.through.seq}.${w.through.at}`;
const failedKind = (e: unknown): string => (e instanceof GcError && e.kind === "timeout" ? "timed_out" : "unreadable");

/** The transcripts of the candidate sessions, four at a time; a read that fails or comes back as a terminal preview leaves its session "not checked". */
async function readMoving(d: Deps, hard: Hard, sessions: readonly SessionRef[]): Promise<MovingRead[]> {
  const out: MovingRead[] = [];
  for (let i = 0; i < sessions.length; i += TRANSCRIPT_PARALLEL) {
    out.push(...await Promise.all(sessions.slice(i, i + TRANSCRIPT_PARALLEL).map(async (session): Promise<MovingRead> => {
      const r: Leg<Turn[] | ConversationUnavailable> = await leg(hard, () => assistantTurnsOf(d, session.id, Math.min(TRANSCRIPT_TIMEOUT_MS, hard.left())));
      if (!r.ok) return { session, turns: { unchecked: failedKind(r.error) } };
      return { session, turns: r.value instanceof ConversationUnavailable ? { unchecked: "conversation_unavailable" } : r.value };
    })));
  }
  return out;
}

const PENDING_READ_MS = 2_000;
const PENDING_DETAIL_MAX = 20;
const isClosed = (s: SessionRef | undefined): boolean => String((s as { state?: unknown } | undefined)?.state ?? "").toLowerCase() === "closed";

/**
 * Each city-wide pending entry's own /pending (kind, prompt, options, request_id), four at a time, within the shared budget. Only for a session that is IN the session list and that
 * the caller may read: an entry whose session is not listed (the list failed or was cut) or is denied is never read, so a name-based deny list cannot be sidestepped and no prompt
 * of an agent the caller may not see is ever fetched. A read that fails is "unreadable"; one with nothing pending is null; entries past the cap are not read. Unread ones are listed by id, unconfirmed.
 */
async function readPendingDetails(d: Deps, who: WriteCtx | undefined, hard: Hard, entries: readonly { session_id?: unknown }[], sess: Leg<Page<SessionRef>>): Promise<Map<string, PendingDetail>> {
  const out = new Map<string, PendingDetail>();
  if (!sess.ok) return out;
  const byId = new Map(sess.value.items.map((s) => [s.id, s]));
  const ids = [...new Set(entries.map((e) => (typeof e.session_id === "string" ? e.session_id : "")).filter((id) => id && byId.has(id) && readVerdict(d, who, byId.get(id)!).ok))].slice(0, PENDING_DETAIL_MAX);
  for (let i = 0; i < ids.length; i += TRANSCRIPT_PARALLEL) {
    await Promise.all(ids.slice(i, i + TRANSCRIPT_PARALLEL).map(async (id) => {
      const r = await leg(hard, () => readPending(d.gc, id, Math.min(PENDING_READ_MS, hard.left()), hard.signal));
      out.set(id, r.ok ? (r.value ?? null) : "unreadable");
    }));
  }
  return out;
}

const RETIRE_BUDGET_MS = 2_000;
/**
 * Retires the notices of sessions that are closed, and only on positive evidence: the session list names the session closed (however partial the list), or a closed-state read names it
 * (however partial or truncated: cities hold thousands of closed sessions). Absence from a list proves nothing by itself. External (ext:) notices are never in /sessions and are skipped,
 * and so is any session the list shows as open. The closed-state read stops as soon as every wanted session is named and is capped at about two seconds.
 */
async function retireClosedSessions(d: Deps, hard: Hard, sess: Leg<Page<SessionRef>>): Promise<void> {
  const store = d.noticeStore;
  if (!store) return;
  const wanted = [...new Set(store.unseen().map((n) => n.session))].filter((id) => !isExtKey(id));
  if (!wanted.length) return;
  const listed = sess.ok ? new Map(sess.value.items.map((s) => [s.id, s])) : new Map<string, SessionRef>();
  const closed = new Set(wanted.filter((id) => isClosed(listed.get(id))));
  const unproven = new Set(wanted.filter((id) => !closed.has(id) && !listed.has(id)));   // listed and not closed: it is open; not listed (or no list): still to be named
  if (unproven.size) {
    const until = Date.now() + RETIRE_BUDGET_MS;
    let cursor: string | undefined;
    for (let page = 0; page < 5 && unproven.size; page++) {
      const left = Math.min(hard.left(), until - Date.now());
      if (left <= 0) break;
      const r = await leg(hard, () => d.gc.get<{ items?: SessionRef[]; next_cursor?: string }>("/sessions", { state: "closed", limit: 200, cursor }, left, undefined, hard.signal));
      if (!r.ok) break;                                                                    // a failed read names nothing
      for (const s of r.value?.items ?? []) if (unproven.delete(s.id)) closed.add(s.id);
      cursor = r.value?.next_cursor || undefined;
      if (!cursor) break;
    }
  }
  for (const id of closed) store.retireSession(id);
}

/** Reads every source for one window, in parallel legs under one shared budget, and builds the four sections. Never throws: a leg that fails is named in `blocked` or `unavailable`. */
async function gather(d: Deps, who: WriteCtx | undefined, win: Window, o: { now: number; gap: Range | undefined; retire?: boolean }): Promise<Gathered> {
  const gc: GcClient = d.gc, hard = hardBudget();
  try {
    const { from, through } = win;
    const gapOlder = !!o.gap && o.gap.to.at < o.now - MAX_WINDOW_MS;
    const gap = o.gap && !gapOlder ? { from: { seq: o.gap.from.seq, at: Math.max(o.gap.from.at, o.now - MAX_WINDOW_MS) }, to: o.gap.to } : undefined;
    const gapClamped = !!o.gap && !gapOlder && o.gap.from.at < o.now - MAX_WINDOW_MS;
    const l3 = (d.recapLevel ?? 0) >= 3;
    const keep = l3 ? landedKeep(d.recapLandedKeys ?? []) : undefined;
    const events = (type: string, range: { from: Mark; through: Mark }, maxEvents: number, budgetMs: number) => leg(hard, () => readEventsBetween(gc, hard, { type, ...range, now: o.now, maxEvents, budgetMs, ...(keep && type === "bead.closed" ? { keep } : {}) }));

    const failedLeg = events("order.failed", { from, through }, FAILED_MAX_EVENTS, FAILED_BUDGET_MS);
    const closedLeg = events("bead.closed", { from, through }, CLOSED_MAX_EVENTS, CLOSED_BUDGET_MS);
    const gapLeg = gap ? events("bead.closed", { from: gap.from, through: gap.to }, CLOSED_MAX_EVENTS, CLOSED_BUDGET_MS) : undefined;
    const sessionsLeg = leg(hard, () => listPages<SessionRef>(gc, "/sessions", {}, 5, 200, hard.left, hard.signal));
    const level = d.recapLevel ?? 0;
    const pendingLeg = leg(hard, () => gc.get("/pending", {}, hard.left(), undefined, hard.signal));
    // Level 1: the city-wide /pending names who is waiting (ids and kind only); each one's own /pending gives the prompt, the options and the request_id to answer with.
    const detailLeg = level >= 1 ? Promise.all([pendingLeg, sessionsLeg]).then(([p, sl]) => (p.ok ? readPendingDetails(d, who, hard, itemsOf(p.value), sl) : undefined)) : Promise.resolve(undefined);
    const gatesLeg = leg(hard, () => listPages<any>(gc, "/beads", { type: "gate", status: "open" }, 3, 200, hard.left, hard.signal));
    const mailLeg = leg(hard, () => gc.get("/mail", { agent: d.mailAgent, status: "unread", limit: 50 }, hard.left(), undefined, hard.signal));

    const historyLeg = failedLeg.then(async (f) => {
      if (!f.ok) return undefined;
      const groups = groupFailures(f.value.events);
      const checked = await leg(hard, () => checkRecovered(gc, groups, new Date(through.at)));
      // Only the first RECOVERY_CHECK_MAX orders are asked about; `asked` says which, so an order nobody asked about is never said to be new or still failing.
      const asked = new Set(groups.slice(0, RECOVERY_CHECK_MAX).map((g) => g.subject));
      return { ...(checked.ok ? checked.value : { failing: groups, recovered: [] as FailureGroup[] }), asked };   // history unreadable: every group stays, success_checked false
    });
    // Level 3: the 48 hours before the window (is a failing order new?), what each failing order's history before the window says, and the agents with their words.
    const lookbackLeg = l3 ? leg(hard, () => readEventsBetween(gc, hard, { type: "order.failed", from: { seq: 0, at: from.at - LOOKBACK_MS }, through, now: o.now, maxEvents: LOOKBACK_MAX_EVENTS, budgetMs: LOOKBACK_BUDGET_MS, ...(from.seq > 0 ? { notAfterSeq: from.seq } : { notAfterAt: from.at }) })) : undefined;
    const factsLeg = l3 ? historyLeg.then((h) => (h ? leg(hard, () => readHistoryFacts(gc, h.failing.filter((g) => h.asked.has(g.subject)), hard.signal)) : undefined)) : undefined;
    const marks = d.recapMarks, marksScope = marks?.scopeOf(who?.principal ?? who?.client);
    // `since` is one window for everything: the heard marks are ignored (spec 3.3)
    const heardAt = (id: string): number | undefined => (win.source !== "since" && marks && marksScope ? marks.heardAt(marksScope, id) : undefined);
    const agentsLeg = l3 ? sessionsLeg.then(async (sl) => {
      if (!sl.ok) return undefined;
      const c = agentCandidates(d, who, sl.value.items, from.at, heardAt);
      const moved = await readMoving(d, hard, c.read);
      const reads: AgentReads[] = await Promise.all(moved.map(async (m) => {
        const window = c.windowOf.get(m.session.id)!;
        const bead = typeof m.session.active_bead === "string" ? m.session.active_bead : "";
        let holding: AgentReads["holding"];
        if (bead && Array.isArray(m.turns) && hard.left() > 3_000) {
          const r = await leg(hard, () => gc.get<{ title?: string; updated_at?: string }>(`/bead/${encodeURIComponent(bead)}`, {}, Math.min(1_500, hard.left()), undefined, hard.signal));
          const at = r.ok ? Date.parse(String(r.value?.updated_at ?? "")) : NaN;
          if (r.ok && Number.isFinite(at) && at >= window.from) holding = { bead, title: clip(clean(r.value?.title ?? ""), 200), updated_at: new Date(at).toISOString() };
        }
        return { session: m.session, turns: m.turns, window, ...(holding ? { holding } : {}) };
      }));
      return { c, reads };
    }) : Promise.resolve(undefined);
    const movingLeg = l3 ? Promise.resolve(undefined) : sessionsLeg.then(async (s) => {
      if (!s.ok) return undefined;
      const c = movingCandidates(d, who, s.value.items, from);
      return { ...c, reads: await readMoving(d, hard, c.read) };
    });
    const [failed, closed, gapRead, sess, pend, gates, mail, history, moving, pendingDetail, lookback, facts, agentsRead] = await Promise.all([failedLeg, closedLeg, gapLeg ?? Promise.resolve(undefined), sessionsLeg, pendingLeg, gatesLeg, mailLeg, historyLeg, movingLeg, detailLeg, lookbackLeg ?? Promise.resolve(undefined), factsLeg ?? Promise.resolve(undefined), agentsLeg]);
    // Level 1: a closed session's notices are retired first (positive evidence only), so every reader of the notice store agrees from here on.
    if (level >= 1 && o.retire && d.noticeStore?.enabled) await retireClosedSessions(d, hard, sess);

    const blocked: string[] = [], unavailable: string[] = [];
    const need = (ok: boolean, name: string) => { if (!ok) { blocked.push(name); unavailable.push(name); } };
    need(failed.ok && failed.value.reachedFrom, "order failures");
    need(closed.ok, "closed work");
    need(sess.ok, "the agents");
    // level 1: partial or truncated gates (more than the page holds) are not "all the decisions": they block the bookmark like a failed read. A partial mail read is unread for the count.
    const gatesUsable = gates.ok && !(level >= 1 && (gates.value.partial || gates.value.truncated));
    const mailUsable = mail.ok && !(level >= 1 && (mail.value as { partial?: unknown } | undefined)?.partial);
    need(level >= 1 ? gatesUsable : gates.ok, "decisions");
    need(mail.ok, "mail");
    if (mail.ok && !mailUsable) unavailable.push("mail");
    // level 1: a partial /pending is as unreadable as a failed one for the headline and for `unavailable` (who is waiting may be incomplete); level 0 is as it was
    if (level >= 1 ? !(pend.ok && !(pend.value as { partial?: unknown } | undefined)?.partial) : !pend.ok) unavailable.push("who is waiting for input");
    if (gapRead && !gapRead.ok) unavailable.push("earlier closed work");
    // level 3: a lookback that failed or was cut is named (the orders it could not judge are `unknown`), and so are partial or failed agents
    const lookbackFailing = l3 && !!history?.failing.length && (!lookback?.ok || !lookback.value.reachedFrom);
    if (lookbackFailing) unavailable.push("the earlier failures");
    // level 3: an order whose run history could not be read (or was not asked for) is not known to have stayed failing: named, and said for those orders
    const unverified = l3 ? (history?.failing ?? []).filter((g) => history!.asked.has(g.subject)).filter((g) => g.success_checked === false || !facts?.ok || !facts.value.has(g.subject) || facts.value.get(g.subject) === "unreadable").map((g) => g.subject) : [];
    if (unverified.length) unavailable.push("the run history of failed orders");
    const sessionsComplete = sess.ok && !(sess.value as { partial?: unknown }).partial && !(sess.value as { truncated?: unknown }).truncated;
    if (l3 && sess.ok && !sessionsComplete) unavailable.push("all of the agents");

    const pendingUsable = pend.ok && !(pend.value as { partial?: unknown } | undefined)?.partial;   // level 1: who is waiting is the main source of needs you; unreadable or partial must not read as nobody
    // Reply state must never fail a catch-up: when it cannot be read, the attention notices are left out and said to be unavailable.
    let notices: ReturnType<NonNullable<Deps["noticeStore"]>["unseen"]> = [], noticesUnread = false;
    if (d.noticeStore?.enabled && d.markers) {
      try { const scope = callerScope(d, who), markers = d.markers!; notices = d.noticeStore.unseen().filter((n) => scope.some((c) => markers.resolve(c, n.handle) !== undefined) && visibleTo(d, who, n)); }
      catch { notices = []; noticesUnread = true; need(false, "attention notices"); }   // blocked: nothing is cached or left pending, and the headline cannot say nothing needs you
    }
    const sessions = sess.ok ? sess.value.items : [];
    const failedEvents = failed.ok ? failed.value.events : [];
    const seqs = new Map<string, [number, number]>();
    for (const e of failedEvents) if (e.subject) { const s = seqs.get(e.subject); seqs.set(e.subject, s ? [Math.min(s[0], e.seq), Math.max(s[1], e.seq)] : [e.seq, e.seq]); }
    const needs = buildNeedsYou(d, who, {
      sessions, pending: pend.ok ? itemsOf(pend.value) : [], notices, gates: gates.ok ? gates.value.items : [], mail: mail.ok ? itemsOf(mail.value) : [],
      mailTotal: mail.ok && typeof (mail.value as { total?: unknown }).total === "number" ? (mail.value as { total: number }).total : undefined, from, through,
      ...(level >= 1 ? { level1: { detail: pendingDetail ?? new Map<string, PendingDetail>(), pendingOk: pendingUsable, mailOk: mailUsable } } : {}),
    });
    const broken = buildBroken(d, who, history?.failing ?? [], history?.recovered ?? [], seqs, sessions);
    const landed = buildLanded(d, who, closed.ok ? closed.value.events : [], gapRead?.ok ? gapRead.value.events : []);
    const movingSection = buildMoving(moving?.reads ?? [], moving?.skipped ?? [], from, through);
    let s3: Gathered["s3"];
    if (l3) {
      const answered = notices.filter((n) => n.kind === "answered");
      const agents = agentsRead ? buildAgentsS3(d, who, agentsRead.reads, agentsRead.c.overLimit, { through: through.at, cityFrom: from.at, answered, heardAt, sessionsComplete, createdAt: (x) => { const t = Date.parse(String(x.created_at ?? "")); return Number.isFinite(t) ? t : undefined; } }) : { agents: [], quiet: [], unchecked: [] };
      const stuck = broken.items.filter((i) => i.id.startsWith("stuck:")).map((i) => ({ agent: String(i.view.name), session_id: String(i.view.session_id), state: (i.view.kind === "session_stuck" ? "stuck" : "reporting_error") as "stuck" | "reporting_error" }));
      s3 = {
        broke: classifyBroke({ failing: history?.failing ?? [], recovered: history?.recovered ?? [], asked: history?.asked, lookback: lookback?.ok ? { events: lookback.value.events, complete: lookback.value.reachedFrom } : undefined, history: facts?.ok ? facts.value : new Map(), fromAt: from.at }),
        lookback: !lookback?.ok ? "failed" : lookback.value.reachedFrom ? "read" : "partial", stuck,
        landed: buildLandedS3(d, who, closed.ok ? closed.value.events : [], gapRead?.ok ? gapRead.value.events : [], sessions, { keys: d.recapLandedKeys ?? [], heardAt }),
        agents, unchecked: agents.unchecked.length, lookbackFailing, sessionsComplete, unverified,
        // unread mail from agents the caller may read: never 0 for a read that failed, and "at least" when the page did not hold it all
        ...(mailUsable ? (() => { const all = itemsOf(mail.value), shown = all.filter((m) => typeof m.from === "string" && m.from !== d.mailAgent && readVerdict(d, who, { id: m.from, alias: m.from, agent_name: m.from }).ok); const total = (mail.value as { total?: unknown }).total; return { mail: { count: shown.length, atLeast: typeof total === "number" ? total > all.length : false } }; })() : {}),
      };
    }

    const next: GapNext = {};
    if (closed.ok && !closed.value.reachedFrom && closed.value.unreadTo) next.add = { from, to: closed.value.unreadTo };
    if (gapRead?.ok && gap) next.read_through = gapRead.value.reachedFrom ? o.gap!.from : gapRead.value.unreadTo;
    if (gapOlder && o.gap) next.read_through = o.gap.from;   // nothing of it is inside the week: it is cleared when this answer commits
    return {
      sections: [needs, broken, landed, movingSection], blocked, unavailable,
      missing: { broken: !failed.ok, landed: !closed.ok, moving: !sess.ok, needs: level >= 1 ? !gatesUsable || !pendingUsable : !gates.ok || !mail.ok, notices: noticesUnread, ...(level >= 1 ? { needsText: !gatesUsable && !pendingUsable ? "couldn't read who is waiting and decisions" : !pendingUsable ? "couldn't read who is waiting" : "couldn't read decisions" } : {}) },
      closed: { truncated: closed.ok && !closed.value.reachedFrom, unreadTo: closed.ok ? closed.value.unreadTo : undefined },
      gap: { read: !!gapRead?.ok, failed: !!gapRead && !gapRead.ok, partialTo: gapRead?.ok && !gapRead.value.reachedFrom ? gapRead.value.unreadTo : undefined, olderThanWeek: gapOlder || gapClamped },
      ...(Object.keys(next).length ? { gapNext: next } : {}),
      ...(s3 ? { s3 } : {}),
    };
  } finally { hard.stop(); }
}

/** The lines said after the headline: what could not be read, what was not reached or checked, what the week limit cut. Never cut from the spoken answer. */
function notesOf(g: Gathered, o: { now: number; cappedAtWeek: boolean; expired?: number }): string[] {
  const notes: string[] = [];
  const blocked = g.blocked, other = g.unavailable.filter((u) => !blocked.includes(u) && u !== "earlier closed work");
  if (blocked.length) notes.push(`I couldn't read ${andList(blocked)}, so I'll cover this stretch again next time.`);
  if (other.length) notes.push(`I couldn't read ${andList(other)}.`);
  if (g.closed.truncated && g.closed.unreadTo) notes.push(`Closed work before ${relative(o.now - g.closed.unreadTo.at)} ago wasn't read yet.`);
  if (g.gap.partialTo) notes.push(`Earlier closed work before ${relative(o.now - g.gap.partialTo.at)} ago wasn't read yet.`);
  if (g.gap.failed) notes.push("I couldn't read earlier closed work; it stays for next time.");
  if (o.expired) notes.push(`${plural(o.expired, "message")} from ${o.expired === 1 ? "a session that has" : "sessions that have"} closed ${o.expired === 1 ? "was" : "were"} dropped.`);   // level 1: a retired reply is never silent
  if (o.cappedAtWeek || g.gap.olderThanWeek) notes.push("Anything older than a week isn't covered.");
  const unchecked = g.s3 ? g.s3.unchecked : (g.sections.find((s) => s.id === "moving")?.extra.unchecked as unknown[] | undefined)?.length ?? 0;
  if (unchecked) notes.push(`${plural(unchecked, "agent")} not checked.`);
  return notes;
}

/** What a level 2 answer says about time it does not cover; kept with the answer so a repeat says the same (T3). */
interface AwayInfo { notCovered: NotCovered[]; /** Closed work before this time is not covered (absolute: the line is built, with relative times, when the answer is given or repeated). */ gapBeforeAt?: number; /** A repeat of an answer nothing is known about. */ unknown?: boolean; cutFrom?: number; weekCut?: boolean }
/** Per scope, the newest level 2 answer's window and what it left out, in memory like `reports`: a restart loses it and a repeat then says it cannot tell. */
const awayReports = new WeakMap<CatchUpStore, Map<string, { key: string; away: AwayInfo }[]>>();
const MAX_AWAY_REPORTS = 8;
/** Keeps an answer's not-covered list under its window key: the last few per scope, so an answer that was not delivered can still be repeated after a newer one. */
function rememberAway(s: CatchUpStore, scope: string, key: string, away: AwayInfo): void {
  const all = awayReports.get(s) ?? awayReports.set(s, new Map()).get(s)!;
  const list = (all.get(scope) ?? []).filter((r) => r.key !== key);
  list.push({ key, away });
  all.set(scope, list.slice(-MAX_AWAY_REPORTS));
}
const recalledAway = (s: CatchUpStore, scope: string, key: string): AwayInfo | undefined => awayReports.get(s)?.get(scope)?.find((r) => r.key === key)?.away;
/** Said aloud, everything not covered in ONE short sentence (the spoken limit leaves no room for one sentence per stretch); text and structured keep every stretch. */
function voiceCoverLine(list: readonly NotCovered[], now: number): string | undefined {
  if (list.length <= 1) return list[0] ? notCoveredLine(list[0], now) : undefined;
  const from = Math.min(...list.map((n) => n.from)), since = sinceFor(now, from), n = list.reduce((sum, x) => sum + (x.merged ?? 1), 0);
  return `I didn't cover ${n} earlier stretches, back to ${relative(now - from)} ago${since ? `; say since ${since} for that` : "; that is older than a week"}.`;
}

/** One stretch the window does not cover, and the `since` that would reach it. */
function notCoveredLine(n: NotCovered, now: number): string {
  const since = sinceFor(now, n.from);
  const ask = since ? `; say since ${since} for that` : "; that is older than a week";
  if (n.kind === "before_tracking") return `I didn't cover ${relative(now - n.from)} ago to ${relative(now - n.to)} ago, before I started noting when you were here${ask}.`;
  if (n.kind === "since_bookmark") return `I didn't cover ${relative(now - n.from)} ago to ${relative(now - n.to)} ago${n.clamped ? "" : ", the time since you last caught up"}${ask}.`;
  if (n.kind === "earlier_away") return n.merged && n.merged > 1 ? `I didn't cover ${n.merged} earlier times you were away, between ${relative(now - n.from)} ago and ${relative(now - n.to)} ago${ask}.` : `I didn't cover an earlier time you were away, ${relative(now - n.from)} ago to ${relative(now - n.to)} ago${ask}.`;
  return `I didn't cover when you were away from ${relative(now - n.from)} ago to ${relative(now - n.to)} ago${ask}.`;
}

function lead(win: Window, now: number, ms: number | undefined): string {
  switch (win.source) {
    case "bookmark": return `Since you caught up ${relative(now - win.from.at)} ago`;
    case "since": return `In the last ${relative(ms ?? now - win.from.at)}`;
    case "away": return `Since you stepped away ${relative(now - win.from.at)} ago`;
    case "repeat": return `Repeating the recap from ${relative(now - win.from.at)} ago to ${now - win.through.at < 60_000 ? "now" : `${relative(now - win.through.at)} ago`}`;
    case "unavailable": return "I couldn't read where you left off, so this covers the last 12 hours";
    default: return "In the last 12 hours";
  }
}

const parseSince = (raw: string): number | undefined => {
  const m = /^(\d+)\s*([mhd])$/.exec(raw.trim());
  if (!m) return undefined;
  const ms = Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
  return ms >= MIN_SINCE_MS && ms <= MAX_WINDOW_MS ? ms : undefined;
};

/** What needs you means at recap level 1 (recap S1): the level 0 text in DERIVED is untouched. */
const DERIVED_NEEDS_YOU_L1 = "questions and permissions agents are waiting on now, each with the request_id that answers it (from /pending, confirmed by the session's own /pending); human gates dated inside the window, older ones a count; never answered notices or mail (unread mail is a count, unread_mail)";
const DERIVED = {
  window: "from the bookmark when there is one, else the last 12 hours; at most 7 days; events are bounded by seq up to the watermark read first, transcripts by time",
  needs_you: "open interactions and unseen notices now; human gates and unread mail dated inside the window; older ones are counts",
  broken: "order.failed events grouped by order, minus orders whose newest finished run succeeded after the last failure; sessions that are stuck or reporting an error now",
  landed: "bead.closed events deduped by bead id; task, bug, feature and epic only; no wisps (no_history, ephemeral, order-tracking); chores and stories are dropped because most chores are automation; closed means only that the bead was closed; no deploy fact exists",
  moving: "running sessions active after the window began, at most 8, with assistant turns dated inside the window; the line is the first line of the newest such turn that is still a sentence",
};

/** Level 3: one sentence per rule (recap S3). */
const DERIVED_S3 = {
  window: DERIVED.window,
  needs_you: DERIVED_NEEDS_YOU_L1,
  broke: "order failures in the window; new when no failure is on record in the 48 hours before it, ongoing when there is one and no success after it (failing_since), unknown when that read failed or was cut; never new on a read that did not finish",
  landed: "bead.closed events deduped by bead id; worker only when the closer is a session of this city; what each bead records, as recorded; close_reason is the agent's own words; merged and live are never claimed",
  agents: "sessions that are not closed and were active after their own window began (the time you last heard them, else the recap window), at most 8 read; their assistant turns in that window, newest first, whole turns, 3,000 characters each and 16,384 bytes in all; more says how to read the rest",
  replied_to_you: "a reply you were told about, listed only on the agent's turn that is that reply, and marked heard when it was said whole and the recap commits confirmed",
};

const error = (text: string, kind: string, extra: Record<string, unknown> = {}): ToolResult => ({ text, structured: { error: true, kind, pending_set: false, ...extra } });

/** Frozen (see src/voice.ts): reads no Deps. */
export const CATCH_UP_DEF: ToolDefinition = {
  name: "catch_up", title: "Catch up on what happened while the person was away", description: CATCH_UP_DESCRIPTION,
  inputShape: { format: z.enum(CATCH_UP_FORMATS).optional(), page: z.string().max(400).optional(), since: z.string().max(8).optional(), repeat: z.boolean().optional() },
  annotations: RO,
};

/** The tool, or nothing while GC_MCP_CATCH_UP is off, so it is not even listed. */
export function buildCatchUpTools(d: Deps, who?: WriteCtx): ToolDef[] {
  if (d.catchUpOn !== true) return [];
  const store = d.catchUp;
  const scope = store?.scopeOf(who?.principal ?? who?.client);
  return [{
    ...CATCH_UP_DEF,
    handler: guard(async (a: { format?: (typeof CATCH_UP_FORMATS)[number]; page?: string; since?: string; repeat?: boolean }): Promise<ToolResult> => {
      const voice = a?.format === "voice";
      const nowMs = d.now().getTime();
      const state: CatchUpState | undefined = store && store.enabled && scope ? store.get(scope) : undefined;
      const level1 = (d.recapLevel ?? 0) >= 1;
      const l3 = (d.recapLevel ?? 0) >= 3;
      const l2 = (d.recapLevel ?? 0) >= 2 && !!d.recapMarks;
      // A level 1 answer that reported retired replies is delivered once the bookmark has moved to (or past) its window: only then are they forgotten.
      if (level1 && store && scope && d.noticeStore) { const r = reported(store).get(scope); if (r && state?.committed && state.committed.seq >= r.through) { d.noticeStore.clearRetired(r.ids); reported(store).delete(scope); } }
      const cache = store ? (caches.get(store) ?? caches.set(store, new Map()).get(store)!) : undefined;
      const gatherCached = async (win: Window, gap: Range | undefined, retire = false): Promise<Gathered> => {
        const key = `${scope ?? ""}|${windowKey(win)}`, hit = cache?.get(key);
        if (hit && nowMs - hit.at < CACHE_TTL_MS && !gap) return hit.gathered;
        const g = await gather(d, who, win, { now: nowMs, gap, retire });
        if (cache && !g.blocked.length) { cache.set(key, { key, at: nowMs, gathered: g }); while (cache.size > 64) cache.delete(cache.keys().next().value!); }
        return g;
      };

      // ---- repeat: no head, no commit; the only state write is marking an unconfirmed recap heard
      if (!a?.page && a?.repeat) {
        const pick = !state ? undefined
          : state.last_recap && !state.last_recap.confirmed ? { w: state.last_recap, confirm: true }
          : state.pending ? { w: state.pending, confirm: false }
          : state.last_recap ? { w: state.last_recap, confirm: false } : undefined;
        if (!pick) return { text: NO_EARLIER_RECAP, structured: { repeat: false, pending_set: false, untrusted: true } };
        const win: Window = { from: pick.w.from, through: pick.w.through, source: "repeat", cappedAtWeek: false, logReset: false };
        const g = await gatherCached(win, undefined);
        if (pick.confirm && store && scope) store.confirmRecap(scope);
        // Level 2: the same not-covered facts as the answer being repeated (kept in memory); after a restart nothing is known about it, and the repeat says so.
        const kept = l2 && store && scope ? recalledAway(store, scope, windowKey(win)) : undefined;
        const away: AwayInfo | undefined = !l2 ? undefined : kept ?? { notCovered: [], unknown: true };
        return composeAnswer(voice, win, g, { pendingSet: false, nowMs, bookmark: { state: "repeat" }, ...(away ? { away } : {}) });
      }

      // ---- the watermark: the time first, then the head of the event log
      const hard = hardBudget();
      let head: number;
      try { head = await readHead(d.gc, hard); }
      catch { return error("I couldn't read where the city's log stands, so I can't recap now. Nothing was marked as caught up.", "head_unreadable", { unavailable: ["the event log"] }); }
      finally { hard.stop(); }

      if (a?.page && l3) {
        // Level 3 pages are by time, downwards (c2); a c1 token belongs to a lower level and is refused here.
        const tok = decodePageS3(a.page);
        if (!tok || tok.through.seq > head || tok.from.seq > tok.through.seq || tok.through.at - tok.from.at > MAX_WINDOW_MS) return error("That page is no longer valid. Ask for the recap again.", "invalid_page");
        const win: Window = { from: tok.from, through: tok.through, source: "repeat", cappedAtWeek: false, logReset: false };
        const g = await gatherCached(win, undefined);
        return answerS3(voice, win, g, { nowMs, bookmark: { state: "repeat" }, pendingSet: false, page: { beforeAt: tok.beforeAt, skip: tok.skip } });
      }
      if (a?.page) {
        const tok = decodePage(a.page);
        if (!tok || tok.through.seq > head || tok.from.seq > tok.through.seq || tok.through.at - tok.from.at > MAX_WINDOW_MS) return error("That page is no longer valid. Ask for the recap again.", "invalid_page");
        const win: Window = { from: tok.from, through: tok.through, source: "repeat", cappedAtWeek: false, logReset: false };
        const g = await gatherCached(win, undefined);
        const list = ranked(g.sections), items = list.slice(tok.offset, tok.offset + TOP_ITEMS), end = tok.offset + items.length;
        const more = Math.max(0, list.length - end);
        const next = more ? encodePage({ ...tok, offset: end }) : undefined;
        const text = voice ? pageVoice(items, more) : [...items.map((i) => `- ${i.line}`), more ? `${plural(more, "more item")} after these.` : "That's everything.", EXPAND_HINT].join("\n");
        return withSaid({ text, structured: { window: { from: markView(tok.from), through: markView(tok.through) }, page_items: items.map((i) => ({ id: i.id, ...i.view })), more, ...(next ? { page: next } : {}), unavailable: g.unavailable, untrusted: true } }, items.map((i) => i.id));
      }

      // ---- the window of a default answer, or of since
      const through: Mark = { seq: head, at: nowMs };
      let sinceMs: number | undefined;
      let win: Window;
      let bookmarkState: "committed" | "first_use" | "unavailable" | "none";
      const usable = !!store && store.enabled && !!scope;
      const committed = usable ? state?.committed ?? null : null;
      // Level 2 (recap S2): the window starts where the newest absence began, when that is later than the bookmark. `since` ignores the marks.
      const marksScope = l2 ? d.recapMarks!.scopeOf(who?.principal ?? who?.client) : undefined;
      const marksOff = l2 && !d.recapMarks!.enabled;
      const marksView = l2 && marksScope && a?.since === undefined ? d.recapMarks!.view(marksScope) : undefined;
      const resetLog = !!committed && head < committed.seq;
      const plan: AwayPlan | undefined = usable && marksView ? planAway(nowMs, committed ? (resetLog ? { seq: 0, at: committed.at } : committed) : null, marksView) : undefined;
      if (a?.since !== undefined) {
        sinceMs = parseSince(a.since);
        if (sinceMs === undefined) return error("since must look like 30m, 2h or 1d, from 1 minute to 7 days.", "invalid_since");
        win = { from: { seq: 0, at: nowMs - sinceMs }, through, source: "since", cappedAtWeek: false, logReset: false };
        bookmarkState = usable ? (committed ? "committed" : "first_use") : store && !store.enabled ? "unavailable" : "none";
      } else if (plan) {
        if (resetLog) console.error(`gc-mcp: catch up: the event log was reset (head ${head} is below the bookmark ${committed!.seq}); reading by time`);
        win = { from: plan.from, through, source: plan.source, cappedAtWeek: plan.cappedAtWeek, logReset: resetLog };
        bookmarkState = committed ? "committed" : "first_use";
      } else if (committed) {
        const reset = head < committed.seq;
        if (reset) console.error(`gc-mcp: catch up: the event log was reset (head ${head} is below the bookmark ${committed.seq}); reading by time`);
        const base: Mark = reset ? { seq: 0, at: committed.at } : committed;
        const capped = base.at < nowMs - MAX_WINDOW_MS;
        win = { from: capped ? { seq: 0, at: nowMs - MAX_WINDOW_MS } : base, through, source: "bookmark", cappedAtWeek: capped, logReset: reset };
        bookmarkState = "committed";
      } else {
        const source: Source = usable ? "first_use" : store && !store.enabled ? "unavailable" : "no_bookmark";
        win = { from: { seq: 0, at: nowMs - FIRST_WINDOW_MS }, through, source, cappedAtWeek: false, logReset: false };
        bookmarkState = usable ? "first_use" : source === "unavailable" ? "unavailable" : "none";
      }
      const gap = win.source === "bookmark" && !win.logReset ? state?.gap ?? undefined : undefined;
      let g = await gatherCached(win, gap, true);
      let gapBeforeAt: number | undefined;
      if (plan) {
        // The stored closed-work gap: what lies inside this window is read by it, what lies before `from` is named as not covered; either way it is cleared when the answer commits.
        const sg = state?.gap;
        if (sg) {
          g = { ...g, gapNext: { ...(g.gapNext ?? {}), read_through: sg.from } };
          if (sg.from.at < win.from.at) gapBeforeAt = win.from.at;
        }
      }
      if (marksOff) g = { ...g, unavailable: [...g.unavailable, "when you were last here"] };

      // ---- pending: only a default answer, or a since that covers everything since the bookmark, and only when every blocking leg was read
      const covers = win.source === "bookmark" || win.source === "first_use" || win.source === "away" || win.source === "recent" || (win.source === "since" && (!committed || win.from.at <= committed.at));
      const prefix = (win.source === "bookmark" || win.source === "away" || win.source === "recent") && state?.last_recap && !state.last_recap.confirmed ? UNCONFIRMED_SENTENCE : undefined;
      const pendingSet = usable && covers && !g.blocked.length && !!store!.begin(scope!, { from: win.from, through, answered_at: d.now().getTime(), ...(g.gapNext ? { gap_next: g.gapNext } : {}) });
      // Level 1: retired replies this caller could have seen are reported here (not on the page or repeat path), and forgotten only once THIS answer's window commits.
      const mine = (n: StoredNotice): boolean => { try { return !!d.markers && callerScope(d, who).some((c) => d.markers!.resolve(c, n.handle) !== undefined) && visibleTo(d, who, n); } catch { return false; } };
      const retired = level1 && d.noticeStore?.enabled ? d.noticeStore.peekRetired(mine) : [];
      if (retired.length && pendingSet && store && scope) reported(store).set(scope, { through: through.seq, ids: retired.map((n) => n.id) });
      else if (retired.length && !(store && scope)) d.noticeStore!.clearRetired(retired.map((n) => n.id));   // no bookmark to wait for: reported now
      const away: AwayInfo = { notCovered: plan?.notCovered ?? [], gapBeforeAt, cutFrom: plan?.cutFrom, weekCut: plan?.weekCut };
      if (l2 && pendingSet && store && scope) {
        rememberAway(store, scope, windowKey({ from: win.from, through }), away);
        // begin() may have kept an older pending window over this one: the list belongs to the window that is actually pending too.
        const p = store.get(scope).pending;
        if (p) rememberAway(store, scope, windowKey(p), away);
      }
      const answer = composeAnswer(voice, win, g, { pendingSet, prefix, expired: retired.length, nowMs, ms: sinceMs, bookmark: { state: bookmarkState, ...(win.logReset ? { reason: "event log reset" } : {}) },
        ...(l2 ? { away } : {}) });
      // Level 3, heard once: a reply this answer said whole is marked seen when its window commits confirmed (never by a timer commit, never without a pending window).
      if (l3 && pendingSet && store && scope) rememberReplies(store, scope, (saidIds(answer) ?? []).filter((x) => x.startsWith("notice:")).map((x) => x.slice("notice:".length)));
      return answer;
    }),
  }];
}

/** The answer for a window that has been read: spoken or text, with the same structuredContent either way. */
function composeAnswer(voice: boolean, win: Window, g: Gathered, o: { pendingSet: boolean; prefix?: string; expired?: number; nowMs: number; ms?: number; bookmark: { state: string; reason?: string }; away?: AwayInfo }): ToolResult {
  if (g.s3) return answerS3(voice, win, g, o);
  const list = ranked(g.sections), rest = Math.max(0, list.length - TOP_ITEMS);
  const unreadMail = g.sections.find((s) => s.id === "needs_you")?.extra.unread_mail;   // level 1 only: mail is a count beside the headline parts, never in needs you
  const headline = `${lead(win, o.nowMs, o.ms)}: ${headlineParts(g.sections, g.missing, { landedAtLeast: g.closed.truncated })}${typeof unreadMail === "number" && unreadMail > 0 ? `, ${unreadMail} unread mail` : ""}`;
  const notes = notesOf(g, { now: o.nowMs, cappedAtWeek: win.cappedAtWeek, expired: o.expired });
  // Level 2: what the window does not cover is never cut from the spoken answer, and is also a field. Absent below level 2.
  if (o.away) {
    if (!voice && (win.source === "away" || win.source === "recent")) notes.push(`This covers ${utcLabel(win.from.at)} to now.`);
    if (o.away.gapBeforeAt !== undefined) notes.push(`Earlier closed work before ${relative(o.nowMs - o.away.gapBeforeAt)} ago isn't covered.`);
    if (o.away.unknown) notes.push("I can't tell what was left out of that recap.");
    if (voice) { const line = voiceCoverLine(o.away.notCovered, o.nowMs); if (line) notes.push(line); }
    else notes.push(...o.away.notCovered.map((n) => notCoveredLine(n, o.nowMs)));
    if (o.away.weekCut && !win.cappedAtWeek) notes.push("Anything older than a week isn't covered.");
  }
  const moving = g.sections.find((s) => s.id === "moving")?.extra.unchecked ?? [];
  const cut = o.away ? (win.cappedAtWeek ? { at: iso(win.from.at), reason: "week_cap", unread_to: iso(win.from.at) } : g.closed.truncated && g.closed.unreadTo ? { at: iso(o.nowMs), reason: "read_budget", unread_to: iso(g.closed.unreadTo.at) } : undefined) : undefined;
  const windowLine = `Window: ${iso(win.from.at)} to ${iso(win.through.at)} (events after ${win.from.seq} up to ${win.through.seq}).`;
  const fit = voice ? fitVoice({ prefix: o.prefix, headline, notes, items: list, rest }) : undefined;
  const said = fit ? fit.spoken.map((i) => i.id) : g.sections.flatMap((s) => s.items.slice(0, SECTION_LIST_MAX).map((i) => i.id));   // what was really spoken or listed, not the top five
  const text = fit ? fit.text
    : textBody({ prefix: o.prefix, headline, window: windowLine, notes, sections: g.sections, expand: true, ...(g.missing.needs && g.missing.needsText ? { needsUnread: g.missing.needsText } : {}) });
  return withSaid({
    text: clip(text, 60_000),
    structured: {
      headline,
      window: { from: markView(win.from), through: markView(win.through), source: win.source, capped_at_week: win.cappedAtWeek || undefined, log_reset: win.logReset || undefined },
      bookmark: { ...o.bookmark, pending_set: o.pendingSet, unconfirmed_recap: o.prefix !== undefined },
      sections: sectionViews(g.sections),
      top_items: list.slice(0, TOP_ITEMS).map((i) => i.id),
      more: rest,
      ...(o.away ? { covers: { from: iso(win.from.at), to: iso(win.through.at), complete: !g.unavailable.length && !g.blocked.length && !g.closed.truncated && !g.gap.partialTo && !g.gap.failed && !g.missing.broken && !g.missing.landed && !g.missing.moving && !g.missing.needs && !g.missing.notices && !(moving as unknown[]).length }, not_covered: o.away.notCovered.map((n) => ({ from: iso(n.from), to: iso(n.to), kind: n.kind, ...(n.merged ? { merged: n.merged } : {}), ...(n.clamped ? { clamped: true } : {}) })), ...(cut ? { cut } : {}) } : {}),
      ...(o.expired ? { notices_expired: o.expired } : {}),
      ...(rest ? { page: encodePage({ v: 1, from: win.from, through: win.through, offset: TOP_ITEMS }) } : {}),
      truncated: { closed_work: g.closed.truncated, moving_unchecked: moving, earlier_closed_work: !!g.gap.partialTo },
      unavailable: g.unavailable,
      untrusted: true,
      derived: g.missing.needsText !== undefined ? { ...DERIVED, needs_you: DERIVED_NEEDS_YOU_L1 } : DERIVED,   // needsText is set at level 1 only
    },
  }, said);
}

/** The level 3 answer for a window that has been read: facts by category (shape: 2). Its notes are the lines that are never cut: what could not be read, what is not covered. */
function answerS3(voice: boolean, win: Window, g: Gathered, o: { pendingSet: boolean; prefix?: string; expired?: number; nowMs: number; ms?: number; bookmark: { state: string; reason?: string }; away?: AwayInfo; page?: { beforeAt: number; skip: number } }): ToolResult {
  const notes = notesOf(g, { now: o.nowMs, cappedAtWeek: win.cappedAtWeek, expired: o.expired });
  if (o.away) {
    if (o.away.gapBeforeAt !== undefined) notes.push(`Earlier closed work before ${relative(o.nowMs - o.away.gapBeforeAt)} ago isn't covered.`);
    if (o.away.unknown) notes.push("I can't tell what was left out of that recap.");
    if (voice) { const line = voiceCoverLine(o.away.notCovered, o.nowMs); if (line) notes.push(line); }
    else notes.push(...o.away.notCovered.map((n) => notCoveredLine(n, o.nowMs)));
    if (o.away.weekCut && !win.cappedAtWeek) notes.push("Anything older than a week isn't covered.");
  }
  if (g.s3!.unverified.length) notes.push(`I couldn't check whether a later success was recorded for ${listNames(g.s3!.unverified.map((x) => x.slice(x.lastIndexOf("/") + 1)), 160)}, so one of them may have recovered.`);
  const s3 = g.s3!;
  const cut = o.away ? (win.cappedAtWeek ? { at: iso(win.from.at), reason: "week_cap", unread_to: iso(win.from.at) } : g.closed.truncated && g.closed.unreadTo ? { at: iso(o.nowMs), reason: "read_budget", unread_to: iso(g.closed.unreadTo.at) } : undefined) : undefined;
  const complete = !g.unavailable.length && !g.blocked.length && !g.closed.truncated && !g.gap.partialTo && !g.gap.failed && !g.missing.broken && !g.missing.landed && !g.missing.moving && !g.missing.needs && !g.missing.notices && !s3.unchecked && s3.sessionsComplete && !s3.unverified.length && !s3.broke.unchecked.length && !s3.lookbackFailing;
  const needs = g.sections.find((s) => s.id === "needs_you")!;
  const a = composeS3({
    read: { needs: !g.missing.needs && !g.missing.notices, broke: !g.missing.broken && !s3.lookbackFailing && !s3.unverified.length && !s3.broke.unchecked.length, landed: !g.missing.landed && !g.closed.truncated, agents: !g.missing.moving && !s3.unchecked && s3.sessionsComplete },
    facts: s3, needs, now: o.nowMs, voice, win: { from: win.from.at, through: win.through.at, source: win.source, cappedAtWeek: win.cappedAtWeek }, prefix: o.prefix, notes, unavailable: g.unavailable,
    bookmark: { ...o.bookmark, pending_set: o.pendingSet, unconfirmed_recap: o.prefix !== undefined },
    ...(o.away ? { notCovered: o.away.notCovered.map((n) => ({ from: iso(n.from), to: iso(n.to), kind: n.kind, ...(n.merged ? { merged: n.merged } : {}), ...(n.clamped ? { clamped: true } : {}) })) } : {}),
    ...(cut ? { cut } : {}), complete, ...(o.expired ? { expired: o.expired } : {}), derived: DERIVED_S3, ...(o.page ? { page: o.page } : {}),
    token: (beforeAt, skip) => encodePageS3(win, beforeAt, skip),
  });
  return withSaid({ text: clip(a.text, 60_000), structured: a.structured }, a.said);
}
