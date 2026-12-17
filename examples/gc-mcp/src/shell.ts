// run_command (GC_MCP_SHELL=1, only together with GC_MCP_STEPUP_TOTP=1): one arbitrary command as the server's own user, through
// a non-interactive /bin/sh -c, in a configured directory, with no stdin, a hard timeout that kills the command's whole process
// group, and stdout and stderr capped together. The owner accepted this risk because the account has no sudo password.
// A job that left the command's process group (`set -m`, or a program that calls setpgid) is still killed: the shell's own jobs by an
// EXIT trap run before the command, and every descendant (and every process group a descendant leads) by a process-tree walk at a
// timeout or when the unlock ends. NOT caught: a process that daemonises itself (setsid, or a double fork whose middle process has
// exited), a command that replaces the EXIT trap or execs, and a job orphaned by a child program that exited before the walk. The
// same user can always do that; see doc/gc-mcp-deployment.md (residual risks).
import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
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
/** How often a running command checks that the unlock it started under is still active. */
export const SHELL_WATCH_MS = 1000;
const SHELL = "/bin/sh";
const KILL_ROUNDS = 5;
// Prepended to every command: when the shell exits by itself, kill its own background jobs and the process groups they lead
// (`set -m` gives each job its own group, which the group kill on exit cannot reach). kill(1) errors are silenced.
const EXIT_TRAP = `trap 'for __gcmcp_j in $(jobs -p); do kill -9 -- "-$__gcmcp_j" "$__gcmcp_j"; done 2>/dev/null' EXIT`;

/**
 * cwd: where the command runs. shell: the POSIX shell (default /bin/sh; not configurable from the environment; tests use bash
 * to get macOS's /bin/sh behaviour on Linux). watchMs: see SHELL_WATCH_MS.
 */
export interface ShellSettings { cwd: string; timeoutMs?: number; killGraceMs?: number; maxConcurrent?: number; watchMs?: number; shell?: string }
/** timedOut: stopped at the timeout. stopped: stopped because the caller aborted it (its unlock ended). exitCode is null for both. */
export interface ShellResult { exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stopped: boolean; truncated: boolean; stdout: string; stderr: string; ms: number }

export interface PsRow { pid: number; ppid: number; pgid: number }

/**
 * Every process below `roots`: their children, transitively, plus every member of a process group led by a root or by one of those
 * processes (a job's member keeps its group when its parent exits and it is reparented). Never this server's own process.
 */
export function descendants(roots: number[], rows: PsRow[]): Set<number> {
  const inside = new Set(roots), found = new Set<number>();
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rows) {
      if (inside.has(r.pid) || r.pid === process.pid) continue;
      if (inside.has(r.ppid) || inside.has(r.pgid)) { inside.add(r.pid); found.add(r.pid); grew = true; }
    }
  }
  return found;
}

/** The process groups led by `found` processes, never the group `ownPgid` (this server's). */
export function groupsToKill(found: Set<number>, rows: PsRow[], ownPgid: number | undefined): number[] {
  return [...new Set(rows.filter((r) => found.has(r.pid) && r.pgid === r.pid && r.pgid !== ownPgid).map((r) => r.pgid))];
}

/** The process table (pid, parent, group) from ps(1); the same options on Linux and macOS. */
function psTable(): Promise<PsRow[]> {
  return new Promise((resolve, reject) => execFile("ps", ["-A", "-o", "pid=,ppid=,pgid="], { maxBuffer: 16 * 1024 * 1024 }, (e, out) => {
    if (e) return reject(e);
    resolve(out.split("\n").map((l) => l.trim().split(/\s+/).map(Number)).filter((f) => f.length === 3 && f.every(Number.isInteger)).map(([pid, ppid, pgid]) => ({ pid, ppid, pgid })));
  }));
}

const signal = (target: number, sig: NodeJS.Signals) => { try { process.kill(target, sig); } catch { /* already gone */ } };

/**
 * Signals the command's group and everything below `root` (descendants and the groups they lead), walking the process table again
 * until no new process turns up (a dying process can fork). `known` keeps what earlier walks found, so a process whose parent has
 * already exited is still reached through its group.
 */
async function killTree(root: number, sig: NodeJS.Signals, known: Set<number>): Promise<void> {
  for (let round = 0; round < KILL_ROUNDS; round++) {
    // Walk BEFORE signalling: once a parent dies its children are reparented and only their group still links them to the command.
    let rows: PsRow[];
    try { rows = await psTable(); } catch { signal(-root, sig); return; }   // no ps: the group kill is all that is possible
    const own = rows.find((r) => r.pid === process.pid)?.pgid;
    const found = descendants([root, ...known], rows);
    const fresh = [...found].filter((p) => !known.has(p));
    found.forEach((p) => known.add(p));
    signal(-root, sig);
    for (const g of groupsToKill(found, rows, own)) signal(-g, sig);
    found.forEach((p) => signal(p, sig));
    if (fresh.length === 0) return;
  }
}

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
  get watchMs(): number { return this.o.watchMs ?? SHELL_WATCH_MS; }
  /** True while the concurrency limit is reached: a run() now would be refused. */
  get full(): boolean { return this.running >= (this.o.maxConcurrent ?? SHELL_MAX_CONCURRENT); }

  /**
   * Runs `command`. Rejects (running nothing) when the concurrency limit is reached or the spawn fails. Otherwise it resolves once the shell
   * has exited and its output is drained: at most SHELL_DRAIN_MS after the exit, so a process that escaped the group (setsid) and still holds
   * the pipe cannot hold the call open. Whatever is left in the command's process group is killed when the shell exits.
   * `abort` stops it exactly like the timeout (SIGTERM to the whole tree, SIGKILL after the grace), reported as `stopped`.
   */
  run(command: string, abort?: AbortSignal): Promise<ShellResult> {
    if (this.full) return Promise.reject(new Error("another command is already running; try again when it finishes"));
    const t0 = Date.now();
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try { child = spawn(this.o.shell ?? SHELL, ["-c", `${EXIT_TRAP}\n${command}`], { cwd: this.o.cwd, env: commandEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true }); }
    catch (e) { return Promise.reject(e); }
    this.running++;
    return new Promise<ShellResult>((resolve, reject) => {
      const out: Buffer[] = [], err: Buffer[] = [];
      let used = 0, truncated = false, timedOut = false, stopped = false, settled = false;
      let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      let hard: NodeJS.Timeout | undefined, drain: NodeJS.Timeout | undefined;
      const known = new Set<number>();
      const killGroup = (sig: NodeJS.Signals) => { if (child.pid) signal(-child.pid, sig); };
      const kill = (sig: NodeJS.Signals) => { if (child.pid) void killTree(child.pid, sig, known); };
      const stop = (why: "timeout" | "abort") => {
        if (exit || timedOut || stopped) return;
        if (why === "timeout") timedOut = true; else stopped = true;
        kill("SIGTERM");
        hard = setTimeout(() => kill("SIGKILL"), this.o.killGraceMs ?? SHELL_KILL_GRACE_MS);
      };
      const onAbort = () => stop("abort");
      const timer = setTimeout(() => stop("timeout"), this.timeoutMs);
      abort?.addEventListener("abort", onAbort, { once: true });
      if (abort?.aborted) onAbort();
      const finish = (f: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer); clearTimeout(drain);
        if (!timedOut && !stopped) clearTimeout(hard);          // a stop keeps its SIGKILL round: a descendant may ignore SIGTERM
        abort?.removeEventListener("abort", onAbort);
        this.running--;
        f();
      };
      // early: the drain deadline, not end of output, settled the call, so output may be missing: it is flagged as truncated.
      const result = (early: boolean) => finish(() => {
        if (early) truncated = true;
        child.stdout?.destroy(); child.stderr?.destroy();
        resolve({ exitCode: timedOut || stopped ? null : exit?.code ?? null, signal: exit?.signal ?? null, timedOut, stopped, truncated, stdout: decode(out), stderr: decode(err), ms: Date.now() - t0 });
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
        clearTimeout(timer);                                    // it exited: a timeout can no longer apply
        if (!timedOut && !stopped) clearTimeout(hard);          // when it is being stopped, the SIGKILL round still reaches the rest of the tree
        killGroup("SIGKILL");                                   // the command's own group: background jobs end with it
        if (known.size) kill("SIGKILL");                        // and whatever a walk already found outside it
        drain = setTimeout(() => result(true), SHELL_DRAIN_MS); // an escaped process may still hold the pipe
      });
      child.on("close", () => { if (exit) result(false); });
    });
  }
}

/** UTF-8 text; a multi-byte character cut by the cap becomes U+FFFD instead of breaking the reply. */
const decode = (parts: Buffer[]) => Buffer.concat(parts).toString("utf8");
