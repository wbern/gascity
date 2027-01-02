// Recap S3 (level 3): the answer as facts by category, in their own words. Speaking order: coverage, needs you, broke (new, then unknown), landed, agents, still failing (one line),
// and last what could not be read and what is not covered. Budget order is not speaking order: the lines that are never cut (coverage, needs you, new and unknown breakage, what could
// not be read, not covered) are reserved first, and only what is left is shared out. Voice is at most RECAP_VOICE_MAX characters; text and structured are each at most 24 KB in UTF-8 bytes.
// Nothing here reads the city; catch-up.ts gathers and this builds the three forms of one answer.
import { andList, relative, utcLabel } from "./catch-up-shape.js";
import type { Section } from "./catch-up-sections.js";
import type { BrokeFacts } from "./catch-up-s3-broke.js";
import { agentView, type AgentEntry, type AgentsRead } from "./catch-up-s3-agents.js";
import { landedView, type LandedItem, type LandedRead } from "./catch-up-s3-landed.js";
import { clip, plural } from "./text.js";
import { UNTRUSTED_MARK } from "./voice.js";

export const RECAP_VOICE_MAX = 2_000;
export const RECAP_BYTES_MAX = 24 * 1024;
export const AGENT_VOICE_MAX = 600;
export const AGENT_VOICE_FLOOR = 120;
export const VOICE_AGENTS = 6;
export const VOICE_LANDED = 5;
const AGENT_WORDS_CHARS = 3_000;
const DAY = 86_400_000;
const STRUCT_LANDED_CAP = 25;
const SENT = "\u0001";   // where the untrusted mark may go; the first one stays, the others go

/** What one level 3 window read, besides the sections level 1 already builds. */
export interface S3Facts {
  broke: BrokeFacts; lookback: "read" | "partial" | "failed";
  stuck: { agent: string; session_id: string; state: "stuck" | "reporting_error" }[];
  landed: LandedRead; agents: AgentsRead;
  /** Unread mail from agents the caller may read, as a count; `atLeast` when the page read did not hold it all. Absent when mail could not be read: never 0. */
  mail?: { count: number; atLeast: boolean };
}

export interface S3Input {
  /** Which categories were read in full: only those may say "nothing". */
  read: { needs: boolean; broke: boolean; landed: boolean; agents: boolean };
  facts: S3Facts; needs: Section; now: number; voice: boolean;
  win: { from: number; through: number; source: string; cappedAtWeek: boolean };
  prefix?: string; notes: readonly string[]; unavailable: readonly string[];
  bookmark: { state: string; reason?: string; pending_set: boolean; unconfirmed_recap: boolean };
  /** Not-covered stretches and the cut, as level 2 builds them (absent when the window had no marks). */
  notCovered?: { from: string; to: string; kind: string; merged?: number; clamped?: boolean }[]; cut?: Record<string, unknown>; complete: boolean;
  expired?: number; derived: Record<string, string>;
  /** A page of older landed work: only the landed part is built. */
  page?: { beforeAt: number; skip: number };
  /** Page tokens need the window. `skip` is how many of the items closed at exactly `beforeAt` were already listed. */
  token: (beforeAt: number, skip: number) => string;
}
export interface S3Answer { text: string; structured: Record<string, unknown>; said: string[]; repliedNotices: string[] }

/** A reason cut at a word, with no ellipsis (a mid-word ellipsis is read aloud). */
const shortReason = (s: string, max: number): string => { if (s.length <= max) return s; const cut = s.slice(0, max), sp = cut.lastIndexOf(" "); return (sp > max / 2 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-—]+$/, ""); };
const iso = (ms: number): string => new Date(ms).toISOString();
const last = (s: string): string => s.slice(s.lastIndexOf("/") + 1);
const bytes = (v: unknown): number => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");
/** Names as many as fit in `max` characters and counts the rest: "a, b and 12 more". */
export function listNames(names: readonly string[], max: number): string { return listNamesShown(names, max).text; }
/** The same, and how many names were really said. */
export function listNamesShown(names: readonly string[], max: number): { text: string; shown: number } {
  let shown = names.length;
  const text = (n: number): string => (n >= names.length ? andList(names) : `${names.slice(0, n).join(", ")}${n ? " " : ""}and ${names.length - n} more`);
  while (shown > 1 && text(shown).length > max) shown--;
  return { text: text(shown), shown };
}
const sentence = (s: string): string => (/[.!?]$/.test(s) ? s : `${s}.`);

/** Cut at the end of a sentence at or before `max` characters; else at a word; else hard. */
export function cutSentence(text: string, max: number): { text: string; whole: boolean } {
  if (text.length <= max) return { text, whole: true };
  const head = text.slice(0, max), end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! "));
  if (end >= max * 0.4) return { text: head.slice(0, end + 1), whole: false };
  const sp = head.lastIndexOf(" ");
  return { text: (sp > max * 0.4 ? head.slice(0, sp) : head.slice(0, max - 1)).trimEnd() + "…", whole: false };
}

// ---------------------------------------------------------------- coverage

/** "Covers since you left, Fri 27 Dec 17:45 UTC, 2 days ago." One form for every source. */
export function coverageLine(source: string, from: number, through: number, now: number): string {
  const ago = (t: number) => relative(now - t);
  switch (source) {
    case "away": return `Covers since you left, ${utcLabel(from)}, ${ago(from)} ago.`;
    case "bookmark": return `Covers since you caught up, ${ago(from)} ago.`;
    case "since": return `Covers the last ${relative(now - from)}.`;
    case "repeat": return `Covers ${ago(from)} ago to ${now - through < 60_000 ? "now" : `${ago(through)} ago`}, the recap said again.`;
    case "unavailable": return "Covers the last 12 hours, because I couldn't read where you left off.";
    default: return "Covers the last 12 hours.";
  }
}

// ---------------------------------------------------------------- the pieces, as data

interface Need { kind: "question" | "permission" | "waiting_for_input" | "decision"; agent: string; session?: string; sure: boolean; prompt: string; options: string[]; asked_by?: string; bead?: string; view: Record<string, unknown> }

function needsOf(s: Section, mail: S3Facts["mail"]): { items: Need[]; older: number; unreadMail?: number; mailAtLeast?: boolean } {
  const items: Need[] = s.items.map((i) => {
    const v = i.view as Record<string, unknown>, kind = v.kind as string;
    if (kind === "decision") return { kind: "decision", agent: String(v.asked_by ?? ""), prompt: String(v.question ?? ""), options: [], asked_by: v.asked_by as string | undefined, bead: String(v.bead ?? ""), sure: true, view: { kind: "gate", bead: v.bead, question: v.question, asked_by: v.asked_by, created_at: v.created_at, untrusted: true } };
    return { kind: (kind === "question" || kind === "permission" ? kind : "waiting_for_input") as Need["kind"], agent: String(v.name ?? ""), session: String(v.session_id ?? ""), sure: v.unconfirmed !== true, prompt: String(v.prompt ?? ""), options: Array.isArray(v.options) ? v.options.map(String) : [],
      view: { kind: kind === "waiting_for_input" ? "waiting_for_input" : kind, agent: v.name, session_id: v.session_id, request_id: v.request_id, ...(v.prompt !== undefined ? { prompt: v.prompt } : {}), ...(Array.isArray(v.options) ? { options: v.options } : {}), untrusted: true, unconfirmed: v.unconfirmed === true } };
  });
  return { items, older: Number(s.extra.older_decisions ?? 0), ...(mail ? { unreadMail: mail.count, mailAtLeast: mail.atLeast } : {}) };
}

// ---------------------------------------------------------------- voice

interface VoiceTier { prompt: number; landed: number; agents: number; quiet: boolean; still: number; compactNeeds?: boolean; compactBroke?: boolean }
const TIERS: VoiceTier[] = [
  { prompt: 400, landed: VOICE_LANDED, agents: VOICE_AGENTS, quiet: true, still: 4 },
  { prompt: 400, landed: VOICE_LANDED, agents: VOICE_AGENTS, quiet: false, still: 4 },
  { prompt: 400, landed: VOICE_LANDED, agents: 4, quiet: false, still: 4 },
  { prompt: 160, landed: VOICE_LANDED, agents: 4, quiet: false, still: 3 },
  { prompt: 160, landed: 3, agents: 4, quiet: false, still: 3 },
  { prompt: 80, landed: 3, agents: 2, quiet: false, still: 2 },
  { prompt: 0, landed: 0, agents: 2, quiet: false, still: 1 },
  { prompt: 0, landed: 0, agents: 0, quiet: false, still: 1 },
  { prompt: 0, landed: 0, agents: 0, quiet: false, still: 1, compactNeeds: true, compactBroke: true },
];

function needSentence(n: Need, prompt: number): string {
  const who = n.agent || "an agent";
  if (n.kind === "decision") { const q = prompt > 0 ? clip(n.prompt, prompt) : ""; return `Decision${n.asked_by ? ` from ${who}` : ""}${q ? `${SENT}: ${q}` : ""}.`; }
  const opts = n.kind === "question" && n.options.length ? ` (${plural(n.options.length, "option")})` : "";
  const lead = n.kind === "question" ? (n.sure ? "has a question" : "may have a question") : n.kind === "permission" ? (n.sure ? "needs your permission" : "may need your permission") : (n.sure ? "is waiting for you" : "may be waiting for you");
  const text = prompt > 0 && n.prompt ? `${SENT}: ${clip(n.prompt, prompt)}${n.kind === "question" && n.options.length && prompt >= 160 ? ` Options: ${n.options.map((o) => clip(o, 60)).join(", ")}.` : ""}` : "";
  return sentence(`${who} ${lead}${opts}${text}`);
}

function needsLines(items: Need[], t: VoiceTier, older: number, read: boolean): { lines: string[]; named: string[] } {
  const olderLine = older ? [`${plural(older, "older decision")} still open.`] : [];
  // Nothing new needs the person (said only for a read that finished); something older may still be open.
  if (!items.length) return { lines: [...(read ? [older ? "Nothing new needs you." : "Nothing needs you."] : []), ...olderLine], named: [] };
  if (t.compactNeeds) {
    // Only the sessions whose names were really said count as told: "and 40 more" tells nothing about the 40.
    const named: string[] = [], out: string[] = [];
    const by = (k: Need["kind"][], max: number, say: (list: string) => string): void => {
      const mine = items.filter((n) => k.includes(n.kind));
      if (!mine.length) return;
      const r = listNamesShown(mine.map((n) => n.agent || "an agent"), max);
      out.push(say(r.text)); named.push(...mine.slice(0, r.shown).map((n) => n.session ?? "").filter(Boolean));
    };
    by(["question"], 260, (l) => `Questions from ${l}.`); by(["permission"], 200, (l) => `Permission wanted by ${l}.`); by(["waiting_for_input"], 200, (l) => `Waiting for you: ${l}.`);
    const g = items.filter((n) => n.kind === "decision").length;
    if (g) out.push(`${plural(g, "decision")} waiting.`);
    return { lines: [...out, ...olderLine], named };
  }
  return { lines: [...items.map((n) => needSentence(n, t.prompt)), ...olderLine], named: items.map((n) => n.session ?? "").filter(Boolean) };
}

function landedSpoken(i: LandedItem, reason: number): string {
  // Credit: the worker by name; an assignee or the filer only as such. "Shipped" only when the bead's own outcome says shipped; otherwise the recorded outcome and the fact.
  const who = i.spoken.worker ?? (i.spoken.assignee ? `assigned to ${i.spoken.assignee}` : i.spoken.filedBy ? `filed by ${i.spoken.filedBy}` : "");
  const outcome = i.landed.outcome ?? "", fact = i.landed.pr ? `PR ${i.landed.pr.number}` : i.landed.commit && i.landed.branch ? `commit on ${i.landed.branch}` : i.landed.commit ? "a commit" : "";
  const record = /^shipped$/i.test(outcome) && i.landed.pr ? `shipped as ${fact}` : [outcome, fact].filter(Boolean).join(", ");
  const said = reason > 0 && i.close_reason ? ` — ${i.spoken.worker ? `${i.spoken.worker} said` : "close reason"}: ${clip(i.close_reason, reason)}` : "";
  const parts = [who, record].filter(Boolean);
  return sentence(`"${clip(i.title || "(no title)", 70)}"${parts.length ? ", " + parts.join(", ") : ""}${said}`);
}

const dayName = (t: number): string => utcLabel(t).slice(0, 10);

/** The landed part: items closed in the last 24 hours, newest first up to `n`; everything else is a count per day. Returns the lines and the time the spoken items reach down to. */
function landedLines(items: readonly LandedItem[], now: number, n: number): { lines: string[]; spoken: LandedItem[]; rest: number } {
  const recent = items.filter((i) => now - Date.parse(i.closed_at) <= DAY);
  const spoken = recent.slice(0, n), others = items.filter((i) => !spoken.includes(i));
  const lines: string[] = [];
  if (spoken.length) lines.push(`Landed:${SENT} ${spoken.map((i) => landedSpoken(i, spoken.length <= 2 ? 160 : 90)).join(" ")}`);
  if (others.length) {
    const days = new Map<string, number>();
    for (const i of others) days.set(dayName(Date.parse(i.closed_at)), (days.get(dayName(Date.parse(i.closed_at))) ?? 0) + 1);
    const list = [...days].slice(0, 3).map(([d, c]) => `${d}: ${c}`), more = days.size - list.length;
    lines.push(`${spoken.length ? "More closed" : "Closed"} ${list.join(", ")}${more > 0 ? ` and ${plural(more, "earlier day")}` : ""}; say older.`);
  }
  return { lines, spoken, rest: others.length };
}

function stillLine(o: BrokeFacts["ongoing"], max: number): string[] {
  if (!o.length) return [];
  const one = (x: BrokeFacts["ongoing"][number]) => `${last(x.order)} (since ${x.since_at_least ? "at least " : ""}${utcLabel(Date.parse(x.failing_since)).slice(0, 10)}${x.reason ? `, ${shortReason(x.reason, 40)}` : ""}${x.reason_changed ? ", the reason changed" : ""})`;
  const shown = o.slice(0, max);
  return [`Still failing from before: ${shown.map(one).join(", ")}${o.length > shown.length ? `, and ${o.length - shown.length} more` : ""}.`];
}

/** Orders past the history check: neither new nor still failing, said as what they are. */
function uncheckedLine(f: S3Facts): string[] {
  const u = f.broke.unchecked;
  return u.length ? [`${plural(u.length, "more order")} failed; I didn't check whether they recovered: ${listNames(u.map((x) => last(x.order)), 200)}.`] : [];
}

function brokeLines(f: S3Facts, now: number, compact: boolean): string[] {
  const out: string[] = [];
  const newOnes = f.broke.new;
  if (compact) {
    if (newOnes.length) out.push(`Broke, new: ${listNames(newOnes.map((n) => last(n.order)), 260)}.`);
    if (f.broke.unknown.length) out.push(`${plural(f.broke.unknown.length, "order")} failed; I couldn't check whether that is new: ${listNames(f.broke.unknown.map((u) => last(u.order)), 260)}.`);
    const stuck = f.stuck.filter((x) => x.state === "stuck"), erring = f.stuck.filter((x) => x.state !== "stuck");
    if (stuck.length) out.push(`${plural(stuck.length, "agent")} look${stuck.length === 1 ? "s" : ""} stuck: ${listNames(stuck.map((x) => x.agent), 200)}.`);
    if (erring.length) out.push(`${plural(erring.length, "agent")} reporting an error: ${listNames(erring.map((x) => x.agent), 200)}.`);
    out.push(...uncheckedLine(f));
    return out;
  }
  for (const n of newOnes) out.push(sentence(`Broke, new: ${last(n.order)} failed ${plural(n.count, "time")}, ${relative(now - Date.parse(n.last))} ago${n.reason ? `: ${shortReason(n.reason, 90)}` : ""}`));
  for (const u of f.broke.unknown) out.push(`${last(u.order)} failed ${plural(u.count, "time")}; I couldn't check whether that is new.`);
  for (const s of f.stuck) out.push(`${s.agent} ${s.state === "stuck" ? "looks stuck" : "is reporting an error"}.`);
  out.push(...uncheckedLine(f));
  return out;
}

const agentName = (a: AgentEntry): string => a.spoken;

/** The agents block for `n` agents and `avail` characters, or nothing when they would each get less than the floor. Returns what was said whole (a reply) so the caller can mark it. */
function agentLines(agents: readonly AgentEntry[], quiet: readonly { agent: string }[], n: number, avail: number, now: number, withQuiet: boolean): { lines: string[]; said: AgentEntry[]; whole: AgentEntry[] } {
  const use = agents.slice(0, n);
  const lines: string[] = [], said: AgentEntry[] = [], whole: AgentEntry[] = [];
  const header = "Agents, in their own words:";
  let k = use.length;
  const over = (x: number) => use.slice(0, x).map((a) => `- ${agentName(a)} replied to you, 99 minutes ago: ""`.length).reduce((p, c) => p + c, header.length + 2 * x);
  while (k > 0 && Math.floor((avail - over(k)) / k) < AGENT_VOICE_FLOOR) k--;
  if (k > 0) {
    const share = Math.min(AGENT_VOICE_MAX, Math.floor((avail - over(k)) / k));
    lines.push(header);
    for (const a of use.slice(0, k)) {
      const w = a.words[0];
      if (!w) { lines.push(`- ${agentName(a)} wrote ${plural(a.turns, "turn")}; say read ${agentName(a)} for them.`); said.push(a); continue; }
      const cut = cutSentence(w.text, share), isReply = !!a.repliedNotice && a.repliedNotice.turnAt === w.at && a.repliedNotice.whole && cut.whole;
      lines.push(`- ${agentName(a)}${isReply ? " replied to you," : ","} ${relative(now - Date.parse(w.at))} ago:${SENT} "${cut.text}"`);
      said.push(a); if (isReply) whole.push(a);
    }
  }
  const names = agents.slice(k > 0 ? k : 0).map(agentName);
  if (names.length && k < use.length + (agents.length - use.length)) lines.push(`${k > 0 ? "Also" : "Agents who"} wrote: ${listNames(names, 200)}; say read and the name for their words.`);
  if (withQuiet && quiet.length) lines.push(`Quiet since you heard them: ${listNames(quiet.map((q) => q.agent), 160)}.`);
  return { lines, said, whole };
}

function finishMark(lines: string[]): string {
  let first = true;
  const text = lines.join(" ").replace(new RegExp(` ?${SENT}`, "g"), () => { if (first) { first = false; return ` ${UNTRUSTED_MARK}`; } return ""; });
  return text;
}

function voiceAnswer(i: S3Input, needs: ReturnType<typeof needsOf>): { text: string; said: string[]; replied: string[]; landedSpoken: LandedItem[]; landedRest: number } {
  const f = i.facts, cover = coverageLine(i.win.source, i.win.from, i.win.through, i.now);
  const mail = needs.unreadMail ? [`${needs.mailAtLeast ? "At least " : ""}${needs.unreadMail} unread mail.`] : [];
  let best: ReturnType<typeof voiceAnswer> | undefined;
  for (const t of TIERS) {
    const nothingBroke = [...(i.read.broke && !f.broke.new.length && !f.broke.unknown.length && !f.stuck.length ? ["Nothing new broke."] : []), ...(i.read.landed && !f.landed.items.length ? ["No work closed."] : [])];
    const nl = needsLines(needs.items, t, needs.older, i.read.needs);
    const head = [...(i.prefix ? [i.prefix] : []), cover, ...nl.lines, ...mail, ...brokeLines(f, i.now, t.compactBroke === true), ...nothingBroke];
    const landed = landedLines(f.landed.items, i.now, t.landed);
    const tail = [...stillLine(f.broke.ongoing, t.still), ...i.notes];
    const markLen = head.concat(landed.lines, tail).some((l) => l.includes(SENT)) ? UNTRUSTED_MARK.length + 1 : 0;
    const fixed = [...head, ...landed.lines, ...tail].join(" ").replace(new RegExp(` ?${SENT}`, "g"), "").length + markLen;
    const avail = RECAP_VOICE_MAX - fixed - 1;
    const none = f.agents.agents.length ? [`${plural(f.agents.agents.length, "agent")} wrote; ask for them.`] : [];
    const ag = t.agents > 0 ? agentLines(f.agents.agents, f.agents.quiet, t.agents, avail + 0, i.now, t.quiet) : { lines: none, said: [] as AgentEntry[], whole: [] as AgentEntry[] };
    const all = [...head, ...landed.lines, ...ag.lines, ...tail];
    const text = finishMark(all);
    const said = [...nl.named.map((x) => `pending:${x}`), ...ag.whole.map((a) => `notice:${a.repliedNotice!.id}`)];
    best = { text, said, replied: ag.whole.map((a) => a.repliedNotice!.id), landedSpoken: landed.spoken, landedRest: landed.rest };
    if (text.length <= RECAP_VOICE_MAX) break;
  }
  return best!;
}

// ---------------------------------------------------------------- the give-way for text and structured

/** What each step of the give-way shortens. Items stay; their long parts shrink first, and only past that a count says what was left out. */
interface Shrink { landedCap: number; landedReason: number; promptMax: number; optMax: number; optCount: number; agentsTail1: boolean; agentsAll1: boolean; wordsClip?: number; reasonMax: number; orderCap: number; uncheckedCap: number }
export const MAX_SHRINK_STEP = 13;
export function shrinkFor(step: number): Shrink {
  return {
    landedCap: step >= 8 ? 0 : step >= 5 ? 10 : step >= 3 ? STRUCT_LANDED_CAP : Infinity,
    landedReason: step >= 10 ? 0 : step >= 2 ? 200 : 400,
    promptMax: step >= 12 ? 40 : step >= 10 ? 80 : step >= 6 ? 120 : 400,
    optMax: step >= 10 ? 40 : step >= 6 ? 60 : 200,
    optCount: step >= 13 ? 0 : step >= 10 ? 3 : Infinity,
    agentsTail1: step >= 1, agentsAll1: step >= 4,
    ...(step >= 13 ? { wordsClip: 0 } : step >= 11 ? { wordsClip: 100 } : step >= 9 ? { wordsClip: 300 } : step >= 7 ? { wordsClip: 800 } : {}),
    reasonMax: step >= 12 ? 30 : step >= 10 ? 60 : step >= 9 ? 120 : 300,
    orderCap: step >= 13 ? 3 : step >= 12 ? 10 : Infinity,
    uncheckedCap: step >= 12 ? 10 : step >= 9 ? 50 : step >= 3 ? 100 : Infinity,
  };
}
const capped = <T,>(xs: readonly T[], n: number): T[] => (n >= xs.length ? [...xs] : xs.slice(0, n));
/** The options of a need as shown at this step, and how many were left out. */
function optionsShown(n: Need, k: Shrink): { options: string[]; left: number } {
  const all = n.options.map((o) => clip(o, k.optMax)), shown = capped(all, k.optCount);
  return { options: shown, left: all.length - shown.length };
}

// ---------------------------------------------------------------- text

function textAnswer(i: S3Input, needs: ReturnType<typeof needsOf>, step: number): { text: string; said: string[]; replied: string[]; listed: number } {
  const f = i.facts, out: string[] = [], k = shrinkFor(step);
  const cap = Math.min(k.landedCap, f.landed.items.length);
  let marked = false;
  /** The untrusted mark stands once, before the first agent-written text. */
  const mark = (): void => { if (!marked) { marked = true; out.push(UNTRUSTED_MARK); } };
  if (i.prefix) out.push(i.prefix);
  out.push(coverageLine(i.win.source, i.win.from, i.win.through, i.now), `Window: ${iso(i.win.from)} to ${iso(i.win.through)}.`);
  const atLeast = (ok: boolean): string => (ok ? "" : "at least ");
  out.push(`Needs you (${atLeast(i.read.needs)}${needs.items.length}):`);
  if (!needs.items.length) out.push(i.read.needs ? "- nothing new." : "- not read (see below).");
  for (const n of needs.items) {
    const id = n.session ? ` (session ${n.session}, request ${(n.view.request_id as string) ?? "?"})` : n.bead ? ` (${n.bead})` : "";
    const o = optionsShown(n, k);
    if (n.prompt) mark();
    out.push(`- ${n.kind === "decision" ? "Decision" : n.kind === "question" ? "Question" : n.kind === "permission" ? "Permission" : "Waiting for input"}${n.agent ? ` from ${n.agent}` : ""}${id}${n.sure ? "" : " (not confirmed)"}${n.prompt ? `: ${clip(n.prompt, k.promptMax)}` : ""}${o.options.length ? ` Options: ${o.options.join(", ")}${o.left ? ` and ${o.left} more` : ""}.` : o.left ? ` ${plural(o.left, "option")}.` : ""}`);
  }
  if (needs.older) out.push(`${plural(needs.older, "older decision")} still open.`);
  if (needs.unreadMail !== undefined) out.push(`${needs.mailAtLeast ? "At least " : ""}${needs.unreadMail} unread mail.`);
  out.push("Broke:");
  const b = f.broke, orders = <T,>(xs: readonly T[]): T[] => capped(xs, k.orderCap);
  if (!b.new.length && !b.unknown.length && !f.stuck.length) out.push(i.read.broke ? "- nothing new." : "- not read (see below).");
  for (const n of orders(b.new)) out.push(`- New: ${n.order} failed ${plural(n.count, "time")}, ${n.first} to ${n.last}${n.reason ? `: ${clip(n.reason, k.reasonMax)}` : ""}${n.last_ok_before ? ` (last ok before ${n.last_ok_before})` : ""}${n.history_checked ? "" : " (whether a later success was recorded was not checked)"}`);
  if (b.new.length > orders(b.new).length) out.push(`- ${b.new.length - orders(b.new).length} more new failures are not listed here.`);
  for (const u of orders(b.unknown)) out.push(`- ${u.order} failed ${plural(u.count, "time")}; I couldn't check whether that is new.`);
  if (b.unknown.length > orders(b.unknown).length) out.push(`- ${b.unknown.length - orders(b.unknown).length} more orders could not be checked, not listed here.`);
  for (const x of orders(b.unchecked)) out.push(`- ${x.order} failed ${plural(x.count, "time")}, last ${x.last}; I didn't check whether it recovered.`);
  if (b.unchecked.length > orders(b.unchecked).length) out.push(`- ${b.unchecked.length - orders(b.unchecked).length} more orders failed and were not checked, not listed here.`);
  for (const s of orders(f.stuck)) out.push(`- ${s.state === "stuck" ? "Stuck" : "Reporting an error"}: ${s.agent} (${s.session_id})`);
  if (f.stuck.length > orders(f.stuck).length) out.push(`- ${f.stuck.length - orders(f.stuck).length} more agents are stuck or in error, not listed here.`);
  out.push(`Landed (${atLeast(i.read.landed)}${f.landed.items.length}):`);
  if (!f.landed.items.length) out.push(i.read.landed ? "- no work closed." : "- not read (see below).");
  const listed = f.landed.items.slice(0, cap);
  for (const l of listed) {
    const who = [l.worker ? `worker ${l.worker}` : "", l.assignee ? `assigned to ${l.assignee}` : "", l.filed_by ? `filed by ${l.filed_by}` : ""].filter(Boolean).join(", ");
    const rec = [l.landed.pr ? `PR ${l.landed.pr.number}${l.landed.pr.repo ? ` (${l.landed.pr.repo})` : ""}` : "", l.landed.commit ? `commit ${l.landed.commit}` : "", l.landed.branch ? `branch ${l.landed.branch}` : "", l.landed.outcome ? `outcome ${l.landed.outcome}` : "", l.landed.verification ? `verified: ${l.landed.verification}` : "", ...Object.entries(l.landed.extra).map(([key, v]) => `${key}: ${v}`)].filter(Boolean).join("; ");
    mark();
    out.push(`- ${l.bead} (${l.closed_at}) "${l.title}"${who ? `, ${who}` : ""}${rec ? `; ${rec}` : ""}${l.close_reason && k.landedReason ? `; close reason: ${clip(l.close_reason, k.landedReason)}` : ""}${l.earlier ? " [earlier closed work]" : ""}`);
  }
  if (listed.length < f.landed.items.length) out.push(`- ${f.landed.items.length - listed.length} more landed items are not listed here; say older.`);
  if (f.landed.not_work) out.push(`${i.read.landed ? "" : "At least "}${f.landed.not_work} closed items were not work.`);
  out.push("Agents, in their own words:");
  const said: string[] = needs.items.filter((n) => n.session).map((n) => `pending:${n.session}`), replied: string[] = [];
  if (!f.agents.agents.length) out.push(i.read.agents ? "- none." : "- not read (see below).");
  f.agents.agents.forEach((a, idx) => {
    const turns = k.agentsAll1 || (k.agentsTail1 && idx >= 4) ? a.words.slice(0, 1) : a.words;
    out.push(`- ${a.agent} (session ${a.session_id}), ${a.turns_at_least ? "at least " : ""}${plural(a.turns, "turn")} since ${a.window_from}${a.created_in_window ? ", new in this window" : ""}:`);
    const shown: { at: string; whole: boolean }[] = [];
    for (const w of turns) {
      if (k.wordsClip === 0) break;
      const max = k.wordsClip ?? AGENT_WORDS_CHARS, whole = !w.cut && w.text.length <= max;   // whole in THIS form: not cut by the agents budget and not cut here
      mark();
      out.push(`  ${w.at}: ${clip(w.text, max)}${whole ? "" : " […cut]"}`);
      shown.push({ at: w.at, whole });
    }
    if (a.words.length > shown.length || a.more) out.push(`  more: read_session ${a.session_id}, last ${a.more?.arguments.last ?? a.turns}.`);
    if (a.holding) out.push(`  working on ${a.holding.bead}: ${a.holding.title}`);
    const reply = a.repliedNotice && a.replied_to_you && shown.some((x) => x.at === a.repliedNotice!.turnAt && x.whole);
    if (reply) { out.push("  (this is the reply you were told about)"); replied.push(a.repliedNotice!.id); said.push(`notice:${a.repliedNotice!.id}`); }
  });
  if (f.agents.quiet.length) out.push(`Quiet since you heard them: ${f.agents.quiet.map((q) => `${q.agent} (heard ${q.heard_at})`).join(", ")}.`);
  for (const u of capped(f.agents.unchecked, k.uncheckedCap)) out.push(`Not checked: ${u.agent}, ${u.reason}.`);
  if (f.agents.unchecked.length > k.uncheckedCap) out.push(`${f.agents.unchecked.length - k.uncheckedCap} more agents were not checked, not listed here.`);
  const ongoing = orders(f.broke.ongoing);
  if (ongoing.length) { out.push("Still failing from before:"); for (const o of ongoing) out.push(`- ${o.order}: since ${o.since_at_least ? "at least " : ""}${o.failing_since}, ${plural(o.count_in_window, "failure")} in this window${o.reason ? `: ${clip(o.reason, k.reasonMax)}` : ""}${o.reason_changed ? " (the reason changed)" : ""}${o.history_checked ? "" : " (whether a later success was recorded was not checked)"}`); }
  if (f.broke.ongoing.length > ongoing.length) out.push(`- ${f.broke.ongoing.length - ongoing.length} more orders are still failing, not listed here.`);
  out.push(...i.notes);
  return { text: out.join("\n"), said, replied, listed: listed.length };
}

// ---------------------------------------------------------------- structured

function structuredAnswer(i: S3Input, needs: ReturnType<typeof needsOf>, step: number): { s: Record<string, unknown>; listed: number } {
  const f = i.facts, k = shrinkFor(step);
  const landed = f.landed.items.slice(0, Math.min(k.landedCap, f.landed.items.length)).map((l) => landedView({ ...l, close_reason: k.landedReason ? clip(l.close_reason, k.landedReason) : "" }));
  const shrink = (n: Need): Record<string, unknown> => {
    const v = { ...n.view } as Record<string, unknown>;
    if (typeof v.prompt === "string") v.prompt = clip(v.prompt, k.promptMax);
    if (typeof v.question === "string") v.question = clip(v.question, k.promptMax);
    if (Array.isArray(v.options)) { const o = optionsShown(n, k); v.options = o.options; if (o.left) v.options_not_listed = o.left; }
    return v;
  };
  const agents = f.agents.agents.map((a, idx) => {
    const v = agentView(a) as Record<string, unknown>, one = k.agentsAll1 || (k.agentsTail1 && idx >= 4);
    const more = a.more ?? { tool: "read_session", arguments: { session: a.session_id, last: Math.min(50, Math.max(3, a.turns)) } };
    const clipped = (ws: AgentEntry["words"]) => (k.wordsClip === undefined ? ws : k.wordsClip === 0 ? [] : ws.map((w) => (w.text.length > k.wordsClip! ? { at: w.at, text: clip(w.text, k.wordsClip!), cut: true } : w)));
    return one && a.words.length > 1 ? { ...v, words: clipped(a.words.slice(0, 1)), more } : k.wordsClip !== undefined ? { ...v, words: clipped(a.words), more } : v;
  });
  const b = f.broke, left: Record<string, number> = {};
  const order = <T extends object>(name: string, xs: readonly T[]): T[] => { const shown = capped(xs, k.orderCap).map((x) => ("reason" in x && typeof x.reason === "string" ? { ...x, reason: clip(x.reason, k.reasonMax) } : x)); if (shown.length < xs.length) left[name] = xs.length - shown.length; return shown; };
  const uncheckedOrders = order("unchecked_not_listed", b.unchecked);
  const newOnes = order("new_not_listed", b.new), ongoing = order("ongoing_not_listed", b.ongoing), unknown = order("unknown_not_listed", b.unknown);
  const stuck = capped(f.stuck, k.orderCap); if (stuck.length < f.stuck.length) left.sessions_not_listed = f.stuck.length - stuck.length;
  const s: Record<string, unknown> = {
    shape: 2, read: i.read,
    window: { covers: { from: iso(i.win.from), to: iso(i.win.through) }, source: i.win.source, ...(i.cut ? { cut: i.cut } : {}), not_covered: i.notCovered ?? [], complete: i.complete, ...(i.win.cappedAtWeek ? { capped_at_week: true } : {}) },
    needs_you: { items: needs.items.map(shrink), older_gates: needs.older },
    broke: { new: newOnes, ongoing, recovered: b.recovered, unknown, unchecked: uncheckedOrders, sessions: stuck, ...left },
    landed: { items: landed, not_work: f.landed.not_work, ...(landed.length < f.landed.items.length ? { not_listed: f.landed.items.length - landed.length } : {}) },
    agents,
    ...(f.agents.quiet.length ? { agents_quiet: f.agents.quiet } : {}), agents_unchecked: capped(f.agents.unchecked, k.uncheckedCap), ...(f.agents.unchecked.length > k.uncheckedCap ? { agents_unchecked_not_listed: f.agents.unchecked.length - k.uncheckedCap } : {}),
    info: { ...(needs.unreadMail !== undefined ? { unread_mail: needs.unreadMail, ...(needs.mailAtLeast ? { unread_mail_at_least: true } : {}) } : {}), ...(i.expired ? { notices_expired: i.expired } : {}) },
    unavailable: i.unavailable, bookmark: i.bookmark,
    ...(step > 0 ? { size_cut: { step, landed_not_listed: f.landed.items.length - landed.length, ...left, agents_shortened: agents.filter((a, idx) => (a as { words: unknown[] }).words.length < f.agents.agents[idx].words.length).length } } : {}),
    untrusted: true, derived: i.derived,
  };
  return { s, listed: landed.length };
}

// ---------------------------------------------------------------- the answer

/** The three forms of one level 3 answer: text (spoken or whole), structured, and what the text really said (for the pacing ledger and the heard-once rule). */
export function composeS3(i: S3Input): S3Answer {
  const needs = needsOf(i.needs, i.facts.mail);
  if (i.page) return pageAnswer(i);
  let voiceR: ReturnType<typeof voiceAnswer> | undefined;
  let said: string[], replied: string[], text: string, textListed = 0;
  if (i.voice) {
    voiceR = voiceAnswer(i, needs);
    ({ text, said, replied } = voiceR);
    textListed = voiceR.landedSpoken.length;
  } else {
    let tstep = 0, t;
    for (; ; tstep++) { t = textAnswer(i, needs, tstep); if (bytes(t.text) <= RECAP_BYTES_MAX || tstep >= MAX_SHRINK_STEP) break; }
    ({ text, said, replied } = t); textListed = t.listed;
  }
  // A later page reaches what this answer did not say: the landed work older than the last item it spoke or listed. The token is part of the structured result, so it is measured with it.
  const all = i.facts.landed.items;
  const reachedTo = i.voice ? voiceR!.landedSpoken.at(-1) : all[textListed - 1];
  const remaining = i.voice ? all.length - voiceR!.landedSpoken.length : all.length - textListed;
  const beforeAt = reachedTo ? Date.parse(reachedTo.closed_at) : i.now + 1;
  const reached = i.voice ? voiceR!.landedSpoken : all.slice(0, textListed);
  const page = remaining > 0 ? { page: i.token(beforeAt, reached.filter((l) => Date.parse(l.closed_at) === beforeAt).length) } : {};
  let step = 0, s: Record<string, unknown>;
  for (; ; step++) { s = { ...structuredAnswer(i, needs, step).s, ...page }; if (bytes(s) <= RECAP_BYTES_MAX || step >= MAX_SHRINK_STEP) break; }
  return { text, structured: s, said, repliedNotices: replied };
}

/** Items after the ones a token says were listed: closed earlier than `beforeAt`, or at exactly that time and not among the first `skip` of that tie. The list is in a fixed order, newest first. */
export function itemsAfter(items: readonly LandedItem[], beforeAt: number, skip: number): LandedItem[] {
  let ties = 0;
  return items.filter((l) => { const t = Date.parse(l.closed_at); if (t < beforeAt) return true; return t === beforeAt && ties++ >= skip; });
}

/** A page of older landed work (the `page` token of a level 3 answer): the items after the token's position, as voice lines or as text. It carries what could not be read, and says "everything" only for a read that was complete. */
function pageAnswer(i: S3Input): S3Answer {
  const { beforeAt, skip } = i.page!, older = itemsAfter(i.facts.landed.items, beforeAt, skip);
  const n = i.voice ? VOICE_LANDED : STRUCT_LANDED_CAP, shown = older.slice(0, n), rest = older.length - shown.length;
  const end = i.complete ? "That's everything." : "That's all I could read.";
  const text = i.voice
    ? finishMark([shown.length ? `Landed:${SENT} ${shown.map((l) => landedSpoken(l, 90)).join(" ")}` : end, ...(rest ? [`${plural(rest, "more item")}; say older.`] : shown.length ? [end] : []), ...i.notes])
    : [...(shown.length ? [UNTRUSTED_MARK] : []), ...shown.map((l) => `- ${l.bead} (${l.closed_at}) "${l.title}"${l.worker ? `, worker ${l.worker}` : l.assignee ? `, assigned to ${l.assignee}` : ""}${l.close_reason ? `; close reason: ${clip(l.close_reason, 200)}` : ""}`), rest ? `${plural(rest, "more item")} after these; say older.` : end, ...i.notes].join("\n");
  const lastShown = shown.at(-1);
  const lastAt = lastShown ? Date.parse(lastShown.closed_at) : 0;
  const next = rest && lastShown ? i.token(lastAt, shown.filter((l) => Date.parse(l.closed_at) === lastAt).length + (lastAt === beforeAt ? skip : 0)) : undefined;
  return { text, said: [], repliedNotices: [], structured: { shape: 2, window: { covers: { from: iso(i.win.from), to: iso(i.win.through) }, complete: i.complete }, landed: { items: shown.map((l) => landedView(l)), ...(rest ? { not_listed: rest } : {}) }, ...(next ? { page: next } : {}), unavailable: i.unavailable, untrusted: true } };
}

// ---------------------------------------------------------------- page tokens

/** "c2.<from seq>.<from at>.<through seq>.<through at>.<before at>": digits and dots only (anything longer and mixed would be redacted on its way out). Level 3 only; a c1 token is refused there. */
export const encodePageS3 = (w: { from: { seq: number; at: number }; through: { seq: number; at: number } }, beforeAt: number, skip: number): string => ["c2", w.from.seq, w.from.at, w.through.seq, w.through.at, beforeAt, skip].join(".");
export function decodePageS3(raw: string): { from: { seq: number; at: number }; through: { seq: number; at: number }; beforeAt: number; skip: number } | undefined {
  const parts = raw.split(".");
  if (parts.length !== 7 || parts[0] !== "c2" || !parts.slice(1).every((p) => /^\d{1,16}$/.test(p))) return undefined;
  const [fs, fa, ts, ta, beforeAt, skip] = parts.slice(1).map(Number);
  return fs <= ts && fa <= ta && skip <= 100_000 ? { from: { seq: fs, at: fa }, through: { seq: ts, at: ta }, beforeAt, skip } : undefined;
}
