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
  key: string; agent: string; short: string; session?: string; kinds: WaitKind[]; ids: string[]; blockingIds: string[]; updates: number;
  blocked: boolean; earlier: boolean; first: Waiter; again: boolean;
}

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
      e = { key: w.session ?? `name:${low(w.qual ?? w.agent)}`, agent: clean(w.agent), short: "", ...(w.session !== undefined ? { session: w.session } : {}), kinds: [], ids: [], blockingIds: [], updates: 0, blocked: false, earlier: false, first: w, again: false };
      if (w.session !== undefined) { bySession.set(w.session, e); if (w.qual === undefined) byQual.set(low(w.agent), e); }
      else byQual.set(low(w.qual ?? w.agent), e);
      out.push(e);
    }
    e.updates++; e.ids.push(w.id);
    if (!e.kinds.includes(w.kind)) e.kinds.push(w.kind);
    if (w.kind === "needs_you" || w.kind === "question") { e.blocked = true; e.blockingIds.push(w.id); }
    if (w.earlier) e.earlier = true;
  }
  const shorts = out.map((e) => clip(clean(lastSegment(e.agent)), SHORT_NAME_MAX).toLowerCase());
  out.forEach((e, n) => {
    const clash = shorts.filter((s) => s === shorts[n]).length > 1;
    e.short = clip(clash ? e.agent : clean(lastSegment(e.agent)), SHORT_NAME_MAX);
    e.again = pickedSession !== undefined && e.session === pickedSession;
  });
  return out.sort((a, b) => compareWaiters(a.first, b.first));
}

/** The same entries as whos_next's tail wants them (names and whether the agent is asking). */
export const asTail = (entries: readonly PacedEntry[]): WaitingEntry[] =>
  entries.map((e) => ({ agent: e.agent, short: e.again ? `${e.short} again` : e.short, kinds: e.kinds as never, items: e.updates, asking: e.blocked, again: e.again }));

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The ledger

interface Mentioned { id: string; agent: string; key: string; at: number; reminded: boolean }
interface KeyState { lastCallAt: number; lastNoteAt?: number; items: Map<string, Mentioned>; blocked: Map<string, Set<string>> }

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
    if (!s || expired(now, s.lastCallAt, LEDGER_GAP_MS)) s = { lastCallAt: now, items: new Map(), blocked: new Map() };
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
    for (const [k, s] of this.keys) if (k.startsWith(prefix)) for (const id of s.items.keys()) out.add(id);
    return out;
  }

  /** Record these entries as told: ONLY entries a note, whos_next or catch_up really named. `blockedTold` also marks their blocking items as told (a newer prompt of the same agent then does not ride again until these are delivered or gone). */
  record(key: string, entries: readonly PacedEntry[], o: { reminded?: readonly PacedEntry[]; blockedTold?: readonly PacedEntry[]; note?: boolean } = {}): void {
    const s = this.state(key), now = this.now();
    for (const e of entries) for (const id of e.ids) if (!s.items.has(id)) s.items.set(id, { id, agent: e.short, key: e.key, at: now, reminded: false });
    for (const e of o.reminded ?? []) for (const id of e.ids) { const m = s.items.get(id); if (m) m.reminded = true; }
    for (const e of o.blockedTold ?? []) s.blocked.set(e.key, new Set([...(s.blocked.get(e.key) ?? []), ...e.blockingIds]));
    if (o.note) s.lastNoteAt = now;
    while (s.items.size > MAX_LEDGER_ITEMS) s.items.delete(s.items.keys().next().value!);
    while (s.blocked.size > MAX_LEDGER_ITEMS) s.blocked.delete(s.blocked.keys().next().value!);
  }
  /** These items are delivered (read out, answered or reported): nothing is left to tell about them, and a blocking one no longer holds its agent's blocked mark. */
  forget(key: string, ids: readonly string[]): void {
    const s = this.keys.get(key);
    if (!s) return;
    for (const id of ids) { s.items.delete(id); for (const set of s.blocked.values()) set.delete(id); }
  }
}

/** How the store sees one id the ledger holds. */
export type ItemState = "waiting" | "delivered" | "retired" | "gone";

/**
 * The agents the person was told about whose update is gone without being delivered: cleared, superseded, expired or retired (its session closed; `closed` is the retired ones, whose
 * answer can still be read). A delivered item is not listed, and nor is an agent that still has an entry (`present`). `drop` are the ids to forget.
 */
export function noLongerWaiting(s: KeyState, stateOf: (id: string) => ItemState, present: ReadonlySet<string>): { agents: string[]; closed: string[]; drop: string[] } {
  const agents: string[] = [], closed: string[] = [], drop: string[] = [];
  for (const m of s.items.values()) {
    const st = stateOf(m.id);
    if (st === "waiting") continue;
    drop.push(m.id);
    if (st === "delivered" || present.has(m.key) || agents.includes(m.agent)) continue;
    agents.push(m.agent);
    if (st === "retired") closed.push(m.agent);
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
  const told = (e: PacedEntry) => e.ids.some((id) => state.items.has(id));
  const newEntries = entries.filter((e) => !told(e));
  // Blocked: the agent has a blocking item the person was not told about. One already told and still waiting holds the mark, so a prompt every 30 s does not ride every time.
  const blockedNew = entries.filter((e) => e.blocked && !e.blockingIds.some((id) => state.blocked.get(e.key)?.has(id)));
  const none: Plan = { rides: false, mention: [], blockedNew: [], earlierNow: [], reminders: [], newKeys: new Set(), stillWaiting: 0 };
  if (i.midWait) return blockedNew.length ? { ...none, rides: true, mention: blockedNew, blockedNew, newKeys: new Set(blockedNew.map((e) => e.key)) } : none;
  const earlierNow = entries.filter((e) => e.earlier && e.ids.some((id) => !state.items.has(id)));
  const due = entries.filter((e) => told(e) && e.ids.some((id) => { const m = state.items.get(id); return m && !m.reminded && expired(now, m.at, REMINDER_MS); }));
  const gapOk = expired(now, state.lastNoteAt, NOTE_GAP_MS);
  const urgent = blockedNew.length > 0 || earlierNow.length > 0;
  if (!urgent && !(gapOk && (newEntries.length || due.length))) return none;
  const reminders = gapOk ? due.filter((e) => !blockedNew.includes(e)) : [];
  const mention = new Map<string, PacedEntry>();
  for (const e of [...blockedNew, ...earlierNow, ...newEntries, ...reminders]) if (!mention.has(e.key)) mention.set(e.key, e);
  return { rides: true, mention: [...mention.values()], blockedNew, earlierNow, reminders, newKeys: new Set(newEntries.map((e) => e.key)), stillWaiting: entries.filter((e) => told(e) && !mention.has(e.key)).length };
}

const joinNames = (names: readonly string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]);

/** The one short block that follows the tool's own text: facts and guidance to the assistant, never a line to recite. Names only. `named` are the entries it really names: only those are recorded as told. */
export function noteText(p: Plan, o: { midWait: boolean }): { text: string; named: PacedEntry[] } {
  const named = p.mention.slice(0, NOTE_NAMES);
  const more = p.mention.length - named.length;
  const inNamed = (list: readonly PacedEntry[]) => list.filter((e) => named.includes(e)).map((e) => e.short);
  const blocked = inNamed(p.blockedNew);
  const lead = "Updates waiting, not part of this answer";
  if (o.midWait) return { named, text: `${lead}: ${joinNames(blocked)}${more > 0 ? ` and ${more} more` : ""} ${blocked.length + more > 1 ? "are" : "is"} blocked waiting on the user. Mention ${blocked.length + more > 1 ? "them" : "the name"} in one short sentence, then keep waiting.` };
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
  // The guidance gives way first; the names, and who is blocked, never do.
  const text = [0, 1, 2].map((t) => build(t as 0 | 1 | 2)).find((t) => t.length <= NOTE_MAX) ?? build(2);
  return { named, text };
}

/** structuredContent.updates_waiting. No agent-authored string and no session or reply handle: names come from the alias, the rest are kinds and counts. Only an earlier reply about the agent this
 *  very result is about carries its session id (the result already has it) and the reply id, for the direct read call (an external agent's earlier answer carries the peek instruction instead). */
export interface UpdatesWaiting {
  v: 1; part_of_this_answer: false; pacing: "one_at_a_time"; mention: "names_only";
  deliver: { on: "request"; per_request: 1; tool: "whos_next" };
  agents_total: number; updates_total: number;
  agents: Record<string, unknown>[];
  no_longer_waiting?: string[];
  session_closed?: string[];
}

export function updatesWaiting(entries: readonly PacedEntry[], o: { isNew: (e: PacedEntry) => boolean; reminders?: readonly PacedEntry[]; noLonger?: readonly string[]; closed?: readonly string[] }): UpdatesWaiting {
  const remind = new Set((o.reminders ?? []).map((e) => e.key));
  const agents = entries.slice(0, MAX_LISTED).map((e) => {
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
    ...(o.noLonger?.length ? { no_longer_waiting: [...o.noLonger] } : {}),
    ...(o.closed?.length ? { session_closed: [...o.closed] } : {}),
  };
}

/** What whos_next adds: a closed session's answer can still be read; anything else that went away is simply no longer waiting. */
export function noLongerSentence(agents: readonly string[], closed: readonly string[]): string {
  const gone = agents.filter((a) => !closed.includes(a));
  const parts: string[] = [];
  if (gone.length) parts.push(`${joinNames(gone)} ${gone.length > 1 ? "are" : "is"} no longer waiting.`);
  if (closed.length) parts.push(closed.length > 1 ? `${joinNames(closed)}'s sessions closed; their answers can still be read.` : `${closed[0]}'s session closed; its answer can still be read.`);
  return parts.join(" ");
}
