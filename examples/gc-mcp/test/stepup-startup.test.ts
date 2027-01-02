// Process level: gc-mcp refuses to start on a bad step-up setting (before it touches the network), and the enrollment
// helper creates a private secret and prints its otpauth URI and QR code. Built once into dist-test/ (gitignored).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { base32Encode, hashPassphraseForTest, loadTotpSecret } from "./fixtures/stepup-startup.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, "dist-test");
const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-start-")); dirs.push(d); return d; };
beforeAll(() => { execFileSync(process.execPath, [path.join(ROOT, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json", "--outDir", OUT], { cwd: ROOT }); }, 120_000);
afterAll(() => { dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })); fs.rmSync(OUT, { recursive: true, force: true }); });

const HASH = hashPassphraseForTest();
function startMain(env: Record<string, string>) {
  const state = tmp();
  // An unroutable API URL: a run that got past configuration would hang or fail on the network, never exit 2 with our message.
  // It stops at the supervisor lookup, before listen, so the (valid: 0 is refused since #286) port is never bound.
  const r = spawnSync(process.execPath, [path.join(OUT, "main.js")], { env: { PATH: process.env.PATH ?? "", HOME: state, GC_MCP_OWNER_HASH: HASH, GC_MCP_STATE_DIR: state, GC_MCP_API_URL: "http://127.0.0.1:1", GC_MCP_PORT: "47899", ...env }, encoding: "utf8", timeout: 20_000 });
  return { code: r.status, err: r.stderr };
}
const secretFile = (mode: number) => { const f = path.join(tmp(), "totp"); fs.writeFileSync(f, base32Encode(Buffer.alloc(20, 9)) + "\n"); fs.chmodSync(f, mode); return f; };

describe("gc-mcp startup with GC_MCP_EXTERNAL_UNIFIED", () => {
  const external = () => ({ GC_MCP_EXTERNAL_TMUX_SOCKETS: "ken", GC_MCP_STEPUP_TOTP: "1", GC_MCP_WRITES_ENABLED: "1", GC_MCP_TOTP_SECRET_FILE: secretFile(0o600) });
  it("the flag without sockets refuses to start, naming both variables", () => {
    const r = startMain({ GC_MCP_EXTERNAL_UNIFIED: "1" });
    expect(r.code).toBe(2);
    expect(r.err).toContain("GC_MCP_EXTERNAL_UNIFIED=1 needs GC_MCP_EXTERNAL_TMUX_SOCKETS");
  });
  it("a value other than 0 or 1, and a socket with _, refuse to start", () => {
    expect(startMain({ ...external(), GC_MCP_EXTERNAL_UNIFIED: "2" }).err).toContain("GC_MCP_EXTERNAL_UNIFIED must be 0 or 1");
    expect(startMain({ ...external(), GC_MCP_EXTERNAL_TMUX_SOCKETS: "a_b", GC_MCP_EXTERNAL_UNIFIED: "1" }).err).toContain('no room for "_"');
  });
  it("a relative state dir refuses to start naming the variable", () => {
    expect(startMain({ ...external(), GC_MCP_EXTERNAL_UNIFIED: "1", GC_MCP_EXTERNAL_PROVIDER_STATE_DIRS: "sessions" }).err).toContain("GC_MCP_EXTERNAL_PROVIDER_STATE_DIRS");
  });
});

describe("gc-mcp startup with step-up settings", () => {
  it("refuses GC_MCP_STEPUP_TOTP other than 0 or 1", () => {
    const r = startMain({ GC_MCP_STEPUP_TOTP: "yes" });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/GC_MCP_STEPUP_TOTP must be 0 or 1/);
  });
  it("whats_new full window: off when unset, ON with 1, and any other value refuses to start", () => {
    expect(startMain({}).err).toContain("gc-mcp: whats_new full window off");
    expect(startMain({ GC_MCP_WHATS_NEW_FULL: "1" }).err).toContain("gc-mcp: whats_new full window ON");
    const r = startMain({ GC_MCP_WHATS_NEW_FULL: "2" });
    expect(r.code).toBe(2);
    expect(r.err).toContain("GC_MCP_WHATS_NEW_FULL must be 0 or 1");
  });
  it("catch up: off when unset, ON with 1 naming its state file, and any other value refuses to start naming the variable", () => {
    expect(startMain({}).err).toContain("gc-mcp: catch up off");
    expect(startMain({ GC_MCP_CATCH_UP: "1" }).err).toContain("gc-mcp: catch up ON (state catch-up-state.json)");
    const r = startMain({ GC_MCP_CATCH_UP: "2" });
    expect(r.code).toBe(2);
    expect(r.err).toContain("GC_MCP_CATCH_UP must be 0 or 1");
  });
  it("GC_MCP_RECAP_AGENT is removed: set, it logs one ignore line and the server starts (the infra still renders it); the recap agent line is gone", () => {
    const on = { GC_MCP_CATCH_UP: "1", GC_MCP_WRITES_ENABLED: "1" };
    const quiet = startMain({ ...on }).err;
    expect(quiet).not.toContain("GC_MCP_RECAP_AGENT");
    expect(quiet).not.toContain("recap agent");
    const set = startMain({ ...on, GC_MCP_RECAP_AGENT: "overseer" });
    expect(set.err).not.toMatch(/GC_MCP_RECAP_AGENT (must|has no effect)/);   // it gets past configuration (the unroutable API URL then stops it at the supervisor lookup)
    expect(set.err.split("\n").filter((l) => l.includes("GC_MCP_RECAP_AGENT"))).toEqual(["gc-mcp: GC_MCP_RECAP_AGENT is removed and ignored; remove it"]);
    expect(startMain({ ...on, GC_MCP_RECAP_AGENT: "bad;name" }).err).not.toContain("must be a plain session name");   // the old name check is gone with the setting
  }, 60_000);
  it("recap level: 0 by default and logged; 0 to 3 are accepted; anything else (4 included, G4) refuses to start naming the variable", () => {
    expect(startMain({}).err).toContain("gc-mcp: recap level 0");
    expect(startMain({ GC_MCP_RECAP_LEVEL: "1" }).err).toContain("gc-mcp: recap level 1");
    const two = startMain({ GC_MCP_RECAP_LEVEL: "2" }).err;
    expect(two).toContain("gc-mcp: recap level 2");
    expect(two).toContain("GC_MCP_CATCH_UP is off, so the since-you-were-last-here window has no effect");
    expect(startMain({ GC_MCP_RECAP_LEVEL: "2", GC_MCP_CATCH_UP: "1" }).err).not.toContain("has no effect");
    expect(startMain({ GC_MCP_RECAP_LEVEL: "3" }).err).toContain("gc-mcp: recap level 3");
    for (const bad of ["4", "5", "-1", "one", "1.5"]) {
      const r = startMain({ GC_MCP_RECAP_LEVEL: bad });
      expect(r.code, bad).toBe(2);
      expect(r.err).toContain("GC_MCP_RECAP_LEVEL must be 0, 1, 2 or 3");
    }
  }, 60_000);
  it("voice hold and quiet follow: off when unset, stated in the log, and a value out of range or a typo refuses to start naming the variable", () => {
    expect(startMain({}).err).toContain("gc-mcp: voice hold off, quiet follow off");
    expect(startMain({ GC_MCP_VOICE_HOLD_S: "90", GC_MCP_VOICE_QUIET_FOLLOW: "1" }).err).toContain("gc-mcp: voice hold 90 s, quiet follow ON");
    for (const v of ["0", "20", "121", "abc", "60.5"]) {
      const r = startMain({ GC_MCP_VOICE_HOLD_S: v });
      expect(r.code, v).toBe(2);
      expect(r.err).toContain("GC_MCP_VOICE_HOLD_S must be a whole number from 21 to 120");
    }
    const q = startMain({ GC_MCP_VOICE_QUIET_FOLLOW: "yes" });
    expect(q.code).toBe(2);
    expect(q.err).toContain("GC_MCP_VOICE_QUIET_FOLLOW must be 0 or 1");
  });
  describe("retired switches (always on since item 9, so no tool definition depends on a setting)", () => {
    const RETIRED = ["GC_MCP_CHAT_READS", "GC_MCP_WAIT_DEFAULT_10S", "GC_MCP_REPLY_WORDS", "GC_MCP_ANYTHING_BACK", "GC_MCP_SEND_WAIT", "GC_MCP_VOICE_LINE", "GC_MCP_MAIL_NOTIFY"];
    it("unset: starts with no retired line", () => {
      const r = startMain({});
      expect(r.err).not.toContain("is retired");
      expect(r.err).toContain("gc-mcp: voice reply budget ON");
    });
    it("set to 1: starts, and says once that the variable is retired and always on", () => {
      for (const name of RETIRED) {
        const r = startMain({ [name]: "1" });
        expect(r.err, name).toContain(`gc-mcp: ${name} is retired and always on; remove it`);
        expect(r.err, name).toContain("gc-mcp: voice reply budget ON");
      }
    });
    it("set to 0: refuses to start before the network, naming the variable and what stays on", () => {
      for (const name of RETIRED) {
        const r = startMain({ [name]: "0" });
        expect(r.code, name).toBe(2);
        expect(r.err, name).toContain(`${name}=0 is no longer supported:`);
        expect(r.err, name).toContain("is always on");
        expect(r.err, name).not.toMatch(/city:/);
      }
    });
    it("any other value refuses too, as a typo in a 0/1 switch always has", () => {
      for (const name of RETIRED) {
        const r = startMain({ [name]: "yes" });
        expect(r.code, name).toBe(2);
        expect(r.err, name).toContain(`${name} is retired and always on, and must be unset or 1`);
      }
    });
    it("reports every offender in one pass, so one refused start is enough", () => {
      const r = startMain({ GC_MCP_CHAT_READS: "0", GC_MCP_SEND_WAIT: "0", GC_MCP_MAIL_NOTIFY: "0", GC_MCP_VOICE_LINE: "1" });
      expect(r.code).toBe(2);
      for (const name of ["GC_MCP_CHAT_READS", "GC_MCP_SEND_WAIT", "GC_MCP_MAIL_NOTIFY"]) expect(r.err).toContain(`${name}=0 is no longer supported`);
      expect(r.err).toContain("GC_MCP_VOICE_LINE is retired and always on; remove it");
    });
    it("the voice reply budget stays a switch: 0 turns it off, anything else refuses", () => {
      expect(startMain({ GC_MCP_VOICE_REPLY_BUDGET: "0" }).err).toContain("gc-mcp: voice reply budget off");
      const r = startMain({ GC_MCP_VOICE_REPLY_BUDGET: "yes" });
      expect(r.code).toBe(2);
      expect(r.err).toContain("GC_MCP_VOICE_REPLY_BUDGET must be 0 or 1");
    });
  });
  it("refuses step-up without writes", () => {
    const r = startMain({ GC_MCP_STEPUP_TOTP: "1", GC_MCP_TOTP_SECRET_FILE: secretFile(0o600) });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/needs GC_MCP_WRITES_ENABLED=1/);
  });
  it("refuses step-up without a secret file", () => {
    const r = startMain({ GC_MCP_STEPUP_TOTP: "1", GC_MCP_WRITES_ENABLED: "1" });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/needs GC_MCP_TOTP_SECRET_FILE/);
  });
  it("refuses a group- or world-readable secret file and does not print the secret", () => {
    const f = secretFile(0o644);
    const r = startMain({ GC_MCP_STEPUP_TOTP: "1", GC_MCP_WRITES_ENABLED: "1", GC_MCP_TOTP_SECRET_FILE: f });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/group or other permissions/);
    expect(r.err).not.toContain(fs.readFileSync(f, "utf8").trim());
  });
  it("refuses an idle timeout longer than the hard maximum", () => {
    const r = startMain({ GC_MCP_STEPUP_TOTP: "1", GC_MCP_WRITES_ENABLED: "1", GC_MCP_TOTP_SECRET_FILE: secretFile(0o600), GC_MCP_STEPUP_IDLE_SECONDS: "7200", GC_MCP_STEPUP_MAX_SECONDS: "3600" });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/must be at most GC_MCP_STEPUP_MAX_SECONDS/);
  });
  it("refuses GC_MCP_SHELL=1 without step-up, and a bad shell directory", () => {
    const r = startMain({ GC_MCP_WRITES_ENABLED: "1", GC_MCP_SHELL: "1" });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/GC_MCP_SHELL=1 needs GC_MCP_STEPUP_TOTP=1/);
    const bad = startMain({ GC_MCP_STEPUP_TOTP: "1", GC_MCP_WRITES_ENABLED: "1", GC_MCP_TOTP_SECRET_FILE: secretFile(0o600), GC_MCP_SHELL: "1", GC_MCP_SHELL_CWD: "/nonexistent-gc-mcp-dir" });
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/GC_MCP_SHELL_CWD .* is not an existing directory/);
  });
  it("with shell and step-up on, announces both", () => {
    const r = startMain({ GC_MCP_STEPUP_TOTP: "1", GC_MCP_WRITES_ENABLED: "1", GC_MCP_TOTP_SECRET_FILE: secretFile(0o600), GC_MCP_SHELL: "1", GC_MCP_SHELL_CWD: tmp() });
    expect(r.err).toMatch(/SHELL ON \(run_command as \S+ in \/.*; needs an unlock\)/);
    expect(r.err).toMatch(/STEP-UP ON/);
  });
  it("with step-up unset, gets past configuration exactly as before (it fails only on the unreachable supervisor)", () => {
    const r = startMain({ GC_MCP_WRITES_ENABLED: "1" });
    expect(r.err).not.toMatch(/STEP-UP|STEPUP|TOTP|SHELL/);
    expect(r.err).toMatch(/WRITES ENABLED/);
  });
  it("with valid settings, announces step-up and the lock file (and never the secret)", () => {
    const f = secretFile(0o600);
    const r = startMain({ GC_MCP_STEPUP_TOTP: "1", GC_MCP_WRITES_ENABLED: "1", GC_MCP_TOTP_SECRET_FILE: f });
    expect(r.err).toMatch(/STEP-UP ON \(spoken TOTP; idle 1800s, hard 14400s\)\. Lock all: .*STEPUP_LOCK/);
    expect(r.err).not.toContain(fs.readFileSync(f, "utf8").trim());
  });
});

describe("totp-enroll", () => {
  const enroll = (args: string[]) => spawnSync(process.execPath, [path.join(OUT, "totp-enroll.js"), ...args], { encoding: "utf8", cwd: ROOT, timeout: 20_000 });
  it("--out creates a 0600 secret and prints its otpauth URI and a QR code; it never overwrites", () => {
    const f = path.join(tmp(), "sub", "totp");
    const r = enroll(["--out", f, "--issuer", "Gas City GC2"]);
    expect(r.status).toBe(0);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    const secret = loadTotpSecret(f);
    expect(r.stdout).toContain(`otpauth://totp/Gas%20City%20GC2:owner?secret=${base32Encode(secret)}&issuer=Gas+City+GC2&algorithm=SHA1&digits=6&period=30`);
    expect(r.stdout).toMatch(/[▄▀█]/);
    const again = enroll(["--out", f]);
    expect(again.status).toBe(2);
    expect(again.stderr).toMatch(/already exists/);
    expect(loadTotpSecret(f).equals(secret)).toBe(true);
  });
  it("--show prints an existing secret again; bad arguments print usage", () => {
    const f = path.join(tmp(), "totp");
    enroll(["--out", f]);
    const r = enroll(["--show", f]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(base32Encode(loadTotpSecret(f)));
    expect(enroll(["--out"]).stderr).toMatch(/usage/);
    expect(enroll(["--show", f, "--issuer", "<script>"]).stderr).toMatch(/--issuer and --account/);
  });
});

describe("gc-mcp startup with GC_MCP_NOTICE_PACING", () => {
  it("with notices on, unset is one, inline is inline, and the startup line says which", () => {
    expect(startMain({ GC_MCP_ATTENTION_NOTICES: "1" }).err).toContain("gc-mcp: notice pacing one");
    expect(startMain({ GC_MCP_ATTENTION_NOTICES: "1", GC_MCP_NOTICE_PACING: "one" }).err).toContain("gc-mcp: notice pacing one");
    expect(startMain({ GC_MCP_ATTENTION_NOTICES: "1", GC_MCP_NOTICE_PACING: "inline" }).err).toContain("gc-mcp: notice pacing inline");
  });
  it("without notices the flag has no effect and the line says off", () => {
    const r = startMain({ GC_MCP_NOTICE_PACING: "inline" });
    expect(r.err).toContain("GC_MCP_NOTICE_PACING has no effect while attention notices are off");
    expect(r.err).toContain("gc-mcp: notice pacing off");
    expect(startMain({}).err).not.toContain("GC_MCP_NOTICE_PACING has no effect");
  });
  it("all is not built yet and any other value refuses to start", () => {
    const all = startMain({ GC_MCP_ATTENTION_NOTICES: "1", GC_MCP_NOTICE_PACING: "all" });
    expect(all.code).toBe(2);
    expect(all.err).toContain("GC_MCP_NOTICE_PACING=all is not built yet");
    for (const bad of ["ONE", "two", "1"]) {
      const r = startMain({ GC_MCP_ATTENTION_NOTICES: "1", GC_MCP_NOTICE_PACING: bad });
      expect(r.code, bad).toBe(2);
      expect(r.err, bad).toContain("GC_MCP_NOTICE_PACING must be one or inline");
    }
  });
});
