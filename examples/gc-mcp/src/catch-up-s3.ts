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
  page?: { beforeAt: number };
  /** Page tokens need the window. */
  token: (beforeAt: number) => string;
}
export interface S3Answer { text: string; structured: Record<string, unknown>; said: string[]; repliedNotices: string[] }

/** A reason cut at a word, with no ellipsis (a mid-word ellipsis is read aloud). */
const shortReason = (s: string, max: number): string => { if (s.length <= max) return s; const cut = s.slice(0, max), sp = cut.lastIndexOf(" "); return (sp > max / 2 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-—]+$/, ""); };
const iso = (ms: number): string => new Date(ms).toISOString();
const last = (s: string): string => s.slice(s.lastIndexOf("/") + 1);
const bytes = (v: unknown): number => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");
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

function needsLines(items: Need[], t: VoiceTier, older: number): string[] {
  if (t.compactNeeds) {
    const by = (k: Need["kind"][]) => items.filter((n) => k.includes(n.kind)).map((n) => n.agent || "an agent");
    const out: string[] = [];
    const q = by(["question"]), p = by(["permission"]), w = by(["waiting_for_input"]), g = items.filter((n) => n.kind === "decision").length;
    if (q.length) out.push(`Questions from ${andList(q)}.`);
    if (p.length) out.push(`Permission wanted by ${andList(p)}.`);
    if (w.length) out.push(`Waiting for you: ${andList(w)}.`);
    if (g) out.push(`${plural(g, "decision")} waiting.`);
    return [...out, ...(older ? [`${plural(older, "older decision")} still open.`] : [])];
  }
  return [...items.map((n) => needSentence(n, t.prompt)), ...(older ? [`${plural(older, "older decision")} still open.`] : [])];
}

function landedSpoken(i: LandedItem, reason: number): string {
  const who = i.spoken.worker ?? i.spoken.assignee ?? (i.spoken.filedBy ? `filed by ${i.spoken.filedBy}` : "");
  const pr = i.landed.pr ? `shipped as PR ${i.landed.pr.number}` : i.landed.commit && i.landed.branch ? `pushed to ${i.landed.branch}` : i.landed.outcome ?? "";
  const by = i.spoken.worker ?? i.spoken.assignee;
  const said = reason > 0 && i.close_reason ? ` — ${by ?? "they"} said: ${clip(i.close_reason, reason)}` : "";
  return sentence(`"${clip(i.title || "(no title)", 70)}"${[who, pr].filter(Boolean).length ? ", " + [who, pr].filter(Boolean).join(", ") : ""}${said}`);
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

function brokeLines(f: S3Facts, now: number, compact: boolean): string[] {
  const out: string[] = [];
  const newOnes = f.broke.new;
  if (compact) {
    if (newOnes.length) out.push(`Broke, new: ${andList(newOnes.map((n) => last(n.order)))}.`);
  } else for (const n of newOnes) out.push(sentence(`Broke, new: ${last(n.order)} failed ${plural(n.count, "time")}, ${relative(now - Date.parse(n.last))} ago${n.reason ? `: ${shortReason(n.reason, 90)}` : ""}`));
  for (const u of f.broke.unknown) out.push(`${last(u.order)} failed ${plural(u.count, "time")}; I couldn't check whether that is new.`);
  for (const s of f.stuck) out.push(`${s.agent} ${s.state === "stuck" ? "looks stuck" : "is reporting an error"}.`);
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
  if (names.length && k < use.length + (agents.length - use.length)) lines.push(`${k > 0 ? "Also" : "Agents who"} wrote: ${andList(names)}; say read and the name for their words.`);
  if (withQuiet && quiet.length) lines.push(`Quiet since you heard them: ${andList(quiet.map((q) => q.agent))}.`);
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
    const nothingNeeds = i.read.needs && !needs.items.length ? ["Nothing needs you."] : [];
    const nothingBroke = [...(i.read.broke && !f.broke.new.length && !f.broke.unknown.length && !f.stuck.length ? ["Nothing new broke."] : []), ...(i.read.landed && !f.landed.items.length ? ["No work closed."] : [])];
    const head = [...(i.prefix ? [i.prefix] : []), cover, ...needsLines(needs.items, t, needs.older), ...nothingNeeds, ...mail, ...brokeLines(f, i.now, t.compactBroke === true), ...nothingBroke];
    const landed = landedLines(f.landed.items, i.now, t.landed);
    const tail = [...stillLine(f.broke.ongoing, t.still), ...i.notes];
    const markLen = head.concat(landed.lines, tail).some((l) => l.includes(SENT)) ? UNTRUSTED_MARK.length + 1 : 0;
    const fixed = [...head, ...landed.lines, ...tail].join(" ").replace(new RegExp(` ?${SENT}`, "g"), "").length + markLen;
    const avail = RECAP_VOICE_MAX - fixed - 1;
    const ag = t.agents > 0 ? agentLines(f.agents.agents, f.agents.quiet, t.agents, avail + 0, i.now, t.quiet) : { lines: [] as string[], said: [] as AgentEntry[], whole: [] as AgentEntry[] };
    const all = [...head, ...landed.lines, ...ag.lines, ...tail];
    const text = finishMark(all);
    const said = [...needs.items.filter((n) => n.session).map((n) => `pending:${n.session}`), ...ag.whole.map((a) => `notice:${a.repliedNotice!.id}`)];
    best = { text, said, replied: ag.whole.map((a) => a.repliedNotice!.id), landedSpoken: landed.spoken, landedRest: landed.rest };
    if (text.length <= RECAP_VOICE_MAX) break;
  }
  return best!;
}

// ---------------------------------------------------------------- text

function textAnswer(i: S3Input, needs: ReturnType<typeof needsOf>, step: number): { text: string; said: string[]; replied: string[]; listed: number } {
  const f = i.facts, out: string[] = [];
  const cap = step >= 7 ? 0 : step >= 3 ? 10 : step >= 2 ? STRUCT_LANDED_CAP : f.landed.items.length;
  const promptMax = step >= 5 ? 160 : 400, wordsMax = step >= 6 ? 300 : AGENT_WORDS_CHARS;
  if (i.prefix) out.push(i.prefix);
  out.push(coverageLine(i.win.source, i.win.from, i.win.through, i.now), `Window: ${iso(i.win.from)} to ${iso(i.win.through)}.`);
  const atLeast = (ok: boolean): string => (ok ? "" : "at least ");
  out.push(`Needs you (${atLeast(i.read.needs)}${needs.items.length}):`);
  if (!needs.items.length) out.push(i.read.needs ? "- nothing new." : "- not read (see below).");
  for (const n of needs.items) {
    const id = n.session ? ` (session ${n.session}, request ${(n.view.request_id as string) ?? "?"})` : n.bead ? ` (${n.bead})` : "";
    out.push(`- ${n.kind === "decision" ? "Decision" : n.kind === "question" ? "Question" : n.kind === "permission" ? "Permission" : "Waiting for input"}${n.agent ? ` from ${n.agent}` : ""}${id}${n.sure ? "" : " (not confirmed)"}${n.prompt ? `: ${clip(n.prompt, promptMax)}` : ""}${n.options.length ? ` Options: ${n.options.map((o) => clip(o, step >= 5 ? 40 : 200)).join(", ")}.` : ""}`);
  }
  if (needs.older) out.push(`${plural(needs.older, "older decision")} still open.`);
  if (needs.unreadMail !== undefined) out.push(`${needs.mailAtLeast ? "At least " : ""}${needs.unreadMail} unread mail.`);
  out.push("Broke:");
  const b = f.broke;
  if (!b.new.length && !b.unknown.length && !f.stuck.length) out.push(i.read.broke ? "- nothing new." : "- not read (see below).");
  for (const n of b.new) out.push(`- New: ${n.order} failed ${plural(n.count, "time")}, ${n.first} to ${n.last}${n.reason ? `: ${n.reason}` : ""}${n.last_ok_before ? ` (last ok before ${n.last_ok_before})` : ""}${n.history_checked ? "" : " (history not checked)"}`);
  for (const u of b.unknown) out.push(`- ${u.order} failed ${plural(u.count, "time")}; I couldn't check whether that is new.`);
  for (const s of f.stuck) out.push(`- ${s.state === "stuck" ? "Stuck" : "Reporting an error"}: ${s.agent} (${s.session_id})`);
  out.push(`Landed (${atLeast(i.read.landed)}${f.landed.items.length}):`);
  if (!f.landed.items.length) out.push(i.read.landed ? "- no work closed." : "- not read (see below).");
  const listed = f.landed.items.slice(0, cap);
  for (const l of listed) {
    const who = [l.worker ? `worker ${l.worker}` : "", l.assignee ? `assignee ${l.assignee}` : "", l.filed_by ? `filed by ${l.filed_by}` : ""].filter(Boolean).join(", ");
    const rec = [l.landed.pr ? `PR ${l.landed.pr.number}${l.landed.pr.repo ? ` (${l.landed.pr.repo})` : ""}` : "", l.landed.commit ? `commit ${l.landed.commit}` : "", l.landed.branch ? `branch ${l.landed.branch}` : "", l.landed.outcome ? `outcome ${l.landed.outcome}` : "", l.landed.verification ? `verified: ${l.landed.verification}` : "", ...Object.entries(l.landed.extra).map(([k, v]) => `${k}: ${v}`)].filter(Boolean).join("; ");
    out.push(`- ${l.bead} (${l.closed_at}) "${l.title}"${who ? `, ${who}` : ""}${rec ? `; ${rec}` : ""}${l.close_reason ? `; close reason: ${step >= 1 ? clip(l.close_reason, 200) : l.close_reason}` : ""}${l.earlier ? " [earlier closed work]" : ""}`);
  }
  if (listed.length < f.landed.items.length) out.push(`- ${f.landed.items.length - listed.length} more landed items are not listed here; say older.`);
  if (f.landed.not_work) out.push(`${i.read.landed ? "" : "At least "}${f.landed.not_work} closed items were not work.`);
  out.push("Agents, in their own words:");
  const said: string[] = needs.items.filter((n) => n.session).map((n) => `pending:${n.session}`), replied: string[] = [];
  if (!f.agents.agents.length) out.push(i.read.agents ? "- none." : "- not read (see below).");
  f.agents.agents.forEach((a, idx) => {
    const turns = step >= 4 || (step >= 1 && idx >= 4) ? a.words.slice(0, 1) : a.words;
    out.push(`- ${a.agent} (session ${a.session_id}), ${a.turns_at_least ? "at least " : ""}${plural(a.turns, "turn")} since ${a.window_from}${a.created_in_window ? ", new in this window" : ""}:`);
    for (const w of turns) out.push(`  ${w.at}: ${clip(w.text, wordsMax)}${w.cut || w.text.length > wordsMax ? " […cut]" : ""}`);
    if (a.words.length > turns.length || a.more) out.push(`  more: read_session ${a.session_id}, last ${a.more?.arguments.last ?? a.turns}.`);
    if (a.holding) out.push(`  working on ${a.holding.bead}: ${a.holding.title}`);
    const whole = a.repliedNotice && a.replied_to_you && a.repliedNotice.whole && turns.some((w) => w.at === a.repliedNotice!.turnAt && !w.cut);
    if (whole) { out.push("  (this is the reply you were told about)"); replied.push(a.repliedNotice!.id); said.push(`notice:${a.repliedNotice!.id}`); }
  });
  if (f.agents.quiet.length) out.push(`Quiet since you heard them: ${f.agents.quiet.map((q) => `${q.agent} (heard ${q.heard_at})`).join(", ")}.`);
  for (const u of f.agents.unchecked) out.push(`Not checked: ${u.agent}, ${u.reason}.`);
  const ongoing = f.broke.ongoing;
  if (ongoing.length) { out.push("Still failing from before:"); for (const o of ongoing) out.push(`- ${o.order}: since ${o.since_at_least ? "at least " : ""}${o.failing_since}, ${plural(o.count_in_window, "failure")} in this window${o.reason ? `: ${o.reason}` : ""}${o.reason_changed ? " (the reason changed)" : ""}${o.history_checked ? "" : " (history not checked)"}`); }
  out.push(...i.notes);
  return { text: out.join("\n"), said, replied, listed: listed.length };
}

// ---------------------------------------------------------------- structured

function structuredAnswer(i: S3Input, needs: ReturnType<typeof needsOf>, step: number, voiceSpoken: number): { s: Record<string, unknown>; listed: number } {
  const f = i.facts;
  const cap = step >= 8 ? 0 : step >= 5 ? 10 : step >= 3 ? STRUCT_LANDED_CAP : f.landed.items.length;
  const wordsClip = step >= 9 ? 300 : step >= 7 ? 800 : undefined;
  const landed = f.landed.items.slice(0, cap).map((l) => landedView(step >= 2 ? { ...l, close_reason: clip(l.close_reason, 200) } : l));
  const shrink = (n: Need): Record<string, unknown> => (step >= 6 ? { ...n.view, ...(n.view.prompt ? { prompt: clip(String(n.view.prompt), 120) } : {}), ...(Array.isArray(n.view.options) ? { options: (n.view.options as string[]).map((o) => clip(o, 60)) } : {}) } : n.view);
  const agents = f.agents.agents.map((a, idx) => {
    const v = agentView(a) as Record<string, unknown>;
    const one = step >= 4 || (step >= 1 && idx >= 4);
    const more = a.more ?? { tool: "read_session", arguments: { session: a.session_id, last: Math.min(50, Math.max(3, a.turns)) } };
    const clipped = (ws: AgentEntry["words"]) => (wordsClip ? ws.map((w) => (w.text.length > wordsClip ? { at: w.at, text: clip(w.text, wordsClip), cut: true } : w)) : ws);
    return one && a.words.length > 1 ? { ...v, words: clipped(a.words.slice(0, 1)), more } : wordsClip ? { ...v, words: clipped(a.words), more } : v;
  });
  const b = f.broke;
  const s: Record<string, unknown> = {
    shape: 2, read: i.read,
    window: { covers: { from: iso(i.win.from), to: iso(i.win.through) }, source: i.win.source, ...(i.cut ? { cut: i.cut } : {}), not_covered: i.notCovered ?? [], complete: i.complete, ...(i.win.cappedAtWeek ? { capped_at_week: true } : {}) },
    needs_you: { items: needs.items.map(shrink), older_gates: needs.older },
    broke: { new: b.new, ongoing: b.ongoing, recovered: b.recovered, unknown: b.unknown, sessions: f.stuck },
    landed: { items: landed, not_work: f.landed.not_work, ...(landed.length < f.landed.items.length ? { not_listed: f.landed.items.length - landed.length } : {}) },
    agents,
    ...(f.agents.quiet.length ? { agents_quiet: f.agents.quiet } : {}), agents_unchecked: f.agents.unchecked,
    info: { ...(needs.unreadMail !== undefined ? { unread_mail: needs.unreadMail, ...(needs.mailAtLeast ? { unread_mail_at_least: true } : {}) } : {}), ...(i.expired ? { notices_expired: i.expired } : {}) },
    unavailable: i.unavailable, bookmark: i.bookmark,
    ...(step > 0 ? { size_cut: { step, landed_not_listed: f.landed.items.length - landed.length, agents_shortened: agents.filter((a, k) => (a as { words: unknown[] }).words.length < f.agents.agents[k].words.length).length } } : {}),
    untrusted: true, derived: i.derived,
  };
  void voiceSpoken;
  return { s, listed: landed.length };
}

// ---------------------------------------------------------------- the answer

/** The three forms of one level 3 answer: text (spoken or whole), structured, and what the text really said (for the pacing ledger and the heard-once rule). */
export function composeS3(i: S3Input): S3Answer {
  const needs = needsOf(i.needs, i.facts.mail);
  if (i.page) return pageAnswer(i);
  let voiceR: ReturnType<typeof voiceAnswer> | undefined;
  let step = 0, s: Record<string, unknown>, listed = 0;
  for (; ; step++) { ({ s, listed } = structuredAnswer(i, needs, step, 0)); if (bytes(s) <= RECAP_BYTES_MAX || step >= 9) break; }
  let said: string[], replied: string[], text: string, textListed = listed;
  if (i.voice) {
    voiceR = voiceAnswer(i, needs);
    ({ text, said, replied } = voiceR);
    textListed = voiceR.landedSpoken.length;
  } else {
    let tstep = 0, t;
    for (; ; tstep++) { t = textAnswer(i, needs, tstep); if (bytes(t.text) <= RECAP_BYTES_MAX || tstep >= 8) break; }
    ({ text, said, replied } = t); textListed = t.listed;
  }
  // A later page reaches what this answer did not say: the landed work older than the last item it spoke or listed.
  const all = i.facts.landed.items;
  const reachedTo = i.voice ? voiceR!.landedSpoken.at(-1) : all[textListed - 1];
  const remaining = i.voice ? all.length - voiceR!.landedSpoken.length : all.length - textListed;
  const beforeAt = reachedTo ? Date.parse(reachedTo.closed_at) : i.now + 1;
  if (remaining > 0) s = { ...s, page: i.token(beforeAt) };
  return { text, structured: s, said, repliedNotices: replied };
}

/** A page of older landed work (the `page` token of a level 3 answer): the items closed before the token's time, as voice lines or as text. */
function pageAnswer(i: S3Input): S3Answer {
  const before = i.page!.beforeAt, older = i.facts.landed.items.filter((l) => Date.parse(l.closed_at) < before);
  const n = i.voice ? VOICE_LANDED : STRUCT_LANDED_CAP, shown = older.slice(0, n), rest = older.length - shown.length;
  const text = i.voice
    ? finishMark([shown.length ? `Landed:${SENT} ${shown.map((l) => landedSpoken(l, 90)).join(" ")}` : "That's everything.", ...(rest ? [`${plural(rest, "more item")}; say older.`] : [])])
    : [...shown.map((l) => `- ${l.bead} (${l.closed_at}) "${l.title}"${l.worker ? `, worker ${l.worker}` : l.assignee ? `, assignee ${l.assignee}` : ""}${l.close_reason ? `; close reason: ${clip(l.close_reason, 200)}` : ""}`), rest ? `${plural(rest, "more item")} after these; say older.` : "That's everything."].join("\n");
  const last = shown.at(-1);
  return { text, said: [], repliedNotices: [], structured: { shape: 2, window: { covers: { from: iso(i.win.from), to: iso(i.win.through) } }, landed: { items: shown.map((l) => landedView(l)), ...(rest ? { not_listed: rest } : {}) }, ...(rest && last ? { page: i.token(Date.parse(last.closed_at)) } : {}), unavailable: i.unavailable, untrusted: true } };
}


// ---------------------------------------------------------------- page tokens

/** "c2.<from seq>.<from at>.<through seq>.<through at>.<before at>": digits and dots only (anything longer and mixed would be redacted on its way out). Level 3 only; a c1 token is refused there. */
export const encodePageS3 = (w: { from: { seq: number; at: number }; through: { seq: number; at: number } }, beforeAt: number): string => ["c2", w.from.seq, w.from.at, w.through.seq, w.through.at, beforeAt].join(".");
export function decodePageS3(raw: string): { from: { seq: number; at: number }; through: { seq: number; at: number }; beforeAt: number } | undefined {
  const parts = raw.split(".");
  if (parts.length !== 6 || parts[0] !== "c2" || !parts.slice(1).every((p) => /^\d{1,16}$/.test(p))) return undefined;
  const [fs, fa, ts, ta, beforeAt] = parts.slice(1).map(Number);
  return fs <= ts && fa <= ta ? { from: { seq: fs, at: fa }, through: { seq: ts, at: ta }, beforeAt } : undefined;
}
