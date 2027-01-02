// Catch-up bookmark (GC_MCP_CATCH_UP): where the person last caught up with the city, kept per owner across apps. An answer does not move the bookmark when it is built:
// it leaves a pending window, which commits when something later proves the answer was delivered (any later successful tool result in the scope, a page call) or, failing
// that, ten minutes after the answer (lazily, at the next access, marked unconfirmed). The store is its own file, never reply-state.json or notice-state.json, whose strict
// parses would make a rolled-back binary refuse new fields. A corrupt (or wrongly-permissioned) file turns the store off only; an unwritable one only degrades it to memory (see `degraded`). One server process owns the file.
import { z } from "zod";
import { loadPrivateJson, savePrivateJson, SaveHealth } from "./private-json.js";

/** A pending window that nothing confirmed commits (unconfirmed) this long after it was answered. */
export const PENDING_TTL_MS = 10 * 60_000;
/** A gap older than this is cut: nothing older than a week is covered. */
export const MAX_GAP_AGE_MS = 7 * 86_400_000;
export const MAX_SCOPES = 32;
const MAX_KEY_CHARS = 100;
/** The scope for the owner's static clients (Claude app, Claude desktop, Claude Code, ChatGPT). */
export const OWNER_SCOPE = "owner";

const mark = z.object({ seq: z.number().int().nonnegative(), at: z.number().int().nonnegative() }).strict();
/** A position in the event log: its sequence number and the time it was read. */
export type Mark = z.infer<typeof mark>;
const range = z.object({ from: mark, to: mark }).strict();
/** A stretch of the event log: from.seq is the exclusive start, to.seq the inclusive end. */
export type Range = z.infer<typeof range>;
const gapNext = z.object({ read_through: mark.optional(), add: range.optional() }).strict();
/** What an answer says about the stored gap: how far down it read (read_through) and/or a new unread range (add). Applied only when the answer commits. */
export type GapNext = z.infer<typeof gapNext>;
const pendingWindow = z.object({ from: mark, through: mark, answered_at: z.number().int().nonnegative(), gap_next: gapNext.optional() }).strict();
/** An answer given but not yet known to be heard. */
export type PendingWindow = z.infer<typeof pendingWindow>;
const lastRecap = z.object({ from: mark, through: mark, confirmed: z.boolean() }).strict();
/** The newest committed window; confirmed is false when it committed by the timer alone. */
export type LastRecap = z.infer<typeof lastRecap>;
const scopeRecord = z.object({
  key: z.string().min(1).max(MAX_KEY_CHARS),
  committed: mark.nullable(),
  last_recap: lastRecap.nullable(),
  pending: pendingWindow.nullable(),
  gap: range.nullable(),
  updated_at: z.number().int().nonnegative(),
}).strict();
const snapshot = z.object({ version: z.literal(1), scopes: z.array(scopeRecord).max(MAX_SCOPES) }).strict();

/** One scope's bookmark, as `get` returns it. */
export interface CatchUpState { committed: Mark | null; pending: PendingWindow | null; last_recap: LastRecap | null; gap: Range | null }

/** The scope a caller's bookmark lives under: the owner's static client ids share one; any other client id is its own; no id (or "?") has none. */
export function scopeKey(ownerIds: readonly (string | undefined)[], clientId: string | undefined): string | undefined {
  if (!clientId || clientId === "?") return undefined;
  return ownerIds.includes(clientId) ? OWNER_SCOPE : `client:${clientId}`;
}

const higher = (a: Mark, b: Mark): Mark => (b.seq > a.seq ? b : a);
/** The bookmark after a commit: the higher seq, unless the event log was reset (a lower seq that was read strictly later), which restarts it from the new head. */
export const advance = (a: Mark, b: Mark): Mark => (b.seq > a.seq || (b.seq < a.seq && b.at > a.at) ? b : a);
const lower = (a: Mark, b: Mark): Mark => (b.seq < a.seq ? b : a);

/** Two begins over one pending: the larger window wins, and the gap news merges so that nothing either answer left unread is skipped. */
function mergePending(old: PendingWindow, next: PendingWindow): PendingWindow {
  const win = next.through.seq > old.through.seq ? next : old;
  const [a, b] = [old.gap_next, next.gap_next];
  const read = a?.read_through && b?.read_through ? higher(a.read_through, b.read_through) : undefined;
  const add = a?.add && b?.add ? { from: lower(a.add.from, b.add.from), to: higher(a.add.to, b.add.to) } : (a?.add ?? b?.add);
  const merged: GapNext = { ...(read ? { read_through: read } : {}), ...(add ? { add } : {}) };
  const { gap_next: _dropped, ...window } = win;
  return Object.keys(merged).length ? { ...window, gap_next: merged } : window;
}

/** The stored gap after a commit: shrink or clear, then merge, then cut at seven days. */
function applyGap(gap: Range | null, next: GapNext, now: number): Range | null {
  let g = gap;
  if (next.read_through && g) g = next.read_through.seq <= g.from.seq ? null : { from: g.from, to: next.read_through };
  if (next.add) g = g ? { from: lower(g.from, next.add.from), to: higher(g.to, next.add.to) } : next.add;
  if (!g) return null;
  const limit = now - MAX_GAP_AGE_MS;
  if (g.to.at < limit) return null;
  return g.from.at < limit ? { from: { seq: g.from.seq, at: limit }, to: g.to } : g;
}

/** Commit the scope's pending window; no-op without one. */
function commitPending(r: z.infer<typeof scopeRecord>, confirmed: boolean, now: number): z.infer<typeof scopeRecord> {
  const p = r.pending;
  if (!p) return r;
  return { ...r, committed: r.committed ? advance(r.committed, p.through) : p.through, last_recap: { from: p.from, through: p.through, confirmed },
    gap: p.gap_next ? applyGap(r.gap, p.gap_next, now) : r.gap, pending: null, updated_at: now };
}

export interface CatchUpStoreOptions { /** A pending answer committed for this scope: confirmed by a later tool result, or by the timer (unconfirmed). Never throws into the store. */ onCommit?: (scope: string, confirmed: boolean) => void; file: string; ownerIds?: readonly (string | undefined)[]; now?: () => number; onError?: (message: string) => void }

export class CatchUpStore {
  private scopes = new Map<string, z.infer<typeof scopeRecord>>();
  private off = false;
  private health: SaveHealth;
  private now: () => number;
  private onError: (message: string) => void;
  /** Per scope, the `through` time of the newest CONFIRMED recap that a newer, timer-committed one has since replaced in `last_recap`. In memory only: a restart forgets it, which can cost one repeat. */
  private heard = new Map<string, number>();

  constructor(private o: CatchUpStoreOptions) {
    this.now = o.now ?? Date.now;
    this.onError = o.onError ?? ((m) => console.error(`gc-mcp: ${m}`));
    this.health = new SaveHealth("catch up", o.file, this.now, (line) => this.onError(line.replace(/^gc-mcp: /, "")));
    try {
      const raw = loadPrivateJson(o.file);
      if (raw !== undefined) for (const r of snapshot.parse(raw).scopes) this.scopes.set(r.key, r);
    } catch { this.disable("catch up is off: catch-up-state.json is unreadable or invalid and was left untouched"); }
  }

  /** False once the file proved corrupt on load; the bookmark stays off until restart. */
  get enabled(): boolean { return !this.off; }
  /** True while the last save failed: the bookmark is kept in memory and saved again on the next change. Separate from `off`, which a bad LOAD sets. After a restart in that state a bookmark committed only in memory reverts, so news repeats and is never skipped. */
  get degraded(): boolean { return this.health.degraded; }

  /** The scope key for a caller's client id or principal; undefined when the caller has no bookmark. */
  scopeOf(clientId: string | undefined): string | undefined { return scopeKey(this.o.ownerIds ?? [], clientId); }

  private disable(message: string) {
    if (this.off) return;
    this.off = true;
    this.scopes.clear();
    this.onError(message);
  }

  /** Replace one scope's record and persist; a failed save keeps the change in memory (the store degrades, it does not turn off). Returns whether the change stuck. */
  private save(next: z.infer<typeof scopeRecord>): boolean {
    this.scopes.delete(next.key);
    this.scopes.set(next.key, next);
    while (this.scopes.size > MAX_SCOPES) {
      const oldest = [...this.scopes.values()].reduce((a, b) => (b.updated_at < a.updated_at ? b : a));
      this.scopes.delete(oldest.key);
    }
    try { savePrivateJson(this.o.file, { version: 1, scopes: [...this.scopes.values()] }); this.health.ok(); }
    catch (e) { this.health.failed(e); }   // the bookmark stays in memory; the next change saves again
    return true;
  }

  /**
   * What a pending recap past its time limit becomes, computed and nothing else: the record as `fresh` would leave it (commit, unconfirmed) and which confirmed recap that would replace. No save,
   * no change to `heard` or to the order of scopes, no `onCommit`. `fresh` applies this same result, so the two can never differ.
   */
  private settle(r: z.infer<typeof scopeRecord> | undefined): { rec: z.infer<typeof scopeRecord> | undefined; expired: boolean; heardThrough?: number } {
    if (!r?.pending || this.now() < r.pending.answered_at + PENDING_TTL_MS) return { rec: r, expired: false };
    return { rec: commitPending(r, false, this.now()), expired: true, ...(r.last_recap?.confirmed ? { heardThrough: r.last_recap.through.at } : {}) };
  }

  /** Every access starts here: an expired pending commits unconfirmed before anything else happens. */
  private fresh(scope: string): z.infer<typeof scopeRecord> | undefined {
    const r = this.scopes.get(scope);
    const s = this.settle(r);
    if (!s.expired) return r;
    if (s.heardThrough !== undefined) this.noteHeard(r!.key, s.heardThrough);   // the newer recap commits unconfirmed and would replace it: keep what was heard
    const saved = this.save(s.rec!);
    this.committed(r!.key, false);
    return saved ? s.rec : undefined;
  }

  /** The scope's bookmark as `get` would give it, without the timer's write: an expired pending is shown committed (unconfirmed) and nothing is saved, remembered or announced. */
  peek(scope: string): CatchUpState {
    const r = this.off ? undefined : this.settle(this.scopes.get(scope)).rec;
    return { committed: r?.committed ?? null, pending: r?.pending ?? null, last_recap: r?.last_recap ?? null, gap: r?.gap ?? null };
  }

  /** The scope's bookmark, after the timer has run. Empty when the scope is unknown or the store is off. */
  get(scope: string): CatchUpState {
    const r = this.off ? undefined : this.fresh(scope);
    return { committed: r?.committed ?? null, pending: r?.pending ?? null, last_recap: r?.last_recap ?? null, gap: r?.gap ?? null };
  }

  /** An answer was given: hold its window as pending. Over an existing pending, the larger window is kept and the gap news merges; nothing commits. False when nothing was stored. */
  begin(scope: string, window: PendingWindow): boolean {
    if (this.off) return false;
    const parsed = pendingWindow.parse(window);
    const r = this.fresh(scope);
    if (this.off) return false;
    const base = r ?? { key: scope, committed: null, last_recap: null, pending: null, gap: null, updated_at: this.now() };
    return this.save({ ...base, pending: base.pending ? mergePending(base.pending, parsed) : parsed, updated_at: this.now() });
  }

  /** The newest recap was read out again, so it counts as heard. The only state write a repeat makes; false when there is no unconfirmed recap to mark. */
  confirmRecap(scope: string): boolean {
    if (this.off) return false;
    const r = this.fresh(scope);
    if (this.off || !r?.last_recap || r.last_recap.confirmed) return false;
    return this.save({ ...r, last_recap: { ...r.last_recap, confirmed: true }, updated_at: this.now() });
  }

  private noteHeard(scope: string, at: number): void {
    this.heard.delete(scope); this.heard.set(scope, Math.max(at, this.heard.get(scope) ?? 0));
    while (this.heard.size > MAX_SCOPES) this.heard.delete(this.heard.keys().next().value!);
  }

  /**
   * The `through` time of the newest recap the person heard, or undefined: the newest confirmed one (a newer recap that only the timer committed does not cancel an older confirmed one), plus
   * a pending one when THIS call confirms it (the same rule `touch` applies: any call but a catch_up without a page). Nothing is confirmed or reordered, but like `get` it starts with `fresh`, so it commits and saves a pending recap past its time limit. `peek` is the path that writes nothing.
   */
  heardThrough(scope: string, call: { tool: string; page: boolean }): number | undefined {
    if (this.off) return undefined;
    const r = this.fresh(scope);
    let t = this.heard.get(scope) ?? 0;
    if (r?.last_recap?.confirmed) t = Math.max(t, r.last_recap.through.at);
    if (r?.pending && !(call.tool === "catch_up" && !call.page)) t = Math.max(t, r.pending.through.at);
    return t > 0 ? t : undefined;
  }

  /** A tool result reached the person. It confirms a pending answer unless it is a catch_up call without a page token. Writes only when a pending exists. */
  touch(scope: string, call: { tool: string; page: boolean }): void {
    if (this.off) return;
    const r = this.fresh(scope);
    if (!r?.pending || (call.tool === "catch_up" && !call.page)) return;
    this.save(commitPending(r, true, this.now()));
    this.committed(scope, true);
  }

  private committed(scope: string, confirmed: boolean): void {
    try { this.o.onCommit?.(scope, confirmed); } catch (e) { this.onError(`catch up: a commit hook failed: ${(e as Error).message}`); }
  }
}
