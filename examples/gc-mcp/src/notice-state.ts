// Attention notices (GC_MCP_ATTENTION_NOTICES): the item contract and the private state behind it. The store is its own file, never reply-state.json,
// whose strict parse would make a rolled-back binary refuse new fields. A corrupt (or wrongly-permissioned) file disables notices only; an unwritable one only degrades them to memory (see `degraded`). Reply tracking is unaffected.
// Items hold agent text, so the file is owner-only (0600) and bounded; one server process owns it.
import { z } from "zod";
import { loadPrivateJson, PRIVATE_JSON_MAX_BYTES, savePrivateJson, SaveHealth } from "./private-json.js";

/** Needs-you outranks answered; compareItems orders by rank, then oldest first. */
export const NOTICE_RANK = { needs_you: 0, answered: 1 } as const;
export type NoticeKind = keyof typeof NOTICE_RANK;
export const MAX_NOTICE_ENTRIES = 1000;
export const MAX_SUMMARY_CHARS = 400;      // agent text is clipped to 160 characters per item and a pending prompt to a few hundred: this is the schema's ceiling
export const MAX_OPTIONS = 20;
export const MAX_OPTION_CHARS = 100;
/** Stay under the loader's refusal point with room to spare: a file the next start would refuse silently turns notices off. */
const MAX_FILE_BYTES = Math.floor(PRIVATE_JSON_MAX_BYTES * 0.9);

const HANDLE = /^h[0-9a-f-]{36}$/;
const itemSchema = z.object({
  id: z.string().min(1).max(160),
  kind: z.enum(["answered", "needs_you"]),
  rank: z.union([z.literal(0), z.literal(1)]),
  agent: z.string().max(200),
  session: z.string().min(1).max(128),
  handle: z.string().regex(HANDLE),
  since: z.number().int().nonnegative(),        // epoch ms: the reply time (answered) or the event time (needs_you); orders "oldest first"
  ref: z.string().min(1).max(160),              // replyId (answered) or request_id (needs_you)
  summary: z.string().max(MAX_SUMMARY_CHARS),                // the clipped reply preview or the pending prompt
  words: z.number().int().nonnegative().optional(),
  options: z.array(z.string().max(MAX_OPTION_CHARS)).max(MAX_OPTIONS).optional(),
  untrusted: z.literal(true),
  // An external agent's answer (GC_MCP_EXTERNAL_UNIFIED): content-free, summary is empty; quiet = its terminal went still, which is not proof it finished.
  source: z.literal("external").optional(),
  quiet: z.literal(true).optional(),
}).strict();
/** One thing that wants the person's attention. Everything in summary and options came from an agent and is untrusted. */
export type NoticeItem = z.infer<typeof itemSchema>;

const stored = itemSchema.extend({ announced: z.boolean(), seen: z.boolean(), expiresAt: z.number().int().positive() }).strict();
/** A stored item: announced = put in a notice once (never again); seen = the person read or acted on it. Seen implies announced. */
export type StoredNotice = z.infer<typeof stored>;
const cursorRecord = z.object({ handle: z.string().regex(HANDLE), replyId: z.string().regex(/^[a-f0-9]{12}$/), at: z.number().int().nonnegative(), expiresAt: z.number().int().positive(),
  closed: z.boolean().default(true) }).strict();   // closed: the handle's answer is known to be in (an item was made, or a turn-ended reply was read); open: only progress has been read
const snapshot = z.object({ version: z.literal(1), items: z.array(stored).max(MAX_NOTICE_ENTRIES), cursors: z.array(cursorRecord).max(MAX_NOTICE_ENTRIES) }).strict();

export const answeredId = (handle: string): string => `answered:${handle}`;
export const needsYouId = (seq: number): string => `needs_you:${seq}`;
export const compareItems = (a: NoticeItem, b: NoticeItem): number => a.rank - b.rank || a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export interface NoticeStoreOptions { file: string; now?: () => number; onError?: (message: string) => void }
export type UpsertResult = "created" | "updated" | "frozen" | "disabled";

export class NoticeStore {
  private items = new Map<string, StoredNotice>();
  private cursors = new Map<string, z.infer<typeof cursorRecord>>();
  private off = false;
  private health: SaveHealth;
  private now: () => number;
  private onError: (message: string) => void;

  constructor(private o: NoticeStoreOptions) {
    this.now = o.now ?? Date.now;
    this.onError = o.onError ?? ((m) => console.error(`gc-mcp: ${m}`));
    this.health = new SaveHealth("attention notices", o.file, this.now, (line) => this.onError(line.replace(/^gc-mcp: /, "")), "are");
    try {
      const raw = loadPrivateJson(o.file);
      if (raw === undefined) return;
      const saved = snapshot.parse(raw);
      for (const i of saved.items) this.items.set(i.id, i);
      for (const c of saved.cursors) this.cursors.set(c.handle, c);
    } catch { this.disable("attention notices are off: notice-state.json is unreadable or invalid and was left untouched"); }
    this.expire();
  }

  /** False once the file proved corrupt on load; notices stay off until restart. A failed save only degrades the store to memory (see `degraded`); after a restart in that state a notice announced or seen only in memory is announced again, never skipped. */
  get enabled(): boolean { return !this.off; }
  /** True while the last save failed: changes are kept in memory and saved again on the next commit. Separate from `off`, which a bad LOAD sets and which never writes. */
  get degraded(): boolean { return this.health.degraded; }
  get size(): number { this.expire(); return this.items.size; }

  private disable(message: string) {
    if (this.off) return;
    this.off = true;
    this.items.clear(); this.cursors.clear();
    this.onError(message);
  }
  private expire() {
    const now = this.now();
    for (const [k, i] of this.items) if (i.expiresAt <= now) this.items.delete(k);
    for (const [k, c] of this.cursors) if (c.expiresAt <= now) this.cursors.delete(k);
  }
  /** Run a change; persist it; a failed save keeps the change in memory and retries on the next commit. Returns whether the change stuck. */
  private commit(change: () => void): boolean {
    if (this.off) return false;
    this.expire();
    change();
    for (const m of [this.items, this.cursors]) while (m.size > MAX_NOTICE_ENTRIES) m.delete(m.keys().next().value!);
    this.fit();
    try { savePrivateJson(this.o.file, { version: 1, items: [...this.items.values()], cursors: [...this.cursors.values()] }); this.health.ok(); }
    catch (e) { this.health.failed(e); }   // the change stays in memory; the next commit saves again
    return true;
  }

  /** Evict the oldest entries (items first, in insertion order) until the file would load again: the caps bound one entry, not 1000 of them. */
  private fit() {
    const bytes = () => Buffer.byteLength(JSON.stringify({ version: 1, items: [...this.items.values()], cursors: [...this.cursors.values()] }));
    while (bytes() > MAX_FILE_BYTES && (this.items.size || this.cursors.size)) {
      const m = this.items.size ? this.items : this.cursors;
      for (let n = Math.max(1, Math.ceil(m.size / 10)); n > 0; n--) m.delete(m.keys().next().value!);
    }
  }

  get(id: string): StoredNotice | undefined { this.expire(); return this.off ? undefined : this.items.get(id); }

  /** Create the item, or replace its payload while it is unannounced; an announced item is frozen. */
  upsert(item: NoticeItem, expiresAt: number): UpsertResult {
    if (this.off) return "disabled";
    const parsed = itemSchema.parse(item);
    this.expire();
    const old = this.items.get(parsed.id);
    if (old?.announced) return "frozen";
    const next: StoredNotice = { ...parsed, announced: false, seen: false, expiresAt };
    const ok = this.commit(() => { this.items.delete(parsed.id); this.items.set(parsed.id, next); });
    return ok ? (old ? "updated" : "created") : "disabled";
  }
  /** Put the item in a notice, once. */
  announce(id: string): boolean {
    const i = this.get(id);
    if (!i) return false;
    if (i.announced) return true;
    return this.commit(() => { this.items.set(id, { ...i, announced: true }); });
  }
  /** The person read or acted on it. */
  markSeen(id: string): boolean {
    const i = this.get(id);
    if (!i) return false;
    if (i.seen) return true;
    return this.commit(() => { this.items.set(id, { ...i, announced: true, seen: true }); });
  }
  /** Remove an item that is no longer true (a pending that cleared before it was announced). */
  drop(id: string): boolean {
    this.expire();
    if (this.off || !this.items.has(id)) return false;
    return this.commit(() => { this.items.delete(id); });
  }
  /** Retired items no answer has reported yet (memory only; a restart loses them). */
  private retired = new Map<string, StoredNotice>();
  /** The retired items `mine` accepts, for a catch_up to report. Not removed: they are cleared only once an answer that reported them is delivered (clearRetired). */
  peekRetired(mine: (i: StoredNotice) => boolean): StoredNotice[] {
    this.expire();
    for (const [k, i] of this.retired) if (i.expiresAt <= this.now()) this.retired.delete(k);
    return [...this.retired.values()].filter(mine);
  }
  /** Forget retired items by id: the answer that reported them was delivered. */
  clearRetired(ids: readonly string[]): void { for (const id of ids) this.retired.delete(id); }
  /**
   * The session is closed: every unseen item of it is marked seen (so briefing, whos_next and catch_up, which all read unseen(), stop offering it) and the cursors of its
   * handles are closed. Only ever called on positive evidence that the session is closed. Returns how many unseen items it retired.
   */
  retireSession(session: string): number {
    this.expire();
    if (this.off) return 0;
    const items = [...this.items.values()].filter((i) => i.session === session);
    if (!items.length) return 0;
    const unseen = items.filter((i) => !i.seen);
    const open = items.filter((i) => { const c = this.cursors.get(i.handle); return c !== undefined && !c.closed; });
    if (!unseen.length && !open.length) return 0;
    for (const i of unseen) this.retired.set(i.id, i);   // memory only: the next level 1 catch_up reports them, so a retired reply is never silent
    while (this.retired.size > 200) this.retired.delete(this.retired.keys().next().value!);
    this.commit(() => {
      for (const i of unseen) this.items.set(i.id, { ...i, announced: true, seen: true });
      for (const i of open) { const c = this.cursors.get(i.handle); if (c) this.cursors.set(i.handle, { ...c, closed: true }); }
    });
    return unseen.length;
  }
  /** Mark every item matching the predicate seen, in one save. */
  markSeenWhere(match: (i: StoredNotice) => boolean): number {
    this.expire();
    const hit = this.off ? [] : [...this.items.values()].filter((i) => !i.seen && match(i));
    if (!hit.length) return 0;
    return this.commit(() => { for (const i of hit) this.items.set(i.id, { ...i, announced: true, seen: true }); }) ? hit.length : 0;
  }
  /** A new send to this session supersedes older handles' unannounced items (an announced item stays reachable). Only items `owns` accepts: another client's items on the same session stay.
   *  `keep` names the unheard earlier answers that survive (see notice-seen.ts keptEarlier); without it every older unannounced item goes. */
  supersedeOlder(session: string, newestHandle: string, owns: (i: StoredNotice) => boolean, keep?: (i: StoredNotice) => boolean): number {
    this.expire();
    const drop = this.off ? [] : [...this.items.values()].filter((i) => i.session === session && i.handle !== newestHandle && !i.announced && owns(i) && !keep?.(i));
    if (!drop.length) return 0;
    return this.commit(() => { for (const i of drop) this.items.delete(i.id); }) ? drop.length : 0;
  }
  /** Items not yet put in a notice, best first. */
  unannounced(): StoredNotice[] { this.expire(); return this.off ? [] : [...this.items.values()].filter((i) => !i.announced).sort(compareItems); }
  /** Items the person has not yet read or acted on, announced or not, best first. */
  unseen(): StoredNotice[] { this.expire(); return this.off ? [] : [...this.items.values()].filter((i) => !i.seen).sort(compareItems); }

  /** The newest reply already turned into an item for this handle: advanced when the item is created, not when it is announced. */
  cursor(handle: string): { replyId: string; at: number; closed: boolean } | undefined {
    this.expire();
    const c = this.off ? undefined : this.cursors.get(handle);
    return c ? { replyId: c.replyId, at: c.at, closed: c.closed } : undefined;
  }
  /** Move the handle's cursor. `closed` says the answer is in; a closed handle stays closed, and an open one (only progress read so far) leaves the final answer to be found. */
  advanceCursor(handle: string, replyId: string, at: number, expiresAt: number, closed = true): boolean {
    this.expire();
    const record = cursorRecord.parse({ handle, replyId, at, expiresAt, closed: closed || this.cursors.get(handle)?.closed === true });
    return this.commit(() => { this.cursors.delete(handle); this.cursors.set(handle, record); });
  }
  /** The turn is over and nothing is left to announce: the handle is done. False when there is no open cursor to close. */
  closeCursor(handle: string): boolean {
    this.expire();
    const c = this.off ? undefined : this.cursors.get(handle);
    if (!c || c.closed) return false;
    return this.commit(() => { this.cursors.set(handle, { ...c, closed: true }); });
  }
}
