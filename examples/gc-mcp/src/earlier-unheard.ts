// Recap S4 (GC_MCP_RECAP_BEFORE_REPLY): when the person gets an agent's reply after 2 hours or more without hearing it, and the agent did other work they never heard, the reply's structured
// result carries `earlier_unheard` so the assistant can say one sentence on it first. The words come from the transcript the tool already read (no extra request); the reply's own text is
// never touched. Unheard = after the later of the heard mark and the committed catch-up bookmark, and before the reply's own turn began (the person's send, or the last message they wrote).
// A read that failed or was cut gives no field; a segment that starts after `since` says "at least". Never throws: the answer the person asked for matters more than the recap.
import { wordsOf } from "./catch-up-s3-agents.js";
import { clean, clip } from "./text.js";
import { replyId, type Turn } from "./voice.js";
import type { RecapMarks } from "./recap-marks.js";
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
/** A user message this close after the send is the send itself reaching the log, not a later message of the person's. */
export const LOG_LAG_MS = 30_000;
/** A turn made only of bracket markers ("[Read]", "[Grep]", "[mcp__server__tool]") is a tool trace, not words. */
export const MARKERS_ONLY = /^\s*(?:\[[^\]\n]{1,120}\]\s*)+$/;   // no two neighbours can take the same character: linear, never nested repetition
const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), "utf8");
const ms = (v: unknown): number => (typeof v === "string" ? Date.parse(v) : NaN);

/** What a tool knows about the reply it is about to return. `all` are the turns of the segment it already read (any role), `sendAt` the person's send to this agent when known,
 *  `readAt` the server time of the read that produced `all` (a wait reads more than once). `newest` are the unfiltered turns of the newest read the tool has, which is what read_session counts. */
export interface EarlierRead { all: readonly Turn[]; newest?: readonly Turn[]; sendAt?: number; readAt?: number }

// What these results have told, per scope and session (memory only; a restart costs one repeat). It counts from the caller's NEXT tool call, so a result that is lost loses nothing, and a
// retry of the same wait IS that next call: the retry then finds the reply told, and its field can be gone. The heard
// mark moves only over a reply read in full, and a send_to_session with wait moves none: this is what keeps a long answer's night work, and the answer itself, from being told again.
interface Told { at: number; pending: number }
const told = new WeakMap<RecapMarks, Map<string, Map<string, Told>>>();
const MAX_TOLD_SCOPES = 32, MAX_TOLD_SESSIONS = 100;
const tell = (m: RecapMarks, scope: string): Map<string, Told> => {
  const all = told.get(m) ?? told.set(m, new Map()).get(m)!;
  const one = all.get(scope) ?? new Map<string, Told>();
  all.delete(scope); all.set(scope, one);
  while (all.size > MAX_TOLD_SCOPES) all.delete(all.keys().next().value!);
  return one;
};
function remember(m: RecapMarks, scope: string, session: string, at: number): void {
  const one = tell(m, scope), t = one.get(session) ?? { at: 0, pending: 0 };
  one.delete(session); one.set(session, { ...t, pending: Math.max(t.pending, at) });
  while (one.size > MAX_TOLD_SESSIONS) one.delete(one.keys().next().value!);
}
/** The caller's next tool call starts: what the last results told now counts. Never throws. */
export function settleTold(m: RecapMarks, scope: string): void {
  try { const one = told.get(m)?.get(scope); if (one) for (const [k, t] of one) if (t.pending > 0) one.set(k, { at: Math.max(t.at, t.pending), pending: 0 }); } catch { /* bookkeeping never fails a call */ }
}
const toldAt = (m: RecapMarks, scope: string, session: string): number => told.get(m)?.get(scope)?.get(session)?.at ?? 0;
/** For tests: how much the told memory holds. */
export const toldSizes = (m: RecapMarks): { scopes: number; sessions: number } => ({ scopes: told.get(m)?.size ?? 0, sessions: Math.max(0, ...[...(told.get(m)?.values() ?? [])].map((x) => x.size)) });

interface Inside { t: Turn; at: number; index: number }

function field(d: Deps, who: WriteCtx | undefined, session: string, replyAt: number, read: EarlierRead): Record<string, unknown> | undefined {
  const marks = d.recapMarks;
  if (!marks?.enabled) return undefined;
  const client = who?.principal ?? who?.client ?? "";
  const scope = marks.scopeOf(client);
  if (!scope) return undefined;
  const nowMs = d.now().getTime();
  const mark = marks.heardAt(scope, session);
  const anchor = mark ?? marks.view(scope)?.absences[0]?.from;
  if (anchor === undefined || !(nowMs - anchor >= BEFORE_REPLY_GAP_MS)) return undefined;
  // What a recap the person heard covered: the newest confirmed one, and a pending one this very call confirms (the rule `touch` applies right after it).
  let bookmark = 0;
  try { const cs = d.catchUp?.scopeOf(client); bookmark = (cs ? d.catchUp?.heardThrough(cs, { tool: "reply", page: false }) : undefined) ?? 0; } catch { /* no bookmark: the mark alone */ }
  const toldThrough = toldAt(marks, scope, session);   // a time ahead of this clock (the agent's host runs fast) would hide later work: ignored
  const since = Math.max(anchor, bookmark, toldThrough <= nowMs ? toldThrough : 0);
  const indexed = read.all.map((t, index) => ({ t, at: Date.parse(String(t.timestamp ?? "")), index }));
  const dated = indexed.filter((x) => Number.isFinite(x.at));
  const users = dated.filter((x) => /user/i.test(String(x.t.role ?? "")) && !TOOL_RESULT.test(String(x.t.text ?? "")) && x.at < replyAt);
  // Where the reply's own turn begins. A send at or before the heard mark is over, and one after the reply belongs to a later answer: neither counts. With a valid send S, a message of the
  // person's at or after S in the log is the boundary (the LAST one before the reply: what came between S and it is unheard too); with none in the log yet (or a read older than S) the boundary
  // is S itself, and messages from before S never count. With no valid send it is the last message of the person's before the reply.
  const S = read.sendAt !== undefined && read.sendAt < replyAt && (mark === undefined || read.sendAt > mark) ? read.sendAt : undefined;
  let end: number, atLeast = false;
  if (S !== undefined) {
    const after = users.filter((x) => x.at >= S);
    if (after.length) { end = Math.max(...after.map((x) => x.at)); atLeast = end - S > LOG_LAG_MS || after.length >= 2; }
    else { end = S; atLeast = read.readAt !== undefined && read.readAt < S; }
  } else {
    end = Math.max(-Infinity, ...users.map((x) => x.at));   // none either: nothing lies before the reply's turn, so no field
  }
  const inside: Inside[] = dated.filter((x) => ASSISTANT.test(String(x.t.role ?? "")) && x.at > since && x.at < end && !MARKERS_ONLY.test(String(x.t.text ?? "")) && wordsOf(x.t.text) !== "").sort((p, q) => q.at - p.at);
  if (!inside.length) return undefined;
  // The count is a floor when the read may not reach back to `since` (its segment began later) or holds an assistant turn it cannot date.
  atLeast = atLeast || Math.min(...dated.map((x) => x.at)) > since || indexed.some((x) => !Number.isFinite(x.at) && ASSISTANT.test(String(x.t.role ?? "")));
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
  // `more.last` reaches every message from the oldest unheard turn (the ones not given are the older ones) to the end of the segment, counted as read_session counts (every turn, tool-only ones too)
  // in the newest read the tool has. Where the newest read does not reach back to that turn, or 50 is not enough, it is 50: read_session takes at most 50 and pages on from there.
  const oldest = inside[inside.length - 1]!.t, src = read.newest ?? read.all, id = (t: Turn) => `${t.role}|${t.timestamp}|${t.text}`;
  const at = src.findIndex((x) => id(x) === id(oldest));
  const more_ = { tool: "read_session" as const, arguments: { session, last: at < 0 ? 50 : Math.min(50, Math.max(1, src.length - at)) } };
  const base = { since: new Date(since).toISOString(), turns: inside.length, ...(atLeast ? { turns_at_least: true as const } : {}) };
  const tail = { untrusted: true as const, ...(more ? { more: more_ } : {}) };
  return { ...base, words, ...tail, _minimal: { ...base, words: [], untrusted: true as const, more: more_ } };
}

/** The result with `earlier_unheard` added to its structured content when the rule says so, else the same result. Only a reply the tool shows from its first page counts. */
export function withEarlierUnheard(d: Deps, who: WriteCtx | undefined, r: ToolResult, read: () => EarlierRead | undefined): ToolResult {
  try {
    if (d.recapBeforeReply !== true) return r;
    const s = r.structured as Record<string, unknown>;
    const replyAt = ms(s.at);
    if (s.found !== true || typeof s.reply_id !== "string" || typeof s.id !== "string" || s.reply_available === false || ((s.offset as number | undefined) ?? 0) !== 0 || !Number.isFinite(replyAt)) return r;
    const got = read();
    const f = got ? field(d, who, s.id, replyAt, got) : undefined;
    // The reply is told now (its first page, at least): from the caller's next call it is not "unheard" any more, whatever the heard mark says.
    try { const scope = d.recapMarks?.scopeOf(who?.principal ?? who?.client ?? ""); if (d.recapMarks?.enabled && scope) remember(d.recapMarks, scope, s.id, replyAt); } catch { /* bookkeeping */ }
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
