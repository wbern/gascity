// run_command (gcw-c4rbn S2): an arbitrary shell command as the server's user, only behind an active step-up unlock.
import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ShellRunner, shellFromEnv, descendants, groupsToKill, SHELL_TIMEOUT_MS, SHELL_MAX_OUTPUT_BYTES } from "../src/shell.js";
import { SHELL_AUDIT_CLIP } from "../src/shell-tools.js";
import { redactText } from "../src/redact.js";
import { base32Encode, totp, LOCKED_TEXT } from "../src/stepup.js";
import { boot, CB, CLAUDE, GPT, GPT_CB, type Booted } from "./fixtures/e2e.js";

const dirs: string[] = [];
const tmp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-sh-"))); dirs.push(d); return d; };
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitUntil = async (f: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await new Promise((r) => setTimeout(r, 25)); } return f(); };

describe("ShellRunner", () => {
  it("runs a command with /bin/sh -c in the configured directory, with no stdin, and reports the exit code", async () => {
    const cwd = tmp();
    const r = await new ShellRunner({ cwd }).run("pwd; echo out; echo err >&2; read x || echo no-stdin; exit 3");
    expect(r).toMatchObject({ exitCode: 3, timedOut: false, truncated: false });
    expect(r.stdout).toBe(`${cwd}\nout\nno-stdin\n`);
    expect(r.stderr).toBe("err\n");
  });
  it("is non-interactive and does not leak gc-mcp settings into the command's environment", async () => {
    process.env.GC_MCP_OWNER_HASH_TEST_LEAK = "scrypt1$leak";
    try {
      const r = await new ShellRunner({ cwd: tmp() }).run("case $- in *i*) echo interactive;; *) echo batch;; esac; env | grep -c '^GC_MCP_' || true");
      expect(r.stdout).toBe("batch\n0\n");
    } finally { delete process.env.GC_MCP_OWNER_HASH_TEST_LEAK; }
  });
  it(`kills the whole process group at the timeout (production: ${SHELL_TIMEOUT_MS / 1000} s)`, async () => {
    const dir = tmp();
    const t0 = Date.now();
    const r = await new ShellRunner({ cwd: dir, timeoutMs: 400 }).run("sleep 30 & echo $! > child.pid; sleep 30");
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(Date.now() - t0).toBeLessThan(5000);
    const child = Number(fs.readFileSync(path.join(dir, "child.pid"), "utf8"));
    expect(await waitUntil(() => !alive(child))).toBe(true);
  });
  it("a process that ignores SIGTERM is still killed", async () => {
    const dir = tmp();
    const r = await new ShellRunner({ cwd: dir, timeoutMs: 300, killGraceMs: 200 }).run("trap '' TERM; echo $$ > me.pid; while :; do sleep 1; done");
    expect(r.timedOut).toBe(true);
    expect(await waitUntil(() => !alive(Number(fs.readFileSync(path.join(dir, "me.pid"), "utf8"))))).toBe(true);
  });
  it(`caps stdout and stderr together at ${SHELL_MAX_OUTPUT_BYTES} bytes and says so`, async () => {
    const r = await new ShellRunner({ cwd: tmp() }).run("head -c 200000 /dev/zero | tr '\\0' a; head -c 1000 /dev/zero | tr '\\0' b >&2");
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.stdout) + Buffer.byteLength(r.stderr)).toBeLessThanOrEqual(SHELL_MAX_OUTPUT_BYTES);
    expect(r.exitCode).toBe(0);
  });
  it("refuses more than the concurrency limit at once", async () => {
    const sh = new ShellRunner({ cwd: tmp(), maxConcurrent: 1 });
    const first = sh.run("sleep 0.3");
    await expect(sh.run("true")).rejects.toThrow(/already running/);
    await first;
    expect((await sh.run("true")).exitCode).toBe(0);
  });
});

describe("configuration from the environment", () => {
  it("unset means off; on needs step-up; the directory must exist and be absolute", () => {
    expect(shellFromEnv({})).toBeUndefined();
    expect(shellFromEnv({ GC_MCP_SHELL: "0" })).toBeUndefined();
    expect(() => shellFromEnv({ GC_MCP_SHELL: "true" })).toThrow(/0 or 1/);
    expect(() => shellFromEnv({ GC_MCP_SHELL: "1" })).toThrow(/GC_MCP_STEPUP_TOTP=1/);
    expect(() => shellFromEnv({ GC_MCP_SHELL: "1", GC_MCP_STEPUP_TOTP: "0" })).toThrow(/GC_MCP_STEPUP_TOTP=1/);
    expect(shellFromEnv({ GC_MCP_SHELL: "1", GC_MCP_STEPUP_TOTP: "1" })).toEqual({ cwd: os.homedir() });
    const d = tmp();
    expect(shellFromEnv({ GC_MCP_SHELL: "1", GC_MCP_STEPUP_TOTP: "1", GC_MCP_SHELL_CWD: d })).toEqual({ cwd: d });
    expect(() => shellFromEnv({ GC_MCP_SHELL: "1", GC_MCP_STEPUP_TOTP: "1", GC_MCP_SHELL_CWD: "relative/dir" })).toThrow(/absolute/);
    expect(() => shellFromEnv({ GC_MCP_SHELL: "1", GC_MCP_STEPUP_TOTP: "1", GC_MCP_SHELL_CWD: path.join(d, "missing") })).toThrow(/directory/);
  });
});

// ---------------------------------------------------------------- end to end: gating, privileged activity, audit
const SECRET = Buffer.from("0123456789abcdefghij");
const T0 = 1_800_000_000_000;
const MIN = 60_000;
let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; });
async function start(shellCwd = tmp(), over: Record<string, unknown> = {}) {
  let t = T0;
  s = await boot({ writes: { enabled: true }, stepup: { secret: SECRET }, shell: { cwd: shellCwd, ...over }, now: () => t, callsPerMinute: 1000 });
  return { s, code: () => totp(SECRET, Math.floor(t / 1000)), adv: (ms: number) => { t += ms; }, cwd: shellCwd };
}
const text = (r: { content: { text: string }[] }) => r.content[0].text;

describe("run_command end to end", () => {
  it("is refused (and runs nothing) until unlocked, then runs; the audit has the full command and exit code, never the output", async () => {
    const { s, code, cwd } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const cmd = "touch ran.flag; echo SECRET-LOOKING-OUTPUT-42; exit 7";
    const locked = await s.call(tok, "run_command", { command: cmd });
    expect(text(locked)).toBe(LOCKED_TEXT);
    expect(locked.structuredContent).toMatchObject({ ran: false, reason: "not_unlocked" });
    expect(fs.existsSync(path.join(cwd, "ran.flag"))).toBe(false);
    await s.call(tok, "unlock", { code: code() });
    const r = await s.call(tok, "run_command", { command: cmd });
    expect(r.structuredContent).toMatchObject({ ran: true, exit_code: 7, timed_out: false, truncated: false, stdout: "SECRET-LOOKING-OUTPUT-42\n" });
    expect(fs.existsSync(path.join(cwd, "ran.flag"))).toBe(true);
    const lines = s.audit().filter((e) => e.kind === "write" && e.intent === "run_command");
    expect(s.audit().filter((e) => e.note === "stepup write_refused_not_unlocked" && e.intent === "run_command")).toHaveLength(1);
    expect(lines.map((e) => e.result)).toEqual(["not_unlocked", "started", "exit:7"]);
    expect(lines[2]).toMatchObject({ kind: "write", command: cmd, target: "shell", ok: true });
    const raw = fs.readFileSync(path.join(s.dir, "audit.jsonl"), "utf8");
    expect(raw).not.toContain("SECRET-LOOKING-OUTPUT-42\\n");
    expect(raw.split("SECRET-LOOKING-OUTPUT-42").length - 1).toBe(3);   // in the three command lines, never as output
  });
  it("is visible only to gc:write tokens, and a ChatGPT unlock does not let Claude run commands", async () => {
    const { s, code } = await start();
    const read = (await s.login(CLAUDE, CB, "gc:read")).token.access_token;
    expect((await s.tools(read)).map((t: any) => t.name)).not.toContain("run_command");
    const claude = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const gpt = (await s.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token;
    const tool = (await s.tools(claude)).find((t: any) => t.name === "run_command");
    expect(tool.annotations).toMatchObject({ destructiveHint: true, openWorldHint: true });
    await s.call(gpt, "unlock", { code: code() });
    expect(text(await s.call(claude, "run_command", { command: "true" }))).toBe(LOCKED_TEXT);
    expect((await s.call(gpt, "run_command", { command: "true" })).structuredContent).toMatchObject({ ran: true, exit_code: 0 });
  });
  it("a command that ran counts as privileged activity and resets the idle timeout", async () => {
    const { s, code, adv } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    adv(29 * MIN);
    expect((await s.call(tok, "run_command", { command: "exit 1" })).structuredContent.ran).toBe(true);
    adv(29 * MIN);
    expect((await s.call(tok, "run_command", { command: "true" })).structuredContent.ran).toBe(true);
    expect((await s.call(tok, "unlock_status", {})).structuredContent.idle_remaining_s).toBe(1800);
  });
  it("the WRITES_DISABLED kill switch stops it", async () => {
    const { s, code } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    fs.writeFileSync(path.join(s.dir, "WRITES_DISABLED"), "");
    const r = await s.rpc(tok, "tools/call", { name: "run_command", arguments: { command: "true" } });
    expect(!!(r.error || r.result?.isError || r.result?.structuredContent?.ran === false)).toBe(true);
  });
  it("redacts secrets (including the TOTP secret itself) from what it returns, best effort", async () => {
    const { s, code, cwd } = await start();
    fs.writeFileSync(path.join(cwd, "leak.txt"), `${base32Encode(SECRET)}\nghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4"}\n`);
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    const r = await s.call(tok, "run_command", { command: "cat leak.txt" });
    expect(r.structuredContent.stdout).not.toContain(base32Encode(SECRET));
    expect(r.structuredContent.stdout).not.toContain("ghp_A1b2");
    expect(r.structuredContent.stdout).toContain("[redacted]");
  });
  it("a timed-out command is reported and audited as a timeout", async () => {
    const { s, code } = await start(undefined, { timeoutMs: 300 });
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    const r = await s.call(tok, "run_command", { command: "sleep 10" });
    expect(r.structuredContent).toMatchObject({ ran: true, timed_out: true, exit_code: null });
    expect(text(r)).toMatch(/stopped after/);
    expect(s.audit().filter((e) => e.kind === "write" && e.intent === "run_command").at(-1).result).toBe("timeout");
  });
  it("rejects an empty command or one with a NUL byte without running anything", async () => {
    const { s, code } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    const r = await s.rpc(tok, "tools/call", { name: "run_command", arguments: { command: "echo a\u0000b" } });
    expect(r.result?.structuredContent?.ran === false || !!r.error || !!r.result?.isError).toBe(true);
  });
  it("cannot be configured without step-up", async () => {
    await expect(boot({ writes: { enabled: true }, shell: { cwd: tmp() } })).rejects.toThrow(/step-up/);
  });
});

describe("second review findings", () => {
  it("[R2-3] a command that leaves a setsid child holding the output pipe still settles, and frees its slot", async () => {
    const dir = tmp();
    const sh = new ShellRunner({ cwd: dir, timeoutMs: 300, killGraceMs: 200, maxConcurrent: 1 });
    const t0 = Date.now();
    // the shell waits until the daemon has detached (its pid file exists) so the group kill on exit cannot win the race
    const r = await sh.run("setsid sh -c 'echo $$ > daemon.tmp; mv daemon.tmp daemon.pid; sleep 5' & while [ ! -s daemon.pid ]; do sleep 0.01; done; echo started");
    expect(alive(Number(fs.readFileSync(path.join(dir, "daemon.pid"), "utf8")))).toBe(true);   // it escaped the group and still holds the pipe
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r).toMatchObject({ exitCode: 0, timedOut: false, stdout: "started\n" });
    expect((await sh.run("true")).exitCode).toBe(0);
    const pid = Number(fs.readFileSync(path.join(dir, "daemon.pid"), "utf8"));
    if (alive(pid)) process.kill(pid, "SIGKILL");
  });
  it("[R2-5] background jobs left in the command's process group are killed when it exits", async () => {
    const dir = tmp();
    const r = await new ShellRunner({ cwd: dir }).run("sleep 30 >/dev/null 2>&1 & echo $! > bg.pid");
    expect(r.exitCode).toBe(0);
    expect(await waitUntil(() => !alive(Number(fs.readFileSync(path.join(dir, "bg.pid"), "utf8"))))).toBe(true);
  });
  it("[R2-4] a spawn that fails does not leak the concurrency slot", async () => {
    const dir = tmp();
    const sh = new ShellRunner({ cwd: path.join(dir, "file-not-dir"), maxConcurrent: 1 });
    fs.writeFileSync(path.join(dir, "file-not-dir"), "");
    await expect(sh.run("true")).rejects.toThrow();
    await expect(sh.run("true")).rejects.toThrow(/ENOTDIR|ENOENT|spawn/);   // not "already running"
  });
  it("[R2-2] the command is audited BEFORE it runs, so a command that kills the server is still on record", async () => {
    const { s, code, cwd } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    let seenDuringRun: any[] = [];
    fs.writeFileSync(path.join(cwd, "probe.sh"), "sleep 0.3\n");
    const pending = s.call(tok, "run_command", { command: "sh probe.sh; exit 4" });
    await new Promise((r) => setTimeout(r, 150));
    seenDuringRun = s.audit().filter((e) => e.kind === "write" && e.intent === "run_command");
    await pending;
    expect(seenDuringRun.map((e) => e.result)).toEqual(["started"]);
    expect(seenDuringRun[0]).toMatchObject({ command: "sh probe.sh; exit 4", ok: true });
    expect(s.audit().filter((e) => e.kind === "write" && e.intent === "run_command").map((e) => e.result)).toEqual(["started", "exit:4"]);
  });
});

describe("third review findings", () => {
  it("[R3-1] a command that exits just before the timeout, with an escaped child holding the pipe, is reported by its exit code, not as a timeout", async () => {
    const dir = tmp();
    const r = await new ShellRunner({ cwd: dir, timeoutMs: 400 }).run("setsid sh -c 'echo $$ > d.tmp; mv d.tmp d.pid; sleep 3' & while [ ! -s d.pid ]; do sleep 0.01; done; sleep 0.3; exit 0");
    expect(r).toMatchObject({ timedOut: false, exitCode: 0 });
    const pid = Number(fs.readFileSync(path.join(dir, "d.pid"), "utf8")); if (alive(pid)) process.kill(pid, "SIGKILL");
  });
  it("[R3-3] output cut short by the drain deadline is flagged as truncated, never silently incomplete", async () => {
    const dir = tmp();
    const r = await new ShellRunner({ cwd: dir }).run("setsid sh -c 'echo $$ > d.tmp; mv d.tmp d.pid; sleep 3; echo late' & while [ ! -s d.pid ]; do sleep 0.01; done; echo early");
    expect(r.stdout).toBe("early\n");
    expect(r.truncated).toBe(true);
    const pid = Number(fs.readFileSync(path.join(dir, "d.pid"), "utf8")); if (alive(pid)) process.kill(pid, "SIGKILL");
    const plain = await new ShellRunner({ cwd: dir }).run("echo done");
    expect(plain.truncated).toBe(false);
  });
  it("[R3-5] at the concurrency limit nothing is recorded as started", async () => {
    const { s, code } = await start(undefined, { maxConcurrent: 1 });
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    const slow = s.call(tok, "run_command", { command: "sleep 0.4" });
    await new Promise((r) => setTimeout(r, 100));
    const busy = await s.call(tok, "run_command", { command: "echo second" });
    expect(busy.structuredContent).toMatchObject({ ran: false, reason: "busy" });
    await slow;
    const lines = s.audit().filter((e) => e.kind === "write" && e.intent === "run_command");
    expect(lines.filter((e) => e.command === "echo second").map((e) => e.result)).toEqual(["busy"]);
  });
});

// ---------------------------------------------------------------- independent review of #307/#308 (gcw-o89l6)
describe("independent review findings (gcw-o89l6)", () => {
  const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
  const shellLines = () => s!.audit().filter((e) => e.kind === "write" && e.intent === "run_command");
  const pidIn = (dir: string, f: string) => waitUntil(() => fs.existsSync(path.join(dir, f)) && fs.readFileSync(path.join(dir, f), "utf8").trim() !== "");
  const pidOf = (dir: string, f: string) => Number(fs.readFileSync(path.join(dir, f), "utf8"));
  const BASH = fs.existsSync("/bin/bash") ? "/bin/bash" : "/usr/bin/bash";
  // a program that puts a child in its own process group and stays alive: the walk must reach the job through its parent
  const NESTED_JOB = `${BASH} -c 'set -m; sleep 30 >/dev/null 2>&1 & echo $! > job.pid; wait'`;

  it("[O-1] a refused command is audited as a clipped prefix plus a sha256, so refusals cannot flush the audit history", async () => {
    const { s, code } = await start();
    const read = (await s.login(CLAUDE, CB, "gc:read")).token.access_token;
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const cmd = "echo " + "A".repeat(6000) + "\u0001".repeat(1500);
    await s.call(tok, "run_command", { command: cmd });                       // not_unlocked
    await s.rpc(read, "tools/call", { name: "run_command", arguments: { command: cmd } });   // not listed for read-only; must not log in full either
    const before = fs.statSync(path.join(s.dir, "audit.jsonl")).size;
    for (let i = 0; i < 20; i++) await s.call(tok, "run_command", { command: cmd });
    expect((fs.statSync(path.join(s.dir, "audit.jsonl")).size - before) / 20).toBeLessThan(2000);   // was ~16 KB per refusal
    const refused = shellLines().filter((e) => e.result === "not_unlocked");
    expect(refused.length).toBeGreaterThanOrEqual(21);
    for (const e of refused) {
      expect(e.command.length).toBeLessThanOrEqual(SHELL_AUDIT_CLIP);
      expect(e).toMatchObject({ command: redactText(cmd).slice(0, SHELL_AUDIT_CLIP), command_sha256: sha(redactText(cmd)), length: cmd.length });
    }
  });
  it("[O-1] only the 'started' line holds the full command; the result line is clipped with the same sha256", async () => {
    const { s, code } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    const cmd = `: ${"x".repeat(500)}; exit 2`;
    await s.call(tok, "run_command", { command: cmd });
    const [started, done] = shellLines();
    expect(started).toMatchObject({ result: "started", command: redactText(cmd), command_sha256: sha(redactText(cmd)) });
    expect(done).toMatchObject({ result: "exit:2", command: redactText(cmd).slice(0, SHELL_AUDIT_CLIP), command_sha256: sha(redactText(cmd)) });
  });
  it("[O-1] the sha256 is of the REDACTED command, so the audit never holds a digest of a secret", async () => {
    const { s } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const cmd = "curl -H 'Authorization: Bearer ghp_0123456789abcdefghijklmnopqrstuvwxyzAB' https://example.invalid";
    await s.call(tok, "run_command", { command: cmd });
    const e = shellLines()[0];
    expect(e.command_sha256).not.toBe(sha(cmd));
    expect(JSON.stringify(e)).not.toContain("ghp_0123456789abcdefghijklmnopqrstuvwxyzAB");
  });

  it("[O-2] lock_now stops a command that is already running, with the timeout's kill, and says why", async () => {
    const { s, code, cwd } = await start(undefined, { watchMs: 20 });
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    const t0 = Date.now();
    const pending = s.call(tok, "run_command", { command: "echo $$ > me.pid; sleep 30" });
    expect(await pidIn(cwd, "me.pid")).toBe(true);
    await s.call(tok, "lock_now", {});
    const r = await pending;
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.structuredContent).toMatchObject({ ran: true, exit_code: null, timed_out: false, stopped: "unlock_ended" });
    expect(text(r)).toMatch(/stopped because the unlock ended/);
    expect(await waitUntil(() => !alive(pidOf(cwd, "me.pid")))).toBe(true);
    expect(shellLines().at(-1).result).toBe("stopped:unlock_ended");
  });
  it("[O-2] the hard cap ending mid-command (fake clock) stops it", async () => {
    const { s, code, cwd, adv } = await start(undefined, { watchMs: 20 });
    let t = (await s.login(CLAUDE, CB, "gc:read gc:write")).token;
    await s.call(t.access_token, "unlock", { code: code() });
    for (let i = 1; i <= 9; i++) {                                             // busy (idle never ends), refreshing as the 1-hour token runs out
      adv(25 * MIN);
      if (i % 2 === 0) t = await s.refresh(CLAUDE, t.refresh_token);
      expect((await s.call(t.access_token, "run_command", { command: "true" })).structuredContent.ran).toBe(true);
    }
    const tok = t.access_token;
    const pending = s.call(tok, "run_command", { command: "echo $$ > me.pid; sleep 30" });
    expect(await pidIn(cwd, "me.pid")).toBe(true);
    adv(16 * MIN);                                                             // 4h01m after the unlock
    const r = await pending;
    expect(r.structuredContent).toMatchObject({ ran: true, stopped: "unlock_ended" });
    expect(await waitUntil(() => !alive(pidOf(cwd, "me.pid")))).toBe(true);
    expect(s.audit().some((e) => e.note === "stepup expired_hard")).toBe(true);
  });
  it("[O-2] idle expiry and the STEPUP_LOCK control file stop it too", async () => {
    const { s, code, cwd, adv } = await start(undefined, { watchMs: 20 });
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    const idle = s.call(tok, "run_command", { command: "echo $$ > idle.pid; sleep 30" });
    expect(await pidIn(cwd, "idle.pid")).toBe(true);
    adv(31 * MIN);
    expect((await idle).structuredContent).toMatchObject({ stopped: "unlock_ended" });
    expect(s.audit().some((e) => e.note === "stepup expired_idle")).toBe(true);
    adv(30_000);
    await s.call(tok, "unlock", { code: code() });
    const file = s.call(tok, "run_command", { command: "echo $$ > file.pid; sleep 30" });
    expect(await pidIn(cwd, "file.pid")).toBe(true);
    fs.writeFileSync(path.join(s.dir, "STEPUP_LOCK"), "");
    expect((await file).structuredContent).toMatchObject({ stopped: "unlock_ended" });
    expect(await waitUntil(() => !alive(pidOf(cwd, "file.pid")))).toBe(true);
  });
  it("[O-2] another grant's unlock ending does not stop this grant's command", async () => {
    const { s, code, cwd } = await start(undefined, { watchMs: 20 });
    const claude = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(claude, "unlock", { code: code() });
    const r = await s.call(claude, "run_command", { command: "sleep 0.3; echo $$ > ok.pid; exit 5" });
    expect(r.structuredContent).toMatchObject({ ran: true, exit_code: 5 });
    expect(r.structuredContent.stopped).toBeUndefined();
    expect(fs.existsSync(path.join(cwd, "ok.pid"))).toBe(true);
  });

  it("[O-3] descendants: children by parent, then whole process groups they lead, never this server or its group", () => {
    const self = process.pid, mine = 99;
    const rows = [
      { pid: self, ppid: 1, pgid: mine },
      { pid: 100, ppid: self, pgid: 100 },      // the shell (detached: its own group)
      { pid: 101, ppid: 100, pgid: 100 },       // a plain child
      { pid: 200, ppid: 100, pgid: 200 },       // set -m job: its own group
      { pid: 201, ppid: 200, pgid: 200 },
      { pid: 300, ppid: 1, pgid: 200 },         // reparented, still in the job's group
      { pid: 400, ppid: 1, pgid: 400 },         // unrelated
      { pid: 500, ppid: 100, pgid: mine },      // claims the server's group: the pid is killed, the group never
    ];
    expect([...descendants([100], rows)].sort((a, b) => a - b)).toEqual([101, 200, 201, 300, 500]);
    expect(groupsToKill(descendants([100], rows), rows, mine)).toEqual([200]);
  });
  // macOS's /bin/sh is bash, which honours set -m without a terminal (Linux's dash refuses it): bash stands in for it here.
  it("[O-3] a job in its own process group (set -m) does not outlive a command that exits at once (the reviewer's reproduction)", async () => {
    const dir = tmp();
    const r = await new ShellRunner({ cwd: dir, shell: BASH }).run("set -m; sleep 30 >/dev/null 2>&1 & echo $! > job.pid; echo started");
    expect(r).toMatchObject({ exitCode: 0, stdout: "started\n" });
    expect(await waitUntil(() => !alive(pidOf(dir, "job.pid")))).toBe(true);
  });
  it("[O-3] ... nor a timeout, and the exit code and output of the command are unchanged by the cleanup", async () => {
    const dir = tmp();
    const r = await new ShellRunner({ cwd: dir, timeoutMs: 400, killGraceMs: 200 }).run(NESTED_JOB);
    expect(r.timedOut).toBe(true);
    expect(await waitUntil(() => !alive(pidOf(dir, "job.pid")))).toBe(true);
    const plain = await new ShellRunner({ cwd: dir }).run("echo hi; exit 9");
    expect(plain).toMatchObject({ exitCode: 9, stdout: "hi\n", stderr: "" });
  });
  it("[O-3] ... nor a lock", async () => {
    const { s, code, cwd } = await start(undefined, { watchMs: 20 });
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    const pending = s.call(tok, "run_command", { command: NESTED_JOB });
    expect(await pidIn(cwd, "job.pid")).toBe(true);
    await s.call(tok, "lock_now", {});
    await pending;
    expect(await waitUntil(() => !alive(pidOf(cwd, "job.pid")))).toBe(true);
  });

  it("[O-4] a timed-out or signalled command does not reset the idle timeout; one that exited by itself does", async () => {
    const { s, code, adv } = await start(undefined, { timeoutMs: 300 });
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    adv(20 * MIN);
    expect((await s.call(tok, "run_command", { command: "sleep 10" })).structuredContent.timed_out).toBe(true);
    expect((await s.call(tok, "unlock_status", {})).structuredContent.idle_remaining_s).toBe(600);
    expect((await s.call(tok, "run_command", { command: "kill -9 $$" })).structuredContent).toMatchObject({ exit_code: null, signal: "SIGKILL" });
    expect((await s.call(tok, "unlock_status", {})).structuredContent.idle_remaining_s).toBe(600);
    expect((await s.call(tok, "run_command", { command: "exit 3" })).structuredContent.exit_code).toBe(3);
    expect((await s.call(tok, "unlock_status", {})).structuredContent.idle_remaining_s).toBe(1800);
  });
});

// gcw-e2p74 H1: the "started" audit line is a precondition. On develop a failed append threw and the command did not run; it must not run unrecorded now either.
describe("run_command needs its audit record (disk full)", () => {
  it("refuses when the started line cannot be written, runs again once it can, and a failing closing line keeps the real exit code", async () => {
    const { s, code, cwd } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    const real = fs.appendFileSync;
    let mode: "fail" | "ok" | "after-started" = "fail", startedSeen = false;
    const spy = vi.spyOn(fs, "appendFileSync").mockImplementation(((f: fs.PathOrFileDescriptor, d: string | Uint8Array, o?: fs.WriteFileOptions) => {
      if (String(f).endsWith("audit.jsonl")) {
        if (mode === "fail" || (mode === "after-started" && startedSeen)) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        if (mode === "after-started" && String(d).includes('"started"')) startedSeen = true;
      }
      return real(f, d, o);
    }) as typeof fs.appendFileSync);
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const refused = await s.call(tok, "run_command", { command: "touch ran.flag; exit 7" });
      expect(refused.structuredContent).toMatchObject({ ran: false, reason: "audit_unsaved" });
      expect(text(refused)).toBe("I did not run it: the audit record could not be saved because the disk is full.");
      expect(fs.existsSync(path.join(cwd, "ran.flag"))).toBe(false);          // the runner was never called
      mode = "ok";
      const ran = await s.call(tok, "run_command", { command: "touch ran.flag; exit 7" });   // recovers with no restart
      expect(ran.structuredContent).toMatchObject({ ran: true, exit_code: 7 });
      expect(fs.existsSync(path.join(cwd, "ran.flag"))).toBe(true);
      mode = "after-started";
      const closing = await s.call(tok, "run_command", { command: "exit 5" });      // started is written, the closing line fails
      expect(closing.structuredContent).toMatchObject({ ran: true, exit_code: 5 });
    } finally { spy.mockRestore(); vi.restoreAllMocks(); }
  });
});
