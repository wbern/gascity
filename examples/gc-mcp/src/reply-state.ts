// Bounded reply continuity metadata. No request/reply bodies or credentials belong here.
import crypto from "node:crypto";
import { z } from "zod";
import { loadPrivateJson, savePrivateJson, ReplyStateError, SaveHealth } from "./private-json.js";
export { ReplyStateError } from "./private-json.js";

const record = z.object({
  handle: z.string().regex(/^h[0-9a-f-]{36}$/),
  client: z.string().min(1).max(256),
  session: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  since: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  firstReplyId: z.string().regex(/^[a-f0-9]{12}$/).optional(),
  cancelledAt: z.number().int().nonnegative().optional(),
  // The reply_words the send asked for (gcw-ijh0a): it sizes the voice budget of the handle's final reply.
  replyWords: z.number().int().min(5).max(500).optional(),
  // When a wait on this handle first saw the session running after the send: a later call that finds it gone knows it stopped (gcw-1m4jg).
  sawRunningAt: z.number().int().nonnegative().optional(),
}).strict();
const snapshot = z.object({ version: z.literal(1), handles: z.array(record).max(500) }).strict();
type Entry = z.infer<typeof record>;
/** An open send handle as the cross-handle read sees it: no candidate pin, no cancellation state. */
export interface OpenHandle { handle: string; client: string; session: string; since: number }
/**
 * What a handle remembers about its send's async request, in memory only: the marker file's format is unchanged so an older binary still starts on it,
 * and after a restart a pending handle behaves as it did before. unresolved: Gas City has not said whether it delivered; confirmed: it has.
 */
export interface SendRequest { requestId: string; cursor: string; rkey: string; baseRkey: string; session: string; state: "unresolved" | "confirmed" }
const MAX_REQUESTS = 200;
/** saveRetryMs: how often a read retries a failed save (30 s). log: where the one enter and one recovery line go (stderr). */
export interface SendMarkerOptions { file?: string; now?: () => number; ttlMs?: number; maxHandles?: number; saveRetryMs?: number; log?: (line: string) => void }
export const SAVE_RETRY_MS = 30_000;

/** One server process owns this file. Expiry does not renew on reads or candidate pins. */
export class SendMarkers {
  private handles = new Map<string, Entry>();
  private m = new Map<string, { ms: number; expiresAt: number }>();
  private health: SaveHealth;
  private lastTry = -Infinity;
  private saveRetryMs: number;
  private requests = new Map<string, SendRequest & { client: string }>();
  private cancelListeners = new Map<string, Set<() => void>>();
  private now: () => number;
  private ttlMs: number;
  private maxHandles: number;
  constructor(private o: SendMarkerOptions = {}) {
    this.now = o.now ?? Date.now;
    this.ttlMs = o.ttlMs ?? 86_400_000;
    this.maxHandles = o.maxHandles ?? 500;
    this.saveRetryMs = o.saveRetryMs ?? SAVE_RETRY_MS;
    this.health = new SaveHealth("reply state", o.file, this.now, o.log);
    if (!Number.isInteger(this.ttlMs) || this.ttlMs < 1 || this.ttlMs > 7 * 86_400_000 || !Number.isInteger(this.maxHandles) || this.maxHandles < 1 || this.maxHandles > 500) throw new ReplyStateError("Invalid reply state bounds");
    if (!o.file) return;
    const raw = loadPrivateJson(o.file);
    if (raw === undefined) return;
    try {
      const saved = snapshot.parse(raw);
      for (const entry of saved.handles) {
        if (this.handles.has(entry.handle)) throw new Error("duplicate handle");
        this.handles.set(entry.handle, entry);
      }
    } catch { throw new ReplyStateError("Invalid reply state; refusing to discard continuity metadata"); }
    this.prune();
    for (const e of this.handles.values()) this.raiseMarker(e.client, e.session, e.since, e.expiresAt);
  }
  /** False while a save has failed and not yet succeeded: handles then live in this process only. */
  get persistent(): boolean { return !!this.o.file && !this.health.degraded; }
  /** The last save failure while degraded (errno, plain reason, when); undefined when saved. */
  get lastError() { return this.health.lastError; }
  /** What a send result says about tracking: saved, or memory only and why. */
  get tracking(): { saved: true } | { saved: false; reason: string; code: string } {
    const e = this.health.lastError;
    return e ? { saved: false, reason: e.reason, code: e.code } : { saved: true };
  }
  /** Tries to write the current handles. A failure is recorded, never thrown: memory is the truth and disk catches up at the next save. */
  private flush() {
    if (!this.o.file) return;
    this.lastTry = this.now();
    try { savePrivateJson(this.o.file, { version: 1, handles: [...this.handles.values()] }); this.health.ok(); }
    catch (e) { this.health.failed(e); }
  }
  /** Applies `next` in memory, then saves. `force` (a mutation) always tries to save; a read's prune tries only when clean or when the retry interval has passed. */
  private save(next: Map<string, Entry>, force = true) {
    const previous = this.handles;
    this.handles = next;
    if (force || !this.health.degraded || this.now() - this.lastTry >= this.saveRetryMs) this.flush();
    for (const [h, old] of previous) if (!next.has(h) || (old.cancelledAt === undefined && next.get(h)?.cancelledAt !== undefined)) this.notifyCancellation(h);
  }
  private notifyCancellation(handle: string) {
    const listeners = this.cancelListeners.get(handle);
    this.cancelListeners.delete(handle);
    for (const listener of listeners ?? []) { try { listener(); } catch { /* other waits must also be notified */ } }
  }
  watchCancellation(client: string, handle: string, listener: () => void): () => void {
    const entry = this.resolve(client, handle);
    if (!entry || entry.cancelledAt !== undefined) { listener(); return () => {}; }
    const listeners = this.cancelListeners.get(handle) ?? new Set<() => void>();
    if (listeners.size >= 16) throw new ReplyStateError("Too many concurrent waits for this handle");
    listeners.add(listener); this.cancelListeners.set(handle, listeners);
    return () => { listeners.delete(listener); if (!listeners.size && this.cancelListeners.get(handle) === listeners) this.cancelListeners.delete(handle); };
  }
  cancelWait(client: string, handle: string): boolean {
    this.prune();
    const entry = this.handles.get(handle);
    if (!entry || entry.client !== client) return false;
    if (entry.cancelledAt !== undefined) return true;
    const next = new Map(this.handles); next.set(handle, record.parse({ ...entry, cancelledAt: this.now() }));
    this.save(next); return true;
  }
  private prune() {
    const now = this.now(), next = new Map(this.handles);
    for (const [h, e] of next) if (e.expiresAt <= now) next.delete(h);
    while (next.size > this.maxHandles) next.delete(next.keys().next().value!);
    for (const [k, e] of this.m) if (e.expiresAt <= now) this.m.delete(k);
    if (next.size !== this.handles.size) this.save(next, false);
    else if (this.health.degraded && this.now() - this.lastTry >= this.saveRetryMs) this.flush();   // a read heals a degraded store at most once per interval
  }
  /** A handle id to register later with create(..., handle). Changes nothing: no tracking is added or evicted until create. */
  reserveHandle(): string { return `h${crypto.randomUUID()}`; }
  /** The session's last-send marker moves to `since` only when there is none or it is older: the loader's rule, shared by restore(). */
  private raiseMarker(client: string, session: string, since: number, expiresAt: number) {
    const key = `${client}|${session}`;
    if ((this.m.get(key)?.ms ?? -1) < since) this.m.set(key, { ms: since, expiresAt });
  }
  /** Registers the handle (and evicts at capacity): the part create() and restore() share. */
  private register(client: string, session: string, since: number, handle: string, replyWords?: number): string {
    this.prune();
    const expiresAt = this.now() + this.ttlMs;
    const entry = record.parse({ handle, client, session, since, expiresAt, ...(replyWords === undefined ? {} : { replyWords }) });
    const next = new Map(this.handles); next.set(handle, entry);
    while (next.size > this.maxHandles) next.delete(next.keys().next().value!);
    this.save(next);
    return handle;
  }
  /** A fresh send: the session's last-send marker becomes this send, always (a clock that stepped back must not pin it to an older send). */
  create(client: string, session: string, since: number, replyWords?: number, reserved?: string): string {
    const handle = this.register(client, session, since, reserved ?? `h${crypto.randomUUID()}`, replyWords);
    this.set(client, session, since);
    return handle;
  }
  /**
   * Registers a send that already happened, with its ORIGINAL since (a spawn's handle that a restart lost, or one first created on a late re-check). The session's
   * marker moves only when there is none or it is older, so a newer send to the same session is never hidden by an older one.
   */
  restore(client: string, session: string, since: number, handle?: string): string {
    const h = this.register(client, session, since, handle ?? `h${crypto.randomUUID()}`);
    this.raiseMarker(client, session, since, this.now() + this.ttlMs);
    return h;
  }
  resolve(client: string, handle: string) {
    this.prune();
    const entry = this.handles.get(handle);
    return entry?.client === client ? { session: entry.session, since: entry.since, firstReplyId: entry.firstReplyId, cancelledAt: entry.cancelledAt, replyWords: entry.replyWords, sawRunning: entry.sawRunningAt !== undefined } : undefined;
  }
  /** The open (unexpired, not cancelled) handles of these clients, newest send first, at most `limit`. A read: nothing is pinned or renewed. */
  openFor(clients: readonly string[], limit: number): OpenHandle[] {
    this.prune();
    const now = this.now(), who = new Set(clients);
    return [...this.handles.values()]
      .filter((e) => who.has(e.client) && e.cancelledAt === undefined && e.expiresAt > now)
      .sort((a, b) => b.since - a.since)
      .slice(0, Math.max(0, limit))
      .map((e) => ({ handle: e.handle, client: e.client, session: e.session, since: e.since }));
  }
  /** Records that a wait on this handle saw the session running after the send; the first sighting stays. False when the handle is not this client's. */
  noteRunning(client: string, handle: string): boolean {
    this.prune();
    const entry = this.handles.get(handle);
    if (!entry || entry.client !== client) return false;
    if (entry.sawRunningAt !== undefined) return true;
    const next = new Map(this.handles); next.set(handle, record.parse({ ...entry, sawRunningAt: this.now() }));
    this.save(next); return true;
  }
  /** Remembers the request a handle's send was accepted as; the oldest are forgotten past 200. */
  noteRequest(client: string, handle: string, req: SendRequest) {
    this.requests.delete(handle);
    this.requests.set(handle, { ...req, client });
    while (this.requests.size > MAX_REQUESTS) this.requests.delete(this.requests.keys().next().value!);
  }
  requestOf(client: string, handle: string): SendRequest | undefined {
    const r = this.requests.get(handle);
    if (!r || r.client !== client) return undefined;
    const { client: _client, ...req } = r;
    return req;
  }
  /** Gas City reported the send delivered: the handle stays, its request is settled. */
  confirmRequest(client: string, handle: string) {
    const r = this.requests.get(handle);
    if (r && r.client === client) this.requests.set(handle, { ...r, state: "confirmed" });
  }
  /** The send is proven not delivered: forget the handle and its request, and end every wait on it. False when the handle is not this client's. */
  remove(client: string, handle: string): boolean {
    this.prune();
    const entry = this.handles.get(handle);
    if (!entry || entry.client !== client) return false;
    this.requests.delete(handle);
    const key = `${client}|${entry.session}`;
    if (this.m.get(key)?.ms === entry.since) this.m.delete(key);
    const next = new Map(this.handles); next.delete(handle);
    this.save(next);
    return true;
  }
  pinFirstReply(client: string, handle: string, id: string): string | undefined {
    this.prune();
    const entry = this.handles.get(handle);
    if (!entry || entry.client !== client) return undefined;
    if (entry.firstReplyId) return entry.firstReplyId;
    const pinned = record.parse({ ...entry, firstReplyId: id });
    const next = new Map(this.handles); next.set(handle, pinned);
    this.save(next);
    return id;
  }
  set(client: string, session: string, ms: number) {
    this.m.set(`${client}|${session}`, { ms, expiresAt: this.now() + this.ttlMs });
    if (this.m.size > 500) this.m.delete(this.m.keys().next().value!);
  }
  get(client: string, session: string): number | undefined {
    this.prune();
    return this.m.get(`${client}|${session}`)?.ms;
  }
}
