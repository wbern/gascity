// Spoken-TOTP step-up (gcw-c4rbn S1): RFC 6238 codes unlock privileged tools for ONE (OAuth client, token family) pair,
// with an idle timeout that only privileged activity resets and a hard cap from the unlock that nothing extends.
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  base32Decode, base32Encode, hotp, totp, otpauthUri, loadTotpSecret, writeNewSecret, stepUpFromEnv,
  StepUp, LOCKED_SEND_TEXT, LOCKOUT_FAILURES, LOCKOUT_MS, DEFAULT_IDLE_S, DEFAULT_MAX_S,
} from "../src/stepup.js";
import type { AuditEvent } from "../src/audit.js";

const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-totp-")); dirs.push(d); return d; };
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// RFC 6238 Appendix B: SHA-1 seed is the ASCII string "12345678901234567890".
const RFC_SEED = Buffer.from("12345678901234567890", "ascii");
const RFC_B: [number, string][] = [
  [59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"],
  [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"],
];

describe("RFC 6238 / RFC 4226 code generation", () => {
  it("matches every SHA-1 vector of RFC 6238 Appendix B (8 digits)", () => {
    for (const [t, want] of RFC_B) expect(totp(RFC_SEED, t, 8)).toBe(want);
  });
  it("the 6-digit code is the low six digits of the same truncation", () => {
    for (const [t, want] of RFC_B) expect(totp(RFC_SEED, t)).toBe(want.slice(2));
  });
  it("matches the RFC 4226 Appendix D HOTP vectors", () => {
    const d = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
    d.forEach((want, i) => expect(hotp(RFC_SEED, i)).toBe(want));
  });
  it("base32 round-trips, ignores case, spaces and padding, and rejects other characters", () => {
    expect(base32Encode(RFC_SEED)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(base32Decode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq").equals(RFC_SEED)).toBe(true);
    expect(base32Decode("MZXW6===").toString()).toBe("foo");
    expect(() => base32Decode("GEZDGNBV1")).toThrow(/base32/);
  });
  it("otpauth URI names the issuer and carries SHA1 / 6 digits / 30 s", () => {
    const u = new URL(otpauthUri(RFC_SEED, "Gas City GC2", "owner"));
    expect(u.protocol).toBe("otpauth:");
    expect(u.searchParams.get("secret")).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(u.searchParams.get("issuer")).toBe("Gas City GC2");
    expect([u.searchParams.get("algorithm"), u.searchParams.get("digits"), u.searchParams.get("period")]).toEqual(["SHA1", "6", "30"]);
  });
});

describe("the secret file", () => {
  const SECRET = base32Encode(Buffer.alloc(20, 7));
  const put = (mode: number, body = SECRET + "\n") => { const f = path.join(tmp(), "totp"); fs.writeFileSync(f, body, { mode }); fs.chmodSync(f, mode); return f; };
  it("loads a 0600 base32 file", () => {
    expect(loadTotpSecret(put(0o600)).equals(Buffer.alloc(20, 7))).toBe(true);
    expect(loadTotpSecret(put(0o400)).equals(Buffer.alloc(20, 7))).toBe(true);
  });
  it("refuses a group- or world-accessible file, and never echoes the secret", () => {
    for (const mode of [0o640, 0o604, 0o660, 0o620, 0o602, 0o644]) {
      let msg = "";
      try { loadTotpSecret(put(mode)); } catch (e) { msg = (e as Error).message; }
      expect(msg).toMatch(/group or other/);
      expect(msg).not.toContain(SECRET);
    }
  });
  it("refuses a symlink, a missing file, a non-base32 body and a short secret", () => {
    const real = put(0o600);
    const link = path.join(tmp(), "link"); fs.symlinkSync(real, link);
    expect(() => loadTotpSecret(link)).toThrow();
    expect(() => loadTotpSecret(path.join(tmp(), "nope"))).toThrow();
    expect(() => loadTotpSecret(put(0o600, "not base32 at all!"))).toThrow(/base32/);
    expect(() => loadTotpSecret(put(0o600, base32Encode(Buffer.alloc(10, 1))))).toThrow(/at least 16 bytes/);
  });
  it("writeNewSecret creates a fresh 0600 file with a 20-byte secret and never overwrites one", () => {
    const f = path.join(tmp(), "new");
    const s = writeNewSecret(f);
    expect(s.length).toBe(20);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(loadTotpSecret(f).equals(s)).toBe(true);
    expect(() => writeNewSecret(f)).toThrow(/exists/);
  });
});

describe("configuration from the environment", () => {
  const f = () => { const p = path.join(tmp(), "totp"); writeNewSecret(p); return p; };
  it("unset means off", () => {
    expect(stepUpFromEnv({})).toBeUndefined();
    expect(stepUpFromEnv({ GC_MCP_STEPUP_TOTP: "0" })).toBeUndefined();
  });
  it("on needs writes and a secret file; defaults are 30 minutes idle and 4 hours hard", () => {
    expect(() => stepUpFromEnv({ GC_MCP_STEPUP_TOTP: "1", GC_MCP_TOTP_SECRET_FILE: f() })).toThrow(/GC_MCP_WRITES_ENABLED=1/);
    expect(() => stepUpFromEnv({ GC_MCP_STEPUP_TOTP: "1", GC_MCP_WRITES_ENABLED: "1" })).toThrow(/GC_MCP_TOTP_SECRET_FILE/);
    const c = stepUpFromEnv({ GC_MCP_STEPUP_TOTP: "1", GC_MCP_WRITES_ENABLED: "1", GC_MCP_TOTP_SECRET_FILE: f() })!;
    expect([c.idleMs, c.maxMs]).toEqual([DEFAULT_IDLE_S * 1000, DEFAULT_MAX_S * 1000]);
    expect([DEFAULT_IDLE_S, DEFAULT_MAX_S]).toEqual([1800, 14400]);
    expect(c.secret.length).toBe(20);
  });
  it("validates the switch and bounds the durations (idle <= max)", () => {
    const base = { GC_MCP_STEPUP_TOTP: "1", GC_MCP_WRITES_ENABLED: "1", GC_MCP_TOTP_SECRET_FILE: f() };
    expect(() => stepUpFromEnv({ GC_MCP_STEPUP_TOTP: "yes" })).toThrow(/0 or 1/);
    expect(() => stepUpFromEnv({ ...base, GC_MCP_STEPUP_IDLE_SECONDS: "59" })).toThrow(/IDLE_SECONDS/);
    expect(() => stepUpFromEnv({ ...base, GC_MCP_STEPUP_IDLE_SECONDS: "1e3" })).toThrow(/IDLE_SECONDS/);
    expect(() => stepUpFromEnv({ ...base, GC_MCP_STEPUP_MAX_SECONDS: "86401" })).toThrow(/MAX_SECONDS/);
    expect(() => stepUpFromEnv({ ...base, GC_MCP_STEPUP_IDLE_SECONDS: "7200", GC_MCP_STEPUP_MAX_SECONDS: "3600" })).toThrow(/at most/);
    const c = stepUpFromEnv({ ...base, GC_MCP_STEPUP_IDLE_SECONDS: "600", GC_MCP_STEPUP_MAX_SECONDS: "3600" })!;
    expect([c.idleMs, c.maxMs]).toEqual([600_000, 3_600_000]);
  });
});

// ---------------------------------------------------------------- the elevation state machine, on a fake clock
const SECRET = Buffer.from("0123456789abcdefghij");
const T0 = 1_800_000_000_000;   // a step boundary-agnostic start (ms)
const CLAUDE = { principal: "claude-id", fam: "famA", app: "Claude (owner client)" };
const GPT = { principal: "gpt-id", fam: "famG", app: "ChatGPT (owner client)" };
function rig(opts: { idleMs?: number; maxMs?: number; controlDir?: string } = {}) {
  let t = T0;
  const events: AuditEvent[] = [];
  const s = new StepUp({ secret: SECRET, now: () => t, audit: (e) => events.push(e), ...opts });
  const code = (dtSteps = 0) => totp(SECRET, Math.floor(t / 1000) + dtSteps * 30);
  const notes = () => events.map((e) => e.note);
  return { s, events, notes, code, at: (ms: number) => { t = T0 + ms; }, adv: (ms: number) => { t += ms; }, now: () => t };
}
const MIN = 60_000;
const ctxOf = (w: typeof CLAUDE) => ({ client: w.app, principal: w.principal, fam: w.fam, session: "s", kind: "submit" as const, length: 1 });

describe("StepUp: unlock", () => {
  it("a correct code unlocks the caller; status reports idle and hard remaining", () => {
    const r = rig();
    expect(r.s.status(CLAUDE)).toMatchObject({ state: "locked" });
    const u = r.s.unlock(CLAUDE, r.code());
    expect(u).toMatchObject({ ok: true });
    expect(r.s.status(CLAUDE)).toEqual({ state: "unlocked", idle_remaining_s: 1800, hard_remaining_s: 14400, unlock_blocked_s: 0 });
    expect(r.notes()).toEqual(["stepup unlock_ok"]);
    expect(r.events[0]).toMatchObject({ kind: "auth", ok: true, app: CLAUDE.app });
    expect(r.events[0].client).toMatch(/^[0-9a-f]{8}$/);
  });
  it("accepts the previous and next step (±1) but not ±2", () => {
    for (const d of [-1, 1]) { const r = rig(); expect(r.s.unlock(CLAUDE, r.code(d)).ok).toBe(true); }
    for (const d of [-2, 2]) { const r = rig(); expect(r.s.unlock(CLAUDE, r.code(d))).toMatchObject({ ok: false, reason: "bad_code" }); }
  });
  it("takes spoken forms ('123 456', '123-456') but refuses anything that is not six digits without counting it", () => {
    const r = rig();
    const c = r.code();
    expect(r.s.unlock(CLAUDE, `${c.slice(0, 3)} ${c.slice(3)}`).ok).toBe(true);
    const r2 = rig();
    for (const bad of ["12345", "1234567", "abcdef", "", "12 34 5x"]) expect(r2.s.unlock(CLAUDE, bad)).toMatchObject({ ok: false, reason: "bad_input" });
    expect(r2.notes()).toEqual([]);
    expect(r2.s.unlock(CLAUDE, `${r2.code().slice(0, 3)}-${r2.code().slice(3)}`).ok).toBe(true);
  });
  it("a wrong code is refused and audited; the audit never contains the code", () => {
    const r = rig();
    const wrong = String((Number(r.code()) + 1) % 1_000_000).padStart(6, "0");
    expect(r.s.unlock(CLAUDE, wrong)).toMatchObject({ ok: false, reason: "bad_code" });
    expect(r.notes()).toEqual(["stepup unlock_bad_code"]);
    expect(JSON.stringify(r.events)).not.toContain(wrong);
    const ok = r.code();
    r.s.unlock(CLAUDE, ok);
    expect(JSON.stringify(r.events)).not.toContain(ok);
  });
  it("a code is single-use per process: the same step is a replay for any other grant (the unlocking grant's retry is idempotent)", () => {
    const r = rig();
    const c = r.code();
    expect(r.s.unlock(CLAUDE, c).ok).toBe(true);
    expect(r.s.unlock(CLAUDE, c).ok).toBe(true);
    expect(r.s.unlock(GPT, c)).toMatchObject({ ok: false, reason: "replay" });
    expect(r.s.unlock({ ...CLAUDE, fam: "famB" }, c)).toMatchObject({ ok: false, reason: "replay" });
    expect(r.s.status(GPT).state).toBe("locked");
    expect(r.notes()).toEqual(["stepup unlock_ok", "stepup unlock_repeat", "stepup unlock_replay", "stepup unlock_replay"]);
  });
  it("an older step is a replay once a newer one was accepted; the next step's code works", () => {
    const r = rig();
    expect(r.s.unlock(CLAUDE, r.code(1)).ok).toBe(true);
    expect(r.s.unlock(GPT, r.code(0))).toMatchObject({ ok: false, reason: "replay" });
    r.adv(60_000);
    expect(r.s.unlock(GPT, r.code()).ok).toBe(true);
  });
  it("refuses a caller without a token family (fail closed)", () => {
    const r = rig();
    expect(r.s.unlock({ ...CLAUDE, fam: "" }, r.code())).toMatchObject({ ok: false, reason: "no_family" });
  });
});

describe("StepUp: lockout", () => {
  const wrongOf = (c: string) => String((Number(c) + 500_000) % 1_000_000).padStart(6, "0");
  it(`${LOCKOUT_FAILURES} failed codes within 15 minutes block unlock GLOBALLY for 15 minutes, even with the right code`, () => {
    const r = rig();
    for (let i = 0; i < LOCKOUT_FAILURES; i++) { r.adv(MIN); expect(r.s.unlock(i % 2 ? CLAUDE : GPT, wrongOf(r.code())).ok).toBe(false); }
    expect(r.notes().filter((n) => n === "stepup unlock_locked_out")).toHaveLength(1);
    expect(r.events.find((e) => e.note === "stepup unlock_locked_out")).toMatchObject({ ok: false });
    r.adv(MIN);
    expect(r.s.unlock(CLAUDE, r.code())).toMatchObject({ ok: false, reason: "locked_out" });
    expect(r.s.unlock(GPT, r.code(1))).toMatchObject({ ok: false, reason: "locked_out" });
    expect(r.s.status(CLAUDE).unlock_blocked_s).toBe((LOCKOUT_MS - MIN) / 1000);
    expect(r.notes().at(-1)).toBe("stepup unlock_locked_out (attempt refused)");
  });
  it("recovers after 15 minutes; attempts during the lockout do not extend it; the failure count starts over", () => {
    const r = rig();
    for (let i = 0; i < LOCKOUT_FAILURES; i++) r.s.unlock(CLAUDE, wrongOf(r.code()));
    r.adv(LOCKOUT_MS - 1000);
    expect(r.s.unlock(CLAUDE, r.code()).reason).toBe("locked_out");
    r.adv(1000);
    expect(r.s.status(CLAUDE).unlock_blocked_s).toBe(0);
    for (let i = 0; i < LOCKOUT_FAILURES - 1; i++) expect(r.s.unlock(CLAUDE, wrongOf(r.code())).reason).toBe("bad_code");
    expect(r.s.unlock(CLAUDE, r.code()).ok).toBe(true);
  });
  it("failures older than 15 minutes fall out of the window", () => {
    const r = rig();
    for (let i = 0; i < LOCKOUT_FAILURES - 1; i++) r.s.unlock(CLAUDE, wrongOf(r.code()));
    r.adv(15 * MIN + 1000);
    expect(r.s.unlock(CLAUDE, wrongOf(r.code())).reason).toBe("bad_code");
    expect(r.s.status(CLAUDE).unlock_blocked_s).toBe(0);
  });
  it("replays count as failures", () => {
    const r = rig();
    const c = r.code();
    r.s.unlock(CLAUDE, c);
    for (let i = 0; i < LOCKOUT_FAILURES; i++) r.s.unlock(GPT, c);
    expect(r.s.unlock(GPT, r.code(1)).reason).toBe("locked_out");
  });
  it("a lockout does not drop an existing elevation", () => {
    const r = rig();
    r.s.unlock(CLAUDE, r.code());
    for (let i = 0; i < LOCKOUT_FAILURES; i++) r.s.unlock(GPT, wrongOf(r.code()));
    expect(r.s.status(CLAUDE).state).toBe("unlocked");
  });
});

describe("StepUp: binding to (client, token family)", () => {
  it("a ChatGPT unlock does not unlock Claude, and vice versa", async () => {
    const r = rig();
    r.s.unlock(GPT, r.code());
    expect(r.s.status(CLAUDE).state).toBe("locked");
    expect((await r.s.confirm(ctxOf(CLAUDE))).allow).toBe(false);
    expect((await r.s.confirm(ctxOf(GPT))).allow).toBe(true);
  });
  it("a new grant (new family) of the same client does not inherit the elevation", async () => {
    const r = rig();
    r.s.unlock(CLAUDE, r.code());
    expect((await r.s.confirm(ctxOf({ ...CLAUDE, fam: "famB" }))).allow).toBe(false);
    expect(r.s.status({ ...CLAUDE, fam: "famB" }).state).toBe("locked");
  });
  it("the same family on another client id gets nothing", async () => {
    const r = rig();
    r.s.unlock(CLAUDE, r.code());
    expect((await r.s.confirm(ctxOf({ ...GPT, fam: CLAUDE.fam }))).allow).toBe(false);
  });
});

describe("StepUp: idle timeout and hard cap", () => {
  it("expires after 30 idle minutes; reads (status) do not extend it", async () => {
    const r = rig();
    r.s.unlock(CLAUDE, r.code());
    for (let i = 0; i < 29; i++) { r.adv(MIN); r.s.status(CLAUDE); }
    expect(r.s.status(CLAUDE)).toMatchObject({ state: "unlocked", idle_remaining_s: 60 });
    r.adv(MIN);
    expect(r.s.status(CLAUDE).state).toBe("locked");
    expect(r.notes()).toContain("stepup expired_idle");
    expect((await r.s.confirm(ctxOf(CLAUDE))).allow).toBe(false);
  });
  it("a refused or merely-confirmed write does not extend idle; only a completed privileged call does", async () => {
    const r = rig();
    r.s.unlock(CLAUDE, r.code());
    r.adv(20 * MIN);
    await r.s.confirm(ctxOf(CLAUDE));            // confirmed but never reported sent
    r.adv(11 * MIN);
    expect(r.s.status(CLAUDE).state).toBe("locked");
  });
  it("a completed privileged call resets idle", async () => {
    const r = rig();
    r.s.unlock(CLAUDE, r.code());
    r.adv(29 * MIN);
    const c = await r.s.confirm(ctxOf(CLAUDE));
    expect(c.allow).toBe(true);
    c.onSent?.();
    r.adv(29 * MIN);
    expect(r.s.status(CLAUDE)).toMatchObject({ state: "unlocked", idle_remaining_s: 60 });
  });
  it("the hard cap ends the elevation 4 hours after the unlock however busy it is", async () => {
    const r = rig();
    r.s.unlock(CLAUDE, r.code());
    for (let i = 0; i < 16; i++) { r.adv(15 * MIN - 1000); const c = await r.s.confirm(ctxOf(CLAUDE)); if (c.allow) c.onSent?.(); }
    expect(r.now() - T0).toBeLessThan(4 * 3600_000);
    expect(r.s.status(CLAUDE)).toMatchObject({ state: "unlocked", hard_remaining_s: 16 });
    r.adv(16_000);
    expect(r.s.status(CLAUDE).state).toBe("locked");
    expect(r.notes()).toContain("stepup expired_hard");
    expect(r.notes()).not.toContain("stepup expired_idle");
  });
  it("idle remaining never exceeds hard remaining", () => {
    const r = rig({ idleMs: 4 * 3600_000, maxMs: 4 * 3600_000 });
    r.s.unlock(CLAUDE, r.code());
    r.adv(60 * MIN);
    expect(r.s.status(CLAUDE)).toMatchObject({ idle_remaining_s: 3 * 3600, hard_remaining_s: 3 * 3600 });
  });
  it("a new unlock while unlocked starts a fresh elevation from now", () => {
    const r = rig();
    r.s.unlock(CLAUDE, r.code());
    r.adv(10 * MIN);
    expect(r.s.unlock(CLAUDE, r.code()).ok).toBe(true);
    expect(r.s.status(CLAUDE)).toMatchObject({ idle_remaining_s: 1800, hard_remaining_s: 14400 });
  });
  it("expiry is audited once", () => {
    const r = rig();
    r.s.unlock(CLAUDE, r.code());
    r.adv(31 * MIN);
    r.s.status(CLAUDE); r.s.status(CLAUDE); r.s.status(GPT);
    expect(r.notes().filter((n) => n === "stepup expired_idle")).toHaveLength(1);
  });
});

describe("StepUp: locking and write refusal", () => {
  it("lock_now locks every client's elevation and is audited", async () => {
    const r = rig();
    r.s.unlock(CLAUDE, r.code());
    r.adv(31_000);
    r.s.unlock(GPT, r.code());
    expect(r.s.lockNow(CLAUDE)).toBe(2);
    expect(r.s.status(CLAUDE).state).toBe("locked");
    expect(r.s.status(GPT).state).toBe("locked");
    expect(r.notes().at(-1)).toBe("stepup lock_now");
  });
  it("the STEPUP_LOCK control file locks everything on the next check and is consumed", () => {
    const dir = tmp();
    const r = rig({ controlDir: dir });
    r.s.unlock(CLAUDE, r.code());
    fs.writeFileSync(path.join(dir, "STEPUP_LOCK"), "");
    expect(r.s.status(CLAUDE).state).toBe("locked");
    expect(fs.existsSync(path.join(dir, "STEPUP_LOCK"))).toBe(false);
    expect(r.notes()).toContain("stepup lock_now (control file)");
  });
  it("a locked write is refused with the plain spoken instruction and audited", async () => {
    const r = rig();
    const c = await r.s.confirm(ctxOf(CLAUDE));
    expect(c).toMatchObject({ allow: false, code: "not_unlocked", say: LOCKED_SEND_TEXT });
    expect(LOCKED_SEND_TEXT).toBe("Not sent: writes are locked. Say unlock and your 6-digit code, then I'll confirm with unlock_status.");
    expect(r.events.at(-1)).toMatchObject({ kind: "auth", ok: false, note: "stepup write_refused_not_unlocked", intent: "submit" });
  });
  it("a write context without principal or family is refused", async () => {
    const r = rig();
    r.s.unlock(CLAUDE, r.code());
    expect((await r.s.confirm({ ...ctxOf(CLAUDE), fam: undefined })).allow).toBe(false);
    expect((await r.s.confirm({ ...ctxOf(CLAUDE), principal: undefined })).allow).toBe(false);
  });
  it("a fresh StepUp (a restart) has no elevation: state is memory only", () => {
    const r = rig();
    r.s.unlock(CLAUDE, r.code());
    const again = new StepUp({ secret: SECRET, now: r.now, audit: () => {} });
    expect(again.status(CLAUDE).state).toBe("locked");
  });
});

// ---------------------------------------------------------------- findings of the independent adversarial review
describe("StepUp: adversarial review findings", () => {
  const wrongOf = (c: string) => String((Number(c) + 500_000) % 1_000_000).padStart(6, "0");
  it("[1] the owner's successful unlock does not reset the global failure count: 4 bad, an unlock, 1 bad is a lockout", () => {
    const r = rig();
    for (let i = 0; i < LOCKOUT_FAILURES - 1; i++) r.s.unlock(GPT, wrongOf(r.code()));
    expect(r.s.unlock(CLAUDE, r.code()).ok).toBe(true);
    r.adv(30_000);
    expect(r.s.unlock(GPT, wrongOf(r.code()))).toMatchObject({ ok: false, reason: "locked_out" });
    expect(r.notes()).toContain("stepup unlock_locked_out");
  });
  it("[3] repeating the code that just unlocked this grant is an idempotent success, not a failure", () => {
    const r = rig();
    const c = r.code();
    expect(r.s.unlock(CLAUDE, c).ok).toBe(true);
    r.adv(5_000);
    for (let i = 0; i < LOCKOUT_FAILURES + 1; i++) expect(r.s.unlock(CLAUDE, c)).toMatchObject({ ok: true, idle_remaining_s: 1795 });
    expect(r.s.status(CLAUDE).unlock_blocked_s).toBe(0);
    expect(r.notes().filter((n) => n === "stepup unlock_replay")).toHaveLength(0);
    // still a replay for any OTHER grant, and it does not refresh the hard cap of this one
    expect(r.s.unlock({ ...CLAUDE, fam: "famB" }, c)).toMatchObject({ ok: false, reason: "replay" });
    expect(r.s.status(CLAUDE).hard_remaining_s).toBe(14400 - 5);
  });
  it("[4] a backward wall-clock step does not extend the hard cap or the idle timeout (monotonic timers)", async () => {
    let wall = T0, mono = 1_000;
    const s = new StepUp({ secret: SECRET, now: () => wall, monoNow: () => mono, audit: () => {} });
    expect(s.unlock(CLAUDE, totp(SECRET, Math.floor(wall / 1000))).ok).toBe(true);
    for (let i = 0; i < 16; i++) {
      wall += 15 * MIN; mono += 15 * MIN;
      if (i === 3) wall -= 3600_000;              // NTP steps the clock back an hour
      const c = await s.confirm(ctxOf(CLAUDE)); if (c.allow) c.onSent?.();
    }
    expect(s.status(CLAUDE).state).toBe("locked");   // 4 hours of monotonic time have passed
  });
});

describe("StepUp: the code comparison", () => {
  it("only six ASCII digits reach the comparison (full-width digits are refused, not crashed on)", () => {
    const r = rig();
    expect(r.s.unlock(CLAUDE, "１２３４５６")).toMatchObject({ ok: false, reason: "bad_input" });
  });
});

describe("StepUp: second review findings", () => {
  it("[R2-1] system sleep counts: the monotonic clock stops while asleep, the wall clock does not, and the unlock still expires", async () => {
    let wall = T0, mono = 1_000;
    const s = new StepUp({ secret: SECRET, now: () => wall, monoNow: () => mono, audit: () => {} });
    expect(s.unlock(CLAUDE, totp(SECRET, Math.floor(wall / 1000))).ok).toBe(true);
    wall += 8 * 3600_000;                            // asleep overnight: mono does not move
    expect(s.status(CLAUDE).state).toBe("locked");
    expect((await s.confirm(ctxOf(CLAUDE))).allow).toBe(false);
  });
  it("[R2-1] a short sleep shortens the idle time left by the time asleep", () => {
    let wall = T0, mono = 1_000;
    const s = new StepUp({ secret: SECRET, now: () => wall, monoNow: () => mono, audit: () => {} });
    s.unlock(CLAUDE, totp(SECRET, Math.floor(wall / 1000)));
    wall += 10 * MIN;
    expect(s.status(CLAUDE)).toMatchObject({ state: "unlocked", idle_remaining_s: 1200, hard_remaining_s: 14400 - 600 });
  });
  it("[R3-2] a lockout and the failure window run on the monotonic clock only: no wall-clock jump, either way, shortens them", () => {
    let wall = T0, mono = 1_000;
    const s = new StepUp({ secret: SECRET, now: () => wall, monoNow: () => mono, audit: () => {} });
    const wrong = () => ("000000" === totp(SECRET, Math.floor(wall / 1000)) ? "111111" : "000000");
    for (let i = 0; i < LOCKOUT_FAILURES; i++) s.unlock(CLAUDE, wrong());
    expect(s.status(CLAUDE).unlock_blocked_s).toBe(900);
    wall -= 3600_000; mono += 60_000;
    expect(s.status(CLAUDE).unlock_blocked_s).toBe(840);
    wall += 3600_000 + 20 * MIN;                     // a forward jump (or sleep) does not end it early: the safe side
    expect(s.status(CLAUDE).unlock_blocked_s).toBe(840);
    mono += 14 * MIN;
    expect(s.status(CLAUDE).unlock_blocked_s).toBe(0);
    // failures do not age out early on a forward jump either
    for (let i = 0; i < LOCKOUT_FAILURES - 1; i++) s.unlock(CLAUDE, wrong());
    wall += 16 * MIN;
    expect(s.unlock(CLAUDE, wrong())).toMatchObject({ ok: false, reason: "locked_out" });
  });
});
