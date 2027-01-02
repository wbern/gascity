// Notice pacing (GC_MCP_NOTICE_PACING=one, pacing A): other agents' updates reach the person one at a time, by name only, at a closing point; the content comes only when asked for.
// This file is the pure part: the flag, the mention ledger (what this client was already told, in memory only), who is waiting as entries, the note and the updates_waiting field.
// Nothing here reads agent text: an entry holds a name, a kind, a count and (for an answer) a word count, never a summary, option, title or handle.
import { clean, clip } from "./text.js";
import type { WaitingEntry } from "./notice-waiting.js";
import { MAX_LISTED, MAX_NAMED, SHORT_NAME_MAX } from "./notice-waiting.js";

export type NoticePacing = "one" | "inline";

/** The flag value. Unset is `one` (the default once notices are on); `inline` is today's behaviour; `all` is designed but not built; anything else refuses to start. */
export function parseNoticePacing(raw: string | undefined): NoticePacing {
  if (raw === undefined || raw === "") return "one";
  if (raw === "one" || raw === "inline") return raw;
  if (raw === "all") throw new Error("GC_MCP_NOTICE_PACING=all is not built yet: use one or inline");
  throw new Error(`GC_MCP_NOTICE_PACING must be one or inline, got ${JSON.stringify(raw).slice(0, 20)}`);
}

/** The least time between two notes that wait for a closing point (the old ambient gap). A blocked agent and an earlier reply about the current agent never wait for it. */
export const NOTE_GAP_MS = 180_000;
/** An update still undelivered this long after its mention is mentioned once more. */
export const REMINDER_MS = 600_000;
/** A gap this long between two results ends the call: the ledger starts empty (the same rule as ambient notices). */
export const LEDGER_GAP_MS = 600_000;
export const MAX_LEDGER_KEYS = 64;
export const MAX_LEDGER_ITEMS = 200;
/** The most characters the note may have: it is its own block, so the answer is never shortened to make room, but it must never grow into a paragraph either. */
export const NOTE_MAX = 260;
/** The most names one note speaks; blocked agents come first, so they are always among them. */
export const NOTE_NAMES = MAX_NAMED + 1;

/** Has `span` passed since `at`? A clock that stepped back (`now < at`) counts as passed, so a step back never silences a gap check until it catches up. */
export const expired = (now: number, at: number | undefined, span: number): boolean => at === undefined || now < at || now - at >= span;

/** What an entry is about: the notice kinds and the ambient kinds. */
export type WaitKind = "answered" | "needs_you" | "question" | "mail" | "closed";
const ORDER: Record<WaitKind, number> = { needs_you: 0, question: 0, answered: 1, mail: 2, closed: 3 };

/** One waiting item, as pacing sees it: no text. `qual` is the qualified spoken name of an ambient agent, the only thing it may merge with an own agent on. `how` is a server-made read instruction (external agents). */
export interface Waiter { id: string; kind: WaitKind; agent: string; session?: string; qual?: string; since: number; words?: number; options?: number; ref?: string; earlier?: boolean; how?: string }

/** One agent with something waiting, at its best item. */
export interface PacedEntry {
  key: string; agent: string; short: string; session?: string; kinds: WaitKind[]; kindOf: Record<string, WaitKind>; ids: string[]; blockingIds: string[]; blockedSince: number; updates: number;
  blocked: boolean; earlier: boolean; first: Waiter; again: boolean;
}

/** The name cut to `max` characters from the front (an ellipsis leads), so its last segment stays whole. */
export const tailClip = (name: string, max: number): string => { const n = clean(name); return n.length <= max ? n : `…${n.slice(n.length - (max - 1))}`; };
const lastSegment = (spoken: string): string => spoken.split(" slash ").pop() ?? spoken;
/** Queue order: the person's own blockers first, then answers oldest first, then mail and closed work. The note and whos_next both use it, so the first entry is the one whos_next gives. */
export const compareWaiters = (a: Waiter, b: Waiter): number => ORDER[a.kind] - ORDER[b.kind] || a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * One entry per agent, at its best item, in queue order. An own item and a question key by session. Ambient mail and closed work (no session) join an own agent's entry only when the QUALIFIED
 * spoken names are equal ("web/polecat" is not "crm/polecat"), else stand alone under that name. `pickedSession` marks the agent whose item whos_next is giving now ("again").
 */
export function entriesOf(waiters: readonly Waiter[], pickedSession?: string): PacedEntry[] {
  const sorted = [...waiters].sort(compareWaiters);
  const bySession = new Map<string, PacedEntry>();
  const byQual = new Map<string, PacedEntry>();
  const out: PacedEntry[] = [];
  const low = (s: string) => clean(s).toLowerCase();
  for (const w of sorted) {
    let e = w.session !== undefined ? bySession.get(w.session) : byQual.get(low(w.qual ?? w.agent));
    if (!e) {
      e = { key: w.session ?? `name:${low(w.qual ?? w.agent)}`, agent: clean(w.agent), short: "", ...(w.session !== undefined ? { session: w.session } : {}), kinds: [], kindOf: {}, ids: [], blockingIds: [], blockedSince: 0, updates: 0, blocked: false, earlier: false, first: w, again: false };
      if (w.session !== undefined) bySession.set(w.session, e);
      byQual.set(low(w.qual ?? w.agent), e);   // a question of devops (a session) and mail from devops (none) are one agent
      out.push(e);
    }
    e.updates++; e.ids.push(w.id); e.kindOf[w.id] = w.kind;
    if (!e.kinds.includes(w.kind)) e.kinds.push(w.kind);
    if (w.kind === "needs_you" || w.kind === "question") { e.blocked = true; e.blockingIds.push(w.id); e.blockedSince = Math.max(e.blockedSince, w.since); }
    if (w.earlier) e.earlier = true;
  }
  const lasts = out.map((e) => clip(clean(lastSegment(e.agent)), SHORT_NAME_MAX).toLowerCase());
  out.forEach((e) => {
    e.short = clip(clean(lastSegment(e.agent)), SHORT_NAME_MAX);
    e.again = pickedSession !== undefined && e.session === pickedSession;
  });
  // Agents that share a last segment are named by their qualified names, shortened from the FRONT so the last segment stays whole and the names stay different.
  const groups = new Map<string, PacedEntry[]>();
  out.forEach((e, n) => groups.set(lasts[n], [...(groups.get(lasts[n]) ?? []), e]));
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    for (let max = SHORT_NAME_MAX; max <= SHORT_NAME_MAX * 2 + 8; max++) {
      const names = g.map((e) => tailClip(e.agent, max));
      if (new Set(names.map((x) => x.toLowerCase())).size === g.length || max === SHORT_NAME_MAX * 2 + 8) { g.forEach((e, i) => { e.short = names[i]; }); break; }
    }
  }
  return out.sort((a, b) => compareWaiters(a.first, b.first));
}

/** The same entries as whos_next's tail wants them (names and whether the agent is asking). */
export const asTail = (entries: readonly PacedEntry[]): WaitingEntry[] =>
  entries.map((e) => ({ agent: e.agent, short: e.again ? `${e.short} again` : e.short, kinds: e.kinds as never, items: e.updates, asking: e.blocked, again: e.again }));

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The ledger

/** One event seq is one item, whether it was first seen as an ambient question or as the needs_you item of an agent the person then messaged. */
export const canon = (id: string): string => { const m = /^(?:ambient|needs_you):(\d+)$/.exec(id); return m ? `ev:${m[1]}` : id; };
/** How long an undelivered id stays protected from supersede after its ledger reset (a call gap or a clock step). */
export const PROTECT_MS = 86_400_000;
interface Mentioned { id: string; agent: string; full: string; key: string; at: number; reminded: boolean; kind: WaitKind }
interface KeyState { lastCallAt: number; lastNoteAt?: number; items: Map<string, Mentioned>; blocked: Map<string, Set<string>>; protectedIds: Map<string, number>; pendingTold: Map<string, number> }
/** Was this id told to the client? */
export const told = (s: KeyState, id: string): boolean => s.items.has(canon(id));

/** What a client was already told, and when. Memory only: a restart empties it, so an update that was mentioned and not asked for is mentioned once more (repeats, never skips). */
export class MentionLedger {
  private keys = new Map<string, KeyState>();
  constructor(private o: { now?: () => number } = {}) {}
  private now = () => (this.o.now ?? Date.now)();
  /** The ledger's clock, so the caller and the ledger never disagree about when a note was. */
  nowMs(): number { return this.now(); }

  static key(scope: readonly string[], client: string): string { return `${[...scope].sort().join("|")}\u0000${client}`; }

  /** Every result, from any tool (whos_next and catch_up too), whether or not it may carry a note: after a gap, or a clock that stepped back, the ledger starts empty. */
  touch(key: string): KeyState {
    const now = this.now();
    let s = this.keys.get(key);
    if (!s || expired(now, s.lastCallAt, LEDGER_GAP_MS)) {
      // A reset forgets what was told (so it is mentioned again) but keeps the undelivered ids protected from supersede for a day, bounded.
      const keep = new Map<string, number>();
      for (const [id, at] of s?.protectedIds ?? []) if (now - at < PROTECT_MS) keep.set(id, Math.min(now, at));   // a clock that stepped back keeps them: the time is clamped, never a reason to drop
      for (const m of s?.items.values() ?? []) keep.set(m.id, Math.min(now, m.at));
      while (keep.size > MAX_LEDGER_ITEMS) keep.delete(keep.keys().next().value!);
      s = { lastCallAt: now, items: new Map(), blocked: new Map(), protectedIds: keep, pendingTold: new Map() };
    }
    s.lastCallAt = now;
    this.keys.delete(key); this.keys.set(key, s);
    while (this.keys.size > MAX_LEDGER_KEYS) this.keys.delete(this.keys.keys().next().value!);
    return s;
  }
  state(key: string): KeyState { return this.keys.get(key) ?? this.touch(key); }

  /** The ids any client of the owner scope was told about: the refresher keeps their items when a newer send to the agent would otherwise supersede them, and the hook keeps listing them. */
  mentioned(scope: readonly string[]): Set<string> {
    const prefix = `${[...scope].sort().join("|")}\u0000`;
    const out = new Set<string>();
    const now = this.now();
    for (const [k, s] of this.keys) if (k.startsWith(prefix)) {
      for (const m of s.items.values()) out.add(m.id);
      for (const [id, at] of s.protectedIds) if (now - at < PROTECT_MS) out.add(id);
    }
    return out;
  }

  /** Record these entries as told: ONLY entries a note, whos_next or catch_up really named. `blockedTold` also marks their blocking items as told (a newer prompt of the same agent then does not ride again until these are delivered or gone). */
  record(key: string, entries: readonly PacedEntry[], o: { reminded?: readonly PacedEntry[]; blockedTold?: readonly PacedEntry[]; note?: boolean } = {}): void {
    const s = this.state(key), now = this.now();
    for (const e of entries) for (const id of e.ids) {
      const m = s.items.get(canon(id));
      if (m) m.at = now;   // being named again restarts the ten minutes: a reminder never follows a mention by seconds
      else s.items.set(canon(id), { id, agent: e.short, full: e.agent, key: e.key, at: now, reminded: false, kind: e.kindOf[id] ?? "answered" });
    }
    for (const e of o.reminded ?? []) for (const id of e.ids) { const m = s.items.get(canon(id)); if (m) m.reminded = true; }
    for (const e of o.blockedTold ?? []) s.blocked.set(e.key, new Set([...(s.blocked.get(e.key) ?? []), ...e.blockingIds.map(canon)]));
    if (o.note) s.lastNoteAt = now;
    while (s.items.size > MAX_LEDGER_ITEMS) s.items.delete(s.items.keys().next().value!);
    while (s.blocked.size > MAX_LEDGER_ITEMS) s.blocked.delete(s.blocked.keys().next().value!);
  }
  /** catch_up said this session has a question, before any item for it existed: the question that was open then is told (by session and time), and a NEW one, asked later, is not covered. */
  recordPending(key: string, sessions: readonly string[], at = this.now()): void {
    const s = this.state(key), now = at;
    for (const x of sessions) { s.pendingTold.delete(x); s.pendingTold.set(x, now); }
    while (s.pendingTold.size > MAX_LEDGER_ITEMS) s.pendingTold.delete(s.pendingTold.keys().next().value!);
  }
  /** A question catch_up said before its item existed has an item now: it is told (as blocked) like any other, so it has a reminder, can go away and is protected. The stamp is when catch_up STARTED,
   *  so a question that replaced it while catch_up ran is not covered and is announced. */
  adopt(key: string, entries: readonly PacedEntry[]): void {
    const s = this.state(key);
    for (const e of entries) {
      const at = e.session !== undefined && e.blocked ? s.pendingTold.get(e.session) : undefined;
      if (at === undefined || at < e.blockedSince) continue;
      this.record(key, [e], { blockedTold: [e] });
      s.pendingTold.delete(e.session!);
    }
  }
  /** These items are delivered (read out, answered or reported): nothing is left to tell about them, and a blocking one no longer holds its agent's blocked mark. */
  forget(key: string, ids: readonly string[]): void {
    const s = this.keys.get(key);
    if (!s) return;
    for (const raw of ids) { const id = canon(raw); s.items.delete(id); s.protectedIds.delete(raw); for (const set of s.blocked.values()) set.delete(id); }
  }
}

/** How the store sees one id the ledger holds. */
export type ItemState = "waiting" | "delivered" | "retired" | "gone";

/**
 * The agents the person was told about whose update is gone without being delivered: cleared, superseded, expired or retired (its session closed; `closed` is the retired ANSWERS, which can
 * still be read; a retired question has no answer to read). A delivered item is not listed, and nor is an agent that still has an entry (`entries`). An agent is named by its qualified
 * name when another agent shares its short name. `drop` are the ids to forget.
 */
export function noLongerWaiting(s: KeyState, stateOf: (id: string) => ItemState, entries: readonly PacedEntry[], extraPresent: ReadonlySet<string> = new Set()): { agents: string[]; closed: string[]; drop: string[] } {
  const agents: string[] = [], closed: string[] = [], drop: string[] = [];
  const present = new Set([...entries.map((e) => e.key), ...extraPresent]);
  const low = (x: string) => x.toLowerCase();
  const label = (m: Mentioned) => {
    const clash = [...s.items.values()].some((x) => x.key !== m.key && low(x.agent) === low(m.agent)) || entries.some((e) => e.key !== m.key && low(e.short) === low(m.agent));
    return clash ? tailClip(m.full, SHORT_NAME_MAX * 2) : m.agent;
  };
  for (const m of s.items.values()) {
    const st = stateOf(m.id);
    if (st === "waiting") continue;
    drop.push(m.id);
    if (st === "delivered" || present.has(m.key)) continue;
    const name = label(m);
    if (agents.includes(name)) continue;
    agents.push(name);
    if (st === "retired" && m.kind === "answered") closed.push(name);
  }
  return { agents, closed, drop };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// What rides

/** Who is in this result's note: `mention` in spoken order (blocked first), and the split by reason. */
export interface Plan { rides: boolean; mention: PacedEntry[]; blockedNew: PacedEntry[]; earlierNow: PacedEntry[]; reminders: PacedEntry[]; newKeys: Set<string>; stillWaiting: number }
export interface PlanInput { entries: readonly PacedEntry[]; state: KeyState; now: number; midWait: boolean }

/** Decide whether a note rides this result and who it names. Pure: the caller records. When a note rides for any reason, every new agent is named (edit 6). */
export function planNote(i: PlanInput): Plan {
  const { entries, state, now } = i;
  const wasTold = (e: PacedEntry) => e.ids.some((id) => told(state, id));
  const newEntries = entries.filter((e) => !wasTold(e));
  // Blocked: the agent has a blocking item the person was not told about. One already told and still waiting holds the mark, so a prompt every 30 s does not ride every time.
  const blockedNew = entries.filter((e) => e.blocked && !e.blockingIds.some((id) => state.blocked.get(e.key)?.has(canon(id))));
  const none: Plan = { rides: false, mention: [], blockedNew: [], earlierNow: [], reminders: [], newKeys: new Set(), stillWaiting: 0 };
  if (i.midWait) return blockedNew.length ? { ...none, rides: true, mention: blockedNew, blockedNew, newKeys: new Set(blockedNew.map((e) => e.key)) } : none;
  const earlierNow = entries.filter((e) => e.earlier && e.ids.some((id) => !told(state, id)));
  const due = entries.filter((e) => wasTold(e) && e.ids.some((id) => { const m = state.items.get(canon(id)); return m && !m.reminded && expired(now, m.at, REMINDER_MS); }));
  const gapOk = expired(now, state.lastNoteAt, NOTE_GAP_MS);
  const urgent = blockedNew.length > 0 || earlierNow.length > 0;
  if (!urgent && !(gapOk && (newEntries.length || due.length))) return none;
  const reminders = gapOk ? due.filter((e) => !blockedNew.includes(e)) : [];
  const mention = new Map<string, PacedEntry>();
  for (const e of [...blockedNew, ...earlierNow, ...newEntries, ...reminders]) if (!mention.has(e.key)) mention.set(e.key, e);
  return { rides: true, mention: [...mention.values()], blockedNew, earlierNow, reminders, newKeys: new Set(newEntries.map((e) => e.key)), stillWaiting: entries.filter((e) => wasTold(e) && !mention.has(e.key)).length };
}

const joinNames = (names: readonly string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]);

/** The one short block that follows the tool's own text: facts and guidance to the assistant, never a line to recite. Names only. `named` are the entries it really names: only those are recorded as told.
 *  The guidance gives way first, then the names past the first (blocked agents lead), until the note fits; the limit is never exceeded. */
export function noteText(p: Plan, o: { midWait: boolean }): { text: string; named: PacedEntry[] } {
  for (let n = Math.min(NOTE_NAMES, p.mention.length); n >= 1; n--) {
    const built = compose(p, p.mention.slice(0, n), p.mention.length - n, o.midWait);
    if (built) return { named: p.mention.slice(0, n), text: built };
  }
  const named = p.mention.slice(0, 1);
  return { named, text: compose(p, named, p.mention.length - 1, o.midWait, true) ?? "" };
}

function compose(p: Plan, named: readonly PacedEntry[], more: number, midWait: boolean, force = false): string | undefined {
  const inNamed = (list: readonly PacedEntry[]) => list.filter((e) => named.includes(e)).map((e) => e.short);
  const blocked = inNamed(p.blockedNew);
  const lead = "Updates waiting, not part of this answer";
  if (midWait) {
    const text = `${lead}: ${joinNames(blocked)}${more > 0 ? ` and ${more} more` : ""} ${blocked.length + more > 1 ? "are" : "is"} blocked waiting on the user. Mention ${blocked.length + more > 1 ? "them" : "the name"} in one short sentence, then keep waiting.`;
    return text.length <= NOTE_MAX || force ? text : undefined;
  }
  const earlier = inNamed(p.earlierNow.filter((e) => !p.blockedNew.includes(e)));
  const reminded = inNamed(p.reminders);
  const fresh = named.filter((e) => !p.blockedNew.includes(e) && !p.earlierNow.includes(e) && !p.reminders.includes(e)).map((e) => e.short);
  const parts: string[] = [];
  if (blocked.length) parts.push(`${joinNames(blocked)} ${blocked.length > 1 ? "are" : "is"} blocked waiting on the user`);
  if (earlier.length) parts.push(`${earlier.length > 1 ? "answers" : "an answer"} to your earlier ${earlier.length > 1 ? "messages" : "message"} not heard yet, from ${joinNames(earlier)}`);
  if (fresh.length) parts.push(joinNames(fresh));
  if (reminded.length) parts.push(`${joinNames(reminded)} still waiting from earlier`);
  if (more > 0) parts.push(`${more} more`);
  const still = p.stillWaiting ? ` ${p.stillWaiting} mentioned earlier ${p.stillWaiting === 1 ? "is" : "are"} still waiting.` : "";
  const later = fresh.length + reminded.length + more > 0;
  const how = (tier: 0 | 1 | 2) => {
    const one = ["one at a time on request (whos_next).", "whos_next gives one at a time.", "whos_next."][tier];
    return blocked.length
      ? `Mention ${blocked.length === 1 ? blocked[0] : "the blocked ones"} after this answer${later ? (tier === 2 ? ", rest at the close" : ", the rest when this topic closes") : ""}; ${one}`
      : earlier.length && !later ? "Mention it after this answer; read it on request." : `Mention the names when this topic closes; ${tier === 0 ? "give one at a time on request (whos_next)." : one}`;
  };
  const build = (tier: 0 | 1 | 2) => `${lead}: ${parts.join("; ")}.${still} ${how(tier)}`;
  return ([0, 1, 2] as const).map(build).find((t) => t.length <= NOTE_MAX) ?? (force ? build(2).slice(0, NOTE_MAX) : undefined);
}

/** structuredContent.updates_waiting. No agent-authored string and no session or reply handle: names come from the alias, the rest are kinds and counts. Only an earlier reply about the agent this
 *  very result is about carries its session id (the result already has it) and the reply id, for the direct read call (an external agent's earlier answer carries the peek instruction instead). */
export interface UpdatesWaiting {
  v: 1; part_of_this_answer: false; pacing: "one_at_a_time"; mention: "names_only";
  deliver: { on: "request"; per_request: 1; tool: "whos_next" };
  agents_total: number; updates_total: number;
  agents: Record<string, unknown>[];
  no_longer_waiting?: string[];
  no_longer_waiting_more?: number;
  session_closed?: string[];
}

export function updatesWaiting(entries: readonly PacedEntry[], o: { isNew: (e: PacedEntry) => boolean; reminders?: readonly PacedEntry[]; noLonger?: readonly string[]; closed?: readonly string[]; named?: readonly PacedEntry[] }): UpdatesWaiting {
  const remind = new Set((o.reminders ?? []).map((e) => e.key));
  // What the note names is always listed: the named first, then the rest in queue order, at most MAX_LISTED, shown in queue order.
  const must = new Set((o.named ?? []).map((e) => e.key));
  const listed = new Set([...entries.filter((e) => must.has(e.key)), ...entries.filter((e) => !must.has(e.key))].slice(0, MAX_LISTED));
  const agents = entries.filter((e) => listed.has(e)).map((e) => {
    const f = e.first;
    const shape = f.kind === "answered" ? { kind: "answered", ...(f.words !== undefined ? { words: f.words } : {}) } : f.kind === "needs_you" ? { kind: "needs_you", ...(f.options ? { options: f.options } : {}) } : { kind: f.kind };
    const read = !e.earlier ? undefined : f.how ? { how: f.how } : f.ref && e.session ? { tool: "read_more", arguments: { session: e.session, reply_id: f.ref, offset: 0 } } : undefined;
    return {
      agent: e.agent, ...(e.earlier && e.session !== undefined ? { session: e.session } : {}), kinds: e.kinds, updates: e.updates, ...(e.blocked ? { waiting_on_user: true } : {}),
      surface: e.blocked || e.earlier ? "after_this_answer" : "at_closing_point", new: o.isNew(e), ...(remind.has(e.key) ? { reminder: true } : {}),
      ...(e.earlier ? { earlier: true, about_this_result: true, ...(read ? { read } : {}) } : {}),
      shape,
    };
  });
  return {
    v: 1, part_of_this_answer: false, pacing: "one_at_a_time", mention: "names_only", deliver: { on: "request", per_request: 1, tool: "whos_next" },
    agents_total: entries.length, updates_total: entries.reduce((n, e) => n + e.updates, 0), agents,
    ...(o.noLonger?.length ? { no_longer_waiting: o.noLonger.slice(0, MAX_LISTED), ...(o.noLonger.length > MAX_LISTED ? { no_longer_waiting_more: o.noLonger.length - MAX_LISTED } : {}) } : {}),
    ...(o.closed?.length ? { session_closed: o.closed.slice(0, MAX_LISTED) } : {}),
  };
}

/** What whos_next adds: a closed session's answer can still be read; anything else that went away is simply no longer waiting. At most three names each; the rest are counted. */
export function noLongerSentence(agents: readonly string[], closed: readonly string[]): string {
  const list = (names: readonly string[]) => (names.length > MAX_NAMED ? `${joinNames(names.slice(0, MAX_NAMED))} and ${names.length - MAX_NAMED} more` : joinNames(names));
  const gone = agents.filter((a) => !closed.includes(a));
  const parts: string[] = [];
  if (gone.length) parts.push(`${list(gone)} ${gone.length > 1 ? "are" : "is"} no longer waiting.`);
  if (closed.length) parts.push(closed.length > 1 ? `${list(closed)}'s sessions closed; their answers can still be read.` : `${closed[0]}'s session closed; its answer can still be read.`);
  return parts.join(" ");
}
