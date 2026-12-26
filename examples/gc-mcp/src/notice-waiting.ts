// Attention notices: who else is waiting. whos_next and the notice hook both end with the same short tail naming the other agents with something waiting
// ("Also asking: A. Waiting: B and C. And 2 more."). The item itself always comes first; this module only builds what follows it. Names only: no agent-authored
// text (summary, options, titles) ever enters the tail or notices_waiting, so both read the same on read and write tools.
import { isReadDenied } from "./access.js";
import type { NoticeKind, StoredNotice } from "./notice-state.js";
import { clean, clip } from "./text.js";
import type { Deps } from "./tools.js";

/** The most names spoken in one tail. The rest are counted. */
export const MAX_NAMED = 3;
/** The most entries structuredContent.notices_waiting.list carries, so a text client can show more names than voice speaks. */
export const MAX_LISTED = 8;
/** A spoken short name is clipped to this many characters. */
export const SHORT_NAME_MAX = 24;
const SLASH = " slash ";

/** One agent with something waiting, placed at its best item. `again` marks the agent whose item is being spoken now: it has another one. */
export interface WaitingEntry { agent: string; short: string; kinds: NoticeKind[]; items: number; asking: boolean; again: boolean }
/** structuredContent.notices_waiting: present only when something besides the spoken item is waiting. */
export interface WaitingView {
  items: number; agents: number; named: number;
  list: { agent: string; kinds: NoticeKind[]; items: number; again?: true }[];
}
/** What a tail names, and how many names it spoke. */
export interface Tail { text: string; named: number }

/** An item whose agent the read deny list covers is neither named nor counted. The stored label is the spoken form, so " slash " maps back to "/". */
const denied = (d: Deps, i: StoredNotice): boolean => isReadDenied(d, { id: i.session, alias: i.agent.split(SLASH).join("/") });

/** The items that may be named: everything but the read-denied ones. */
export const speakable = (d: Deps, items: readonly StoredNotice[]): StoredNotice[] => items.filter((i) => !denied(d, i));

const lastSegment = (spoken: string): string => spoken.split(SLASH).pop() ?? spoken;

/**
 * One entry per agent (per session), at its best item, asking agents first and then the rest, each group in queue order.
 * `others` is the waiting items minus the one being spoken, in queue order. `picked` is that one: its agent is an entry too, as "<name> again", when it holds another item.
 */
export function waitingEntries(picked: StoredNotice, others: readonly StoredNotice[]): WaitingEntry[] {
  const bySession = new Map<string, { first: StoredNotice; kinds: NoticeKind[]; items: number }>();
  for (const i of others) {
    const e = bySession.get(i.session);
    if (!e) bySession.set(i.session, { first: i, kinds: [i.kind], items: 1 });
    else { e.items++; if (!e.kinds.includes(i.kind)) e.kinds.push(i.kind); }
  }
  const spoken = [...bySession.values()].map((e) => ({ ...e, full: clean(e.first.agent), again: e.first.session === picked.session }));
  const shorts = spoken.map((e) => clip(clean(lastSegment(e.first.agent)), SHORT_NAME_MAX).toLowerCase());
  const entries: WaitingEntry[] = spoken.map((e, n) => {
    const clash = shorts.filter((s) => s === shorts[n]).length > 1;
    const name = clash ? e.full : clip(clean(lastSegment(e.first.agent)), SHORT_NAME_MAX);
    return { agent: e.full, short: e.again ? `${name} again` : name, kinds: e.kinds, items: e.items, asking: e.kinds.includes("needs_you"), again: e.again };
  });
  return [...entries.filter((e) => e.asking), ...entries.filter((e) => !e.asking)];
}

const joinNames = (names: readonly string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]);

/** The sentence(s) after the item, naming the first `count` entries; the rest are counted as agents. Empty when there is no entry. */
export function waitingTail(entries: readonly WaitingEntry[], count: number = MAX_NAMED): Tail {
  const named = entries.slice(0, Math.min(count, MAX_NAMED));
  if (!named.length) return { text: "", named: 0 };
  const asking = named.filter((e) => e.asking).map((e) => e.short), waiting = named.filter((e) => !e.asking).map((e) => e.short);
  const lead = asking.length && waiting.length ? `Also asking: ${joinNames(asking)}. Waiting: ${joinNames(waiting)}.`
    : asking.length ? `Also asking: ${joinNames(asking)}.` : `Also waiting: ${joinNames(waiting)}.`;
  const rest = entries.length - named.length;
  return { text: rest ? `${lead} And ${rest} more.` : lead, named: named.length };
}

/** The structured form of the tail. */
export function waitingView(entries: readonly WaitingEntry[], named: number): WaitingView {
  return {
    items: entries.reduce((n, e) => n + e.items, 0), agents: entries.length, named,
    list: entries.slice(0, MAX_LISTED).map((e) => ({ agent: e.agent, kinds: e.kinds, items: e.items, ...(e.again ? { again: true as const } : {}) })),
  };
}
