// The four sections of a recap, in their fixed order: needs you, broken, landed, moving. Each builder turns what the legs read into items by mechanical rules only;
// the client model does the phrasing, and nothing here ranks beyond the sort keys stated next to each rule. Agent-written text is cleaned, redacted and marked untrusted.
import { decisionQuestion, spokenTitle } from "./briefing.js";
import { readVerdict } from "./access.js";
import type { Mark } from "./catch-up-state.js";
import type { FailureGroup, WindowEvent } from "./order-failures.js";
import { REASON_SPOKEN_MAX, scrubReason } from "./order-failures.js";
import { spokenName, type SessionRef } from "./sessions.js";
import { clean, clip, plural } from "./text.js";
import type { Deps } from "./tools.js";
import { deriveState, type Turn } from "./voice.js";
import type { StoredNotice } from "./notice-state.js";
import type { Pending } from "./pending.js";

export const SECTION_IDS = ["needs_you", "broken", "landed", "moving"] as const;
export type SectionId = (typeof SECTION_IDS)[number];
/** Items listed per section in structuredContent; the section's count says how many there were. */
export const SECTION_LIST_MAX = 50;
const FIELD_MAX = 300;
const LINE_SPOKEN_MAX = 80;
const LINE_SPOKEN_TIGHT = 50;
const REASON_SPOKEN_TIGHT = 40;
const LINE_MIN_WORDS = 3;
const MOVING_CANDIDATES = 8;
export const TRANSCRIPT_PARALLEL = 4;
export const TRANSCRIPT_TIMEOUT_MS = 5_000;
const ABSOLUTE_PATH = /(?<![\w./-])\/(?:[\w.@+-]+\/)*([\w.@+-]+)\/?/g;
const LANDED_TYPES = new Set(["task", "bug", "feature", "epic"]);

/** What an item says aloud: a lead the server wrote and, for agent-written text, the text itself (the shape puts the untrusted mark before the first one). */
export interface Spoken { lead: string; text?: string }

/** One line of a recap. `view` is what structuredContent carries, `line` the text shape, `speak` the spoken form (tight = the shortest that is still a sentence). */
export interface Item {
  id: string;
  section: SectionId;
  view: Record<string, unknown>;
  line: string;
  speak: (tight: boolean) => Spoken;
}

export interface Section { id: SectionId; items: Item[]; extra: Record<string, unknown> }

const iso = (ms: number): string => new Date(ms).toISOString();
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const field = (v: unknown): string => clip(clean(v), FIELD_MAX);
const asRef = (name: string, session?: string): SessionRef => ({ id: session ?? name, alias: name, agent_name: name });
const itemsOf = (x: unknown): any[] => (Array.isArray((x as { items?: unknown })?.items) ? (x as { items: any[] }).items : []);
const words = (s: string): number => s.split(/\s+/).filter((w) => /\p{L}{2,}/u.test(w)).length;
const lastSegment = (s: string): string => s.slice(s.lastIndexOf("/") + 1);

// ---------------------------------------------------------------- needs you

/** What the per-session /pending read said about one city-wide pending entry: the live interaction, none (it cleared), or "unreadable". */
export type PendingDetail = Pending | null | "unreadable";

export interface NeedsInput {
  sessions: readonly SessionRef[];
  pending: readonly { session_id?: unknown; request_id?: unknown; kind?: unknown }[];
  notices: readonly StoredNotice[];
  gates: readonly any[];
  mail: readonly any[];
  mailTotal: number | undefined;
  from: Mark;
  through: Mark;
  /** Recap level 1 or more: what needs the person is only what they must act on (see buildNeedsYouL1). Absent or 0: the section as it always was. */
  level1?: { detail: ReadonlyMap<string, PendingDetail>; pendingOk: boolean; mailOk: boolean };
}

/** Open interactions and unseen notices (current state), then human decisions and unread mail dated inside the window. Older ones are counts. */
export function buildNeedsYou(d: Deps, who: Parameters<typeof readVerdict>[1], i: NeedsInput): Section {
  if (i.level1) return buildNeedsYouL1(d, who, i, i.level1);
  const items: Item[] = [];
  const byId = new Map(i.sessions.map((s) => [s.id, s]));
  const nameOf = (s: SessionRef): string => spokenName(s);
  for (const p of i.pending) {
    const id = str(p.session_id);
    if (!id) continue;
    const s = byId.get(id) ?? { id };
    if (!readVerdict(d, who, s).ok) continue;
    items.push({ id: `pending:${id}`, section: "needs_you", view: { kind: "waiting_for_input", session_id: id, name: nameOf(s) },
      line: `Waiting for input: ${nameOf(s)} (${id})`, speak: () => ({ lead: `${nameOf(s)} is waiting for input` }) });
  }
  for (const n of i.notices) {
    if (!readVerdict(d, who, asRef(n.agent, n.session)).ok) continue;
    const label = spokenName(asRef(n.agent, n.session));
    const what = n.kind === "needs_you" ? "has a question" : "has an answer";
    items.push({ id: `notice:${n.id}`, section: "needs_you", view: { kind: n.kind, agent: n.agent, session_id: n.session, since: iso(n.since) },
      line: `Notice ${n.id}: ${n.agent} ${what} (session ${n.session})`, speak: () => ({ lead: `${label} ${what}` }) });
  }
  const created = (b: any): number => Date.parse(str(b.created_at));
  const inWindow = (at: number): boolean => at > i.from.at && at <= i.through.at;
  const human = i.gates.filter((b) => str(b.await_type) === "human" && str(b.status ?? "open") !== "closed");
  const decisions = human.filter((b) => inWindow(created(b))).sort((a, b) => created(b) - created(a));
  const olderDecisions = human.length - decisions.length;
  for (const b of decisions) {
    const question = decisionQuestion(b, d.ownerName) || "a decision";
    items.push({ id: `decision:${str(b.id)}`, section: "needs_you",
      view: { kind: "decision", bead: str(b.id), question: field(question), asked_by: str(b.created_by ?? b.from) || undefined, created_at: str(b.created_at), untrusted: true },
      line: `Decision ${str(b.id)} (${str(b.created_at)}): ${field(question)}`, speak: () => ({ lead: "Decision", text: question }) });
  }
  const mine = i.mail.filter((m) => str(m.from) !== d.mailAgent && readVerdict(d, who, asRef(str(m.from))).ok);
  const fresh = mine.filter((m) => inWindow(Date.parse(str(m.created_at)))).sort((a, b) => Date.parse(str(b.created_at)) - Date.parse(str(a.created_at)));
  for (const m of fresh) {
    const from = spokenName({ id: "", alias: str(m.from) }), subject = spokenTitle(m.subject, 40);
    items.push({ id: `mail:${str(m.id)}`, section: "needs_you",
      view: { kind: "mail", mail: str(m.id), from: clip(clean(m.from), 120), subject: field(m.subject), created_at: str(m.created_at), untrusted: true },
      line: `Mail ${str(m.id)} from ${clip(clean(m.from), 120)} (${str(m.created_at)}): ${field(m.subject)}`, speak: () => ({ lead: `Mail from ${from}`, text: subject }) });
  }
  const total = i.mailTotal ?? i.mail.length;
  return { id: "needs_you", items, extra: { older_decisions: olderDecisions, older_unread_mail: Math.max(0, total - fresh.length) } };
}

/**
 * Recap level 1. Needs you is only what the person must act on: a question or a permission an agent is waiting on (each with the request_id that answers it), and an open
 * human decision. Answered notices and mail are never here (mail is a count, `unread_mail`, outside the list). The list of who is waiting is the city-wide /pending; each
 * entry's kind, prompt and options come from that session's own /pending, because the city-wide one carries only ids. An entry the session no longer shows is dropped; one
 * whose session could not be read stays, marked `unconfirmed`. A needs_you notice is merged into its pending by session and request_id, and is listed on its own only when the
 * city-wide /pending could not be read (then `unconfirmed` too). A notice about a question that is no longer pending is dropped.
 */
function buildNeedsYouL1(d: Deps, who: Parameters<typeof readVerdict>[1], i: NeedsInput, l1: NonNullable<NeedsInput["level1"]>): Section {
  const items: Item[] = [];
  const byId = new Map(i.sessions.map((s) => [s.id, s]));
  const nameOf = (s: SessionRef): string => spokenName(s);
  const seen = new Set<string>();
  // Only "question" and "approval" are kinds the runtimes define; any other or missing kind is "waiting for the person", never a claim about permission.
  type Label = "question" | "permission" | "waiting_for_input";
  const labelOf = (kind: unknown): Label => (kind === "question" ? "question" : kind === "approval" ? "permission" : "waiting_for_input");
  const waiting = (id: string, requestId: string, label: Label, name: string, detail: Pending | undefined): Item => {
    // prompt and options arrive already redacted and clipped (400 and 200 characters, see pending.ts): not clipped again here
    const view: Record<string, unknown> = { kind: label, session_id: id, name, request_id: requestId, ...(detail ? { prompt: detail.prompt, ...(label === "question" ? { options: detail.options } : {}) } : { unconfirmed: true }), untrusted: true };
    const asked = detail?.prompt ? `: ${detail.prompt}` : "";
    const opts = label === "question" && detail?.options.length ? ` Options: ${detail.options.join(", ")}.` : "";
    const noun = label === "question" ? "Question" : label === "permission" ? "Permission" : "Waiting for input";
    const lead = detail
      ? `${name} ${label === "question" ? "has a question" : label === "permission" ? "needs your permission" : "is waiting for you"}`
      : `${name} ${label === "question" ? "may have a question" : label === "permission" ? "may need your permission" : "may be waiting for you"}`;
    return { id: `pending:${id}`, section: "needs_you", view, line: `${noun} from ${name} (${id}, request ${requestId})${detail ? asked : " (not confirmed)"}${opts}`,
      speak: () => ({ lead, ...(detail?.prompt ? { text: detail.prompt } : {}) }) };
  };
  for (const p of i.pending) {
    const id = str(p.session_id);
    if (!id || seen.has(id)) continue;                              // two city-wide entries for one session are one item
    const s = byId.get(id) ?? { id };
    if (!readVerdict(d, who, s).ok) continue;
    const detail = byId.has(id) ? l1.detail.get(id) : undefined;   // a session the list does not show is never described: by id only, unconfirmed
    if (detail === null) continue;                                  // the session shows nothing pending any more: the city-wide entry was stale
    seen.add(id);
    if (detail && detail !== "unreadable") items.push(waiting(id, detail.request_id, labelOf(detail.kind), nameOf(s), detail));
    else items.push(waiting(id, str(p.request_id), labelOf(p.kind), nameOf(s), undefined));
  }
  if (!l1.pendingOk) {
    for (const n of i.notices) {
      if (n.kind !== "needs_you" || seen.has(n.session)) continue;
      if (!readVerdict(d, who, asRef(n.agent, n.session)).ok) continue;
      const name = spokenName(asRef(n.agent, n.session));
      seen.add(n.session);
      items.push({ id: `pending:${n.session}`, section: "needs_you", view: { kind: "waiting_for_input", session_id: n.session, name: n.agent, request_id: n.ref, unconfirmed: true, untrusted: true },
        line: `Waiting for input: ${n.agent} (${n.session}, request ${n.ref}) (not confirmed)`, speak: () => ({ lead: `${name} may be waiting for you` }) });
    }
  }
  const created = (b: any): number => Date.parse(str(b.created_at));
  const inWindow = (at: number): boolean => at > i.from.at && at <= i.through.at;
  const human = i.gates.filter((b) => str(b.await_type) === "human" && str(b.status ?? "open") !== "closed");
  const decisions = human.filter((b) => inWindow(created(b))).sort((a, b) => created(b) - created(a));
  for (const b of decisions) {
    const question = decisionQuestion(b, d.ownerName) || "a decision";
    items.push({ id: `decision:${str(b.id)}`, section: "needs_you",
      view: { kind: "decision", bead: str(b.id), question: field(question), asked_by: str(b.created_by ?? b.from) || undefined, created_at: str(b.created_at), untrusted: true },
      line: `Decision ${str(b.id)} (${str(b.created_at)}): ${field(question)}`, speak: () => ({ lead: "Decision", text: question }) });
  }
  // A mail read that failed is not "no unread mail": the count is left out then.
  return { id: "needs_you", items, extra: { older_decisions: human.length - decisions.length, ...(l1.mailOk ? { unread_mail: i.mailTotal ?? i.mail.length } : {}) } };
}

// ---------------------------------------------------------------- broken

/** Failing orders (most failures first, then the most recent) and sessions that are stuck or reporting an error, now. `seqs` holds each order's first and last failure event. */
export function buildBroken(d: Deps, who: Parameters<typeof readVerdict>[1], failing: readonly FailureGroup[], recovered: readonly FailureGroup[], seqs: ReadonlyMap<string, [number, number]>, sessions: readonly SessionRef[]): Section {
  const items: Item[] = [];
  for (const g of failing) {
    const name = lastSegment(g.subject), times = plural(g.count, "time");
    const reason = (max: number) => (g.reason ? `: ${scrubReason(g.reason, g.subject, max).replace(/…$/, "")}` : "");   // a mid-word ellipsis is read aloud
    items.push({ id: `order:${g.subject}`, section: "broken",
      view: { kind: "order_failing", subject: g.subject, count: g.count, first: g.first, last: g.last, reason: g.reason, success_checked: g.success_checked, evidence: { first_seq: seqs.get(g.subject)?.[0], last_seq: seqs.get(g.subject)?.[1] } },
      line: `Order ${g.subject} failed ${times} (${g.first} to ${g.last})${g.reason ? `: ${g.reason}` : ""}${g.success_checked ? "" : " (not checked for a later success)"}`,
      speak: (tight) => ({ lead: `${name} failed ${times}${reason(tight ? REASON_SPOKEN_TIGHT : REASON_SPOKEN_MAX)}` }) });
  }
  const stuck: Item[] = [];
  for (const s of sessions) {
    const st = deriveState(s, s, false);
    if ((st !== "stuck" && st !== "reporting an error") || !readVerdict(d, who, s).ok) continue;
    const label = spokenName(s), said = st === "stuck" ? "looks stuck" : "is reporting an error";
    stuck.push({ id: `stuck:${s.id}`, section: "broken", view: { kind: st === "stuck" ? "session_stuck" : "session_error", session_id: s.id, name: label },
      line: `${st === "stuck" ? "Stuck" : "Reporting an error"}: ${label} (${s.id})`, speak: () => ({ lead: `${label} ${said}` }) });
  }
  stuck.sort((a, b) => a.id.localeCompare(b.id));
  return { id: "broken", items: [...items, ...stuck], extra: { failing_orders: failing.length, stuck_sessions: stuck.length, recovered_orders: recovered.map((g) => g.subject) } };
}

// ---------------------------------------------------------------- landed

/** The close events this section reads: a bead snapshot taken at close. */
interface ClosedBead {
  id?: string; title?: string; issue_type?: string; assignee?: string; labels?: unknown;
  no_history?: boolean; ephemeral?: boolean; metadata?: Record<string, unknown>;
  pr_number?: unknown; pr_repo?: unknown; pr_url?: unknown; branch?: unknown;
}
const closedBead = (e: WindowEvent): ClosedBead => ((e.payload as { bead?: ClosedBead } | null | undefined)?.bead ?? {}) as ClosedBead;
const refOf = (b: ClosedBead, key: "pr_number" | "pr_repo" | "pr_url" | "branch"): string => {
  const v = b.metadata?.[key] ?? b[key];
  return typeof v === "number" ? String(v) : str(v);
};

/**
 * Work closed in the window: task, bug, feature and epic beads that are not wisps (`no_history`, `ephemeral`, the `order-tracking` label), deduped by bead
 * id (a close usually appears twice), newest first. Chores and stories are dropped: most chores are automation. "Merged" and "live" are never said: the event
 * is a snapshot taken at close and no deploy fact exists, so structured carries deploy_state "unknown".
 */
export function buildLanded(d: Deps, who: Parameters<typeof readVerdict>[1], events: readonly WindowEvent[], earlier: readonly WindowEvent[]): Section {
  const seen = new Set<string>(), items: Item[] = [];
  let dropped = 0;
  for (const [list, isEarlier] of [[events, false], [earlier, true]] as const) {
    const by = new Map<string, { e: WindowEvent; seqs: number[] }>();
    for (const e of list) {
      const b = closedBead(e), id = str(b.id) || str(e.subject);
      if (!id) continue;
      const hit = by.get(id);
      if (!hit) { by.set(id, { e, seqs: [e.seq] }); continue; }
      hit.seqs.push(e.seq);
      if (hit.e.actor === "cache-reconcile" && e.actor !== "cache-reconcile") hit.e = e;   // keep the close by the agent over the cache's echo of it
    }
    for (const [id, { e, seqs }] of [...by].sort((a, b) => Date.parse(b[1].e.ts) - Date.parse(a[1].e.ts) || b[1].e.seq - a[1].e.seq)) {
      if (seen.has(id)) continue;
      const b = closedBead(e), labels = Array.isArray(b.labels) ? b.labels.map(String) : [];
      if (b.no_history === true || b.ephemeral === true || labels.includes("order-tracking") || !LANDED_TYPES.has(str(b.issue_type))) { dropped++; continue; }
      const people = [str(e.actor), str(b.assignee)].filter(Boolean);
      if (people.some((p) => !readVerdict(d, who, asRef(p)).ok)) continue;
      seen.add(id);
      const pr = refOf(b, "pr_number"), title = spokenTitle(String(b.title ?? "").replace(/[/]+/g, " "), 50);
      const lead = `${isEarlier ? "Earlier closed work" : "Work closed"}${pr ? `, PR ${pr}` : ""}`;
      const refs = Object.fromEntries((["pr_number", "pr_repo", "pr_url", "branch"] as const).map((k) => [k, refOf(b, k) || undefined]).filter(([, v]) => v));
      items.push({ id: `bead:${id}`, section: "landed",
        view: { kind: "closed", bead: id, title: field(b.title), issue_type: str(b.issue_type), closed_at: e.ts, actor: str(e.actor) || undefined, ...(Object.keys(refs).length ? { refs } : {}),
          deploy_state: "unknown", earlier: isEarlier || undefined, evidence: { first_seq: Math.min(...seqs), last_seq: Math.max(...seqs) }, untrusted: true },
        line: `Closed ${id} (${e.ts}): ${field(b.title) || "(no title)"}${pr ? `, PR ${pr}` : ""}${isEarlier ? " [earlier closed work]" : ""}`,
        speak: () => ({ lead, text: title || undefined }) });
    }
  }
  return { id: "landed", items, extra: { earlier: items.filter((x) => x.view.earlier === true).length, not_work: dropped } };
}

// ---------------------------------------------------------------- moving

/** One session's transcript read: its assistant turns, or why it has none. */
export interface MovingRead { session: SessionRef; turns: Turn[] | { unchecked: string } }

/** Running sessions that were active after the window began, newest activity first, at most MOVING_CANDIDATES; the rest are not read. */
export function movingCandidates(d: Deps, who: Parameters<typeof readVerdict>[1], sessions: readonly SessionRef[], from: Mark): { read: SessionRef[]; skipped: SessionRef[] } {
  const live = sessions.filter((s) => deriveState(s, s, false) !== "not running" && Date.parse(str(s.last_active)) > from.at && readVerdict(d, who, s).ok)
    .sort((a, b) => Date.parse(str(b.last_active)) - Date.parse(str(a.last_active)));
  return { read: live.slice(0, MOVING_CANDIDATES), skipped: live.slice(MOVING_CANDIDATES) };
}

/** The first line of the newest in-window assistant turn that is still a sentence of at least three words once scrubbed. */
function summaryLine(turns: readonly Turn[]): { raw: string; spoken: string; tight: string } | undefined {
  for (const t of [...turns].reverse()) {
    const first = String(t.text ?? "").split(/\r?\n/).find((l) => l.trim()) ?? "";
    const said = first.replace(ABSOLUTE_PATH, "$1");   // a path is not spoken: only its last element
    const spoken = spokenTitle(said, LINE_SPOKEN_MAX);
    if (words(spoken) >= LINE_MIN_WORDS) return { raw: clip(clean(first), FIELD_MAX), spoken, tight: spokenTitle(said, LINE_SPOKEN_TIGHT) };
  }
  return undefined;
}

/** Sessions with assistant turns dated after `from` and up to `through`, by turn count then latest turn; sessions that could not be read are listed as not checked. */
export function buildMoving(reads: readonly MovingRead[], skipped: readonly SessionRef[], from: Mark, through: Mark): Section {
  const items: (Item & { count: number; last: number })[] = [];
  const unchecked: { session_id: string; name: string; reason: string }[] = skipped.map((s) => ({ session_id: s.id, name: spokenName(s), reason: "over_limit" }));
  for (const { session: s, turns } of reads) {
    if (!Array.isArray(turns)) { unchecked.push({ session_id: s.id, name: spokenName(s), reason: turns.unchecked }); continue; }
    const dated = turns.map((t) => ({ t, at: Date.parse(str(t.timestamp)) })).filter((x) => Number.isFinite(x.at));
    const inside = dated.filter((x) => x.at > from.at && x.at <= through.at);
    if (!inside.length) continue;
    const label = spokenName(s), count = inside.length;
    const atLeast = Math.min(...dated.map((x) => x.at)) > from.at;   // the transcript's newest segment starts after the window did, so earlier turns may exist
    const lastAt = Math.max(...inside.map((x) => x.at)), firstAt = Math.min(...inside.map((x) => x.at));
    const line = summaryLine(inside.map((x) => x.t));
    items.push({ id: `session:${s.id}`, section: "moving", count, last: lastAt,
      view: { kind: "agent_turns", session_id: s.id, name: clip(clean(s.alias || s.template || s.agent_name || s.id), 120), turns: count, turns_at_least: atLeast, first_at: iso(firstAt), last_at: iso(lastAt),
        ...(line ? { line: line.raw } : {}), untrusted: true, evidence: { session: s.id, last_turn_at: iso(lastAt) } },
      line: `${clip(clean(s.alias || s.template || s.agent_name || s.id), 120)} (${s.id}): ${atLeast ? "at least " : ""}${plural(count, "turn")}, ${iso(firstAt)} to ${iso(lastAt)}${line ? `. Last said: ${line.raw}` : ""}`,
      speak: (tight) => (line ? { lead: `${label} said`, text: tight ? line.tight : line.spoken } : { lead: `${label} had ${plural(count, "turn")}` }) });
  }
  items.sort((a, b) => b.count - a.count || b.last - a.last || a.id.localeCompare(b.id));
  return { id: "moving", items: items.map(({ count: _c, last: _l, ...item }) => item), extra: { unchecked } };
}

/** The sections of one recap in their fixed order, with the lists structuredContent carries (at most SECTION_LIST_MAX each) and the counts. */
export function sectionViews(sections: readonly Section[]): Record<string, unknown> {
  return Object.fromEntries(sections.map((s) => [s.id, { count: s.items.length, items: s.items.slice(0, SECTION_LIST_MAX).map((x) => ({ id: x.id, ...x.view })), ...(s.items.length > SECTION_LIST_MAX ? { not_listed: s.items.length - SECTION_LIST_MAX } : {}), ...s.extra }]));
}

export { itemsOf };
