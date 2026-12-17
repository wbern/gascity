// run_command (GC_MCP_SHELL=1, only together with GC_MCP_STEPUP_TOTP=1): one arbitrary command as the server's own user, through
// a non-interactive /bin/sh -c, in a configured directory, with no stdin, a hard timeout that kills the command's whole process
// group, and stdout and stderr capped together. The owner accepted this risk because the account has no sudo password.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SHELL_TIMEOUT_MS = 120_000;
export const SHELL_MAX_OUTPUT_BYTES = 64 * 1024;
export const SHELL_MAX_COMMAND = 8000;
export const SHELL_KILL_GRACE_MS = 2000;
export const SHELL_MAX_CONCURRENT = 2;
export const SHELL_DRAIN_MS = 250;
const SHELL = "/bin/sh";

export interface ShellSettings { cwd: string; timeoutMs?: number; killGraceMs?: number; maxConcurrent?: number }
export interface ShellResult { exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean; truncated: boolean; stdout: string; stderr: string; ms: number }

type Env = Record<string, string | undefined>;
/** Shell settings from the environment, or undefined when GC_MCP_SHELL is unset or 0. Throws on any invalid setting. */
export function shellFromEnv(env: Env): ShellSettings | undefined {
  const on = env.GC_MCP_SHELL;
  if (on === undefined || on === "" || on === "0") return undefined;
  if (on !== "1") throw new Error(`GC_MCP_SHELL must be 0 or 1, got ${JSON.stringify(on).slice(0, 20)}`);
  if (env.GC_MCP_STEPUP_TOTP !== "1") throw new Error("GC_MCP_SHELL=1 needs GC_MCP_STEPUP_TOTP=1: the shell is only reachable through a spoken-code unlock");
  const cwd = env.GC_MCP_SHELL_CWD || os.homedir();
  if (!path.isAbsolute(cwd)) throw new Error("GC_MCP_SHELL_CWD must be an absolute path");
  let st: fs.Stats;
  try { st = fs.statSync(cwd); } catch { throw new Error(`GC_MCP_SHELL_CWD ${cwd} is not an existing directory`); }
  if (!st.isDirectory()) throw new Error(`GC_MCP_SHELL_CWD ${cwd} is not an existing directory`);
  return { cwd };
}

/** The command's environment: the server's, without any GC_MCP_* setting (hashes, secret paths). */
function commandEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GC_MCP_")));
}

export class ShellRunner {
  private running = 0;
  constructor(private o: ShellSettings) {}
  get cwd(): string { return this.o.cwd; }
  get timeoutMs(): number { return this.o.timeoutMs ?? SHELL_TIMEOUT_MS; }
  /** True while the concurrency limit is reached: a run() now would be refused. */
  get full(): boolean { return this.running >= (this.o.maxConcurrent ?? SHELL_MAX_CONCURRENT); }

  /**
   * Runs `command`. Rejects (running nothing) when the concurrency limit is reached or the spawn fails. Otherwise it resolves once the shell
   * has exited and its output is drained: at most SHELL_DRAIN_MS after the exit, so a process that escaped the group (setsid) and still holds
   * the pipe cannot hold the call open. Whatever is left in the command's process group is killed when the shell exits.
   */
  run(command: string): Promise<ShellResult> {
    if (this.full) return Promise.reject(new Error("another command is already running; try again when it finishes"));
    const t0 = Date.now();
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try { child = spawn(SHELL, ["-c", command], { cwd: this.o.cwd, env: commandEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true }); }
    catch (e) { return Promise.reject(e); }
    this.running++;
    return new Promise<ShellResult>((resolve, reject) => {
      const out: Buffer[] = [], err: Buffer[] = [];
      let used = 0, truncated = false, timedOut = false, settled = false;
      let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      let hard: NodeJS.Timeout | undefined, drain: NodeJS.Timeout | undefined;
      const killGroup = (sig: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, sig); } catch { /* already gone */ } };
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup("SIGTERM");
        hard = setTimeout(() => killGroup("SIGKILL"), this.o.killGraceMs ?? SHELL_KILL_GRACE_MS);
      }, this.timeoutMs);
      const finish = (f: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer); clearTimeout(hard); clearTimeout(drain);
        this.running--;
        f();
      };
      // early: the drain deadline, not end of output, settled the call, so output may be missing: it is flagged as truncated.
      const result = (early: boolean) => finish(() => {
        if (early) truncated = true;
        child.stdout?.destroy(); child.stderr?.destroy();
        resolve({ exitCode: timedOut ? null : exit?.code ?? null, signal: exit?.signal ?? null, timedOut, truncated, stdout: decode(out), stderr: decode(err), ms: Date.now() - t0 });
      });
      child.on("error", (e) => { killGroup("SIGKILL"); finish(() => reject(e)); });
      const take = (into: Buffer[]) => (chunk: Buffer) => {
        const room = SHELL_MAX_OUTPUT_BYTES - used;
        if (room <= 0) { truncated = true; return; }        // keep draining so the command never blocks on a full pipe
        const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
        if (part.length < chunk.length) truncated = true;
        into.push(part); used += part.length;
      };
      // null only when the spawn already failed (EMFILE); the 'error' event then rejects with the real cause.
      child.stdout?.on("data", take(out));
      child.stderr?.on("data", take(err));
      child.on("exit", (code, signal) => {
        exit = { code, signal };
        clearTimeout(timer); clearTimeout(hard);                // it exited on its own: a timeout can no longer apply
        killGroup("SIGKILL");                                   // the command's own group: background jobs end with it
        drain = setTimeout(() => result(true), SHELL_DRAIN_MS); // an escaped process may still hold the pipe
      });
      child.on("close", () => { if (exit) result(false); });
    });
  }
}

/** UTF-8 text; a multi-byte character cut by the cap becomes U+FFFD instead of breaking the reply. */
const decode = (parts: Buffer[]) => Buffer.concat(parts).toString("utf8");
