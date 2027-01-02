// Recap S2: the wrapper that feeds recap-marks.json from every tool call of a scope, and the rules for which results count as "the person heard this agent".
// A call is presence (a tool call of any kind, a failed one and a task poll included: task polls run wait_for_reply's handler through buildTools). A heard mark moves only over
// words that were shown IN FULL and with nothing unheard left out before them (G2); when a result cannot show that, the mark stays. Marks never change a tool result and
// never throw: the answer the person asked for matters more than the bookkeeping. Independent of GC_MCP_ATTENTION_NOTICES (withSeenMarking returns the tools untouched
// when the notice store is off, so this cannot live there).
import type { RecapMarks } from "./recap-marks.js";
import { PREVIEW_CHARS } from "./anything-back.js";
import { settleTold } from "./earlier-unheard.js";
import { speakName } from "./text.js";
import { UNTRUSTED_MARK } from "./voice.js";
import type { Deps, ToolDef, ToolResult } from "./tools.js";
import type { WriteCtx } from "./writes.js";

/** The tools whose result can show an agent's words. */
export const HEARD_TOOLS: ReadonlySet<string> = new Set(["latest_reply", "read_more", "wait_for_reply", "task_status", "read_session", "peek_session"]);
/** With no mark and no absence on record, a read that left older turns out is judged against the window the recap would use by default. */
const DEFAULT_WINDOW_MS = 12 * 3_600_000;
const ASSISTANT = /assistant|agent/i;

export interface Heard { session: string; at: number }

const ms = (v: unknown): number | undefined => { const t = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(t) && t >= 0 ? t : undefined; };
const rec = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined);

/** Per store and scope, the next offset a paged reply must be read from to be "read in full" (memory only: a restart loses it, and a lost position only means no mark). */
const pages = new WeakMap<RecapMarks, Map<string, number>>();
const MAX_PAGES = 50;

/** `holdInterim`: progress text of a wait still running (recap before the reply is on) does not move the mark, or it would hide the unheard work before the send from the final answer. */
export interface HeardCtx { marks: RecapMarks; scope: string; now: number; holdInterim?: boolean }

/** What the person was shown in full by one result. `args` are the call's arguments. Pure apart from the page position memory. */
export function heardFrom(tool: string, args: unknown, result: ToolResult, c: HeardCtx): Heard[] {
  const s = rec(result.structured);
  if (!s || !HEARD_TOOLS.has(tool)) return [];
  const a = rec(args) ?? {};
  if (tool === "read_session") return fromRead(s, a, c);
  if (tool === "peek_session") return fromPeek(s, c);
  const out: Heard[] = [];
  const one = (x: Record<string, unknown>, depth: number): void => {
    if (Array.isArray(x.agents)) {
      // An anything-back entry is a preview of 160 characters, and the result's text is itself cut at 280: only an entry whose whole preview is in the text under its own agent's name, unclipped, was shown in full.
      for (const e of x.agents) {
        const r = rec(e), at = ms(r?.at);
        if (r && typeof r.session === "string" && typeof r.reply_id === "string" && typeof r.preview === "string" && r.preview.length <= PREVIEW_CHARS && !r.preview.endsWith("…") && typeof r.name === "string" && result.text.includes(` ${speakName(r.name)} said ${UNTRUSTED_MARK}: ${r.preview}`) && at !== undefined) out.push({ session: r.session, at });
      }
    } else if (x.found === true && x.changed !== true && typeof x.id === "string" && typeof x.reply_id === "string" && !(c.holdInterim === true && (x.interim === true || x.reply_available === false))) {
      const at = ms(x.at);
      const offset = typeof x.offset === "number" ? x.offset : 0, next = typeof x.next_offset === "number" ? x.next_offset : undefined;
      if (at !== undefined && x.done === true && offset === 0) out.push({ session: x.id, at });
      else if (at !== undefined && typeof x.done === "boolean" && next !== undefined) {
        // A paged reply counts once its pages were read one after the other, from the start to the end.
        const book = pages.get(c.marks) ?? pages.set(c.marks, new Map()).get(c.marks)!, key = `${c.scope}\u0000${x.id}\u0000${x.reply_id}`;
        if (offset === 0) { book.delete(key); book.set(key, next); while (book.size > MAX_PAGES) book.delete(book.keys().next().value!); }
        else if (book.get(key) === offset) { if (x.done) { book.delete(key); out.push({ session: x.id, at }); } else book.set(key, next); }
      }
    }
    if (depth === 0) { const inner = rec(x.result); if (inner) one(inner, 1); }
  };
  one(s, 0);
  return out;
}

/** The time the person's view of an agent is judged against when a read left older turns out: their mark, else the start of the window a recap would use. */
function boundary(c: HeardCtx, session: string): number {
  return c.marks.heardAt(c.scope, session) ?? c.marks.view(c.scope)?.absences[0]?.from ?? c.now - DEFAULT_WINDOW_MS;
}

function fromRead(s: Record<string, unknown>, a: Record<string, unknown>, c: HeardCtx): Heard[] {
  if (a.reply_id !== undefined || a.before !== undefined || a.cursor !== undefined) return [];   // a chosen earlier reply, older history or a later page never says what was heard
  const id = rec(s.session)?.id, msgs = Array.isArray(s.messages) ? s.messages.map(rec) : [];
  if (s.found !== true || typeof id !== "string" || !msgs.length || msgs.some((m) => !m)) return [];
  const h = rec(s.history);
  const olderLeftOut = !h || (typeof h.older_omitted_in_segment === "number" ? h.older_omitted_in_segment > 0 : true) || h.older_history !== "none_reported";
  const first = ms(msgs[0]!.at);
  if (olderLeftOut && (first === undefined || first > boundary(c, id))) return [];
  let best: number | undefined;
  for (const m of msgs) {
    if (!ASSISTANT.test(String(m!.role ?? ""))) continue;
    if (m!.message_end !== true || (m!.offset ?? 0) !== 0) return best === undefined ? [] : [{ session: id, at: best }];   // the run of whole messages ends at the first cut one
    const at = ms(m!.at); if (at !== undefined && (best === undefined || at > best)) best = at;
  }
  return best === undefined ? [] : [{ session: id, at: best }];
}

function fromPeek(s: Record<string, unknown>, c: HeardCtx): Heard[] {
  const turns = Array.isArray(s.turns) ? s.turns.map(rec) : [];
  if (s.found !== true || s.preview !== true || typeof s.id !== "string" || !turns.length || turns.some((t) => !t)) return [];
  const mine = turns.filter((t) => ASSISTANT.test(String(t!.role ?? "")));
  if (!mine.length || mine.some((t) => t!.truncated !== false)) return [];   // a clipped turn (or one that does not say) was not shown in full
  const first = ms(turns[0]!.at);
  if (first === undefined || first > boundary(c, s.id)) return [];   // an older turn may have been left out: a peek cannot show it did not
  const ats = mine.map((t) => ms(t!.at));
  if (ats.some((t) => t === undefined)) return [];
  return [{ session: s.id, at: Math.max(...ats as number[]) }];
}

/** Every tool of this caller's scope records presence, and the reading tools record what was heard. Without marks (level below 2, or no scope) the tools come back untouched. */
export function withRecapMarks(tools: ToolDef[], d: Deps, who?: WriteCtx): ToolDef[] {
  const marks = d.recapMarks;
  const scope = marks?.scopeOf(who?.principal ?? who?.client);
  if (!marks || !scope) return tools;
  // catch_up_status is not presence: a question about where catch up starts must not shorten it (asked at 15:00 after a night away, it would close the absence and catch_up at 15:31 would start at 15:00). It is also not settled: what the last results told counts from the next call of any other tool.
  return tools.map((t) => t.name === "catch_up_status" ? t : ({
    ...t,
    handler: async (args: unknown): Promise<ToolResult> => {
      try { marks.present(scope, d.now().getTime()); } catch { /* marks never fail a call */ }
      if (d.recapBeforeReply === true) settleTold(marks, scope);   // what the last results told counts from this call on
      let r: ToolResult;
      try { r = await t.handler(args); }
      finally { try { marks.present(scope, d.now().getTime(), true); } catch { /* ignored */ } }
      if (HEARD_TOOLS.has(t.name)) {
        try { for (const h of heardFrom(t.name, args, r, { marks, scope, now: d.now().getTime(), ...(d.recapBeforeReply === true ? { holdInterim: true } : {}) })) marks.heard(scope, h.session, h.at); }
        catch (e) { console.error(`gc-mcp: recording what was heard failed: ${(e as Error).message}`); }
      }
      return r;
    },
  }));
}
