// The turn tracker for external agents (GC_MCP_EXTERNAL_UNIFIED). In memory only: one record per send handle, rebuilt from nothing after a restart.
// Two tiers decide that an external agent's turn is over: (a) the provider's own state file (<dir>/<pid>.json, for Claude Code <CLAUDE_CONFIG_DIR>/sessions),
// and (b) a fallback, a terminal that stopped changing. The first is a signal from the agent; the second only a guess and is always labelled so.
// Every file read is untrusted; nothing here reads a process environment (it holds secrets, and /proc/<pid>/environ is not portable).
import fs from "node:fs";
import { constants as FS } from "node:fs";

export const EXTERNAL_IDLE_CONFIRM_MS = 1500;
export const EXTERNAL_SETTLE_MS = 6000;
export const EXTERNAL_NO_REACTION_MS = 20_000;
export const PROVIDER_STATE_MAX_BYTES = 65_536;
const MAX_DEPTH = 4;
const MAX_PIDS = 64;
const MAX_RECORDS = 200;

/** The pane a handle is bound to: its tmux session id, and the pane id and pid at the time of the send. */
export interface TurnTarget { socket: string; sessionId: string; name: string; paneId: string; panePid: number }
/** What one look at the bound pane shows: gone (missing, or another process now), or its pid and a hash of the visible screen. */
export type PaneProbe = { gone: true } | { gone: false; pid: number; hash: string };
/** Every outside world the tracker touches, so a test can fake each one. */
export interface TurnIO {
  now: () => number;
  probe: (t: TurnTarget) => Promise<PaneProbe>;
  /** pid -> ppid for every process (ps -A -o pid=,ppid=). */
  procs: () => Promise<Map<number, number>>;
  /** ps -o lstart= for one pid. */
  lstart: (pid: number) => Promise<string | undefined>;
  /** Field 22 of /proc/<pid>/stat (Linux), for the numeric procStart Claude Code writes there. */
  starttime: (pid: number) => Promise<string | undefined>;
  /** The text of a state file, or undefined unless it is a regular file within the size cap. */
  readState: (path: string) => Promise<string | undefined>;
}
export interface TurnSettings { stateDirs: string[]; settleMs: number; idleConfirmMs: number; noReactionMs: number; pollMs: number; maxRecords?: number }
export interface TurnRegistration { target: TurnTarget; sentAt: number; enterAt: number; mark: string }
export type Observation =
  | { kind: "unknown" | "gone" | "none" | "no_reaction"; hash?: string }
  | { kind: "provider_idle"; hash: string }
  | { kind: "terminal_quiet"; hash: string; quietMs: number };

/** A state file read as text: a regular file (never a symlink, never a directory), at most PROVIDER_STATE_MAX_BYTES. Anything else, or any failure, is undefined. */
export async function defaultStateReader(p: string): Promise<string | undefined> {
  let fd: number | undefined;
  try {
    fd = fs.openSync(p, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > PROVIDER_STATE_MAX_BYTES) return undefined;
    const buf = Buffer.alloc(Math.min(st.size, PROVIDER_STATE_MAX_BYTES));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch { return undefined; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* nothing to do */ } }
}

interface Rec extends TurnRegistration {
  lastHash: string; lastChangeAt: number;
  busySeen: boolean; idleFirstAt?: number;
  /** The last real look, kept for the poll cache, and the look in flight. */
  last?: { at: number; afterHash?: string; obs: Observation }; flight?: Promise<Observation>;
}
interface Signal { status: "busy" | "idle"; updatedAt?: number }

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

export class TurnTracker {
  private recs = new Map<string, Rec>();
  constructor(private io: TurnIO, private s: TurnSettings) {}

  has(handle: string): boolean { return this.recs.has(handle); }
  forget(handle: string): void { this.recs.delete(handle); }

  register(handle: string, r: TurnRegistration): void {
    this.recs.delete(handle);
    this.recs.set(handle, { ...r, lastHash: r.mark, lastChangeAt: r.enterAt, busySeen: false });
    while (this.recs.size > (this.s.maxRecords ?? MAX_RECORDS)) this.recs.delete(this.recs.keys().next().value!);
  }
  target(handle: string): TurnTarget | undefined { return this.recs.get(handle)?.target; }
  /** The Enter time of a handle: the turn starts here. */
  enterAt(handle: string): number | undefined { return this.recs.get(handle)?.enterAt; }

  /** One observation. Single flight per handle; a second call within pollMs of a finished look answers from it (for the same afterHash). */
  observe(handle: string, o: { afterHash?: string } = {}): Promise<Observation> {
    const r = this.recs.get(handle);
    if (!r) return Promise.resolve({ kind: "unknown" });
    if (r.flight) return r.flight;
    if (r.last && r.last.afterHash === o.afterHash && this.io.now() - r.last.at < this.s.pollMs) return Promise.resolve(r.last.obs);
    const flight = this.look(r, o.afterHash).then((obs) => { r.last = { at: this.io.now(), afterHash: o.afterHash, obs }; return obs; }).finally(() => { r.flight = undefined; });
    r.flight = flight;
    return flight;
  }

  private async look(r: Rec, afterHash?: string): Promise<Observation> {
    const p = await this.io.probe(r.target);
    if (p.gone || p.pid !== r.target.panePid) return { kind: "gone" };
    const now = this.io.now();
    if (p.hash !== r.lastHash) { r.lastHash = p.hash; r.lastChangeAt = now; }
    const sig = this.s.stateDirs.length ? await this.signal(r, now) : undefined;
    if (sig?.status === "busy") { r.busySeen = true; r.idleFirstAt = undefined; }
    else if (sig?.status === "idle") {
      const fresh = (sig.updatedAt !== undefined && sig.updatedAt >= r.enterAt) || r.busySeen;   // a stale file can never end a turn
      if (fresh && (afterHash === undefined || p.hash !== afterHash)) {
        r.idleFirstAt ??= now;
        if (now - r.idleFirstAt >= this.s.idleConfirmMs) return { kind: "provider_idle", hash: p.hash };
        return { kind: "none", hash: p.hash };   // the agent says idle and the second look is a moment away: wait for the stronger answer, not the guess
      }
    }
    if (sig?.status !== "idle") r.idleFirstAt = undefined;
    if (afterHash !== undefined && p.hash === afterHash) return { kind: "none", hash: p.hash };   // nothing new since the reply that was delivered
    if (sig?.status === "busy") return { kind: "none", hash: p.hash };                             // busy vetoes the fallback
    if (!r.busySeen && p.hash === r.mark) return now - r.enterAt >= this.s.noReactionMs ? { kind: "no_reaction", hash: p.hash } : { kind: "none", hash: p.hash };
    if (p.hash !== r.mark && now - r.lastChangeAt >= this.s.settleMs) return { kind: "terminal_quiet", hash: p.hash, quietMs: now - r.lastChangeAt };
    return { kind: "none", hash: p.hash };
  }

  /** The provider's signal for the pane: from the shallowest process that has a state file; two at that depth, or any failed check, is no signal. */
  private async signal(r: Rec, _now: number): Promise<Signal | undefined> {
    let table: Map<number, number>;
    try { table = await this.io.procs(); } catch { return undefined; }
    const levels: number[][] = [[r.target.panePid]];
    const seen = new Set<number>([r.target.panePid]);
    let count = 1;
    for (let depth = 1; depth <= MAX_DEPTH && count < MAX_PIDS; depth++) {
      const next: number[] = [];
      for (const [pid, ppid] of table) {
        if (!levels[depth - 1].includes(ppid) || seen.has(pid) || count >= MAX_PIDS) continue;
        seen.add(pid); next.push(pid); count++;
      }
      if (!next.length) break;
      levels.push(next.sort((a, b) => a - b));
    }
    for (const pids of levels) {
      const found: { pid: number; text: string }[] = [];
      for (const pid of pids) {
        for (const dir of this.s.stateDirs) {
          const text = await this.io.readState(`${dir.replace(/\/+$/, "")}/${pid}.json`);
          if (text !== undefined) { found.push({ pid, text }); break; }   // the first directory with that pid's file wins
        }
      }
      if (found.length > 1) return undefined;
      if (found.length === 1) return this.parse(found[0].pid, found[0].text, r);
    }
    return undefined;
  }

  private async parse(pid: number, text: string, r: Rec): Promise<Signal | undefined> {
    let j: unknown;
    try { j = JSON.parse(text); } catch { return undefined; }
    if (!j || typeof j !== "object" || Array.isArray(j)) return undefined;
    const o = j as Record<string, unknown>;
    if (o.pid !== pid) return undefined;                                                           // the file's pid is its name
    if (typeof o.startedAt !== "number" || !Number.isFinite(o.startedAt) || o.startedAt > r.enterAt) return undefined;   // the agent began before Enter
    if (o.procStart !== undefined && !(await this.procStartMatches(pid, o.procStart))) return undefined;
    if (o.status !== "busy" && o.status !== "idle") return undefined;
    const u = o.statusUpdatedAt;
    return { status: o.status, ...(typeof u === "number" && Number.isInteger(u) && u >= 0 ? { updatedAt: u } : {}) };   // integer epoch ms only
  }

  /** procStart is the process's start as the provider recorded it: Linux's clock-tick count (field 22 of /proc/<pid>/stat), or ps's lstart text. */
  private async procStartMatches(pid: number, v: unknown): Promise<boolean> {
    const want = collapse(String(v));
    if (!want) return false;
    if (/^\d+$/.test(want)) { const t = await this.io.starttime(pid).catch(() => undefined); if (t !== undefined && t === want) return true; }
    const ls = await this.io.lstart(pid).catch(() => undefined);
    return ls !== undefined && collapse(ls) === want;
  }
}
