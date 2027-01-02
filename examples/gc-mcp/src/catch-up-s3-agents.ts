// Recap S3 (level 3), "agents, in their own words": every session that is not closed and was active after its own window began (asleep ones included, G7), up to 8 read, with each one's
// assistant turns dated inside its window, newest first, whole turns. Budgets: 3,000 characters per agent and 16,384 bytes across all; what does not fit is named with `more`, which
// points at read_session. A reply the person was told about (the agent's "answered" notice) is `replied_to_you` only when the turn shown IS that reply (its reply id, else time, agent and the same start of text).
import { readVerdict } from "./access.js";
import { redactText } from "./redact.js";
import { spokenName, type SessionRef } from "./sessions.js";
import { clean, clip } from "./text.js";
import { replyId, type Turn } from "./voice.js";
import type { StoredNotice } from "./notice-state.js";
import type { Deps } from "./tools.js";

export const AGENT_WORDS_MAX = 3_000;
export const AGENTS_WORDS_TOTAL = 16_384;
export const AGENTS_READ_MAX = 8;
export const REPLIED_SUMMARY_MAX = 400;
const ABSOLUTE_PATH = /(?<![\w./-])\/(?:[\w.@+-]+\/)*([\w.@+-]+)\/?/g;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const utf8 = (s: string): number => Buffer.byteLength(s, "utf8");
const isClosed = (s: SessionRef): boolean => String(s.state ?? "").toLowerCase() === "closed";

/** One agent's words: the text an agent wrote, cleaned, redacted and with every path reduced to its last element. */
export const wordsOf = (text: unknown): string => clean(redactText(str(text))).replace(ABSOLUTE_PATH, "$1");

export interface Candidates { read: SessionRef[]; overLimit: SessionRef[]; windowOf: Map<string, { from: number; source: "heard" | "city" }> }

/** Sessions that are not closed, may be read, and were active after their own window began (their heard mark, or the city window), newest activity first; the first 8 are read. */
export function agentCandidates(d: Deps, who: Parameters<typeof readVerdict>[1], sessions: readonly SessionRef[], cityFrom: number, heardAt: (session: string) => number | undefined): Candidates {
  const windowOf = new Map<string, { from: number; source: "heard" | "city" }>();
  const live = sessions.filter((s) => {
    if (isClosed(s) || !readVerdict(d, who, s).ok) return false;
    const heard = heardAt(s.id), from = heard !== undefined && heard > cityFrom ? heard : cityFrom;
    windowOf.set(s.id, { from, source: heard !== undefined && heard > cityFrom ? "heard" : "city" });
    return Date.parse(str(s.last_active)) > from;
  }).sort((a, b) => Date.parse(str(b.last_active)) - Date.parse(str(a.last_active)));
  return { read: live.slice(0, AGENTS_READ_MAX), overLimit: live.slice(AGENTS_READ_MAX), windowOf };
}

export interface AgentWords { at: string; text: string; cut?: true }
export interface AgentEntry {
  agent: string; session_id: string; window_from: string; window_source: "heard" | "city"; created_in_window?: boolean;
  words: AgentWords[]; turns: number; turns_at_least: boolean;
  more?: { tool: "read_session"; arguments: { session: string; last: number } };
  replied_to_you?: { at: string; summary: string }; holding?: { bead: string; title: string; updated_at: string }; untrusted: true;
  /** Internal, not in the wire shape. */
  spoken: string; repliedNotice?: { id: string; turnAt: string; whole: boolean };
}
export interface AgentsRead { agents: AgentEntry[]; quiet: { agent: string; heard_at: string }[]; unchecked: { agent: string; reason: string }[] }

export interface AgentReads { session: SessionRef; turns: Turn[] | { unchecked: string }; window: { from: number; source: "heard" | "city" }; holding?: { bead: string; title: string; updated_at: string } }

/** The notice (if any) whose reply is this turn: by reply id, else by time, agent and the same start of text. Unsure is no match. */
function matches(n: StoredNotice, t: Turn): boolean {
  const text = clean(str(t.text));
  if (n.ref && replyId(t.timestamp, text) === n.ref) return true;
  const head = clean(n.summary).slice(0, 40);
  return !!head && head.length >= 20 && Date.parse(str(t.timestamp)) === n.since && text.startsWith(head);
}

/**
 * The agents section. `sessionsComplete` says the sessions leg was read in full: only then is anyone "quiet". A read that failed is listed as unchecked, with why.
 */
export function buildAgentsS3(d: Deps, who: Parameters<typeof readVerdict>[1], reads: readonly AgentReads[], overLimit: readonly SessionRef[], o: { through: number; cityFrom: number; answered: readonly StoredNotice[]; heardAt: (session: string) => number | undefined; sessionsComplete: boolean; createdAt?: (s: SessionRef) => number | undefined }): AgentsRead {
  const out: AgentsRead = { agents: [], quiet: [], unchecked: overLimit.filter((s) => readVerdict(d, who, s).ok).map((s) => ({ agent: spokenName(s), reason: "over_limit" })) };
  let bytes = 0;
  for (const r of reads) {
    const s = r.session, name = spokenName(s);
    if (!Array.isArray(r.turns)) { out.unchecked.push({ agent: name, reason: r.turns.unchecked }); continue; }
    const dated = r.turns.map((t) => ({ t, at: Date.parse(str(t.timestamp)) })).filter((x) => Number.isFinite(x.at));
    const inside = dated.filter((x) => x.at > r.window.from && x.at <= o.through).sort((a, b) => b.at - a.at);
    if (!inside.length) {
      const heard = o.heardAt(s.id);
      if (heard !== undefined && o.sessionsComplete) out.quiet.push({ agent: name, heard_at: new Date(heard).toISOString() });
      continue;
    }
    const atLeast = Math.min(...dated.map((x) => x.at)) > r.window.from;   // the newest segment starts inside the window, so older turns may exist
    const words: AgentWords[] = [];
    let chars = 0, omitted = false;
    for (const { t, at } of inside) {
      const text = wordsOf(t.text);
      if (!text) continue;
      const whole = words.length === 0 && text.length > AGENT_WORDS_MAX;
      const shown = whole ? clip(text, AGENT_WORDS_MAX) : text;
      if (words.length && chars + shown.length > AGENT_WORDS_MAX) { omitted = true; break; }
      if (bytes + utf8(shown) > AGENTS_WORDS_TOTAL) { omitted = true; break; }
      words.push({ at: new Date(at).toISOString(), text: shown, ...(whole ? { cut: true as const } : {}) });
      chars += shown.length; bytes += utf8(shown);
      if (whole) { omitted = true; break; }
    }
    const replied = o.answered.filter((n) => n.session === s.id && n.since > r.window.from && n.since <= o.through)
      .map((n) => ({ n, turn: inside.find((x) => matches(n, x.t)) })).find((x) => x.turn);
    const shownReply = replied && words.find((w) => w.at === new Date(replied.turn!.at).toISOString());
    const more = omitted || atLeast || words.length < inside.length;
    out.agents.push({
      agent: clip(clean(s.alias || s.template || s.agent_name || s.id), 120), session_id: s.id, window_from: new Date(r.window.from).toISOString(), window_source: r.window.source,
      ...(o.createdAt?.(s) !== undefined ? { created_in_window: o.createdAt(s)! > o.cityFrom } : {}), words, turns: inside.length, turns_at_least: atLeast,
      ...(more ? { more: { tool: "read_session" as const, arguments: { session: s.id, last: Math.min(50, Math.max(3, inside.length)) } } } : {}),
      ...(replied && shownReply ? { replied_to_you: { at: new Date(replied.turn!.at).toISOString(), summary: clip(clean(replied.n.summary), REPLIED_SUMMARY_MAX) }, repliedNotice: { id: replied.n.id, turnAt: shownReply.at, whole: !shownReply.cut } } : {}),
      ...(r.holding ? { holding: r.holding } : {}), untrusted: true, spoken: name,
    });
  }
  return out;
}

/** The entry as the wire carries it: without the internal fields. */
export function agentView(a: AgentEntry): Record<string, unknown> {
  const { spoken: _s, repliedNotice: _r, ...view } = a;
  return view;
}
