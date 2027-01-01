// catch_up (GC_MCP_CATCH_UP): "what did I miss?" Recaps what changed since the person last caught up, remembered per owner across their apps, as four fixed sections
// (needs you, broken, landed, moving) from dated sources only. An answer never moves the bookmark by itself: it leaves a pending window that commits when something later
// shows it was delivered (src/catch-up-state.ts). Everything is read up to a watermark taken first, so what arrives mid-answer belongs to the next one.
import { z } from "zod";
import { GcError, type GcClient } from "./gc-client.js";
import { listPages, type Page, type SessionRef } from "./sessions.js";
import { readPending } from "./pending.js";
import type { StoredNotice } from "./notice-state.js";
import { clip, guard, plural, type ToolResult } from "./text.js";
import { callerScope, visibleTo } from "./notices.js";
import { ConversationUnavailable } from "./wait-transcript.js";
import { assistantTurnsOf, type Turn } from "./voice.js";
import { checkRecovered, groupFailures, type FailureGroup } from "./order-failures.js";
import { type CatchUpStore, type CatchUpState, type GapNext, type Mark, type Range } from "./catch-up-state.js";
import {
  CLOSED_BUDGET_MS, CLOSED_MAX_EVENTS, FAILED_BUDGET_MS, FAILED_MAX_EVENTS, FIRST_WINDOW_MS, MAX_WINDOW_MS, hardBudget, leg, readEventsBetween, readHead, type Hard, type Leg,
} from "./catch-up-read.js";
import {
  TRANSCRIPT_PARALLEL, TRANSCRIPT_TIMEOUT_MS, buildBroken, buildLanded, buildMoving, buildNeedsYou, itemsOf, movingCandidates, sectionViews,
  type MovingRead, type PendingDetail, type Section,
} from "./catch-up-sections.js";
import {
  NO_EARLIER_RECAP, TOP_ITEMS, UNCONFIRMED_SENTENCE, andList, decodePage, encodePage, fitVoice, headlineParts, pageVoice, ranked, relative, textBody, EXPAND_HINT, type Missing,
} from "./catch-up-shape.js";
import type { Deps, ToolDef, ToolDefinition } from "./tools.js";
import type { WriteCtx } from "./writes.js";

export const CATCH_UP_FORMATS = ["text", "voice"] as const;
const MIN_SINCE_MS = 60_000;
/** The last answer of a scope is kept this long, so a page or a repeat does not read the city again. */
export const CACHE_TTL_MS = 15 * 60_000;
const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

export const CATCH_UP_DESCRIPTION = "Use when the person asks what did I miss, how's it going, how are things, how have things been, is anything going on, anything new, what's up, catch me up, or what happened while I was away. Recaps what changed since they last caught up, remembered across their apps: what needs them, what broke, what closed, who worked. Pass format voice when speaking. page from the result gives more; since (like 2h) sets the window; repeat says the last recap again.";

/** Where the window started: what the answer says about the bookmark. */
type Source = "bookmark" | "first_use" | "unavailable" | "no_bookmark" | "since" | "repeat";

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
  /** Recap level 1: how many notices of closed sessions this answer retired. */
  noticesExpired?: number;
}
interface Cached { key: string; at: number; gathered: Gathered }
const caches = new WeakMap<CatchUpStore, Map<string, Cached>>();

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

/** Each city-wide pending entry's own /pending (kind, prompt, options, request_id), four at a time, within the shared budget. A read that fails is "unreadable"; a session with nothing pending is null; entries past the cap are not read. */
async function readPendingDetails(d: Deps, hard: Hard, entries: readonly { session_id?: unknown }[]): Promise<Map<string, PendingDetail>> {
  const out = new Map<string, PendingDetail>();
  const ids = [...new Set(entries.map((e) => (typeof e.session_id === "string" ? e.session_id : "")).filter(Boolean))].slice(0, PENDING_DETAIL_MAX);
  for (let i = 0; i < ids.length; i += TRANSCRIPT_PARALLEL) {
    await Promise.all(ids.slice(i, i + TRANSCRIPT_PARALLEL).map(async (id) => {
      const r = await leg(hard, () => readPending(d.gc, id, Math.min(PENDING_READ_MS, hard.left()), hard.signal));
      out.set(id, r.ok ? (r.value ?? null) : "unreadable");
    }));
  }
  return out;
}

/**
 * Retires the notices of sessions that are closed, and only on positive evidence: the session list was read in full and lists the session as closed, or omits it while a
 * closed-state read, also complete, names it. A failed or partial list retires nothing. Returns how many notices were retired.
 */
async function retireClosedSessions(d: Deps, hard: Hard, sess: Leg<Page<SessionRef>>, mine: (n: StoredNotice) => boolean): Promise<number> {
  const store = d.noticeStore;
  if (!store) return 0;
  const wanted = [...new Set(store.unseen().map((n) => n.session))];
  if (wanted.length) {
    const listed = sess.ok ? new Map(sess.value.items.map((s) => [s.id, s])) : new Map<string, SessionRef>();
    const complete = sess.ok && !sess.value.partial && !sess.value.truncated;
    const closed = new Set(wanted.filter((id) => isClosed(listed.get(id))));                       // named closed by the list: positive evidence even from a partial list
    const unproven = wanted.filter((id) => !closed.has(id) && !(complete && listed.has(id)));      // absent (only a complete list proves absence) or the list was unusable
    if (unproven.length) {
      // A session NAMED closed by the closed-state read is evidence however partial or truncated that read is (cities hold thousands of closed sessions); a failed read names nothing.
      const all = await leg(hard, () => listPages<SessionRef>(d.gc, "/sessions", { state: "closed" }, 5, 200, hard.left, hard.signal));
      if (all.ok) for (const s of all.value.items) if (unproven.includes(s.id)) closed.add(s.id);
    }
    for (const id of closed) store.retireSession(id);
  }
  return store.takeRetired(mine).length;   // this caller's own, retired now or earlier by the refresher; another caller's stay for them
}

/** Reads every source for one window, in parallel legs under one shared budget, and builds the four sections. Never throws: a leg that fails is named in `blocked` or `unavailable`. */
async function gather(d: Deps, who: WriteCtx | undefined, win: Window, o: { now: number; gap: Range | undefined }): Promise<Gathered> {
  const gc: GcClient = d.gc, hard = hardBudget();
  try {
    const { from, through } = win;
    const gapOlder = !!o.gap && o.gap.to.at < o.now - MAX_WINDOW_MS;
    const gap = o.gap && !gapOlder ? { from: { seq: o.gap.from.seq, at: Math.max(o.gap.from.at, o.now - MAX_WINDOW_MS) }, to: o.gap.to } : undefined;
    const gapClamped = !!o.gap && !gapOlder && o.gap.from.at < o.now - MAX_WINDOW_MS;
    const events = (type: string, range: { from: Mark; through: Mark }, maxEvents: number, budgetMs: number) => leg(hard, () => readEventsBetween(gc, hard, { type, ...range, now: o.now, maxEvents, budgetMs }));

    const failedLeg = events("order.failed", { from, through }, FAILED_MAX_EVENTS, FAILED_BUDGET_MS);
    const closedLeg = events("bead.closed", { from, through }, CLOSED_MAX_EVENTS, CLOSED_BUDGET_MS);
    const gapLeg = gap ? events("bead.closed", { from: gap.from, through: gap.to }, CLOSED_MAX_EVENTS, CLOSED_BUDGET_MS) : undefined;
    const sessionsLeg = leg(hard, () => listPages<SessionRef>(gc, "/sessions", {}, 5, 200, hard.left, hard.signal));
    const level = d.recapLevel ?? 0;
    const pendingLeg = leg(hard, () => gc.get("/pending", {}, hard.left(), undefined, hard.signal));
    // Level 1: the city-wide /pending names who is waiting (ids and kind only); each one's own /pending gives the prompt, the options and the request_id to answer with.
    const detailLeg = level >= 1 ? pendingLeg.then((p) => (p.ok ? readPendingDetails(d, hard, itemsOf(p.value)) : undefined)) : Promise.resolve(undefined);
    const gatesLeg = leg(hard, () => listPages<any>(gc, "/beads", { type: "gate", status: "open" }, 3, 200, hard.left, hard.signal));
    const mailLeg = leg(hard, () => gc.get("/mail", { agent: d.mailAgent, status: "unread", limit: 50 }, hard.left(), undefined, hard.signal));

    const historyLeg = failedLeg.then(async (f) => {
      if (!f.ok) return undefined;
      const groups = groupFailures(f.value.events);
      const checked = await leg(hard, () => checkRecovered(gc, groups, new Date(through.at)));
      return checked.ok ? checked.value : { failing: groups, recovered: [] as FailureGroup[] };   // history unreadable: every group stays, success_checked false
    });
    const movingLeg = sessionsLeg.then(async (s) => {
      if (!s.ok) return undefined;
      const c = movingCandidates(d, who, s.value.items, from);
      return { ...c, reads: await readMoving(d, hard, c.read) };
    });
    const [failed, closed, gapRead, sess, pend, gates, mail, history, moving, pendingDetail] = await Promise.all([failedLeg, closedLeg, gapLeg ?? Promise.resolve(undefined), sessionsLeg, pendingLeg, gatesLeg, mailLeg, historyLeg, movingLeg, detailLeg]);
    // Level 1: a closed session's notices are retired first (positive evidence only), so every reader of the notice store agrees from here on.
    const noticesExpired = level >= 1 && d.noticeStore?.enabled ? await retireClosedSessions(d, hard, sess, (n) => { try { return !!d.markers && callerScope(d, who).some((c) => d.markers!.resolve(c, n.handle) !== undefined) && visibleTo(d, who, n); } catch { return false; } }) : 0;

    const blocked: string[] = [], unavailable: string[] = [];
    const need = (ok: boolean, name: string) => { if (!ok) { blocked.push(name); unavailable.push(name); } };
    need(failed.ok && failed.value.reachedFrom, "order failures");
    need(closed.ok, "closed work");
    need(sess.ok, "the agents");
    need(gates.ok, "decisions");
    need(mail.ok, "mail");
    if (!pend.ok) unavailable.push("who is waiting for input");
    if (gapRead && !gapRead.ok) unavailable.push("earlier closed work");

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
      ...(level >= 1 ? { level1: { detail: pendingDetail ?? new Map<string, PendingDetail>(), pendingOk: pendingUsable, mailOk: mail.ok } } : {}),
    });
    const broken = buildBroken(d, who, history?.failing ?? [], history?.recovered ?? [], seqs, sessions);
    const landed = buildLanded(d, who, closed.ok ? closed.value.events : [], gapRead?.ok ? gapRead.value.events : []);
    const movingSection = buildMoving(moving?.reads ?? [], moving?.skipped ?? [], from, through);

    const next: GapNext = {};
    if (closed.ok && !closed.value.reachedFrom && closed.value.unreadTo) next.add = { from, to: closed.value.unreadTo };
    if (gapRead?.ok && gap) next.read_through = gapRead.value.reachedFrom ? o.gap!.from : gapRead.value.unreadTo;
    if (gapOlder && o.gap) next.read_through = o.gap.from;   // nothing of it is inside the week: it is cleared when this answer commits
    return {
      sections: [needs, broken, landed, movingSection], blocked, unavailable,
      missing: { broken: !failed.ok, landed: !closed.ok, moving: !sess.ok, needs: level >= 1 ? !gates.ok || !pendingUsable : !gates.ok || !mail.ok, notices: noticesUnread, ...(level >= 1 ? { needsText: !gates.ok && !pendingUsable ? "couldn't read who is waiting and decisions" : !pendingUsable ? "couldn't read who is waiting" : "couldn't read decisions" } : {}) },
      closed: { truncated: closed.ok && !closed.value.reachedFrom, unreadTo: closed.ok ? closed.value.unreadTo : undefined },
      gap: { read: !!gapRead?.ok, failed: !!gapRead && !gapRead.ok, partialTo: gapRead?.ok && !gapRead.value.reachedFrom ? gapRead.value.unreadTo : undefined, olderThanWeek: gapOlder || gapClamped },
      ...(Object.keys(next).length ? { gapNext: next } : {}),
      ...(noticesExpired ? { noticesExpired } : {}),
    };
  } finally { hard.stop(); }
}

/** The lines said after the headline: what could not be read, what was not reached or checked, what the week limit cut. Never cut from the spoken answer. */
function notesOf(g: Gathered, o: { now: number; cappedAtWeek: boolean }): string[] {
  const notes: string[] = [];
  const blocked = g.blocked, other = g.unavailable.filter((u) => !blocked.includes(u) && u !== "earlier closed work");
  if (blocked.length) notes.push(`I couldn't read ${andList(blocked)}, so I'll cover this stretch again next time.`);
  if (other.length) notes.push(`I couldn't read ${andList(other)}.`);
  if (g.closed.truncated && g.closed.unreadTo) notes.push(`Closed work before ${relative(o.now - g.closed.unreadTo.at)} ago wasn't read yet.`);
  if (g.gap.partialTo) notes.push(`Earlier closed work before ${relative(o.now - g.gap.partialTo.at)} ago wasn't read yet.`);
  if (g.gap.failed) notes.push("I couldn't read earlier closed work; it stays for next time.");
  if (g.noticesExpired) notes.push(`${plural(g.noticesExpired, "answer")} from ${g.noticesExpired === 1 ? "a session that has" : "sessions that have"} closed ${g.noticesExpired === 1 ? "was" : "were"} dropped.`);   // level 1: a retired reply is never silent
  if (o.cappedAtWeek || g.gap.olderThanWeek) notes.push("Anything older than a week isn't covered.");
  const unchecked = (g.sections.find((s) => s.id === "moving")?.extra.unchecked as unknown[] | undefined)?.length ?? 0;
  if (unchecked) notes.push(`${plural(unchecked, "agent")} not checked.`);
  return notes;
}

function lead(win: Window, now: number, ms: number | undefined): string {
  switch (win.source) {
    case "bookmark": return `Since you caught up ${relative(now - win.from.at)} ago`;
    case "since": return `In the last ${relative(ms ?? now - win.from.at)}`;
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

const DERIVED = {
  window: "from the bookmark when there is one, else the last 12 hours; at most 7 days; events are bounded by seq up to the watermark read first, transcripts by time",
  needs_you: "open interactions and unseen notices now; human gates and unread mail dated inside the window; older ones are counts",
  broken: "order.failed events grouped by order, minus orders whose newest finished run succeeded after the last failure; sessions that are stuck or reporting an error now",
  landed: "bead.closed events deduped by bead id; task, bug, feature and epic only; no wisps (no_history, ephemeral, order-tracking); chores and stories are dropped because most chores are automation; closed means only that the bead was closed; no deploy fact exists",
  moving: "running sessions active after the window began, at most 8, with assistant turns dated inside the window; the line is the first line of the newest such turn that is still a sentence",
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
      const cache = store ? (caches.get(store) ?? caches.set(store, new Map()).get(store)!) : undefined;
      const gatherCached = async (win: Window, gap: Range | undefined): Promise<Gathered> => {
        const key = `${scope ?? ""}|${windowKey(win)}`, hit = cache?.get(key);
        if (hit && nowMs - hit.at < CACHE_TTL_MS && !gap) return hit.gathered;
        const g = await gather(d, who, win, { now: nowMs, gap });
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
        return composeAnswer(voice, win, g, { pendingSet: false, nowMs, bookmark: { state: "repeat" } });
      }

      // ---- the watermark: the time first, then the head of the event log
      const hard = hardBudget();
      let head: number;
      try { head = await readHead(d.gc, hard); }
      catch { return error("I couldn't read where the city's log stands, so I can't recap now. Nothing was marked as caught up.", "head_unreadable", { unavailable: ["the event log"] }); }
      finally { hard.stop(); }

      if (a?.page) {
        const tok = decodePage(a.page);
        if (!tok || tok.through.seq > head || tok.from.seq > tok.through.seq || tok.through.at - tok.from.at > MAX_WINDOW_MS) return error("That page is no longer valid. Ask for the recap again.", "invalid_page");
        const win: Window = { from: tok.from, through: tok.through, source: "repeat", cappedAtWeek: false, logReset: false };
        const g = await gatherCached(win, undefined);
        const list = ranked(g.sections), items = list.slice(tok.offset, tok.offset + TOP_ITEMS), end = tok.offset + items.length;
        const more = Math.max(0, list.length - end);
        const next = more ? encodePage({ ...tok, offset: end }) : undefined;
        const text = voice ? pageVoice(items, more) : [...items.map((i) => `- ${i.line}`), more ? `${plural(more, "more item")} after these.` : "That's everything.", EXPAND_HINT].join("\n");
        return { text, structured: { window: { from: markView(tok.from), through: markView(tok.through) }, page_items: items.map((i) => ({ id: i.id, ...i.view })), more, ...(next ? { page: next } : {}), unavailable: g.unavailable, untrusted: true } };
      }

      // ---- the window of a default answer, or of since
      const through: Mark = { seq: head, at: nowMs };
      let sinceMs: number | undefined;
      let win: Window;
      let bookmarkState: "committed" | "first_use" | "unavailable" | "none";
      const usable = !!store && store.enabled && !!scope;
      const committed = usable ? state?.committed ?? null : null;
      if (a?.since !== undefined) {
        sinceMs = parseSince(a.since);
        if (sinceMs === undefined) return error("since must look like 30m, 2h or 1d, from 1 minute to 7 days.", "invalid_since");
        win = { from: { seq: 0, at: nowMs - sinceMs }, through, source: "since", cappedAtWeek: false, logReset: false };
        bookmarkState = usable ? (committed ? "committed" : "first_use") : store && !store.enabled ? "unavailable" : "none";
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
      const g = await gatherCached(win, gap);

      // ---- pending: only a default answer, or a since that covers everything since the bookmark, and only when every blocking leg was read
      const covers = win.source === "bookmark" || win.source === "first_use" || (win.source === "since" && (!committed || win.from.at <= committed.at));
      const prefix = win.source === "bookmark" && state?.last_recap && !state.last_recap.confirmed ? UNCONFIRMED_SENTENCE : undefined;
      const pendingSet = usable && covers && !g.blocked.length && !!store!.begin(scope!, { from: win.from, through, answered_at: d.now().getTime(), ...(g.gapNext ? { gap_next: g.gapNext } : {}) });
      return composeAnswer(voice, win, g, { pendingSet, prefix, nowMs, ms: sinceMs, bookmark: { state: bookmarkState, ...(win.logReset ? { reason: "event log reset" } : {}) } });
    }),
  }];
}

/** The answer for a window that has been read: spoken or text, with the same structuredContent either way. */
function composeAnswer(voice: boolean, win: Window, g: Gathered, o: { pendingSet: boolean; prefix?: string; nowMs: number; ms?: number; bookmark: { state: string; reason?: string } }): ToolResult {
  const list = ranked(g.sections), rest = Math.max(0, list.length - TOP_ITEMS);
  const unreadMail = g.sections.find((s) => s.id === "needs_you")?.extra.unread_mail;   // level 1 only: mail is a count beside the headline parts, never in needs you
  const headline = `${lead(win, o.nowMs, o.ms)}: ${headlineParts(g.sections, g.missing, { landedAtLeast: g.closed.truncated })}${typeof unreadMail === "number" && unreadMail > 0 ? `, ${unreadMail} unread mail` : ""}`;
  const notes = notesOf(g, { now: o.nowMs, cappedAtWeek: win.cappedAtWeek });
  const windowLine = `Window: ${iso(win.from.at)} to ${iso(win.through.at)} (events after ${win.from.seq} up to ${win.through.seq}).`;
  const text = voice
    ? fitVoice({ prefix: o.prefix, headline, notes, items: list, rest }).text
    : textBody({ prefix: o.prefix, headline, window: windowLine, notes, sections: g.sections, expand: true });
  const moving = g.sections.find((s) => s.id === "moving")?.extra.unchecked ?? [];
  return {
    text: clip(text, 60_000),
    structured: {
      headline,
      window: { from: markView(win.from), through: markView(win.through), source: win.source, capped_at_week: win.cappedAtWeek || undefined, log_reset: win.logReset || undefined },
      bookmark: { ...o.bookmark, pending_set: o.pendingSet, unconfirmed_recap: o.prefix !== undefined },
      sections: sectionViews(g.sections),
      top_items: list.slice(0, TOP_ITEMS).map((i) => i.id),
      more: rest,
      ...(g.noticesExpired ? { notices_expired: g.noticesExpired } : {}),
      ...(rest ? { page: encodePage({ v: 1, from: win.from, through: win.through, offset: TOP_ITEMS }) } : {}),
      truncated: { closed_work: g.closed.truncated, moving_unchecked: moving, earlier_closed_work: !!g.gap.partialTo },
      unavailable: g.unavailable,
      untrusted: true,
      derived: DERIVED,
    },
  };
}
