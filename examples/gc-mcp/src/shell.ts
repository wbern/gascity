// run_command (GC_MCP_SHELL=1, only together with GC_MCP_STEPUP_TOTP=1): one arbitrary command as the server's own user, through
// a non-interactive /bin/sh -c, in a configured directory, with no stdin, a hard timeout that kills the command's whole process
// group, and stdout and stderr capped together. The owner accepted this risk because the account has no sudo password.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SHELL_TIMEOUT_MS = 120_000;
export const SHELL_MAX_OUTPUT_BYTES = 64 * 1024;
export const SHELL_MAX_COMMAND = 8000;
export const SHELL_KILL_GRACE_MS = 2000;
export const SHELL_MAX_CONCURRENT = 2;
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

  /** Runs `command`. Rejects (running nothing) when the concurrency limit is reached; otherwise resolves once the process group is gone. */
  run(command: string): Promise<ShellResult> {
    if (this.running >= (this.o.maxConcurrent ?? SHELL_MAX_CONCURRENT)) return Promise.reject(new Error("another command is already running; try again when it finishes"));
    this.running++;
    const t0 = Date.now();
    return new Promise<ShellResult>((resolve, reject) => {
      const child = spawn(SHELL, ["-c", command], { cwd: this.o.cwd, env: commandEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
      const out: Buffer[] = [], err: Buffer[] = [];
      let used = 0, truncated = false, timedOut = false, settled = false;
      const take = (into: Buffer[]) => (chunk: Buffer) => {
        const room = SHELL_MAX_OUTPUT_BYTES - used;
        if (room <= 0) { truncated = true; return; }        // keep draining so the command never blocks on a full pipe
        const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
        if (part.length < chunk.length) truncated = true;
        into.push(part); used += part.length;
      };
      child.stdout.on("data", take(out));
      child.stderr.on("data", take(err));
      const killGroup = (sig: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, sig); } catch { /* already gone */ } };
      let hard: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup("SIGTERM");
        hard = setTimeout(() => killGroup("SIGKILL"), this.o.killGraceMs ?? SHELL_KILL_GRACE_MS);
      }, this.timeoutMs);
      const done = (f: () => void) => { if (settled) return; settled = true; clearTimeout(timer); this.running--; f(); };
      child.on("error", (e) => { clearTimeout(hard); done(() => reject(e)); });
      child.on("close", (code, signal) => {
        // The shell is gone; anything it left behind in its group goes too (a timeout kills the group even when the shell exited first).
        if (timedOut) killGroup("SIGKILL");
        clearTimeout(hard);
        done(() => resolve({ exitCode: timedOut ? null : code, signal, timedOut, truncated, stdout: decode(out), stderr: decode(err), ms: Date.now() - t0 }));
      });
    });
  }
}

/** UTF-8 text; a multi-byte character cut by the cap becomes U+FFFD instead of breaking the reply. */
const decode = (parts: Buffer[]) => Buffer.concat(parts).toString("utf8");
