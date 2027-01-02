// Recap marks (GC_MCP_RECAP_LEVEL 2, recap S2): when the person was last here, and which agents they last heard. One record per owner scope (the owner's static clients share
// one, as the catch-up bookmark and the notice store do); any other client id is its own. It is its own file, recap-marks.json: catch-up-state.json and the other strict-parsed
// files would make a rolled-back binary refuse a new field, while an older binary simply ignores this file. It holds session ids and times only, never a name, text or argument.
// A corrupt, wrongly permissioned or oversized file turns the marks off (the file is left untouched); an unwritable one only degrades them to memory. Neither ever changes a
// tool result. One server process owns the file.
import { z } from "zod";
import { ensurePrivateDir, loadPrivateJson, savePrivateJson, SaveHealth } from "./private-json.js";
import { scopeKey } from "./catch-up-state.js";
import path from "node:path";

/** A gap between two calls of this length is an absence. */
export const AWAY_GAP_MS = 30 * 60_000;
/** The absences kept per scope; an older one is merged into `earlier`, never dropped silently. */
export const MAX_ABSENCES = 4;
export const MAX_SCOPES = 32;
export const MAX_HEARD = 100;
/** Nothing older than this is kept or reported: the recap window itself stops at seven days. */
export const MAX_AGE_MS = 7 * 86_400_000;
/** A state that only moved a little is written at most this often; a new absence is always written. */
export const SAVE_EVERY_MS = 60_000;
const MAX_KEY_CHARS = 100;
const MAX_SESSION_CHARS = 128;
/** The in-memory save clocks are bounded like the file is: at most one per kept scope and per kept mark, with room to spare (they only coalesce writes, and losing one costs one write). */
const MAX_CLOCKS = MAX_SCOPES * MAX_HEARD;

const time = z.number().int().nonnegative();
const absence = z.object({ from: time, to: time }).strict();
/** A stretch the person was away: from the last call before it to the first call after it. */
export type Absence = z.infer<typeof absence>;
const earlier = z.object({ from: time, to: time, merged: z.number().int().positive() }).strict();
/** Absences that no longer fit in the kept four, merged into one range (`merged` says how many). */
export type Earlier = z.infer<typeof earlier>;
const record = z.object({
  key: z.string().min(1).max(MAX_KEY_CHARS),
  last_call_at: time,
  /** When this scope was first seen: what happened before it, the marks know nothing about. */
  tracking_from: time.optional(),
  absences: z.array(absence).max(MAX_ABSENCES),
  earlier: earlier.optional(),
  heard: z.record(z.string().min(1).max(MAX_SESSION_CHARS), time).refine((h) => Object.keys(h).length <= MAX_HEARD),
  updated_at: time,
}).strict();
type Record_ = z.infer<typeof record>;
const snapshot = z.object({ version: z.literal(1), scopes: z.array(record).max(MAX_SCOPES) }).strict();

/** What a catch_up window needs to know about one scope. */
export interface MarksView { lastCallAt: number; trackingFrom?: number; absences: readonly Absence[]; earlier?: Earlier }

export interface RecapMarksOptions { file: string; ownerIds?: readonly (string | undefined)[]; now?: () => number; onError?: (message: string) => void }

export class RecapMarks {
  private scopes = new Map<string, Record_>();
  private off = false;
  private health: SaveHealth;
  private now: () => number;
  private onError: (message: string) => void;
  /** When each scope's record, and each (scope, session) mark, was last written: memory only, for coalescing. */
  private savedAt = new Map<string, number>();
  private heardSavedAt = new Map<string, number>();

  constructor(private o: RecapMarksOptions) {
    this.now = o.now ?? Date.now;
    this.onError = o.onError ?? ((m) => console.error(`gc-mcp: ${m}`));
    this.health = new SaveHealth("recap marks", o.file, this.now, (line) => this.onError(line.replace(/^gc-mcp: /, "")), "are");
    try {
      const raw = loadPrivateJson(o.file);
      if (raw !== undefined) for (const r of snapshot.parse(raw).scopes) this.scopes.set(r.key, r);
    } catch { this.off = true; this.scopes.clear(); this.onError("recap marks are off: recap-marks.json is unreadable or invalid and was left untouched"); }
  }

  /** False once the file proved corrupt on load: the window falls back to the bookmark rule until restart. */
  get enabled(): boolean { return !this.off; }
  /** True while the last save failed: the marks stay in memory and are saved again on the next change. */
  get degraded(): boolean { return this.health.degraded; }
  /** The scope key for a caller's client id or principal; undefined when the caller has none. */
  scopeOf(clientId: string | undefined): string | undefined { return scopeKey(this.o.ownerIds ?? [], clientId); }

  private fresh(scope: string, at: number): Record_ {
    return this.scopes.get(scope) ?? { key: scope, last_call_at: at, tracking_from: at, absences: [], heard: {}, updated_at: at };
  }

  /** Cuts what is older than seven days; the window cannot reach it anyway. */
  private prune(r: Record_, at: number): Record_ {
    const limit = at - MAX_AGE_MS;
    const heard = Object.fromEntries(Object.entries(r.heard).filter(([, t]) => t >= limit));
    const keptEarlier = r.earlier && r.earlier.to >= limit ? r.earlier : undefined;
    const { earlier: _e, ...rest } = r;
    return { ...rest, absences: r.absences.filter((a) => a.to >= limit), ...(keptEarlier ? { earlier: keptEarlier } : {}), heard };
  }

  private store(r: Record_, at: number): void {
    this.scopes.delete(r.key);
    this.scopes.set(r.key, { ...r, updated_at: at });
    while (this.scopes.size > MAX_SCOPES) {
      const oldest = [...this.scopes.values()].reduce((a, b) => (b.updated_at < a.updated_at ? b : a));
      this.scopes.delete(oldest.key);
    }
  }

  /** Sets a clock and forgets the oldest ones past the bound: a client id or session id seen once must not stay in memory for the life of the process. */
  private clock(m: Map<string, number>, key: string, at: number): void {
    m.delete(key); m.set(key, at);
    while (m.size > MAX_CLOCKS) m.delete(m.keys().next().value!);
  }

  private save(at: number, scope: string): void {
    this.clock(this.savedAt, scope, at);
    this.write();
  }

  /** The disk write alone (a test that is not about saving replaces it, so thousands of marks do not mean thousands of real saves). */
  private write(): void {
    try { ensurePrivateDir(path.dirname(this.o.file)); savePrivateJson(this.o.file, { version: 1, scopes: [...this.scopes.values()] }); this.health.ok(); }
    catch (e) { this.health.failed(e); }   // memory stays current; the next change writes again
  }

  /**
   * The record after a call of this scope at `at`, computed and nothing else (no store, no save, no clock): `present` applies it, `peekView` only reads it, so the two can not differ.
   * `saveNow` is true when the write may not wait (a new absence, a new scope, a clock that stepped back), `stepBack` when the save clock must be forgotten first.
   */
  private step(scope: string, at: number, end: boolean): { rec: Record_; saveNow: boolean; stepBack: boolean } {
    const base = this.fresh(scope, at);
    let r: Record_ = this.prune(base, at);
    let pushed = false, stepBack = false;
    if (end) r = { ...r, last_call_at: Math.max(r.last_call_at, at) };
    else if (at < r.last_call_at) {
      // The clock stepped back: resync with no absence, drop what now ends in the future (it would sit there for days) and let the next save through at once.
      // An absence that started before `at` is kept and cut there (a 3 s correction must not erase a night); one that starts at or after `at` never happened by this clock.
      const { earlier: e, ...rest } = r;
      const cut = <T extends { from: number; to: number }>(x: T): T | undefined => (x.from < at ? { ...x, to: Math.min(x.to, at) } : undefined);
      const kept = e ? cut(e) : undefined;
      r = { ...rest, last_call_at: at, absences: r.absences.map(cut).filter((a): a is Absence => !!a), ...(kept ? { earlier: kept } : {}) };
      stepBack = true; pushed = true;
    }
    else {
      if (this.scopes.has(scope) && at - r.last_call_at >= AWAY_GAP_MS) {
        let absences = [{ from: r.last_call_at, to: at }, ...r.absences];
        let merged = r.earlier;
        while (absences.length > MAX_ABSENCES) {
          const old = absences.pop()!;
          merged = merged ? { from: Math.min(merged.from, old.from), to: Math.max(merged.to, old.to), merged: merged.merged + 1 } : { from: old.from, to: old.to, merged: 1 };
        }
        r = { ...r, absences, ...(merged ? { earlier: merged } : {}) };
        pushed = true;
      }
      r = { ...r, last_call_at: at };
    }
    return { rec: r, saveNow: pushed || !this.scopes.has(scope), stepBack };
  }

  /**
   * A call of this scope starts (`end` false) or ends (`end` true) at `at`. A start after a gap of AWAY_GAP_MS or more closes an absence {last call, this call}; a clock that stepped
   * back resyncs without one. An end only moves the last call forward, so a long wait is presence and not an absence. Never throws.
   */
  present(scope: string, at: number, end = false): void {
    if (this.off) return;
    try {
      const { rec, saveNow, stepBack } = this.step(scope, at, end);
      if (stepBack) this.savedAt.delete(scope);
      this.store(rec, at);
      if (saveNow || at - (this.savedAt.get(scope) ?? 0) >= SAVE_EVERY_MS) this.save(at, scope);
    } catch (e) { this.health.failed(e); }
  }

  /** The view a call of this scope at `at` WOULD leave (its last call, absences and earlier range), with nothing stored, saved or created: asking does not make an unknown scope known. For a scope never seen it is what its first call would leave (no absence, tracked from `at`), and it stays unknown. Undefined when the marks are off. */
  peekView(scope: string, at: number): MarksView | undefined {
    if (this.off) return undefined;
    try {
      const p = this.prune(this.step(scope, at, false).rec, at);
      return { lastCallAt: p.last_call_at, ...(p.tracking_from !== undefined ? { trackingFrom: p.tracking_from } : {}), absences: p.absences, ...(p.earlier ? { earlier: p.earlier } : {}) };
    } catch { return undefined; }
  }

  /** Every agent the person has a mark for, newest first, as session id and the date of the newest WORDS they were shown in full (not the time they were shown them). A copy: nothing is stored. */
  heardList(scope: string): { session: string; upTo: number }[] {
    if (this.off) return [];
    const r = this.scopes.get(scope);
    if (!r) return [];
    const limit = this.now() - MAX_AGE_MS;
    return Object.entries(r.heard).filter(([, t]) => t >= limit).map(([session, upTo]) => ({ session, upTo })).sort((x, y) => y.upTo - x.upTo);
  }

  /** The scope's last call and absences, newest first; undefined when the scope is unknown or the marks are off. */
  view(scope: string): MarksView | undefined {
    if (this.off) return undefined;
    const r = this.scopes.get(scope);
    if (!r) return undefined;
    const p = this.prune(r, this.now());
    return { lastCallAt: p.last_call_at, ...(p.tracking_from !== undefined ? { trackingFrom: p.tracking_from } : {}), absences: p.absences, ...(p.earlier ? { earlier: p.earlier } : {}) };
  }

  /** When the person last heard this agent (the time of the newest words they were shown in full), or undefined. */
  heardAt(scope: string, session: string): number | undefined {
    if (this.off) return undefined;
    return this.scopes.get(scope)?.heard[session];
  }

  /** The person was shown an agent's words in full, dated `at`. The mark only moves forward. Never throws. */
  heard(scope: string, session: string, at: number): void {
    if (this.off || !Number.isFinite(at) || at < 0 || !session || session.length > MAX_SESSION_CHARS) return;
    try {
      const now = this.now();
      const r = this.prune(this.fresh(scope, now), now);
      const old = r.heard[session];
      if (old !== undefined && old >= at) return;
      const heard = { ...r.heard, [session]: Math.floor(at) };
      const names = Object.keys(heard);
      if (names.length > MAX_HEARD) { const oldest = names.reduce((a, b) => (heard[b] < heard[a] ? b : a)); delete heard[oldest]; }
      this.store({ ...r, heard }, now);
      const key = `${scope}\u0000${session}`;
      if (old === undefined || now - (this.heardSavedAt.get(key) ?? 0) >= SAVE_EVERY_MS) { this.clock(this.heardSavedAt, key, now); this.save(now, scope); }
    } catch (e) { this.health.failed(e); }
  }
}
