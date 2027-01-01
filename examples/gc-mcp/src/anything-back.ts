// "Anything back?" (gcw-lads7): wait_for_reply and latest_reply called with no session and no handle answer over every open send handle in the
// caller's SCOPE: per agent a new final reply (its turn ended), still working, waiting for input or reporting an error, or nothing new.
// The scope: the owner's static OAuth clients (Claude and ChatGPT) share one; any other client id (dynamic registration) is a scope of its own.
// Cheap state reads first: one session record per agent, and a transcript only for an agent whose turn is not running and whose activity moved
// past its send (and past what the caller's cursor already saw). The cursor is held by the client and only filters; the server stores nothing.
// With no open handles in scope both tools answer exactly as before.
import { ReplyStateError } from "./private-json.js";
import { z } from "zod";
import { readVerdict } from "./access.js";
import { isExtKey, parseKey } from "./external-route.js";
import { GcError } from "./gc-client.js";
import { redactText } from "./redact.js";
import type { OpenHandle } from "./reply-state.js";
import { labelOf, type SessionRef } from "./sessions.js";
import { clean, clip, guard, speakName, type ToolResult } from "./text.js";
import type { Deps, ToolDef } from "./tools.js";
import { assistantTurnsOf, CURSOR_MAX_CHARS, deriveState, MAX_WAIT_S, POLL_MS, realClock, replyId, SPOKEN_MAX, turnState, UNTRUSTED_MARK, WAIT_DEFAULT_S, type Turn, type TurnState } from "./voice.js";
import { allTurnsOf, ConversationUnavailable } from "./wait-transcript.js";
import type { WriteCtx } from "./writes.js";

export { CURSOR_MAX_CHARS };
// The dot matters: redaction (src/redact.ts) replaces long letter-and-digit runs that start at a word boundary, and "." in front of the
// base64url body is not one. encodeCursor also proves every cursor it mints survives redaction unchanged.
const CURSOR_PREFIX = "ab1.";
export const MAX_AGENTS = 8;          // agents per answer, newest send first; the rest are counted, not read
const CURSOR_MAX_ENTRIES = MAX_AGENTS;   // a cursor covers at most the agents one answer reports
const MAX_HANDLES_READ = 50;          // open handles looked at to find those agents
export const PREVIEW_CHARS = 160;
const MAX_FETCHES_PER_AGENT = 3;      // per call, like wait_for_reply: a transcript segment can be hundreds of KB

const wordCount = (text: string): number => text.split(/\s+/).filter(Boolean).length;
const HANDLE = /^h[0-9a-f-]{36}$/;
const REPLY_ID = /^[a-f0-9]{12}$/;
const cursorSchema = z.object({
  v: z.literal(1),
  seen: z.record(z.string().regex(HANDLE), z.string().regex(REPLY_ID)),           // handle -> the reply already reported for it
  at: z.record(z.string().regex(HANDLE), z.number().int().nonnegative().max(8.64e15)),   // handle -> that reply's time (ms), to skip transcript reads
  p: z.number().int().min(1).max(15).optional(),                                  // padding, only when a cursor would not survive redaction
}).strict().refine((c) => Object.keys(c.seen).length <= CURSOR_MAX_ENTRIES && Object.keys(c.at).length <= CURSOR_MAX_ENTRIES);

/** What the caller has already been told, per send handle. Opaque to the client; it only filters. */
export interface Cursor { v: 1; seen: Record<string, string>; at: Record<string, number> }
const EMPTY: Cursor = { v: 1, seen: {}, at: {} };

/** Mint the opaque cursor: base64url of a small versioned JSON, guaranteed to leave the server unredacted. */
export function encodeCursor(c: Cursor): string {
  for (let p = 0; p <= 15; p++) {
    const s = CURSOR_PREFIX + Buffer.from(JSON.stringify(p ? { ...c, p } : c)).toString("base64url");
    if (redactText(s) === s) return s;
  }
  throw new Error("could not encode a reply cursor that survives redaction");
}

/** Read a client's cursor. Anything malformed or oversized is refused, never guessed at. */
export function decodeCursor(s: unknown): { ok: true; cursor: Cursor } | { ok: false } {
  if (typeof s !== "string" || s.length > CURSOR_MAX_CHARS || !s.startsWith(CURSOR_PREFIX)) return { ok: false };
  const body = s.slice(CURSOR_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return { ok: false };
  let raw: unknown;
  try { raw = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return { ok: false }; }
  const r = cursorSchema.safeParse(raw);
  if (!r.success) return { ok: false };
  return { ok: true, cursor: { v: 1, seen: r.data.seen, at: r.data.at } };
}

/** Who counts as "you": the owner's static client ids share one scope; every other client id (dynamically registered) is its own; no id, none. */
export function ownerScope(ownerIds: readonly (string | undefined)[]): (clientId: string) => string[] {
  const owners = [...new Set(ownerIds.filter((x): x is string => !!x))];
  return (id) => (!id ? [] : owners.includes(id) ? [...owners] : [id]);
}

type Status = "answered" | "new_output" | "working" | "waiting_for_input" | "reporting_error" | "nothing_new" | "state_unknown" | "transcript_unavailable" | "not_readable" | "external";
const NEWS: readonly Status[] = ["answered", "new_output", "waiting_for_input", "reporting_error"];
type Looked = Turn[] | ConversationUnavailable | GcError;
/** One call's reads, per session: anything-back's own, never shared between calls. */
export type Cache = Map<string, { sig: string; turns: Looked; reads: number }>;
export interface Entry { name: string; session: string; handle: string; status: Status; [k: string]: unknown }
export const SHARED_TURN_SESSIONS = 16;

/** The notice refresher's process-wide cache: ONLY successful turn reads (a conversation that could not be read is no more a success than an error is),
 *  one per session, keyed by the full signature, least recently used out. A failed or unavailable read is never stored and the per-call 3-reads cap stays with the caller's own Cache, so a changed session is re-read and an error never sticks. */
export class SharedTurnCache {
  private m = new Map<string, { sig: string; turns: Turn[] }>();
  get size(): number { return this.m.size; }
  get(session: string, sig: string): Turn[] | undefined {
    const e = this.m.get(session);
    if (!e || e.sig !== sig) return undefined;
    this.m.delete(session); this.m.set(session, e);
    return e.turns;
  }
  set(session: string, sig: string, turns: Turn[]): void {
    this.m.delete(session);
    this.m.set(session, { sig, turns });
    while (this.m.size > SHARED_TURN_SESSIONS) this.m.delete(this.m.keys().next().value!);
  }
}

function phrase(e: Entry): string {
  const n = speakName(e.name);
  switch (e.status) {
    case "answered": return `${n} answered`;
    case "new_output": return `${n} said something new`;
    case "working": return `${n} is still working`;
    case "waiting_for_input": return `${n} is waiting for input`;
    case "reporting_error": return `${n} is reporting an error`;
    case "nothing_new": return `nothing new from ${n}`;
    case "state_unknown": return `${n}'s state could not be read`;
    case "transcript_unavailable": return `${n}'s reply cannot be read here`;
    case "not_readable": return `${n} is not readable here`;
    case "external": return `${n} is an external agent; wait on its handle`;
  }
}

const BAD_CURSOR: ToolResult = { text: "That cursor is not valid, so nothing was read. Ask again without a cursor.", structured: { found: false, reason: "bad_cursor" } };

/** One look at one agent: its small session record, then (only if that says something may be new) its transcript. Used by anything-back and by the notice
 *  refresher. `words` is the reply's word count (set with a preview, kept out of the entry so anything-back's answer is unchanged). `shared`, when given, is
 *  consulted and filled with successful transcript reads only; anything-back never passes it. */
export async function assessHandle(d: Deps, who: WriteCtx | undefined, h: OpenHandle, c: Cursor, cache: Cache, budget?: (cap: number) => number, shared?: SharedTurnCache, until?: number): Promise<{ entry: Entry; fetched: boolean; words?: number; closed?: true }> {
  let detail: any = null, unreadable: string | undefined, errCode: string | undefined;
  try { detail = await d.gc.get(`/session/${encodeURIComponent(h.session)}`, {}, budget?.(3000)); }
  catch (e) { if (!(e instanceof GcError)) throw e; unreadable = e.kind; errCode = e.code; }
  const ref: SessionRef = detail && typeof detail === "object" ? { ...detail, id: h.session } : { id: h.session };
  const base = { name: clip(clean(labelOf(ref)), 60), session: h.session, handle: h.handle };
  // Positive evidence that the session is gone: its own read says state closed, or answers 404 with code session-not-found. Any other failure proves nothing.
  // Only the API's own "session-not-found" counts: a 404 also answers code "city-not-found" while the city is not running (a supervisor restart), which proves nothing about the session.
  const closed = (detail && typeof detail === "object" && String((detail as { state?: unknown }).state ?? "").toLowerCase() === "closed") || (unreadable === "not_found" && errCode === "session-not-found");
  const done = (entry: Entry, fetched = false, words?: number) => ({ entry, fetched, ...(words === undefined ? {} : { words }), ...(closed ? { closed: true as const } : {}) });
  const v = readVerdict(d, who, ref);
  if (!v.ok) return done({ ...base, status: "not_readable", reason: v.reason });
  if (!detail || typeof detail !== "object") return done({ ...base, status: "state_unknown", reason: unreadable ?? "no_record" });
  const state = deriveState(detail, ref, false);
  const ps = detail.program_status?.state;
  if (ps === "blocked" || ps === "error") {
    const kind = ps === "blocked" && ["permission", "question", "auth"].includes(detail.program_status?.kind) ? detail.program_status.kind : undefined;
    return done({ ...base, status: ps === "blocked" ? "waiting_for_input" : "reporting_error", state,
      observation: { state: ps === "blocked" ? "waiting for input" : "reporting an error", source: "program_status", ...(kind ? { kind } : {}) } });
  }
  const turn: TurnState = turnState(detail, ref);
  // Text written while the turn runs is progress, never the answer: the transcript is not read until the turn is over.
  // With `until` (an earlier send's answer, looked for after a newer send) the agent may be running its NEXT turn, so that is no reason to stop.
  if (turn === "running" && until === undefined) return done({ ...base, status: "working", state, turn_state: turn });
  const boundary = Math.max(h.since, c.at[h.handle] ?? -Infinity);
  const active = Date.parse(String(detail.last_active ?? ""));
  if (Number.isFinite(active) && active <= boundary) return done({ ...base, status: "nothing_new", state, turn_state: turn });
  if (until !== undefined) return earlierAnswer(d, h, c, base, state, turn, until, budget, done);
  const sig = `${detail.last_active}|${detail.activity}|${detail.turn?.state}|${ps}|${detail.state}`;
  let cached = cache.get(h.session), fetched = false;
  if (!cached || (cached.sig !== sig && cached.reads < MAX_FETCHES_PER_AGENT)) {
    const hit = shared?.get(h.session, sig);
    if (hit) { cached = { sig, turns: hit, reads: cached?.reads ?? 0 }; cache.set(h.session, cached); }   // not a read: nothing was fetched
    else {
      let turns: Looked;
      try { turns = await assistantTurnsOf(d, h.session, budget?.(4000)); }
      catch (e) { if (!(e instanceof GcError)) throw e; turns = e; }   // counted like a read, so a failing agent is not retried past the cap
      cached = { sig, turns, reads: (cached?.reads ?? 0) + 1 };
      cache.set(h.session, cached);
      fetched = true;
      if (Array.isArray(turns)) shared?.set(h.session, sig, turns);
    }
  }
  if (cached.turns instanceof GcError) return done({ ...base, status: "transcript_unavailable", state, turn_state: turn, reason: cached.turns.kind }, fetched);
  if (cached.turns instanceof ConversationUnavailable) {
    return done({ ...base, status: "transcript_unavailable", state, turn_state: turn, reason: "conversation_unavailable", available_projection: cached.turns.projection,
      preview_tool: { tool: "peek_session", arguments: { session: h.session } } }, fetched);
  }
  // The same rule as wait_for_reply: once the turn is over its LAST message after the send is the answer; with no turn signal it is only new output.
  const last = cached.turns.filter((t) => Date.parse(String(t.timestamp ?? "")) > h.since).at(-1);
  if (!last) return done({ ...base, status: "nothing_new", state, turn_state: turn }, fetched);
  const full = clean(last.text), id = replyId(last.timestamp, full);
  if (c.seen[h.handle] === id) return done({ ...base, status: "nothing_new", state, turn_state: turn, already_reported: id }, fetched);
  return done({ ...base, status: turn === "ended" ? "answered" : "new_output", state, turn_state: turn, ...(turn === "ended" ? { turn_complete: true, interim: false } : {}),
    reply_id: id, at: last.timestamp, preview: clip(full, PREVIEW_CHARS), untrusted: true, read_more: { tool: "read_more", arguments: { session: h.session, offset: 0, reply_id: id } } }, fetched, wordCount(full));
}

/** A tool result in the conversation projection: a user-role entry, but not something the person said. */
const TOOL_RESULT = /^\s*\[(?:result|tool_result)\b/i;
const isRole = (t: Turn, re: RegExp) => re.test(String(t.role ?? ""));

/** The answer to an EARLIER send, looked for after a newer send (`until` is that send's time). Only replies at or before `until` count, and only a turn that ended: the
 *  last assistant message in (since, until] is the answer when the next real entry is the person's own message (the newer send was delivered after it), or when nothing follows and
 *  the agent's turn is over. A message the person sent while the turn was running is queued and is not a user entry in the projection, so text that is followed by more assistant
 *  text is mid-turn and never an answer. "nothing_new" is final (no answer, and none can still appear in the window); "working" is not (the turn may yet end with nothing after). */
async function earlierAnswer(d: Deps, h: OpenHandle, c: Cursor, base: { name: string; session: string; handle: string }, state: unknown, turn: TurnState, until: number,
  budget: ((cap: number) => number) | undefined, done: (entry: Entry, fetched?: boolean, words?: number) => { entry: Entry; fetched: boolean; words?: number }) {
  let turns: Turn[] | ConversationUnavailable | GcError;
  try { turns = await allTurnsOf(d.gc, h.session, budget?.(4000)) as Turn[]; }
  catch (e) { if (e instanceof ConversationUnavailable || e instanceof GcError) turns = e; else throw e; }
  if (turns instanceof GcError) return done({ ...base, status: "transcript_unavailable", state, turn_state: turn, reason: turns.kind }, true);
  if (turns instanceof ConversationUnavailable) return done({ ...base, status: "transcript_unavailable", state, turn_state: turn, reason: "conversation_unavailable", available_projection: turns.projection }, true);
  const ms = (t: Turn) => Date.parse(String(t.timestamp ?? ""));
  let idx = -1;
  turns.forEach((t, i) => { if (isRole(t, /assistant|agent/i) && ms(t) > h.since && ms(t) <= until) idx = i; });
  if (idx < 0) return done({ ...base, status: "nothing_new", state, turn_state: turn }, true);
  let next = idx + 1;
  while (next < turns.length && isRole(turns[next], /user/i) && TOOL_RESULT.test(String(turns[next].text ?? ""))) next++;   // tool results are not messages
  const follower = turns[next];
  const answered = follower ? isRole(follower, /user/i) : turn === "ended";
  if (!answered) return done({ ...base, status: follower ? "nothing_new" : "working", state, turn_state: turn }, true);
  const last = turns[idx];
  const full = clean(last.text), id = replyId(last.timestamp, full);
  if (c.seen[h.handle] === id) return done({ ...base, status: "nothing_new", state, turn_state: turn, already_reported: id }, true);
  return done({ ...base, status: "answered", state, turn_state: turn, turn_complete: true, interim: false, reply_id: id, at: last.timestamp, preview: clip(full, PREVIEW_CHARS), untrusted: true,
    read_more: { tool: "read_more", arguments: { session: h.session, offset: 0, reply_id: id } } }, true, wordCount(full));
}

/** latest_reply and wait_for_reply with the cross-handle answer. Only their handlers change: their definitions, cursor argument included, are the frozen ones in src/voice.ts. */
export function withAnythingBack(tools: ToolDef[], d: Deps, who?: WriteCtx): ToolDef[] {
  const clock = d.clock ?? realClock;
  const client = who?.principal ?? who?.client ?? "";
  const scope = (d.scopeOf ?? ownerScope([]))(client);

  /** The answer for one round of looks: per agent, a spoken summary, and the cursor covering what it reported. */
  function answer(entries: Entry[], c: Cursor, omitted: number, extra: Record<string, unknown>): ToolResult {
    const next: Cursor = { v: 1, seen: {}, at: {} };
    for (const e of entries) {
      if (typeof e.reply_id === "string") { next.seen[e.handle] = e.reply_id; const ms = Date.parse(String(e.at ?? "")); if (Number.isFinite(ms) && ms >= 0) next.at[e.handle] = ms; }
      else {
        if (c.seen[e.handle] !== undefined) next.seen[e.handle] = c.seen[e.handle];
        if (c.at[e.handle] !== undefined) next.at[e.handle] = c.at[e.handle];
      }
    }
    const summary = entries.map(phrase).join("; ");
    const said = entries.filter((e) => typeof e.preview === "string").map((e) => ` ${speakName(e.name)} said ${UNTRUSTED_MARK}: ${e.preview}`).join("");
    const more = omitted ? ` ${omitted} more not checked.` : "";
    return { text: clip(`${summary.charAt(0).toUpperCase()}${summary.slice(1)}.${more}${said}`, SPOKEN_MAX),
      structured: { found: true, aggregate: true, news: entries.some((e) => NEWS.includes(e.status)), complete: false, completion: "not_proven",
        agents: entries, ...(omitted ? { omitted_agents: omitted } : {}), next_cursor: encodeCursor(next), ...extra } };
  }

  const aggregate = (kind: "latest" | "wait") => guard(async ({ a, c, open }: { a: Record<string, unknown>; c: Cursor; open: OpenHandle[] }) => {
    const newest = new Map<string, OpenHandle>();
    for (const h of open) if (!newest.has(h.session)) newest.set(h.session, h);   // open is newest first: one answer per agent, under its newest send
    // An external agent's handle is listed (with the wait call) only to an unlocked caller, and never read here; with the switch off it is not listed at all.
    const external = [...newest.values()].filter((h) => isExtKey(h.session) && d.unified !== undefined && who !== undefined && d.unified.unlocked(who)).slice(0, MAX_AGENTS)
      .map((h): Entry => ({ name: clip(parseKey(h.session, d.unified!.sockets)?.name ?? "external", 60), session: h.session, handle: h.handle, status: "external", source: "external", continue_wait: { tool: "wait_for_reply", arguments: { handle: h.handle } } }));
    const agents = [...newest.values()].filter((h) => !isExtKey(h.session));
    const picked = agents.slice(0, MAX_AGENTS), omitted = agents.length - picked.length;
    const cache: Cache = new Map();
    let fetches = 0;
    const round = async (budget?: (cap: number) => number) => {
      const looks = await Promise.all(picked.map((h) => assessHandle(d, who, h, c, cache, budget)));
      fetches += looks.filter((l) => l.fetched).length;
      return [...looks.map((l) => l.entry), ...external];
    };
    if (kind === "latest") return answer(await round(), c, omitted, { fetches });
    const start = clock.now();
    const wait = Math.min(MAX_WAIT_S, Math.max(1, Math.floor(Number(a.max_seconds ?? WAIT_DEFAULT_S)) || WAIT_DEFAULT_S)) * 1000;
    const deadline = start + wait;
    const budget = (cap: number): number => {
      const remaining = deadline - clock.now();
      if (remaining <= 0) throw new GcError(0, "wait deadline reached", "timeout");
      return Math.min(cap, remaining);
    };
    let entries: Entry[], polls = 0;
    for (;;) {   // poll the small records until something is new for any agent, or the wait ends
      polls++;
      entries = await round(budget);
      if (entries.some((e) => NEWS.includes(e.status))) break;
      const remaining = deadline - clock.now();
      if (remaining <= 0) break;
      await clock.sleep(Math.min(POLL_MS, remaining));
      if (clock.now() >= deadline) break;
    }
    const news = entries.some((e) => NEWS.includes(e.status));
    const more = !news || entries.some((e) => e.status === "working" || e.status === "new_output");
    const r = answer(entries, c, omitted, { waited_ms: clock.now() - start, polls, fetches });
    return more ? { ...r, structured: { ...r.structured, continue_wait: { tool: "wait_for_reply", arguments: { cursor: r.structured.next_cursor, max_seconds: wait / 1000 } } } } : r;
  });

  const wrap = (t: ToolDef, kind: "latest" | "wait"): ToolDef => {
    const run = aggregate(kind);
    return {
      ...t,
      handler: async (args) => {
        const { cursor, ...a } = (args ?? {}) as Record<string, unknown>;
        // A named session, a handle or a since/after_reply_id boundary is today's targeted read; the cursor does not apply there.
        const targeted = (kind === "latest" ? ["session"] : ["session", "handle", "since", "after_reply_id", "cancel_wait"]).some((k) => a[k] !== undefined);
        if (targeted) return t.handler(a);
        const c = cursor === undefined ? { ok: true as const, cursor: EMPTY } : decodeCursor(cursor);
        if (!c.ok) return BAD_CURSOR;
        let open: OpenHandle[];
        try { open = d.markers?.openFor(scope, MAX_HANDLES_READ) ?? []; }
        catch (e) { return guard(() => Promise.reject(e instanceof ReplyStateError ? e : new ReplyStateError("reply state could not be read")))({}); }   // an unreadable reply state is the honest "unavailable" answer, never the default-session one
        if (!open.length) return t.handler(a);   // nothing sent from this scope: exactly today's default-session answer
        // A cursor only filters: entries for handles outside this scope are dropped, never read or echoed.
        const inScope = new Set(open.map((h) => h.handle));
        const keep = <V>(m: Record<string, V>) => Object.fromEntries(Object.entries(m).filter(([h]) => inScope.has(h)));
        return run({ a, c: { v: 1, seen: keep(c.cursor.seen), at: keep(c.cursor.at) }, open });
      },
    };
  };
  return tools.map((t) => (t.name === "latest_reply" ? wrap(t, "latest") : t.name === "wait_for_reply" ? wrap(t, "wait") : t));
}
