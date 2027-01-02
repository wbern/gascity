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

/** What an entry is about: the notice kinds and the ambient kinds. */
export type WaitKind = "answered" | "needs_you" | "question" | "mail" | "closed";
const ORDER: Record<WaitKind, number> = { needs_you: 0, question: 0, answered: 1, mail: 2, closed: 3 };

/** One waiting item, as pacing sees it: no text. */
export interface Waiter { id: string; kind: WaitKind; agent: string; session?: string; since: number; words?: number; options?: number; ref?: string; earlier?: boolean }

/** One agent with something waiting, at its best item. */
export interface PacedEntry {
  key: string; agent: string; short: string; session?: string; kinds: WaitKind[]; ids: string[]; updates: number;
  blocked: boolean; earlier: boolean; first: Waiter; again: boolean;
}

const lastSegment = (spoken: string): string => spoken.split(" slash ").pop() ?? spoken;
/** Queue order: the person's own blockers first, then answers oldest first, then mail and closed work. The note and whos_next both use it, so the first entry is the one whos_next gives. */
export const compareWaiters = (a: Waiter, b: Waiter): number => ORDER[a.kind] - ORDER[b.kind] || a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * One entry per agent, at its best item, in queue order. An own item and a question key by session; ambient mail and closed work join the entry of an own agent whose spoken
 * last name matches (so one agent is one entry), else stand alone under the name. `pickedSession` marks the agent whose item whos_next is giving now ("again").
 */
export function entriesOf(waiters: readonly Waiter[], pickedSession?: string): PacedEntry[] {
  const sorted = [...waiters].sort(compareWaiters);
  const bySession = new Map<string, PacedEntry>();
  const byName = new Map<string, PacedEntry>();
  const out: PacedEntry[] = [];
  const nameKey = (agent: string) => clean(lastSegment(agent)).toLowerCase();
  for (const w of sorted) {
    let e = w.session !== undefined ? bySession.get(w.session) : undefined;
    if (!e && (w.session === undefined)) e = byName.get(nameKey(w.agent));
    if (!e) {
      e = { key: w.session ?? `name:${nameKey(w.agent)}`, agent: clean(w.agent), short: "", ...(w.session !== undefined ? { session: w.session } : {}), kinds: [], ids: [], updates: 0, blocked: false, earlier: false, first: w, again: false };
      if (w.session !== undefined) bySession.set(w.session, e);
      byName.set(nameKey(w.agent), e);
      out.push(e);
    }
    e.updates++; e.ids.push(w.id);
    if (!e.kinds.includes(w.kind)) e.kinds.push(w.kind);
    if (w.kind === "needs_you" || w.kind === "question") e.blocked = true;
    if (w.earlier) e.earlier = true;
  }
  const shorts = out.map((e) => clip(clean(lastSegment(e.agent)), SHORT_NAME_MAX).toLowerCase());
  out.forEach((e, n) => {
    const clash = shorts.filter((s) => s === shorts[n]).length > 1;
    e.short = clash ? clip(e.agent, SHORT_NAME_MAX * 2) : clip(clean(lastSegment(e.agent)), SHORT_NAME_MAX);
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
interface KeyState { lastCallAt: number; lastNoteAt?: number; items: Map<string, Mentioned>; blocked: Set<string> }

/** What a client was already told, and when. Memory only: a restart empties it, so an update that was mentioned and not asked for is mentioned once more (repeats, never skips). */
export class MentionLedger {
  private keys = new Map<string, KeyState>();
  constructor(private o: { now?: () => number } = {}) {}
  private now = () => (this.o.now ?? Date.now)();
  /** The ledger's clock, so the caller and the ledger never disagree about when a note was. */
  nowMs(): number { return this.now(); }

  static key(scope: readonly string[], client: string): string { return `${[...scope].sort().join("|")}\u0000${client}`; }

  /** Every result, from any tool, whether or not it may carry a note: after a gap the ledger starts empty. */
  touch(key: string): KeyState {
    const now = this.now();
    let s = this.keys.get(key);
    if (!s || now - s.lastCallAt >= LEDGER_GAP_MS) s = { lastCallAt: now, items: new Map(), blocked: new Set() };
    s.lastCallAt = now;
    this.keys.delete(key); this.keys.set(key, s);
    while (this.keys.size > MAX_LEDGER_KEYS) this.keys.delete(this.keys.keys().next().value!);
    return s;
  }
  state(key: string): KeyState { return this.keys.get(key) ?? this.touch(key); }

  /** The ids any client of the owner scope was told about: the refresher keeps their items when a newer send to the agent would otherwise supersede them. */
  mentioned(scope: readonly string[]): Set<string> {
    const prefix = `${[...scope].sort().join("|")}\u0000`;
    const out = new Set<string>();
    for (const [k, s] of this.keys) if (k.startsWith(prefix)) for (const id of s.items.keys()) out.add(id);
    return out;
  }

  /** Record the items of these entries as told (and, with `blocked`, the blocked agents as told). Items already recorded keep their time. */
  record(key: string, entries: readonly PacedEntry[], o: { reminded?: readonly PacedEntry[]; blockedTold?: readonly PacedEntry[]; note?: boolean } = {}): void {
    const s = this.state(key), now = this.now();
    for (const e of entries) for (const id of e.ids) if (!s.items.has(id)) s.items.set(id, { id, agent: e.short, key: e.key, at: now, reminded: false });
    for (const e of o.reminded ?? []) for (const id of e.ids) { const m = s.items.get(id); if (m) m.reminded = true; }
    for (const e of o.blockedTold ?? []) s.blocked.add(e.key);
    if (o.note) s.lastNoteAt = now;
    while (s.items.size > MAX_LEDGER_ITEMS) s.items.delete(s.items.keys().next().value!);
    while (s.blocked.size > MAX_LEDGER_ITEMS) s.blocked.delete(s.blocked.values().next().value!);
  }
  /** These items are delivered (read out, answered or reported by catch_up): nothing is left to tell about them. */
  forget(key: string, ids: readonly string[]): void { const s = this.keys.get(key); if (s) for (const id of ids) s.items.delete(id); }
}

/** How the store sees one id the ledger holds. */
export type ItemState = "waiting" | "delivered" | "retired" | "gone";

/**
 * The agents the person was told about whose update is gone without being delivered: cleared, superseded, expired or retired (its session closed). An item that was delivered is not listed,
 * and nor is an agent that still has an entry (`present`). Each agent is listed once: `take` drops the listed and the delivered items from the ledger.
 */
export function noLongerWaiting(s: KeyState, stateOf: (id: string) => ItemState, present: ReadonlySet<string>): { agents: string[]; drop: string[] } {
  const agents: string[] = [], drop: string[] = [];
  for (const m of s.items.values()) {
    const st = stateOf(m.id);
    if (st === "waiting") continue;
    drop.push(m.id);
    if (st === "delivered" || present.has(m.key) || agents.includes(m.agent)) continue;
    agents.push(m.agent);
  }
  return { agents, drop };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// What rides

/** Why each entry is in this result. `mention` entries are named in the note; the rest are only in `updates_waiting.agents`. */
export interface Plan { rides: boolean; mention: PacedEntry[]; blockedNew: PacedEntry[]; earlierNow: PacedEntry[]; reminders: PacedEntry[]; newKeys: Set<string>; stillWaiting: number }

export interface PlanInput { entries: readonly PacedEntry[]; state: KeyState; now: number; midWait: boolean }

/** Decide whether a note rides this result and who it names. Pure: the caller records. */
export function planNote(i: PlanInput): Plan {
  const { entries, state, now } = i;
  const told = (e: PacedEntry) => e.ids.some((id) => state.items.has(id));
  const newEntries = entries.filter((e) => !told(e));
  const blockedNew = entries.filter((e) => e.blocked && !state.blocked.has(e.key));
  const earlierNow = i.midWait ? [] : entries.filter((e) => e.earlier && e.ids.some((id) => !state.items.has(id)));
  const reminders = i.midWait ? [] : entries.filter((e) => told(e) && e.ids.some((id) => { const m = state.items.get(id); return m && !m.reminded && now - m.at >= REMINDER_MS; }));
  const none: Plan = { rides: false, mention: [], blockedNew: [], earlierNow: [], reminders: [], newKeys: new Set(), stillWaiting: 0 };
  if (i.midWait) return blockedNew.length ? { ...none, rides: true, mention: blockedNew, blockedNew, newKeys: new Set(blockedNew.map((e) => e.key)) } : none;
  const gapOk = state.lastNoteAt === undefined || now - state.lastNoteAt >= NOTE_GAP_MS;
  const urgent = blockedNew.length > 0 || earlierNow.length > 0;
  if (!urgent && !(gapOk && (newEntries.length || reminders.length))) return none;
  const mention = new Map<string, PacedEntry>();
  for (const e of [...blockedNew, ...earlierNow]) mention.set(e.key, e);
  if (gapOk) for (const e of [...newEntries, ...reminders]) if (!mention.has(e.key)) mention.set(e.key, e);
  const named = [...mention.values()];
  return {
    rides: true, mention: named, blockedNew, earlierNow, reminders: gapOk ? reminders.filter((r) => !blockedNew.includes(r)) : [],
    newKeys: new Set(newEntries.map((e) => e.key)), stillWaiting: entries.filter((e) => !mention.has(e.key)).length,
  };
}

const joinNames = (names: readonly string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]);
const listNames = (names: readonly string[]): string => {
  if (names.length <= MAX_NAMED) return joinNames(names);
  const rest = names.length - MAX_NAMED;
  return `${names.slice(0, MAX_NAMED).join(", ")} and ${rest} more`;
};

/** The one short block that follows the tool's own text: facts and guidance to the assistant, never a line to recite. Names only. */
export function noteText(p: Plan, o: { midWait: boolean; total: number }): string {
  const blocked = p.blockedNew.map((e) => e.short);
  const fresh = p.mention.filter((e) => !p.blockedNew.includes(e) && !p.earlierNow.includes(e) && !p.reminders.includes(e)).map((e) => e.short);
  const reminded = p.reminders.filter((e) => !p.blockedNew.includes(e)).map((e) => e.short);
  const earlier = p.earlierNow.filter((e) => !p.blockedNew.includes(e)).map((e) => e.short);
  const lead = "Updates waiting, not part of this answer";
  if (o.midWait) return `${lead}: ${listNames(blocked)} ${blocked.length > 1 ? "are" : "is"} blocked waiting on the user. Mention ${blocked.length > 1 ? "them" : "the name"} in one short sentence, then keep waiting.`;
  const parts: string[] = [];
  if (blocked.length) parts.push(`${listNames(blocked)} ${blocked.length > 1 ? "are" : "is"} blocked waiting on the user`);
  if (fresh.length) parts.push(listNames(fresh));
  if (reminded.length) parts.push(`${listNames(reminded)} still waiting from earlier`);
  if (earlier.length) parts.push(`${earlier.length > 1 ? "answers" : "an answer"} to your earlier ${earlier.length > 1 ? "messages" : "message"} not heard yet, from ${listNames(earlier)}`);
  const how = blocked.length
    ? `Mention ${blocked.length <= 2 ? listNames(blocked) : "the blocked ones"} after this answer${fresh.length + reminded.length ? `, ${fresh.length + reminded.length <= 2 ? listNames([...fresh, ...reminded]) : "the rest"} when this topic closes` : ""}; one at a time on request (whos_next).`
    : earlier.length && !fresh.length && !reminded.length ? "Mention it after this answer; read it on request." : "Mention the names when this topic closes; give one at a time on request (whos_next).";
  const still = p.stillWaiting ? ` ${p.stillWaiting} mentioned earlier ${p.stillWaiting === 1 ? "is" : "are"} still waiting.` : "";
  const text = `${lead}: ${parts.join("; ")}.${still} ${how}`;
  if (text.length <= NOTE_MAX) return text;
  // Too many long names: the count, and who is blocked, stay; the names are one whos_next away.
  const counted = `${o.total} ${o.total === 1 ? "agent" : "agents"}${blocked.length ? `, ${blocked.length} blocked waiting on the user` : ""}`;
  return `${lead}: ${counted}. ${blocked.length ? "Mention the blocked ones after this answer, the rest when this topic closes" : "Mention them when this topic closes"}; one at a time on request (whos_next).`.slice(0, NOTE_MAX);
}

/** structuredContent.updates_waiting. No agent-authored string and no session or reply handle: names come from the alias, the rest are kinds and counts. Only an earlier reply about the agent this very
 *  result is about carries its session id (the result already has it) and the reply id, for the direct read call. */
export interface UpdatesWaiting {
  v: 1; part_of_this_answer: false; pacing: "one_at_a_time"; mention: "names_only";
  deliver: { on: "request"; per_request: 1; tool: "whos_next" };
  agents_total: number; updates_total: number;
  agents: Record<string, unknown>[];
  no_longer_waiting?: string[];
}

export function updatesWaiting(entries: readonly PacedEntry[], o: { isNew: (e: PacedEntry) => boolean; reminders?: readonly PacedEntry[]; noLonger?: readonly string[] }): UpdatesWaiting {
  const remind = new Set((o.reminders ?? []).map((e) => e.key));
  const agents = entries.slice(0, MAX_LISTED).map((e) => {
    const f = e.first;
    const shape = f.kind === "answered" ? { kind: "answered", ...(f.words !== undefined ? { words: f.words } : {}) } : f.kind === "needs_you" ? { kind: "needs_you", ...(f.options ? { options: f.options } : {}) } : { kind: f.kind };
    return {
      agent: e.agent, ...(e.earlier && e.session !== undefined ? { session: e.session } : {}), kinds: e.kinds, updates: e.updates, ...(e.blocked ? { waiting_on_user: true } : {}),
      surface: e.blocked || e.earlier ? "after_this_answer" : "at_closing_point", new: o.isNew(e), ...(remind.has(e.key) ? { reminder: true } : {}),
      ...(e.earlier ? { earlier: true, about_this_result: true, ...(e.first.ref && e.session ? { read: { tool: "read_more", arguments: { session: e.session, reply_id: e.first.ref, offset: 0 } } } : {}) } : {}),
      shape,
    };
  });
  return {
    v: 1, part_of_this_answer: false, pacing: "one_at_a_time", mention: "names_only", deliver: { on: "request", per_request: 1, tool: "whos_next" },
    agents_total: entries.length, updates_total: entries.reduce((n, e) => n + e.updates, 0), agents,
    ...(o.noLonger?.length ? { no_longer_waiting: [...o.noLonger] } : {}),
  };
}

export const NO_LONGER_SENTENCE = (names: readonly string[]): string => `${joinNames(names)} ${names.length > 1 ? "are" : "is"} no longer waiting.`;
