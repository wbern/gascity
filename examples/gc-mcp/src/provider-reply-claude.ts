// Claude Code's transcript as a reply source: <config>/projects/<slug(cwd)>/<sessionId>.jsonl, read backward for the reply to one send. The format is undocumented, so every
// mismatch is a labelled failure and the caller falls back to the terminal. Mirrors the Go reader (internal/sessionlog/turns_claude.go, reader.go) record by record.
import path from "node:path";
import { collapseWs, sha256, type Located, type ProviderRef, type ProviderReplySource, type ReplyIO, type ReplyQuery, type ReplyRead } from "./provider-reply.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SCAN_ENTRIES = 5000;
const MAX_CWD = 4096;
const SLACK_MS = 2000;
const INTERRUPT = /^\[Request interrupted by user/;
/** A line is parsed only if it holds one of these (a cheap prefilter; the names can be inside any text, so parsing still checks the real fields). */
const PREFILTER = ['"user"', '"assistant"', '"turn_duration"', "queued_command"];

/** Each UTF-16 unit outside [A-Za-z0-9] becomes "-" (reader.go:1798). */
export function claudeSlug(cwd: string): string {
  let out = "";
  for (let i = 0; i < cwd.length; i++) {
    const c = cwd.charCodeAt(i);
    out += (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) ? cwd[i] : "-";
  }
  return out;
}

function candidates(cwd: string, real: string | undefined): string[] {
  const out: string[] = [claudeSlug(cwd)];
  if (real) out.push(claudeSlug(real));
  for (const c of [cwd, real].filter((x): x is string => !!x)) {   // macOS: /tmp and /var are aliases of /private/...
    for (const [a, b] of [["/tmp", "/private/tmp"], ["/var", "/private/var"]]) {
      if (c === a || c.startsWith(`${a}/`)) out.push(claudeSlug(b + c.slice(a.length)));
      if (c === b || c.startsWith(`${b}/`)) out.push(claudeSlug(a + c.slice(b.length)));
    }
  }
  return [...new Set(out)];
}

async function locate(ref: ProviderRef, io: ReplyIO): Promise<Located> {
  let root: string;
  try { root = await io.realpath(path.join(path.dirname(ref.stateDir), "projects")); } catch { return { reason: "not_found" }; }
  const rs = await io.lstat(root);
  if (!rs || !rs.dir) return { reason: "not_found" };
  if (rs.uid !== io.uid) return { reason: "foreign_owner" };
  const inside = async (p: string): Promise<Located> => {
    let real: string;
    try { real = await io.realpath(p); } catch { return { reason: "not_found" }; }
    return real === p || real.startsWith(`${root}${path.sep}`) ? { path: real, root } : { reason: "outside_root" };
  };
  const file = `${ref.sessionId}.jsonl`;
  let realCwd: string | undefined;
  try { realCwd = await io.realpath(ref.cwd); } catch { realCwd = undefined; }
  for (const slug of candidates(ref.cwd, realCwd)) {
    const dir = path.join(root, slug);
    const ds = await io.lstat(dir);
    if (!ds) continue;
    if (ds.symlink || !ds.dir) return { reason: "symlink" };
    const p = path.join(dir, file);
    const fs = await io.lstat(p);
    if (!fs) continue;
    if (fs.symlink) return { reason: "symlink" };
    if (!fs.file) return { reason: "not_regular" };
    return inside(p);
  }
  // Claude shortens a long path's name, and a cwd can change: one scan of the projects root for exactly one <entry>/<sessionId>.jsonl, never another config dir or "the newest file".
  let names: string[];
  try { names = await io.readdir(root); } catch { return { reason: "not_found" }; }
  if (names.length > MAX_SCAN_ENTRIES) return { reason: "not_found" };   // too many to look through safely: never a silent truncation
  const hits: string[] = [];
  for (const n of names) {
    if (!n || n.includes("/") || n === "." || n === "..") continue;
    const ds = await io.lstat(path.join(root, n));
    if (!ds || !ds.dir || ds.symlink) continue;
    const fs = await io.lstat(path.join(root, n, file));
    if (fs && fs.file && !fs.symlink) hits.push(path.join(root, n, file));
  }
  return hits.length === 1 ? inside(hits[0]) : { reason: "not_found" };
}

type Rec =
  | { k: "prompt" | "queued"; at: number; text: string }
  | { k: "end" | "interrupt"; at: number }
  | { k: "assistant"; at: number; uuid: string; texts: string[]; stop?: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** A user record's text: string content, or its text blocks joined by a space. Undefined for a record that carries a tool result. */
function userText(content: unknown): { text: string; toolResult: boolean } {
  if (typeof content === "string") return { text: content, toolResult: false };
  if (!Array.isArray(content)) return { text: "", toolResult: false };
  const parts: string[] = [];
  let toolResult = false;
  for (const b of content) {
    if (!isObj(b)) continue;
    if (b.type === "tool_result") toolResult = true;
    else if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return { text: parts.join(" "), toolResult };
}

function parse(lines: string[], sessionId: string): Rec[] {
  const out: Rec[] = [];
  for (const line of lines) {
    if (!PREFILTER.some((p) => line.includes(p))) continue;
    let e: unknown;
    try { e = JSON.parse(line); } catch { continue; }
    if (!isObj(e) || e.sessionId !== sessionId || e.isSidechain === true) continue;
    const at = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
    const when = Number.isFinite(at) ? at : 0;
    if (e.type === "user") {
      if (e.isCompactSummary === true) continue;
      const m = isObj(e.message) ? e.message : {};
      const u = userText(m.content);
      const prompted = (typeof e.promptSource === "string" && e.promptSource !== "") || (e.origin !== undefined && e.origin !== null);
      if (u.toolResult) continue;
      if (prompted) out.push({ k: "prompt", at: when, text: u.text });
      else if (INTERRUPT.test(u.text)) out.push({ k: "interrupt", at: when });
    } else if (e.type === "attachment") {
      const a = e.attachment;
      if (isObj(a) && a.type === "queued_command" && a.commandMode === "prompt" && typeof a.prompt === "string") out.push({ k: "queued", at: when, text: a.prompt });
    } else if (e.type === "system" && e.subtype === "turn_duration") out.push({ k: "end", at: when });
    else if (e.type === "assistant") {
      const m = isObj(e.message) ? e.message : undefined;
      if (e.isApiErrorMessage === true || !m || m.role !== "assistant") continue;
      const texts: string[] = [];
      if (typeof m.content === "string") texts.push(m.content);
      else if (Array.isArray(m.content)) for (const b of m.content) if (isObj(b) && b.type === "text" && typeof b.text === "string") texts.push(b.text);
      out.push({ k: "assistant", at: when, uuid: str(e.uuid) ?? "", texts, stop: str(m.stop_reason) });
    }
  }
  return out;
}

/** The text of the assistant records in recs[from, to): text blocks only, each record once, joined by a blank line. */
function textOf(recs: Rec[], from: number, to: number): string {
  const seen = new Set<string>(), parts: string[] = [];
  for (let i = from; i < to; i++) {
    const r = recs[i];
    if (r.k !== "assistant") continue;
    if (r.uuid) { if (seen.has(r.uuid)) continue; seen.add(r.uuid); }
    parts.push(...r.texts.filter((t) => t !== ""));
  }
  return parts.join("\n\n");
}

function reply(lines: string[], q: ReplyQuery, info: { reachedStart: boolean }): ReplyRead {
  const recs = parse(lines, q.sessionId);
  const isStart = (r: Rec): r is Extract<Rec, { k: "prompt" | "queued" }> => r.k === "prompt" || r.k === "queued";
  if (q.sentHash === undefined) {   // peek mode: the last closed turn
    let end = -1;
    for (let i = recs.length - 1; i >= 0; i--) if (recs[i].k === "end") { end = i; break; }
    if (end < 0) return { ok: false, reason: "anchor_not_found" };
    let prev = -1;
    for (let i = end - 1; i >= 0; i--) if (recs[i].k === "end") { prev = i; break; }
    // The turn's own prompt is the LAST prompt record in (prev, end): an earlier one was interrupted. Else the first queued_command.
    let start = -1;
    for (let i = end - 1; i > prev; i--) if (recs[i].k === "prompt") { start = i; break; }
    if (start < 0) for (let i = prev + 1; i < end; i++) if (recs[i].k === "queued") { start = i; break; }
    if (start < 0) return { ok: false, reason: "anchor_not_found" };
    const t = textOf(recs, start, end);
    if (!t) return { ok: false, reason: "no_text" };
    const inProgress = recs.slice(end + 1).some((r) => isStart(r) || r.k === "assistant");
    return { ok: true, text: t, closed: true, ...(inProgress ? { turnInProgress: true } : {}) };
  }
  const since = (q.sentAt ?? 0) - SLACK_MS;
  const prefix = q.prefix ? collapseWs(q.prefix) : "";
  let anchor = recs.findIndex((r) => isStart(r) && r.at >= since && sha256(collapseWs(r.text)) === q.sentHash);
  if (anchor < 0 && prefix) anchor = recs.findIndex((r) => isStart(r) && r.at >= since && collapseWs(r.text).includes(prefix));
  if (anchor < 0) return { ok: false, reason: "anchor_not_found" };
  // The first match in a partial window is only the first match THERE: an earlier identical send may sit just before it. Trust it when the window starts at the file's start, or when a
  // record dated before `since` is in the window (everything at or after `since` is then in it, so nothing earlier can match); else the reader goes further back.
  if (!info.reachedStart && !recs.some((r) => r.at > 0 && r.at < since)) return { ok: false, reason: "anchor_not_found" };
  let endAt = -1;
  for (let i = anchor + 1; i < recs.length; i++) {
    const r = recs[i];
    if (r.k === "end" || r.k === "interrupt" || r.k === "prompt") { endAt = i; break; }   // a queued_command rides the running turn and ends nothing
  }
  if (endAt < 0) {
    const lastAssistant = [...recs.slice(anchor + 1)].reverse().find((r) => r.k === "assistant");
    if (!lastAssistant || lastAssistant.k !== "assistant" || lastAssistant.stop !== "end_turn") return { ok: false, reason: "turn_end_not_written" };
    const t = textOf(recs, anchor + 1, recs.length);
    return t ? { ok: true, text: t, closed: false } : { ok: false, reason: "no_text" };
  }
  const t = textOf(recs, anchor + 1, endAt);
  return t ? { ok: true, text: t, closed: true } : { ok: false, reason: "no_text" };
}

export const claudeSource: ProviderReplySource = {
  family: "claude",
  detect(state, stateDir, pid) {
    const sid = state.sessionId, cwd = state.cwd;
    if (typeof sid !== "string" || !UUID.test(sid) || typeof cwd !== "string" || !cwd.startsWith("/") || cwd.length > MAX_CWD || path.basename(stateDir) !== "sessions") return undefined;
    return { family: "claude", stateDir, pid, sessionId: sid, cwd };
  },
  locate,
  reply,
};
