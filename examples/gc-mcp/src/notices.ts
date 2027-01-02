// Attention notices (GC_MCP_ATTENTION_NOTICES): what an agent answered surfaces once, on a later tool result the model is already making. A refresher (one
// single-flight look per owner scope, cached 10 s) turns the caller's open sends into items in notice-state.json; the hook below picks the ONE best unannounced item,
// marks it announced and attaches it to the result in both places the client may read: a separate first text block and structuredContent.notices.
import { assessHandle, MAX_AGENTS, ownerScope, PREVIEW_CHARS, type Cursor, type SharedTurnCache } from "./anything-back.js";
import { NOTICE_RANK, answeredId, type NoticeItem, type NoticeStore, type StoredNotice } from "./notice-state.js";
import { refreshNeedsYou } from "./notice-pending.js";
import { HANDLE_TTL_MS, keptEarlier, sendWindows } from "./notice-seen.js";
import { isExtKey } from "./external-route.js";
import { speakable, waitingEntries, waitingTail, waitingView, type Tail, type WaitingView } from "./notice-waiting.js";
import { redactText } from "./redact.js";
import type { OpenHandle } from "./reply-state.js";
import { clean, clip, speakName, type ToolResult } from "./text.js";
import type { Deps, ToolDef } from "./tools.js";
import { realClock, UNTRUSTED_MARK } from "./voice.js";
import type { WriteCtx } from "./writes.js";

/** How long a finished refresh answers for its scope. */
export const NOTICE_TTL_MS = 10_000;
/** The most a call waits for a refresh; past it the call answers as it would have and the refresh carries on for the next call. */
export const NOTICE_BUDGET_MS = 750;
const MAX_HANDLES_READ = 50;
const MAX_SCOPES = 64;
/** Tools whose results never carry a notice: the notice queue's own tools, the lock and shell, and the owner's tmux sessions outside Gas City. */
export const NOTICE_EXCLUDED_TOOLS: ReadonlySet<string> = new Set(["whos_next", "unlock", "lock_now", "unlock_status", "run_command", "catch_up", "catch_up_status"]);

/** A result that says nothing happened, or was not allowed: no notice rides on a refusal. (Unlike tool-manifest's declined(), found:false and wait_stopped results still carry one.) */
export const isRefusal = (s: Record<string, unknown>): boolean => s.allowed === false || s.sent === false || s.ran === false || s.ok === false;
/** The owner's tmux sessions outside Gas City: their tools carry no notice unless GC_MCP_EXTERNAL_UNIFIED is on. */
const EXTERNAL_TOOLS: ReadonlySet<string> = new Set(["list_external_sessions", "peek_external_session", "send_to_external_session"]);

/** An announced item as the client sees it in structuredContent.notices. */
export interface NoticeView extends Omit<NoticeItem, "summary"> { summary?: string; earlier?: true }
/** What the hook adds to a result: the text of the leading block, and the structured content with notices (and notices_more) in it. */
export interface Attached { text: string; structured: Record<string, unknown> }

/** One look of a scope: its promise, when it finished, and whether a read since has made its answer out of date. */
interface Flight { done: Promise<void>; at?: number; stale?: boolean }

/** The process-wide refresher: one look per owner scope at a time, its answer good for NOTICE_TTL_MS. The look is never cancelled; it keeps running after a call stopped waiting for it.
 *  After `invalidate` the next look starts when the running one ends, so two looks of a scope never overlap. */
export class NoticeRefresher {
  private flights = new Map<string, Flight>();
  /** Previous handles already assessed to a final verdict (an earlier answer found, or none can exist): never read again. In memory only; a restart looks once more. */
  private settled = new Set<string>();
  private now: () => number;
  /** `mentioned` (pacing `one`): the ids any client of the scope was told about; their items are never superseded, so a mention is never followed by a vanished update. */
  constructor(private o: { store: NoticeStore; shared: SharedTurnCache; now?: () => number; mentioned?: (scope: readonly string[]) => ReadonlySet<string> }) { this.now = o.now ?? Date.now; }

  /** Start the scope's refresh, or join the one running or still fresh. Never rejects. */
  refresh(d: Deps, who: WriteCtx | undefined, scope: readonly string[]): Promise<void> {
    const key = [...scope].sort().join("|");
    const old = this.flights.get(key);
    if (old && !old.stale && (old.at === undefined || (this.now() >= old.at && this.now() - old.at < NOTICE_TTL_MS))) return old.done;   // a clock that stepped back makes the answer stale, not fresh
    const after = old && old.at === undefined ? old.done : Promise.resolve();   // a look still running: the fresh one follows it
    const flight: Flight = { done: Promise.resolve() };
    flight.done = after
      .then(() => this.run(d, who, scope))
      .catch((e) => console.error(`gc-mcp: refreshing attention notices failed: ${(e as Error).message}`))
      .then(() => { flight.at = this.now(); });
    this.flights.delete(key);
    this.flights.set(key, flight);
    while (this.flights.size > MAX_SCOPES) this.flights.delete(this.flights.keys().next().value!);
    return flight.done;
  }

  /** The scope's look is out of date: the next refresh looks again, after the one running now. */
  invalidate(scope: readonly string[]): void {
    const flight = this.flights.get([...scope].sort().join("|"));
    if (flight) flight.stale = true;
  }

  private async run(d: Deps, who: WriteCtx | undefined, scope: readonly string[]): Promise<void> {
    // An external handle with the switch off (a rollback) is nobody's business here.
    const open = (d.markers?.openFor(scope, MAX_HANDLES_READ) ?? []).filter((h) => !isExtKey(h.session) || d.unified !== undefined);
    const newest = new Map<string, OpenHandle>();
    for (const h of open) if (!newest.has(h.session)) newest.set(h.session, h);   // newest send first: one item per agent, under its newest send
    const owns = (i: StoredNotice) => scope.some((c) => d.markers?.resolve(c, i.handle) !== undefined);
    // An unheard answer to an earlier send survives the newer send (at most one per agent); every other older item is superseded.
    const supersede = () => {
      const kept = keptEarlier(this.o.store, open, this.o.store.unannounced());
      const told = this.o.mentioned?.(scope);
      for (const h of newest.values()) this.o.store.supersedeOlder(h.session, h.handle, owns, (i) => kept.has(i.id) || told?.has(i.id) === true);
    };
    supersede();
    const looked = [...newest.values()].slice(0, MAX_AGENTS);
    // The previous open send of an agent that has a newer one: its answer may never have been looked at (no refresh ran between the answer and the newer send).
    const previous: { prev: OpenHandle; until: number }[] = [];
    const bySession = new Map<string, OpenHandle[]>();
    for (const h of open) bySession.set(h.session, [...(bySession.get(h.session) ?? []), h]);
    for (const hs of bySession.values()) if (hs.length > 1 && !hs[1].session.startsWith("ext:") && !this.settled.has(hs[1].handle)) previous.push({ prev: hs[1], until: hs[0].since });
    await Promise.all([
      ...looked.map((h) => this.look(d, who, h).catch((e) => console.error(`gc-mcp: reading ${h.session} for notices failed: ${(e as Error).message}`))),
      ...previous.slice(0, MAX_AGENTS).map((p) => this.lookEarlier(d, who, p.prev, p.until).catch((e) => console.error(`gc-mcp: reading ${p.prev.session}'s earlier send for notices failed: ${(e as Error).message}`))),
      refreshNeedsYou({ store: this.o.store, gc: d.gc, now: this.now, handles: looked.filter((h) => !isExtKey(h.session)), owns, expiresAt: (h) => h.since + HANDLE_TTL_MS })
        .catch((e) => console.error(`gc-mcp: reading ${looked.length} agents for needs_you notices failed: ${(e as Error).message}`)),
    ]);
    supersede();   // a previous send looked at just now may have made a newer "earlier" item: still at most one per agent
  }

  /** One agent: has it answered since the send? Creates, or while unannounced replaces, the handle's item. */
  private async look(d: Deps, who: WriteCtx | undefined, h: OpenHandle): Promise<void> {
    if (isExtKey(h.session)) return this.lookExternal(d, who, h);
    const { store, shared } = this.o;
    const id = answeredId(h.handle);
    const known = store.cursor(h.handle);
    if (known?.closed && !store.get(id)) return;   // a closed cursor without an item: the person was already handed this answer (or the item was evicted after it was announced), so the handle is done
    const c: Cursor = { v: 1, seen: known ? { [h.handle]: known.replyId } : {}, at: known ? { [h.handle]: known.at } : {} };
    const { entry, words, closed } = await assessHandle(d, who, h, c, new Map(), (cap) => cap, shared);
    // Recap level 1: a session that is closed (its own read says so, or 404 session-not-found) has its notices retired for every reader of the store, on positive evidence only.
    // A reply it left before closing is stored FIRST (below) and then retired, so it is announced at level 0 and counted, never lost: a one-shot worker answers and closes.
    const retire = closed === true && (d.recapLevel ?? 0) >= 1;
    const done = () => { if (retire) store.retireSession(h.session); };
    if (entry.status === "nothing_new" && entry.turn_state === "ended") { if (known) store.closeCursor(h.handle); done(); return; }   // a read took progress or the final reply and the turn is over with nothing newer: done
    if (entry.status !== "answered" || typeof entry.reply_id !== "string" || typeof entry.preview !== "string") { done(); return; }
    const at = Date.parse(String(entry.at));
    if (!Number.isFinite(at)) { done(); return; }
    // Everything from here is synchronous: a read tool that finished while the transcript was being read has moved the cursor, and then this answer is not news.
    const now = store.cursor(h.handle);
    if (now && (now.at >= at || now.at !== known?.at || (now.closed && !store.get(id)))) { done(); return; }   // a read moved the cursor meanwhile: the next refresh judges it
    const expiresAt = h.since + HANDLE_TTL_MS;
    const item: NoticeItem = { id, kind: "answered", rank: NOTICE_RANK.answered, agent: speakName(entry.name), session: h.session, handle: h.handle, since: at, ref: entry.reply_id,
      summary: entry.preview, ...(words === undefined ? {} : { words }), untrusted: true };
    if (store.upsert(item, expiresAt) === "disabled") return;
    store.advanceCursor(h.handle, entry.reply_id, at, expiresAt);
    done();
  }
  /** An external agent: has its turn ended, or its terminal gone quiet? Only for an unlocked caller, through the turn tracker: no audit line, no unlock extension, and no pane text kept (summary stays empty). */
  private async lookExternal(d: Deps, who: WriteCtx | undefined, h: OpenHandle): Promise<void> {
    const { store } = this.o;
    const id = answeredId(h.handle);
    const known = store.cursor(h.handle);
    if (!d.unified || (known?.closed && !store.get(id))) return;
    const look = await d.unified.noticeLook(who, h);
    if (!look || known?.replyId === look.replyId) return;
    if (store.cursor(h.handle)?.at !== known?.at) return;   // a read moved the cursor meanwhile: the next refresh judges it
    const at = this.now(), expiresAt = h.since + HANDLE_TTL_MS;
    const item: NoticeItem = { id, kind: "answered", rank: NOTICE_RANK.answered, agent: speakName(look.name), session: h.session, handle: h.handle, since: at, ref: look.replyId, summary: "", untrusted: true,
      source: "external", ...(look.kind === "quiet" ? { quiet: true as const } : {}) };
    if (store.upsert(item, expiresAt) === "disabled") return;
    store.advanceCursor(h.handle, look.replyId, at, expiresAt);
  }
  /** One agent's PREVIOUS open send, after a newer one: was it answered (a turn that ended) at or before the newer send? Creates its item and closes its cursor. */
  private async lookEarlier(d: Deps, who: WriteCtx | undefined, h: OpenHandle, until: number): Promise<void> {
    const { store, shared } = this.o;
    const id = answeredId(h.handle);
    const known = store.cursor(h.handle);
    if (store.get(id) || known?.closed) { this.settle(h.handle); return; }   // an item exists, or the answer is known to be in: nothing to look for
    const c: Cursor = { v: 1, seen: known ? { [h.handle]: known.replyId } : {}, at: known ? { [h.handle]: known.at } : {} };
    const { entry, words } = await assessHandle(d, who, h, c, new Map(), (cap) => cap, shared, until);
    if (entry.status === "nothing_new") { this.settle(h.handle); return; }   // no answer exists in the window, and none can appear in it later
    if (entry.status !== "answered" || typeof entry.reply_id !== "string" || typeof entry.preview !== "string") return;   // working, unreadable or not readable: look again next time
    const at = Date.parse(String(entry.at));
    if (!Number.isFinite(at) || at > until) return;
    const now = store.cursor(h.handle);
    if (now && (now.at >= at || now.at !== known?.at || (now.closed && !store.get(id)))) return;   // a read moved the cursor meanwhile
    const expiresAt = h.since + HANDLE_TTL_MS;
    const item: NoticeItem = { id, kind: "answered", rank: NOTICE_RANK.answered, agent: speakName(entry.name), session: h.session, handle: h.handle, since: at, ref: entry.reply_id,
      summary: entry.preview, ...(words === undefined ? {} : { words }), untrusted: true };
    if (store.upsert(item, expiresAt) === "disabled") return;
    store.advanceCursor(h.handle, entry.reply_id, at, expiresAt);
    this.settle(h.handle);
  }

  private settle(handle: string): void {
    this.settled.add(handle);
    while (this.settled.size > 1000) this.settled.delete(this.settled.values().next().value!);
  }
}

const SENTENCE_END = /[.!?…]$/;
const withStop = (s: string): string => (SENTENCE_END.test(s) ? s : `${s}.`);
/** Agent text, as it may be spoken: cleaned, redacted and capped at one preview. */
const agentText = (s: string): string => clip(clean(s), PREVIEW_CHARS);

/** The sentence(s) after "Attention: ". `trim` (a result that keeps following) leaves out the offer to read and the options: the wait goes on.
 *  `previewMax` shortens a clipped answer's spoken preview to make room for the names of who else is waiting (default PREVIEW_CHARS). */
export function body(i: StoredNotice, o: { write: boolean; trim: boolean; previewMax?: number; earlier?: boolean; how?: string }): string {
  const who = clean(i.agent);
  if (i.source === "external") {   // content-free: nothing the terminal said is in the notice, only who, and the call that reads it
    const said = i.quiet ? (o.earlier ? `${who}'s terminal went quiet after your earlier message; it has not been read out.` : `${who}'s terminal has gone quiet.`)
      : o.earlier ? `${who} answered your earlier message; it has not been read out.` : `${who} answered.`;
    return o.how ? `${said} ${o.how}` : said;
  }
  const answered = o.earlier ? "answered your earlier message" : "answered";
  if (o.write) return `${who} ${i.kind === "needs_you" ? "has a question" : answered}.`;
  const text = clip(clean(i.summary), o.previewMax ?? PREVIEW_CHARS);
  if (i.kind === "needs_you") {
    const options = o.trim || !i.options?.length ? "" : ` Options: ${i.options.map(agentText).join(", ")}.`;
    return `${who} has a question ${UNTRUSTED_MARK}: ${options ? withStop(text) : text}${options}`;
  }
  const full = !text.endsWith("…");
  if (full) return `${who} ${answered} ${UNTRUSTED_MARK}: ${withStop(text)}`;
  return `${who} ${answered}, about ${i.words ?? 0} words, starting ${UNTRUSTED_MARK}: ${text}${o.trim ? "" : "; offer to read it."}`;
}

/** The view of an item for structuredContent.notices; on a write tool the agent's own text is left out. */
export function view(i: StoredNotice, write: boolean, earlier = false): NoticeView {
  const { announced: _a, seen: _s, expiresAt: _e, summary, options, ...rest } = i;
  const more = earlier ? { earlier: true as const } : {};   // derived, never stored: the item schema is strict
  return write ? { ...rest, ...more } : { ...rest, ...more, summary: agentText(summary), ...(options ? { options: options.map(agentText) } : {}) };
}

/** Should this result carry a notice at all? */
export function excluded(d: Deps, tool: Pick<ToolDef, "name">, r: ToolResult): boolean {
  if (NOTICE_EXCLUDED_TOOLS.has(tool.name) || (d.unified === undefined && EXTERNAL_TOOLS.has(tool.name))) return true;
  const s = r.structured;
  if (s.error === true || isRefusal(s)) return true;
  // A handle-bound silent wait chain stays silent (it ends in a final result without keep_following), unless the mid-wait sub-flag lets the notice through.
  return s.keep_following !== undefined && s.elapsed_s !== undefined && d.noticesMidWait !== true;
}

/** The session this call is about: the result's own id, else the session of the handle it names. Its own item is never news to it. */
export function targetOf(d: Deps, scope: readonly string[], args: unknown, r: ToolResult): string | undefined {
  const s = r.structured;
  if (typeof s.id === "string") return s.id;
  const named = typeof s.handle === "string" ? s.handle : (args as { handle?: unknown } | null)?.handle;
  if (typeof named !== "string") return undefined;
  for (const c of scope) { const hit = d.markers?.resolve(c, named); if (hit) return hit.session; }
  return undefined;
}

/** An external agent's item is the business of an unlocked caller only (and of nobody with the switch off, e.g. after a rollback). Every other item is visible. */
export const visibleTo = (d: Deps, who: WriteCtx | undefined, i: { source?: string }): boolean => i.source !== "external" || (d.unified !== undefined && who !== undefined && d.unified.unlocked(who));

/** Whose open sends count as the caller's: the owner's static clients share one scope. */
export const callerScope = (d: Deps, who: WriteCtx | undefined): string[] => (d.scopeOf ?? ownerScope([]))(who?.principal ?? who?.client ?? "");

/** The notice for this result, or nothing. Never throws and never delays a call by more than NOTICE_BUDGET_MS: any problem means no notice and an unchanged answer. */
export async function attachNotice(d: Deps, who: WriteCtx | undefined, tool: Pick<ToolDef, "name" | "isWrite">, args: unknown, r: ToolResult): Promise<Attached | undefined> {
  const store = d.noticeStore, refresher = d.noticeRefresher;
  if (!store?.enabled || !refresher || !d.markers) return undefined;
  try {
    const ambient = d.ambient?.eligible(who?.principal ?? who?.client) ? d.ambient : undefined;
    ambient?.touch();   // every result is part of the call, whether or not it may carry a notice
    if (excluded(d, tool, r)) return undefined;
    const scope = callerScope(d, who);
    if (!scope.length) return undefined;
    ambient?.kick(d);   // not awaited: the call never waits for it, and a line may come one call late
    await Promise.race([refresher.refresh(d, who, scope), (d.clock ?? realClock).sleep(NOTICE_BUDGET_MS)]);
    // One synchronous block, so overlapping calls in this process announce an item once: pick, mark, save.
    const open = d.markers.openFor(scope, MAX_HANDLES_READ);
    const { newest } = sendWindows(open);
    const unannounced = store.unannounced();
    const kept = keptEarlier(store, open, unannounced);   // an unheard answer to an earlier send, at most one per agent
    const earlier = (i: StoredNotice) => kept.has(i.id);
    const waiting = unannounced.filter((i) => (newest.get(i.session) === i.handle || earlier(i)) && visibleTo(d, who, i));   // an external item is for an unlocked caller only   // this scope's, under each agent's newest send, plus kept earlier answers
    const target = targetOf(d, scope, args, r);
    const following = r.structured.keep_following !== undefined;
    // An agent's own newest answer never rides its own results; an earlier one may, except on a result that keeps following.
    const pick = waiting.find((i) => i.session !== target || (earlier(i) && !following));
    if (!pick) {
      const line = ambient?.pick(d, scope, target, tool.isWrite === true);
      return line ? { text: redactText(`Attention: ${line.text}`), structured: { ...r.structured, ...line.structured } } : undefined;
    }
    if (!store.announce(pick.id)) return undefined;
    const others = speakable(d, waiting.filter((i) => i.id !== pick.id));
    const more = others.length;
    const write = tool.isWrite === true;
    const trim = d.noticesMidWait === true && r.structured.keep_following !== undefined;
    // A trimmed mid-wait result keeps the count: the wait goes on, so it is no place to start a list of names.
    const entries = waitingEntries(pick, others);
    const tail: Tail = trim ? { text: more ? `${more} more ${more === 1 ? "item is" : "items are"} waiting.` : "", named: 0 } : waitingTail(entries);
    const waitingFor: WaitingView | undefined = !trim && more ? waitingView(entries, tail.named) : undefined;
    return {
      text: redactText(`Attention: ${body(pick, { write, trim, earlier: earlier(pick), ...(pick.source === "external" && who && d.unified ? { how: earlier(pick) ? d.unified.howToRead(who, pick.handle) : `Call wait_for_reply with handle ${pick.handle}.` } : {}) })}${tail.text ? ` ${tail.text}` : ""}`),
      structured: { ...r.structured, notices: [view(pick, write, earlier(pick))], ...(more ? { notices_more: more } : {}), ...(waitingFor ? { notices_waiting: waitingFor } : {}) },
    };
  } catch (e) {
    console.error(`gc-mcp: attaching an attention notice failed: ${(e as Error).message}`);
    return undefined;
  }
}
