// A provider's own record of what an external agent said (GC_MCP_EXTERNAL_REPLY_SOURCE=transcript). A provider is detected from the state file that already passed the
// turn tracker's identity checks; its transcript is located, tailed and read for the reply to ONE send. Codex keeps its scrollback and stays on the terminal; it would
// plug in here with its own detect/locate/reply. Every byte read is untrusted and never logged.
import crypto from "node:crypto";
import fs from "node:fs";
import { constants as FS } from "node:fs";
import { readTail, TRANSCRIPT_BUDGET_MS, type TailSource } from "./transcript-tail.js";

export interface ProviderRef { family: string; stateDir: string; pid: number; sessionId: string; cwd: string }
/** What a send asks the transcript: the hash of the collapsed line that was typed (and its first words), when it was sent, and whose session. */
export interface ReplyQuery { sentHash?: string; prefix?: string; sentAt?: number; sessionId: string }
export type ReplyRead =
  | { ok: true; text: string; /** a written turn end (turn_duration, an interrupt, or the next prompt) closed the window */ closed: boolean; turnInProgress?: boolean }
  | { ok: false; reason: string };
export type Located = { path: string; root: string } | { reason: string };

export interface FileStat { file: boolean; dir: boolean; symlink: boolean; uid: number }
export interface OpenFile { stat: () => { file: boolean; uid: number; size: number; ino: number; mtimeMs: number }; read: (pos: number, len: number) => Promise<Buffer>; close: () => void }
/** The filesystem the reply source may touch, so a test can fake each call and prove a locked caller makes none. */
export interface ReplyIO {
  uid: number;
  realpath: (p: string) => Promise<string>;
  lstat: (p: string) => Promise<FileStat | undefined>;
  readdir: (p: string) => Promise<string[]>;
  /** O_RDONLY | O_NOFOLLOW | O_NONBLOCK; undefined when it cannot be opened. */
  open: (p: string) => Promise<OpenFile | undefined>;
}
export interface ProviderReplySource {
  family: string;
  detect: (state: Record<string, unknown>, stateDir: string, pid: number) => ProviderRef | undefined;
  locate: (ref: ProviderRef, io: ReplyIO) => Promise<Located>;
  /** `reachedStart`: the lines begin at the start of the file (nothing earlier exists), so a first match is the first match there is. */
  reply: (lines: string[], q: ReplyQuery, info: { reachedStart: boolean }) => ReplyRead;
}

export const sha256 = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");
export const collapseWs = (s: string): string => s.replace(/\s+/g, " ").trim();
/** The hash a send keeps of the line it typed (never the line itself). */
export const sentHashOf = (line: string): string => sha256(collapseWs(line));

export const realReplyIO: ReplyIO = {
  uid: typeof process.getuid === "function" ? process.getuid() : -1,
  realpath: (p) => fs.promises.realpath(p),
  lstat: async (p) => { try { const s = await fs.promises.lstat(p); return { file: s.isFile(), dir: s.isDirectory(), symlink: s.isSymbolicLink(), uid: s.uid }; } catch { return undefined; } },
  readdir: (p) => fs.promises.readdir(p),
  open: async (p) => {
    let fd: number;
    try { fd = fs.openSync(p, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK); } catch { return undefined; }
    return {
      stat: () => { const s = fs.fstatSync(fd); return { file: s.isFile(), uid: s.uid, size: s.size, ino: s.ino, mtimeMs: s.mtimeMs }; },
      read: async (pos, len) => { const b = Buffer.alloc(len); const n = fs.readSync(fd, b, 0, len, pos); return b.subarray(0, n); },
      close: () => { try { fs.closeSync(fd); } catch { /* already closed */ } },
    };
  },
};

export const REPLY_RETRIES = 3;
export const REPLY_RETRY_MS = 300;
/** What one handle remembers of its last read, so a file that has not changed is not decoded again. */
export interface ReadMemo { key?: string; out?: ReplyOutcome }
export interface ReadDeps { io: ReplyIO; now: () => number; sleep: (ms: number) => Promise<void>; sources: readonly ProviderReplySource[]; budgetMs?: number; memo?: ReadMemo }
export type ReplyOutcome = { ok: true; text: string; closed: boolean; turnInProgress?: boolean; capped?: boolean; stat: { ino: number; size: number; mtimeMs: number } } | { ok: false; reason: string };

/** Tries each registered source's detect on a state file that passed the identity checks; the first hit wins. */
export function detectProvider(sources: readonly ProviderReplySource[], state: Record<string, unknown>, stateDir: string, pid: number): ProviderRef | undefined {
  for (const s of sources) { const r = s.detect(state, stateDir, pid); if (r) return r; }
  return undefined;
}

/** Locate, open, tail and read: the reply to one send (or, with no sentHash, the last finished turn). A turn end that is not written yet is read again up to 3 times, 300 ms apart. */
export async function readProviderReply(ref: ProviderRef, q: ReplyQuery, d: ReadDeps): Promise<ReplyOutcome> {
  const source = d.sources.find((s) => s.family === ref.family);
  if (!source) return { ok: false, reason: "no_provider" };
  const loc = await source.locate(ref, d.io);
  if ("reason" in loc) return { ok: false, reason: loc.reason };
  let last: { key: string; out: ReplyOutcome } | undefined = d.memo?.key !== undefined && d.memo.out ? { key: `${loc.path}|${d.memo.key}`, out: d.memo.out } : undefined;
  for (let attempt = 0; attempt <= REPLY_RETRIES; attempt++) {
    const f = await d.io.open(loc.path);
    if (!f) return { ok: false, reason: "open_failed" };
    try {
      // The path may have been swapped between locate and open: the real path must still be inside the root.
      let real: string;
      try { real = await d.io.realpath(loc.path); } catch { return { ok: false, reason: "not_found" }; }
      if (real !== loc.path && !real.startsWith(`${loc.root}/`)) return { ok: false, reason: "outside_root" };
      const st = f.stat();
      if (!st.file) return { ok: false, reason: "not_regular" };
      if (st.uid !== d.io.uid) return { ok: false, reason: "foreign_owner" };
      const key = `${loc.path}|${st.ino}|${st.size}|${st.mtimeMs}`;
      let out: ReplyOutcome;
      if (last && last.key === key) out = last.out;           // unchanged since the last look: nothing new to read
      else {
        const stat = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
        const src: TailSource = { size: st.size, read: (pos, len) => f.read(pos, len) };
        let found: ReplyRead | undefined;
        const tail = await readTail(src, { now: d.now, budgetMs: d.budgetMs ?? TRANSCRIPT_BUDGET_MS, stop: (lines, info) => { const r = source.reply(lines, q, info); if (r.ok || r.reason !== "anchor_not_found") { found = r; return r; } return undefined; } });
        if (found) out = found.ok ? { ok: true, text: found.text, closed: found.closed, ...(found.turnInProgress ? { turnInProgress: true } : {}), ...(tail.capped ? { capped: true } : {}), stat } : { ok: false, reason: found.reason };
        else out = { ok: false, reason: tail.budget ? "budget" : "anchor_not_found" };
        last = { key, out };
        if (d.memo) { d.memo.key = key.slice(loc.path.length + 1); d.memo.out = out; }
      }
      if (out.ok || out.reason !== "turn_end_not_written" || attempt === REPLY_RETRIES) return out;
    } finally { f.close(); }
    await d.sleep(REPLY_RETRY_MS);
  }
  return { ok: false, reason: "turn_end_not_written" };
}
