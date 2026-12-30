// The fake outside world of the unified send/wait tests: a clock whose sleep advances time (and lets a scripted agent act), a tmux server with real panes,
// a process table, a provider state directory, and an app booted on them.
import path from "node:path";
import { totp } from "../../src/stepup.js";
import { boot, CB, CLAUDE, type Booted } from "./e2e.js";
import { fakeServer, makePane, type FakePane } from "./fake-pane.js";
import type { FileStat, OpenFile, ReplyIO } from "../../src/provider-reply.js";
import { SID } from "./claude-transcript.js";

export const SECRET = Buffer.from("0123456789abcdefghij");
export const T0 = 1_800_000_000_000;
export const STATE = "/state/sessions";
export const text = (r: { content: { text: string }[] }) => r.content[0].text;
export const para = (i: number) => `paragraph ${String(i).padStart(3, "0")}: ${"lorem ipsum dolor sit amet ".repeat(2).trim()}.`;
export const LONG = Array.from({ length: 220 }, (_, i) => para(i));   // about 12k characters

/** The fake outside world: a clock whose sleep advances time (and lets a scripted agent act), a tmux server, a process table and a state directory. */
export function world(o: { unified?: boolean | { stateDirs: string[] }; sessions?: Partial<FakePane>[]; settleMs?: number; paced?: boolean; transcript?: boolean } = {}) {
  const clk = { t: T0, hooks: [] as ((t: number) => void)[] };
  const clock = { now: () => clk.t, sleep: async (ms: number) => { if (o.paced) await new Promise((r) => setTimeout(r, Math.min(ms, 200))); clk.t += ms; for (const h of clk.hooks) h(clk.t); } };
  const files = new Map<string, string>();
  const reads = { ps: 0, read: 0 };
  const steve = makePane("%5", 100, o.sessions?.[0]);
  const owl = makePane("%6", 200, o.sessions?.[1]);
  const srv = fakeServer([{ id: "$1", name: "codex_steve", tag: "steve", pane: steve }, { id: "$2", name: "owl", tag: "owl", pane: owl }]);
  const procs = {
    ps: async () => { reads.ps++; return "  100 1\n  101 100\n  200 1\n"; },
    readStat: async () => undefined,
    readState: async (p: string) => { reads.read++; return files.get(p); },
  };
  const agentState = (status: "busy" | "idle", at = clk.t, extra: Record<string, unknown> = {}) => files.set(`${STATE}/101.json`, JSON.stringify({ pid: 101, startedAt: T0 - 60_000, status, statusUpdatedAt: at, tmux: "x:@1.%99", sessionId: SID, cwd: "/work/project", kind: "interactive", ...extra }));
  const tr = fakeTranscripts(clk);
  const unified = o.unified === false ? undefined : { stateDirs: typeof o.unified === "object" ? o.unified.stateDirs : [STATE], settleMs: o.settleMs ?? 6000, procs, ...(o.transcript ? { replySource: "transcript" as const, replyIO: tr.io } : {}) };
  return { clk, clock, files, reads, steve, owl, srv, procs, agentState, unified, tr };
}
export type W = ReturnType<typeof world>;

/** Boots an app on the world; `hold` receives the booted app so a test's afterEach can close it. */
export async function startWorld(w: W, hold: (s: Booted) => void, dir?: string, extra: Parameters<typeof boot>[0] = {}) {
  const s = await boot({ writes: { enabled: true }, stepup: { secret: SECRET, idleMs: 20 * 3600_000, maxMs: 24 * 3600_000 },
    external: { sockets: ["ken"], exec: w.srv.exec, debounceMs: 0, ...(w.unified ? { unified: w.unified } : {}) },
    now: () => w.clk.t, callsPerMinute: 100000, deps: { clock: w.clock }, ...(dir ? { replyStateFile: path.join(dir, "reply-state.json") } : {}), ...extra, deps: { clock: w.clock, ...(extra.deps ?? {}) } }, dir);
  hold(s);
  const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
  return { s, tok, unlock: async () => { await s.call(tok, "unlock", { code: totp(SECRET, Math.floor(w.clk.t / 1000)) }); w.clk.t += 30_000; } };
}


/** An in-memory filesystem for the transcript source: SYNTHETIC files only. Every call is recorded, so a test can prove which calls a locked caller made (none). */
export function fakeTranscripts(clk: { t: number }) {
  const files = new Map<string, { data: Buffer; uid: number; symlink?: boolean; mtime: number }>();
  const dirs = new Map<string, { uid: number; symlink?: boolean }>([["/state/projects", { uid: 1000 }], ["/state/projects/-work-project", { uid: 1000 }]]);
  const calls: string[] = [];
  const opened = { n: 0 };
  const hooks = { onRead: undefined as undefined | (() => void) };
  const io: ReplyIO = {
    uid: 1000,
    realpath: async (p) => { calls.push(`realpath ${p}`); if (p === "/work/project" || p === "/state/projects" || files.has(p) || dirs.has(p)) return p; throw new Error("ENOENT"); },
    lstat: async (p): Promise<FileStat | undefined> => {
      calls.push(`lstat ${p}`);
      const d = dirs.get(p); if (d) return { file: false, dir: !d.symlink, symlink: !!d.symlink, uid: d.uid };
      const f = files.get(p); if (f) return { file: !f.symlink, dir: false, symlink: !!f.symlink, uid: f.uid };
      return undefined;
    },
    readdir: async (p) => { calls.push(`readdir ${p}`); return [...dirs.keys()].filter((k) => k.startsWith(`${p}/`) && !k.slice(p.length + 1).includes("/")).map((k) => k.slice(p.length + 1)); },
    open: async (p): Promise<OpenFile | undefined> => {
      calls.push(`open ${p}`);
      const f = files.get(p); if (!f || f.symlink) return undefined;
      opened.n++;
      return { stat: () => ({ file: true, uid: f.uid, size: f.data.length, ino: 7, mtimeMs: f.mtime }), read: async (pos, len) => { hooks.onRead?.(); return f.data.subarray(pos, pos + len); }, close: () => {} };
    },
  };
  const path = (sid = SID, slug = "-work-project") => `/state/projects/${slug}/${sid}.jsonl`;
  return {
    io, calls, opened, hooks, files, dirs, path,
    append: (lines: string[], sid = SID) => { const p = path(sid); const cur = files.get(p); files.set(p, { data: Buffer.concat([cur?.data ?? Buffer.alloc(0), Buffer.from(lines.join("\n") + "\n")]), uid: cur?.uid ?? 1000, mtime: clk.t }); },
  };
}
