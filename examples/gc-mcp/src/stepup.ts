// Spoken-TOTP step-up (GC_MCP_STEPUP_TOTP=1). Without an unlock a gc:write token can only read. The owner says a 6-digit
// RFC 6238 code; that unlocks the privileged tools for ONE (OAuth client id, token family) pair until it has been idle for
// GC_MCP_STEPUP_IDLE_SECONDS (only a completed privileged call resets that) or GC_MCP_STEPUP_MAX_SECONDS have passed since
// the unlock (nothing extends that). Elevations live in this process only: a restart locks everything. A code's time step
// is accepted once per process. Five failed codes in 15 minutes block unlocking for everyone for 15 minutes: every caller
// shares one source address behind the NAT, and the keyspace is only 10^6.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { clientTag, type AuditEvent } from "./audit.js";
import { ensurePrivateDir } from "./private-json.js";
import type { ConfirmCtx, Confirmation } from "./writes.js";

export const STEP_S = 30;
export const DIGITS = 6;
export const WINDOW_STEPS = 1;
export const DEFAULT_IDLE_S = 1800;
export const DEFAULT_MAX_S = 14_400;
export const MIN_DURATION_S = 60;
export const MAX_DURATION_S = 86_400;
export const LOCKOUT_FAILURES = 5;
export const LOCKOUT_WINDOW_MS = 15 * 60_000;
export const LOCKOUT_MS = 15 * 60_000;
export const MIN_SECRET_BYTES = 16;
export const NEW_SECRET_BYTES = 20;
export const LOCK_FILE = "STEPUP_LOCK";
const LOCKED_INSTRUCTION = "writes are locked. Say unlock and your 6-digit code, then I'll confirm with unlock_status.";
export const LOCKED_TEXT = `Not run: ${LOCKED_INSTRUCTION}`;
export const LOCKED_SEND_TEXT = `Not sent: ${LOCKED_INSTRUCTION}`;

// ---- RFC 4648 base32 -------------------------------------------------------
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
/** Decodes base32, ignoring case, whitespace and '=' padding. Throws on any other character (the message never repeats the input). */
export function base32Decode(text: string): Buffer {
  const s = text.replace(/[\s=]/g, "").toUpperCase();
  if (!/^[A-Z2-7]*$/.test(s)) throw new Error("the TOTP secret is not base32 (A-Z and 2-7 only)");
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of s) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

// ---- RFC 4226 / RFC 6238 ---------------------------------------------------
/** HOTP (RFC 4226) with HMAC-SHA-1 and dynamic truncation, zero-padded to `digits`. */
export function hotp(key: Buffer, counter: number, digits = DIGITS): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac("sha1", key).update(msg).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}
/** TOTP (RFC 6238): HOTP of floor(unixSeconds / 30). */
export function totp(key: Buffer, unixSeconds: number, digits = DIGITS): string {
  return hotp(key, Math.floor(unixSeconds / STEP_S), digits);
}
/** The provisioning URI authenticator apps scan: SHA1, 6 digits, 30 seconds. */
export function otpauthUri(secret: Buffer, issuer: string, account: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const q = new URLSearchParams({ secret: base32Encode(secret), issuer, algorithm: "SHA1", digits: String(DIGITS), period: String(STEP_S) });
  return `otpauth://totp/${label}?${q.toString()}`;
}

// ---- the secret file -------------------------------------------------------
/**
 * Reads the base32 secret. Refuses a symlink, anything but a regular file, a file another user owns, and a file with ANY
 * group or other permission bit (it could be read, or replaced). No error message contains the file's content.
 */
export function loadTotpSecret(file: string): Buffer {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (e) { throw new Error(`cannot open the TOTP secret file ${file} (${(e as NodeJS.ErrnoException).code ?? "error"}; a symlink is refused)`); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`the TOTP secret file ${file} is not a regular file`);
    if (st.mode & 0o077) throw new Error(`the TOTP secret file ${file} has group or other permissions (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`the TOTP secret file ${file} is not owned by the user running gc-mcp`);
    const secret = base32Decode(fs.readFileSync(fd, "utf8"));
    if (secret.length < MIN_SECRET_BYTES) throw new Error(`the TOTP secret must be at least ${MIN_SECRET_BYTES} bytes (it is ${secret.length})`);
    return secret;
  } finally { fs.closeSync(fd); }
}
/** Creates `file` (0600, never overwriting) holding a new random base32 secret; returns the secret. */
export function writeNewSecret(file: string): Buffer {
  const secret = crypto.randomBytes(NEW_SECRET_BYTES);
  ensurePrivateDir(path.dirname(file));
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${file} already exists; remove it first to enroll a new secret`); throw e; }
  try { fs.writeSync(fd, base32Encode(secret) + "\n"); fs.fchmodSync(fd, 0o600); } finally { fs.closeSync(fd); }
  return secret;
}

// ---- configuration ---------------------------------------------------------
export interface StepUpSettings { secret: Buffer; idleMs?: number; maxMs?: number }
type Env = Record<string, string | undefined>;
function seconds(env: Env, name: string, dflt: number): number {
  const v = env[name];
  if (v === undefined || v === "") return dflt;
  if (!/^\d{1,6}$/.test(v) || Number(v) < MIN_DURATION_S || Number(v) > MAX_DURATION_S)
    throw new Error(`${name} must be a whole number of seconds from ${MIN_DURATION_S} to ${MAX_DURATION_S}, got ${JSON.stringify(v).slice(0, 20)}`);
  return Number(v);
}
/** Step-up settings from the environment, or undefined when GC_MCP_STEPUP_TOTP is unset or 0. Throws on any invalid setting. */
export function stepUpFromEnv(env: Env): Required<StepUpSettings> | undefined {
  const on = env.GC_MCP_STEPUP_TOTP;
  if (on === undefined || on === "" || on === "0") return undefined;
  if (on !== "1") throw new Error(`GC_MCP_STEPUP_TOTP must be 0 or 1, got ${JSON.stringify(on).slice(0, 20)}`);
  if (env.GC_MCP_WRITES_ENABLED !== "1") throw new Error("GC_MCP_STEPUP_TOTP=1 needs GC_MCP_WRITES_ENABLED=1 (it guards the write tools)");
  const file = env.GC_MCP_TOTP_SECRET_FILE;
  if (!file) throw new Error("GC_MCP_STEPUP_TOTP=1 needs GC_MCP_TOTP_SECRET_FILE (a 0600 base32 file; create one with npm run totp:enroll)");
  const idle = seconds(env, "GC_MCP_STEPUP_IDLE_SECONDS", DEFAULT_IDLE_S);
  const max = seconds(env, "GC_MCP_STEPUP_MAX_SECONDS", DEFAULT_MAX_S);
  if (idle > max) throw new Error(`GC_MCP_STEPUP_IDLE_SECONDS (${idle}) must be at most GC_MCP_STEPUP_MAX_SECONDS (${max})`);
  return { secret: loadTotpSecret(file), idleMs: idle * 1000, maxMs: max * 1000 };
}

// ---- the elevation state machine ------------------------------------------
/** Who is asking: the OAuth client id, the token family the grant started, and the client's display name for the audit. */
export interface Caller { principal: string; fam: string; app: string }
export type UnlockRefusal = "bad_input" | "bad_code" | "replay" | "locked_out" | "no_family";
export type UnlockResult = { ok: true; idle_remaining_s: number; hard_remaining_s: number } | { ok: false; reason: UnlockRefusal; unlock_blocked_s: number };
export interface UnlockStatus { state: "unlocked" | "locked"; idle_remaining_s: number; hard_remaining_s: number; unlock_blocked_s: number }
/**
 * now: the wall clock (the TOTP time step, and elapsed time across system sleep). monoNow: a monotonic clock, which never goes backwards but
 * stops while the machine sleeps. The unlock timers (idle, hard cap) take the LARGER of the two elapsed times, the wall one never below zero:
 * a backward clock step cannot extend an unlock, and a night asleep still ends it. The lockout and its failure window use the monotonic clock
 * only, so no clock jump shortens them. Default monoNow: performance.now(), or the injected
 * `now` when only that is given (tests).
 */
export interface StepUpOpts extends StepUpSettings { now?: () => number; monoNow?: () => number; audit: (e: AuditEvent) => void; controlDir?: string }
/** A moment on both clocks. */
interface Stamp { m: number; w: number }
interface Elevation { unlockedAt: Stamp; lastActive: Stamp; app: string; principal: string; step: number }

export class StepUp {
  private elevations = new Map<string, Elevation>();
  private failures: Stamp[] = [];
  private blockedAt?: Stamp;
  private lastStep = -1;
  private readonly now: () => number;
  private readonly mono: () => number;
  readonly idleMs: number;
  readonly maxMs: number;

  constructor(private o: StepUpOpts) {
    if (o.secret.length < MIN_SECRET_BYTES) throw new Error(`the TOTP secret must be at least ${MIN_SECRET_BYTES} bytes`);
    this.now = o.now ?? Date.now;
    this.mono = o.monoNow ?? o.now ?? (() => performance.now());
    this.idleMs = o.idleMs ?? DEFAULT_IDLE_S * 1000;
    this.maxMs = o.maxMs ?? DEFAULT_MAX_S * 1000;
    if (this.idleMs > this.maxMs) throw new Error("the step-up idle timeout must not exceed the hard maximum");
  }

  private key(principal: string, fam: string): string { return `${principal}\u0000${fam}`; }
  private emit(note: string, ok: boolean, who: { app: string; principal: string }, more: Partial<AuditEvent> = {}) {
    this.o.audit({ kind: "auth", ok, note: `stepup ${note}`, app: who.app, client: clientTag(who.principal), ...more });
  }
  private stamp(): Stamp { return { m: this.mono(), w: this.now() }; }
  /** Time since `s`: the larger of the monotonic and the (never negative) wall-clock elapsed time. */
  private since(s: Stamp): number { return Math.max(this.mono() - s.m, Math.max(0, this.now() - s.w)); }
  /** Monotonic time since `s`. The lockout and its failure window use only this: no wall-clock jump can shorten them (sleep lengthens them: the safe side). */
  private monoSince(s: Stamp): number { return this.mono() - s.m; }
  private blockedMs(): number { return this.blockedAt ? Math.max(0, LOCKOUT_MS - this.monoSince(this.blockedAt)) : 0; }
  /** Idle and hard time left (ms), each possibly <= 0. */
  private left(e: Elevation): { idle: number; hard: number } { return { idle: this.idleMs - this.since(e.lastActive), hard: this.maxMs - this.since(e.unlockedAt) }; }

  /** Drops elevations that ran out (each audited once) and applies the STEPUP_LOCK control file. Called before every decision. */
  private sweep() {
    const lock = this.o.controlDir ? path.join(this.o.controlDir, LOCK_FILE) : null;
    if (lock && fs.existsSync(lock)) {
      try { fs.unlinkSync(lock); } catch { /* already consumed by a concurrent check */ }
      const n = this.elevations.size;
      this.elevations.clear();
      this.o.audit({ kind: "auth", ok: true, note: "stepup lock_now (control file)", length: n });
    }
    for (const [k, e] of this.elevations) {
      const l = this.left(e);
      if (l.idle > 0 && l.hard > 0) continue;
      this.elevations.delete(k);
      this.emit(l.hard <= l.idle ? "expired_hard" : "expired_idle", true, e);
    }
  }
  private active(principal: string | undefined, fam: string | undefined): Elevation | undefined {
    this.sweep();
    return principal && fam ? this.elevations.get(this.key(principal, fam)) : undefined;
  }
  private remaining(e: Elevation): { idle_remaining_s: number; hard_remaining_s: number } {
    const l = this.left(e);
    return { idle_remaining_s: Math.ceil(Math.min(l.idle, l.hard) / 1000), hard_remaining_s: Math.ceil(l.hard / 1000) };
  }

  /** The time step `code` belongs to within ±WINDOW_STEPS of now, or undefined. Every candidate is compared in constant time. */
  private matchStep(code: string): number | undefined {
    const current = Math.floor(this.now() / 1000 / STEP_S);
    const given = Buffer.from(code, "utf8");
    let found: number | undefined;
    for (let d = -WINDOW_STEPS; d <= WINDOW_STEPS; d++) {
      const want = Buffer.from(hotp(this.o.secret, current + d), "utf8");
      if (crypto.timingSafeEqual(want, given)) found = current + d;   // the latest matching step wins; no early exit
    }
    return found;
  }
  private fail(who: Caller, note: string) {
    this.failures = this.failures.filter((x) => this.monoSince(x) < LOCKOUT_WINDOW_MS);
    this.failures.push(this.stamp());
    this.emit(note, false, who);
    if (this.failures.length >= LOCKOUT_FAILURES) {
      this.blockedAt = this.stamp();
      this.failures = [];
      this.emit("unlock_locked_out", false, who);
    }
  }

  /** Checks a spoken code and, when it is valid and unused, unlocks the caller's (client, family). Never logs the code. */
  unlock(who: Caller, spoken: string): UnlockResult {
    this.sweep();
    const refuse = (reason: UnlockRefusal): UnlockResult => ({ ok: false, reason, unlock_blocked_s: Math.ceil(this.blockedMs() / 1000) });
    if (!who.principal || !who.fam) return refuse("no_family");
    if (this.blockedMs() > 0) { this.emit("unlock_locked_out (attempt refused)", false, who); return refuse("locked_out"); }
    const code = String(spoken ?? "").replace(/[\s-]/g, "");
    if (!/^\d{6}$/.test(code)) return refuse("bad_input");
    const step = this.matchStep(code);
    if (step === undefined) { this.fail(who, "unlock_bad_code"); return refuse(this.blockedMs() > 0 ? "locked_out" : "bad_code"); }
    if (step <= this.lastStep) {
      // A client retrying the call that just unlocked THIS grant: the same answer again, without a failure and without touching its timers.
      const mine = this.elevations.get(this.key(who.principal, who.fam));
      if (mine && mine.step === step) { this.emit("unlock_repeat", true, who); return { ok: true, ...this.remaining(mine) }; }
      this.fail(who, "unlock_replay");
      return refuse(this.blockedMs() > 0 ? "locked_out" : "replay");
    }
    this.lastStep = step;
    // Failures are NOT cleared here: they age out of the 15-minute window, so the owner's unlocks cannot reset an attacker's count.
    const t = this.stamp();
    const e: Elevation = { unlockedAt: t, lastActive: t, app: who.app, principal: who.principal, step };
    this.elevations.set(this.key(who.principal, who.fam), e);
    this.emit("unlock_ok", true, who);
    return { ok: true, ...this.remaining(e) };
  }

  /** Locks every elevation (every client): the safe reading of "lock". Returns how many were open. */
  lockNow(who: Caller): number {
    this.sweep();
    const n = this.elevations.size;
    this.elevations.clear();
    this.emit("lock_now", true, who, { length: n });
    return n;
  }

  /** The caller's state. A read: it never extends anything. */
  status(who: Pick<Caller, "principal" | "fam">): UnlockStatus {
    const e = this.active(who.principal, who.fam);
    const blocked = Math.ceil(this.blockedMs() / 1000);
    return e ? { state: "unlocked", ...this.remaining(e), unlock_blocked_s: blocked } : { state: "locked", idle_remaining_s: 0, hard_remaining_s: 0, unlock_blocked_s: blocked };
  }

  /**
   * The privileged-activity gate for anything other than the write gate (the shell tool). `done()` must be called only after
   * the call completed: that, and nothing else, resets the idle timeout. `alive()` is true while that same elevation is still active
   * (a lock, the STEPUP_LOCK file, the idle timeout or the hard cap ends it; a later unlock is a different elevation).
   */
  privileged(who: { principal?: string; fam?: string }): { ok: true; done: () => void; alive: () => boolean } | { ok: false } {
    const e = this.active(who.principal, who.fam);
    if (!e) return { ok: false };
    const alive = () => this.active(who.principal, who.fam) === e;
    return { ok: true, alive, done: () => { if (alive()) e.lastActive = this.stamp(); } };
  }

  /** Audits a privileged call refused for want of an unlock. */
  noteRefused(who: { client: string; principal?: string }, intent: string) {
    this.emit("write_refused_not_unlocked", false, { app: who.client, principal: who.principal ?? who.client }, { intent });
  }

  /** WriteConfig.confirm: refuses every write without an active elevation; a write that was sent resets the idle timeout. */
  readonly confirm = async (ctx: ConfirmCtx): Promise<Confirmation> => {
    const p = this.privileged(ctx);
    if (p.ok) return { allow: true, onSent: p.done };
    this.noteRefused(ctx, ctx.kind);
    const sending = ctx.kind === "submit" || ctx.kind === "respond" || ctx.kind === "mail_send" || ctx.kind === "mail_reply";
    return { allow: false, code: "not_unlocked", say: sending ? LOCKED_SEND_TEXT : LOCKED_TEXT };
  };
}
