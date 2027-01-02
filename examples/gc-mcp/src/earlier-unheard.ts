// Recap S4 (GC_MCP_RECAP_BEFORE_REPLY): when the person gets an agent's reply after 2 hours or more without hearing it, and the agent did other work they never heard, the reply's structured
// result carries `earlier_unheard` so the assistant can say one sentence on it first. The words come from the transcript the tool already read (no extra request); the reply's own text is
// never touched. Unheard = after the later of the heard mark and the committed catch-up bookmark, and before the reply's own turn began (the person's send, or the last message they wrote).
// A read that failed or was cut gives no field; a segment that starts after `since` says "at least". Never throws: the answer the person asked for matters more than the recap.
import { wordsOf } from "./catch-up-s3-agents.js";
import { clean, clip } from "./text.js";
import { replyId, type Turn } from "./voice.js";
import type { Deps, ToolResult } from "./tools.js";
import type { WriteCtx } from "./writes.js";

/** The gap since the heard mark (or the start of the absence) from which an earlier stretch is recapped: a constant, not a setting (spec 6.1). */
export const BEFORE_REPLY_GAP_MS = 2 * 3_600_000;
export const EARLIER_WORDS_MAX = 3_000;
/** The field's own size limit (UTF-8 bytes, keys included). The wire carries structured twice, so it is kept small. */
export const EARLIER_FIELD_BYTES = 6_144;
/** The structured result's limit (UTF-8 bytes), the same as catch_up's. The reply is never shortened: the field gives way, down to its minimal form. */
export const STRUCTURED_BYTES = 24 * 1024;

const ASSISTANT = /assistant|agent/i;
const TOOL_RESULT = /^\s*\[(?:result|tool_result)\b/i;
const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), "utf8");
const ms = (v: unknown): number => (typeof v === "string" ? Date.parse(v) : NaN);

/** What a tool knows about the reply it is about to return. `all` are the turns of the segment it already read (any role), `sendAt` the person's send to this agent when known,
 *  `readAt` the server time of the read that produced `all` (a wait reads more than once). */
export interface EarlierRead { all: readonly Turn[]; sendAt?: number; readAt?: number }

function field(d: Deps, who: WriteCtx | undefined, session: string, replyAt: number, read: EarlierRead): Record<string, unknown> | undefined {
  const marks = d.recapMarks;
  if (d.recapBeforeReply !== true || !marks?.enabled) return undefined;
  const client = who?.principal ?? who?.client ?? "";
  const scope = marks.scopeOf(client);
  if (!scope) return undefined;
  const nowMs = d.now().getTime();
  const anchor = marks.heardAt(scope, session) ?? marks.view(scope)?.absences[0]?.from;
  if (anchor === undefined || !(nowMs - anchor >= BEFORE_REPLY_GAP_MS)) return undefined;
  let bookmark = 0;
  // The bookmark counts only when the newest recap was confirmed heard (a timer commit alone proves nothing was heard).
  try { const cs = d.catchUp?.scopeOf(client), last = cs ? d.catchUp?.get(cs).last_recap : undefined; bookmark = last?.confirmed === true ? last.through.at : 0; } catch { /* no bookmark: the mark alone */ }
  const since = Math.max(anchor, bookmark);
  const dated = read.all.map((t) => ({ t, at: ms(t.timestamp) })).filter((x) => Number.isFinite(x.at));
  // Where the reply's own turn begins: the person's send, or the last message they wrote before the reply; the earlier of the two when both are known.
  const lastUser = dated.filter((x) => /user/i.test(String(x.t.role ?? "")) && !TOOL_RESULT.test(String(x.t.text ?? "")) && x.at < replyAt).reduce((m, x) => Math.max(m, x.at), -Infinity);
  const starts = [read.sendAt !== undefined && read.sendAt < replyAt ? read.sendAt : undefined, Number.isFinite(lastUser) ? lastUser : undefined].filter((x): x is number => x !== undefined);
  if (!starts.length) return undefined;
  const end = Math.min(...starts);
  const inside = dated.filter((x) => ASSISTANT.test(String(x.t.role ?? "")) && x.at > since && x.at < end && wordsOf(x.t.text) !== "").sort((p, q) => q.at - p.at);
  if (!inside.length) return undefined;
  // The read may not reach back to `since` (its segment began later), or may be older than the boundary of the reply's own turn (a wait's first read): then the count is a floor.
  const atLeast = Math.min(...dated.map((x) => x.at)) > since || (read.readAt !== undefined && read.readAt < end);
  const answered = new Set<string>();
  try { for (const i of d.noticeStore?.enabled ? d.noticeStore.unseen() : []) if (i.kind === "answered" && i.session === session) answered.add(i.ref); } catch { /* the flag is a courtesy */ }
  const words: { at: string; text: string; cut?: true; earlier_answer?: true }[] = [];
  let chars = 0, left = false;
  for (const { t, at } of inside) {
    const text = wordsOf(t.text);
    const first = words.length === 0 && text.length > EARLIER_WORDS_MAX;
    const shown = first ? clip(text, EARLIER_WORDS_MAX) : text;
    if (words.length && chars + shown.length > EARLIER_WORDS_MAX) { left = true; break; }
    words.push({ at: new Date(at).toISOString(), text: shown, ...(first ? { cut: true as const } : {}), ...(answered.has(replyId(t.timestamp, clean(t.text))) ? { earlier_answer: true as const } : {}) });
    chars += shown.length;
    if (first) { left = true; break; }
  }
  const more = left || atLeast || words.length < inside.length;
  const base = { since: new Date(since).toISOString(), turns: inside.length, ...(atLeast ? { turns_at_least: true as const } : {}) };
  const tail = { untrusted: true as const, ...(more ? { more: { tool: "read_session" as const, arguments: { session, last: Math.min(50, Math.max(3, inside.length)) } } } : {}) };
  return { ...base, words, ...tail, _minimal: { ...base, words: [], untrusted: true as const, more: { tool: "read_session" as const, arguments: { session, last: Math.min(50, Math.max(3, inside.length)) } } } };
}

/** The result with `earlier_unheard` added to its structured content when the rule says so, else the same result. Only a reply the tool shows whole from its first page counts. */
export function withEarlierUnheard(d: Deps, who: WriteCtx | undefined, r: ToolResult, read: () => EarlierRead | undefined): ToolResult {
  try {
    if (d.recapBeforeReply !== true) return r;
    const s = r.structured as Record<string, unknown>;
    const replyAt = ms(s.at);
    if (s.found !== true || typeof s.reply_id !== "string" || typeof s.id !== "string" || s.reply_available === false || s.interim === true || ((s.offset as number | undefined) ?? 0) !== 0 || !Number.isFinite(replyAt)) return r;
    const got = read();
    if (!got) return r;
    const f = field(d, who, s.id, replyAt, got);
    if (!f) return r;
    const { _minimal, ...full } = f as Record<string, any>;
    // Giving way, in order: older turns one at a time, then the minimal form. Never the reply, never silence.
    const words = [...(full.words as unknown[])];
    const fits = (x: Record<string, unknown>): boolean => bytes(x) <= EARLIER_FIELD_BYTES && bytes({ ...s, earlier_unheard: x }) <= STRUCTURED_BYTES;
    let chosen: Record<string, unknown> = full;
    while (!fits(chosen) && words.length > 1) { words.pop(); chosen = { ...full, words: [...words], more: _minimal.more }; }
    if (!fits(chosen)) chosen = _minimal;
    return { ...r, structured: { ...s, earlier_unheard: chosen } };
  } catch (e) {
    console.error(`gc-mcp: recap before the reply failed: ${(e as Error).message}`);
    return r;
  }
}
