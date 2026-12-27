// Attention notices, slice 3: needs_you. An agent waiting on the person (an approval or a structured question) is read from core's own pending events, never from
// text. Two bounded /events reads per refresh (session.pending and session.pending_cleared); per session the highest-seq event of the two decides, and an item
// exists only if that event is a session.pending. Before it is first announced the pending is confirmed with GET /session/{id}/pending, because core documents
// pendings whose clear is never recorded.
import { GcError, type GcClient } from "./gc-client.js";
import { MAX_OPTIONS, MAX_OPTION_CHARS, MAX_SUMMARY_CHARS, NOTICE_RANK, needsYouId, type NoticeItem, type NoticeStore, type StoredNotice } from "./notice-state.js";
import { readPending } from "./pending.js";
import type { OpenHandle } from "./reply-state.js";
import { speakName, untrusted } from "./text.js";

export const PENDING_EVENT = "session.pending";
export const PENDING_CLEARED_EVENT = "session.pending_cleared";
const EVENTS_PER_PAGE = 100;
const EXTRA_PAGES = 2;
const MAX_SINCE_MINUTES = 1440;   // never unbounded: an unbounded typed query returns 500 on a truncated archive
const EVENTS_READ_MS = 4000;
const MS_PER_MINUTE = 60_000;

/** The decisive event of one session. */
interface Decider { seq: number; pending: boolean; at: number; requestId: string; kind: string; prompt: string; options: string[]; name: string }
export interface WireEvent { seq?: unknown; ts?: unknown; actor?: unknown; payload?: Record<string, unknown> | null }

/** Go duration for "since": whole minutes back to the oldest open send, plus one, never more than a day. */
export function sinceFor(now: number, oldestSendAt: number): string {
  const minutes = Math.ceil(Math.max(0, now - oldestSendAt) / MS_PER_MINUTE) + 1;
  return `${Math.min(MAX_SINCE_MINUTES, minutes)}m`;
}

/** One event type, newest first: the first page and at most EXTRA_PAGES more. `actor` asks core for one actor's events; `knownSeq` stops paging once a page reaches an event at or below it. A failed read rejects. */
export async function readEvents(gc: GcClient, type: string, since: string, o: { actor?: string; knownSeq?: number } = {}): Promise<WireEvent[]> {
  const out: WireEvent[] = [];
  let cursor: string | undefined;
  for (let page = 0; page <= EXTRA_PAGES; page++) {
    const r = await gc.get<{ items?: WireEvent[]; next_cursor?: string }>("/events", { type, since, limit: EVENTS_PER_PAGE, cursor, ...(o.actor === undefined ? {} : { actor: o.actor }) }, EVENTS_READ_MS);
    const items = r?.items ?? [];
    out.push(...items);
    cursor = r?.next_cursor || undefined;
    if (!cursor || (o.knownSeq !== undefined && items.some((e) => typeof e.seq === "number" && e.seq <= o.knownSeq!))) break;
  }
  return out;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Per session, the highest-seq pending or pending_cleared event, for the sessions asked about. */
export function decide(pending: WireEvent[], cleared: WireEvent[], sessions: ReadonlySet<string>): Map<string, Decider> {
  const out = new Map<string, Decider>();
  const take = (events: WireEvent[], isPending: boolean) => {
    for (const e of events) {
      const p = e.payload ?? {};
      const session = str(p.session_id);
      const seq = e.seq;
      if (!sessions.has(session) || typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) continue;
      if ((out.get(session)?.seq ?? -1) >= seq) continue;
      const at = typeof e.ts === "string" ? Date.parse(e.ts) : NaN;
      out.set(session, { seq, pending: isPending, at: Number.isFinite(at) ? at : 0, requestId: str(p.request_id), kind: str(p.kind),
        prompt: str(p.prompt), options: Array.isArray(p.options) ? p.options.filter((o): o is string => typeof o === "string") : [],
        name: str(p.alias) || str(p.template) });
    }
  };
  take(pending, true);
  take(cleared, false);
  return out;
}

export interface NeedsYouRead {
  store: NoticeStore;
  gc: GcClient;
  now: () => number;
  /** The newest open send per session, at most the sessions the refresh looks at. */
  handles: OpenHandle[];
  /** Whether the item belongs to the refreshing scope, under any of its handles. */
  owns: (i: StoredNotice) => boolean;
  expiresAt: (h: OpenHandle) => number;
}

/** One refresh's needs_you pass. An events failure leaves needs_you untouched for this refresh and rejects nothing: answered notices never depend on it. */
export async function refreshNeedsYou(o: NeedsYouRead): Promise<void> {
  const { store, gc, handles } = o;
  if (!handles.length) return;
  const sinceMs = Math.min(...handles.map((h) => h.since));
  const since = sinceFor(o.now(), sinceMs);
  let decided: Map<string, Decider>;
  try {
    const [pending, cleared] = await Promise.all([readEvents(gc, PENDING_EVENT, since), readEvents(gc, PENDING_CLEARED_EVENT, since)]);
    decided = decide(pending, cleared, new Set(handles.map((h) => h.session)));
  } catch (e) {
    console.error(`gc-mcp: reading pending events for attention notices failed: ${(e as Error).message}`);
    return;
  }
  // An item whose session has a later event (a clear, or a newer pending) is over: dropped while unannounced, otherwise seen (the person need not be told it is gone).
  // A session with no event in the window leaves its item alone: the window only reaches back to the oldest open send. Only a later event ends an item: an older snapshot never does.
  const stale = store.unseen().filter((i) => { const dec = decided.get(i.session); return i.kind === "needs_you" && o.owns(i) && dec !== undefined && dec.seq > numberOf(i.id); });
  for (const i of stale) { if (i.announced) store.markSeen(i.id); else store.drop(i.id); }
  await Promise.all(handles.map(async (h) => {
    const dec = decided.get(h.session);
    if (!dec?.pending || store.get(needsYouId(dec.seq))) return;
    try { await confirm(o, h, dec); }
    catch (e) { console.error(`gc-mcp: confirming the pending of ${h.session} failed unexpectedly: ${(e as Error).message}`); }   // one session's failure never stops the others
  }));
}

const numberOf = (id: string): number => Number(id.slice(id.indexOf(":") + 1));

/** Create the item when core still shows this very pending; a different or absent one is an orphan; an unreadable one stays unannounced. */
async function confirm(o: NeedsYouRead, h: OpenHandle, dec: Decider): Promise<void> {
  let live;
  try { live = await readPending(o.gc, h.session); }
  catch (e) {
    if (!(e instanceof GcError)) throw e;
    console.error(`gc-mcp: confirming the pending of ${h.session} failed: ${e.message}`);
    return;
  }
  if (!live || live.request_id !== dec.requestId) return;
  // The same synchronous stretch as the upsert: a pending cleared while it was read is not news.
  if (o.store.get(needsYouId(dec.seq))) return;
  const options = live.options.slice(0, MAX_OPTIONS).map((x) => untrusted(x, MAX_OPTION_CHARS));
  const item: NoticeItem = { id: needsYouId(dec.seq), kind: "needs_you", rank: NOTICE_RANK.needs_you, agent: speakName(untrusted(dec.name || h.session, 60)), session: h.session, handle: h.handle,
    since: dec.at || o.now(), ref: dec.requestId.slice(0, 160), summary: untrusted(live.prompt, MAX_SUMMARY_CHARS), ...(options.length ? { options } : {}), untrusted: true };
  o.store.upsert(item, o.expiresAt(h));
}
