// ONE call that answers "how are my agents doing?", and "what is steve working on?". Two shapes of the same facts:
// - text (the default): for chat clients that read the answer. Full names, full titles, ids kept, every agent listed, ending with the tools to expand it.
// - voice: a few short spoken sentences. Nothing is read out as an id: names are spoken the way people say them, titles are scrubbed.
// Only data the supervisor already provides (status, sessions, pending interactions, human gates, work titles, recent events); a source that cannot be
// read is named in one clause and never guessed. structured carries the full lists in both shapes.
import { z } from "zod";
import { SHA, UUID, WISP, ID_TOKEN, listPages, spokenName, type SessionRef } from "./sessions.js";
export { spokenName };
import { clean, clip, guard, type ToolResult } from "./text.js";
import { deriveState, realClock, stateSource, target, type AgentState } from "./voice.js";
import { unlockState } from "./stepup-tools.js";
import { isReadDenied } from "./access.js";
import type { Deps, ToolDef } from "./tools.js";
import type { WriteCtx } from "./writes.js";

export const BRIEFING_MAX = 400;          // voice only: the text shape is never clipped to this
export const BRIEFING_FORMATS = ["text", "voice"] as const;
/** With catch_up listed (GC_MCP_CATCH_UP), briefing keeps only the right-now phrasings; "how's it going" and the while-away ones move to catch_up. */
const BRIEFING_DESCRIPTION_CATCH_UP = "Use when the person asks how their agents are doing right now, who is working, or who is waiting. A SUMMARY of the current state: what needs them first, who is working on what, mail that matters. For what changed while they were away, use catch_up. Expand each needs-you item with the tool named at the end before you answer. Default text keeps full names and ids; pass format voice only when speaking aloud.";
const TEXT_LIST_MAX = 50;                   // per list in the text shape; past it, an explicit count says what was not listed
const TEXT_FIELD_MAX = 300;                 // one untrusted title, question or subject in the text shape
const FIRST_WINDOW_MS = 12 * 3_600_000;
const MAX_WINDOW_MS = 7 * 86_400_000;
const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

/** Spoken form of a title from beads, mail or agents: untrusted text, redacted, with ids and links removed. */
/** Spoken form of a title from beads, mail or agents: untrusted text, redacted, with ids and links removed. Never a fragment: a clip that leaves under three
 *  words, or ends in digits or punctuation ("reply to : does the 09 16"), falls back to a longer clean subject. */
export function spokenTitle(raw: unknown, max: number): string {
  const s = clean(raw).replace(UUID, "").replace(WISP, "").replace(ID_TOKEN, "").replace(SHA, "").replace(/\([^)]*\)|\[[^\]]*\]/g, "").replace(/#(\d+)/g, "$1").replace(/\s@\s?/g, " ").replace(/[_]+/g, " ")
    .replace(/\s+([:;,.])(?=\s|$)/g, "$1").replace(/\s+/g, " ").trim();   // a removed id leaves "to : does"; the colon rejoins its word
  let t = "";
  for (const m of [max, max * 2, max * 4]) { t = clipSpoken(s, m); if (!isFragment(t) || t.length >= s.length) break; }
  return isFragment(t) ? t.replace(/(?:[\s,;:(/-]+\d+)+$/, "").replace(/[\s,;:(/-]+$/, "").trim() || t : t;
}
const WORD = /\p{L}{2,}/u;
/** Under three real words, or a dangling digit or punctuation at the end: what a cut-off clip sounds like. */
const isFragment = (t: string) => t.split(/\s+/).filter((w) => WORD.test(w)).length < 3 || /[\d,;:(/-]$/.test(t);
function clipSpoken(s: string, max: number): string {
  let t = s;
  if (t.length > max) { const cut = t.slice(0, max + 1); t = cut.slice(0, Math.max(cut.lastIndexOf(" "), Math.floor(max * 0.6))); }   // a word boundary, never a mid-word "…" (it is read aloud)
  return t.replace(/[\s,;:(-]+$/g, "").replace(/(?:\s+(?:for|on|of|to|and|with|in|at|by|the|a|an|is|are))+$/i, "").trim();
}
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const andList = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
function howLong(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 90) return plural(m, "minute");
  const h = Math.round(ms / 3_600_000);
  return h < 48 ? plural(h, "hour") : plural(Math.round(h / 24), "day");
}
const itemsOf = (x: any): any[] => (Array.isArray(x?.items) ? x.items : []);

/** What a decision is ABOUT, in words a person can hear: never the raw gate title ("Gate: human" means nothing). */
const GENERIC_GATE = /^(human|timer|manual|decision|gate)?$|^[a-z]+:[a-z0-9-]+$/i;
const firstSentence = (t: string) => t.split(/\n|\.\s|;\s|\s[—-]\s/)[0] ?? t;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The raw question a decision asks: its Decision-needed line, else its title, else its Reason line (a generic "Gate: human" title says nothing). */
function rawQuestion(b: any): string {
  const desc = String(b.description ?? "");
  const decision = /(?:^|\n)\s*Decision needed:\s*(.+)/i.exec(desc)?.[1];
  const reason = /(?:^|\n)\s*Reason:\s*(.+)/i.exec(desc)?.[1];
  const title = String(b.title ?? "").replace(/^gate:\s*/i, "").trim();
  return (decision ?? (GENERIC_GATE.test(title) ? reason : title) ?? reason ?? "").trim();
}
export interface DecisionRefs { repos: string[]; prs: number[]; beads: string[] }
const REPO_PR = /(?:github\.com\/)?\b([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*?)(?:\s+(?:PR|pull request)\s*#?|#|\/pull\/)(\d{1,7})\b/gi;
const GH_REPO = /github\.com\/([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)/gi;
const PR_NUM = /(?:\bPR\s*#?|\bpull request\s*#?|\/pull\/|(?<![\w/])#)(\d{1,7})\b/gi;
/** What a decision points at, read from its raw title and description BEFORE any scrubbing: a repo only when it is tied to a PR or a GitHub link
 *  ("mayor/William" is a person, not a repo), PR numbers, and other bead ids. */
export function decisionRefs(b: any): DecisionRefs {
  const raw = `${b.title ?? ""}\n${b.description ?? ""}`;
  const repos = new Set<string>(), prs = new Set<number>(), beads = new Set<string>();
  for (const m of raw.matchAll(REPO_PR)) repos.add(m[1].replace(/\.git$/, ""));
  for (const m of raw.matchAll(GH_REPO)) repos.add(m[1].replace(/\.git$/, ""));
  for (const m of raw.matchAll(PR_NUM)) prs.add(Number(m[1]));
  for (const m of raw.replace(UUID, "").replace(WISP, "").matchAll(ID_TOKEN)) if (m[0] !== b.id) beads.add(m[0]);
  return { repos: [...repos], prs: [...prs], beads: [...beads] };
}
export function decisionQuestion(b: any, ownerName?: string): string {
  const chosen = rawQuestion(b);
  const toYou = ownerName ? firstSentence(chosen).replace(new RegExp(`^${esc(ownerName)}('s)?\\s+`, "i"), "your ") : firstSentence(chosen);
  return spokenTitle(toYou, 56).replace(/[/_-]+/g, " ");   // scrub ids FIRST, then make it speakable (hyphens and slashes become spaces)
}
const blockedId = (b: any): string | undefined => /blocking\s+([A-Za-z0-9][A-Za-z0-9._-]{2,40})/i.exec(String(b.description ?? ""))?.[1];
const AUTOMATED_MAIL = /^\s*(reminder\b|orphan-sweep|NOTICE:|auto)/i;
/** Mail worth interrupting for (a HEURISTIC, reported as derived): from the mayor or the owner, or a subject that says it needs them; never the system's own reminders. */
export function isFlaggedMail(m: any, ownerName?: string): boolean {
  const from = String(m.from ?? ""), subject = String(m.subject ?? "");
  if (AUTOMATED_MAIL.test(subject)) return false;
  const who = ownerName ? `${esc(ownerName)}|` : "";
  return new RegExp(`^(mayor|owner${ownerName ? `|${esc(ownerName)}` : ""})\\b`, "i").test(from)
    || new RegExp(`\\b(decision needed|needs? (you|${who}the owner)|for (${who}the owner)|urgent|action required)\\b`, "i").test(subject);
}
const AUTOMATED_TITLE = /^(order:|mol-|orphan-sweep|sling-|gate\b)/i;   // automation and gates are not "tasks"; a single token (an id or an agent identity such as rig/agent-2) is not a task title either
const TASK_TYPES = new Set(["task", "bug", "feature", "story", "epic", "chore"]);
const days = (ms: number) => { const d = Math.floor(ms / 86_400_000); return d >= 1 ? plural(d, "day") : plural(Math.max(1, Math.floor(ms / 3_600_000)), "hour"); };
interface Task { id: string; title: string }
const holds = (s: SessionRef, assignees: Map<string, Task>): Task | undefined => {
  for (const n of [s.id, s.alias, s.session_name, s.template, s.agent_name]) { const t = n ? assignees.get(String(n)) : undefined; if (t) return t; }
  return undefined;
};
/** The full name a person types: the alias, template or agent name as the city knows it (never spoken-scrubbed); the id only when there is nothing else. */
const fullName = (s: SessionRef): string => clip(clean(s.alias || s.template || s.agent_name || s.id), 120);
const field = (raw: unknown) => clip(clean(raw), TEXT_FIELD_MAX);
const ageOf = (now: number, at: unknown): number | undefined => { const t = Date.parse(String(at ?? "")); return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 1000)) : undefined; };
/** At most TEXT_LIST_MAX lines, and an explicit count of what was not listed: never a silent cut. */
const listed = (lines: string[], rest: (n: number) => string): string[] => lines.length <= TEXT_LIST_MAX ? lines : [...lines.slice(0, TEXT_LIST_MAX), rest(lines.length - TEXT_LIST_MAX)];
/** The last line of the text shape: the summary is not the answer; these tools expand it. Every name here is a real tool (a test holds it to that). */
const EXPAND_HINT = "Expand before answering: bead_show <id> for a decision or task, mail_inbox for mail, what_is_working_on <name> for one agent, list_sessions for every session.";

export function buildBriefingTools(d: Deps, who?: WriteCtx): ToolDef[] {
  const clock = d.clock ?? realClock;
  const memory = d.briefings ?? new Map<string, number>();
  const gc = d.gc;
  const rawTitle = async (id: string): Promise<string> => { try { return String(((await gc.get(`/bead/${encodeURIComponent(id)}`)) as any).title ?? ""); } catch { return ""; } };
  const title = async (id: string, n: number) => spokenTitle(await rawTitle(id), n);

  return [
    {
      name: "briefing", title: "Ask how the agents are doing",
      description: d.catchUpOn === true ? BRIEFING_DESCRIPTION_CATCH_UP : "Use when the person asks how are my agents doing, how are things, or is anything going on. A SUMMARY: what needs them first, who is working on what, what finished, mail that matters. Expand each needs-you item with the tool named at the end before you answer. Default text keeps full names and ids; pass format voice only when speaking aloud.",
      inputShape: { format: z.enum(BRIEFING_FORMATS).optional() }, annotations: RO,
      handler: guard(async (a: { format?: (typeof BRIEFING_FORMATS)[number] }) => {
        const format = a?.format ?? "text";
        const now = clock.now();
        const client = who?.principal ?? who?.client ?? "";
        const last = memory.get(client);
        const windowMs = Math.min(MAX_WINDOW_MS, last === undefined ? FIRST_WINDOW_MS : Math.max(60_000, now - last));
        const since = last === undefined ? "12h" : `${Math.max(1, Math.round(windowMs / 60_000))}m`;
        const unavailable: string[] = [];
        const read = async <T>(name: string, f: () => Promise<T>): Promise<T | undefined> => { try { return await f(); } catch { unavailable.push(name); return undefined; } };
        const [status, sess, pend, gates, events, mail, inprog] = await Promise.all([
          read("city status", () => gc.get("/status") as Promise<any>),
          read("sessions", () => listPages<any>(gc, "/sessions")),
          read("agents waiting for input", () => gc.get("/pending") as Promise<any>),
          read("decisions", () => listPages<any>(gc, "/beads", { type: "gate", status: "open" }, 3)),
          read("recent changes", () => gc.get("/events", { since, type: "bead.closed", limit: 100 }) as Promise<any>),
          read("mail", () => gc.get("/mail", { agent: d.mailAgent, status: "unread", limit: 50 }) as Promise<any>),
          read("work in progress", () => gc.get("/beads", { status: "in_progress", limit: 200 }) as Promise<any>),
        ]);
        memory.set(client, now);
        const ORDER = ["city status", "sessions", "agents waiting for input", "decisions", "recent changes", "mail", "work in progress"];
        unavailable.sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));   // a stable order, whatever finished first

        // ---- who holds what: prefer exact IDs, with assignee matches ordered newest first.
        const tasksByID = new Map<string, Task>();
        const assignees = new Map<string, Task>();
        for (const b of [...itemsOf(inprog)].sort((x: any, y: any) => String(y.updated_at).localeCompare(String(x.updated_at)))) {
          const task = { id: String(b.id ?? ""), title: String(b.title ?? "") };
          if (task.id && !tasksByID.has(task.id)) tasksByID.set(task.id, task);
          const who = String(b.assignee ?? "");
          if (who && !assignees.has(who)) assignees.set(who, task);
        }
        // ---- classify sessions (waiting > stuck > not running > working > idle). Activity and in-progress beads provide separate observations.
        const sessions: SessionRef[] = sess ? itemsOf(sess) : [];
        const waitingIds = new Set<string>(itemsOf(pend).map((p: any) => String(p.session_id)));
        const counts = { working: 0, idle: 0, waiting: 0, stuck: 0, not_running: 0, reported_error: 0, unknown: 0 };
        type Working = { s: SessionRef; title: string; task?: Task };
        const working: Working[] = [], waiting: SessionRef[] = [], stuck: SessionRef[] = [], reportedErrors: SessionRef[] = [];
        const stateOf = new Map<string, AgentState>();
        const tasksBySession = new Map<string, Task>();
        for (const s of sessions) {
          const st = deriveState(s, s, waitingIds.has(s.id));
          const activeID = String(s.active_bead ?? "");
          const task = isReadDenied(d, s) ? undefined : activeID
            ? tasksByID.get(activeID) ?? { id: activeID, title: "" }
            : holds(s, assignees);
          if (task) tasksBySession.set(s.id, task);
          if (st === "waiting for input") { counts.waiting++; waiting.push(s); }
          else if (st === "stuck") { counts.stuck++; stuck.push(s); }
          else if (st === "reporting an error") { counts.reported_error++; reportedErrors.push(s); }
          else if (st === "not running") counts.not_running++;
          else if (st === "working") {   // protected sessions can be counted without showing their tasks
            counts.working++;
            working.push({ s, title: task ? spokenTitle(task.title, 45) : "", task });
          }
          else if (st === "idle") counts.idle++;
          else counts.unknown++;
          stateOf.set(s.id, st);
        }
        for (const id of waitingIds) if (!sessions.some((s) => s.id === id)) { counts.waiting++; waiting.push({ id }); }
        working.sort((a, b) => String(b.s.last_active).localeCompare(String(a.s.last_active)));
        // in-progress task metadata for busy sessions, bounded by the response format
        await Promise.all(working.slice(0, format === "text" ? TEXT_LIST_MAX : 8).map(async (w) => {
          if (!w.task || w.task.title || !w.s.active_bead) return;
          const id = String(w.s.active_bead), t = await rawTitle(id);
          w.task = { id, title: t };
          w.title = spokenTitle(t, 45);
          tasksBySession.set(w.s.id, w.task);
        }));
        // name the ones whose work we can SAY first (a name alone tells nothing), most recently active first within each group
        const shown = [...working].sort((a, b) => Number(!!b.title) - Number(!!a.title)).slice(0, 3);

        // ---- decisions: what each one is ABOUT, deduplicated, newest first
        const humanGates = itemsOf(gates).filter((b: any) => String(b.await_type) === "human" && String(b.status ?? "open") !== "closed")
          .sort((x: any, y: any) => String(y.created_at).localeCompare(String(x.created_at)));
        const seen = new Set<string>(), asks: string[] = [];
        for (const b of humanGates) {
          if (asks.length >= 2) break;
          let q = decisionQuestion(b, d.ownerName);
          if (!q) { const id = blockedId(b); const t = id ? await title(id, 45) : ""; q = t ? `the work on ${t}` : ""; }
          const key = q.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
          if (!q || seen.has(key)) continue;
          seen.add(key); asks.push(q);
        }
        const oldestMs = humanGates.length ? now - Math.min(...humanGates.map((b: any) => Date.parse(String(b.created_at)) || now)) : 0;
        const stale = humanGates.length > 10;
        // every open human decision, in full: what it asks, who asked, and what it points at (read before any scrubbing)
        const decisions = humanGates.map((b: any) => {
          const blocked = blockedId(b), refs = decisionRefs(b);
          if (blocked && blocked !== b.id && !refs.beads.includes(blocked)) refs.beads.push(blocked);
          const asker = b.created_by ?? b.from;
          return { id: String(b.id ?? ""), question_full: field(rawQuestion(b)), ...(asker ? { asker: clip(clean(asker), 120) } : {}), created_at: b.created_at, refs };
        });

        // ---- mail: only what is for the owner; a big pile of notices is not news
        const mailItems = itemsOf(mail);
        const flagged = mailItems.filter((m: any) => isFlaggedMail(m, d.ownerName));
        const unread = typeof mail?.total === "number" ? mail.total : mailItems.length;
        const mailFull = [...mailItems].sort((x: any, y: any) => String(y.created_at).localeCompare(String(x.created_at)))
          .map((m: any) => ({ id: String(m.id ?? ""), from: clip(clean(m.from), 120), subject_full: field(m.subject), age_s: ageOf(now, m.created_at), flagged: isFlaggedMail(m, d.ownerName) }));

        // ---- what finished (tasks, not automation), by title
        const closed = itemsOf(events).filter((e: any) => /bead\.closed/i.test(String(e.type)));
        const real = closed.filter((e: any) => { const b = e?.payload?.bead ?? {}; const t = String(b.title ?? "").trim(); return /\s/.test(t) && !AUTOMATED_TITLE.test(t) && (!b.issue_type || TASK_TYPES.has(String(b.issue_type))); });
        const finishedTitles = [...new Set(real.map((e: any) => spokenTitle(String(e?.payload?.bead?.title ?? "").replace(/[/]+/g, " "), 40)).filter(Boolean))];

        // ---- attention, in this order: decisions, agents waiting for input, failed or stuck work, mail for the owner
        const quarantined = Number(status?.agents?.quarantined ?? 0);
        const attention: { kind: string; count: number; items: string[] }[] = [];
        if (humanGates.length) attention.push({ kind: "decision", count: humanGates.length, items: asks });
        if (waiting.length) attention.push({ kind: "waiting_for_input", count: waiting.length, items: waiting.map(spokenName) });
        const stuckCount = Math.max(stuck.length, quarantined);
        if (stuckCount) attention.push({ kind: "stuck", count: stuckCount, items: stuck.map(spokenName) });
        if (reportedErrors.length) attention.push({ kind: "reported_error", count: reportedErrors.length, items: reportedErrors.map(spokenName) });
        if (flagged.length) attention.push({ kind: "mail", count: flagged.length, items: flagged.slice(0, 2).map((m: any) => `${spokenTitle(m.subject, 40)} from ${spokenName({ id: "", alias: String(m.from ?? "") })}`) });

        // ---- sentences, in order: needs you, who is working, what finished, mail (only if useful)
        const needsFor = (nAsks: number) => attention.map((a) => {
          if (a.kind === "decision") {
            const list = a.items.slice(0, nAsks).join("; ");
            const atLeast = (gates as any)?.truncated ? "at least " : "";   // the API had more pages than were read: say so, never a short count as if it were the whole
            return stale ? `${atLeast}${a.count} open decisions, oldest ${days(oldestMs)} old${list ? `. Newest: ${list}` : ""}`
              : `${atLeast}${plural(a.count, "decision")}${list ? `, newest first: ${list}` : ""}`;
          }
          if (a.kind === "waiting_for_input") return `${plural(a.count, "agent")} waiting for input${a.items.length ? ` (${[...new Set(a.items)].slice(0, 2).join(", ")})` : ""}`;
          if (a.kind === "reported_error") return `${plural(a.count, "agent")} reported an error${a.items.length ? ` (${[...new Set(a.items)].slice(0, 2).join(", ")})` : ""}`;
          if (a.kind === "stuck") return `${a.count} ${a.count === 1 ? "looks" : "look"} stuck${a.items.length ? ` (${[...new Set(a.items)].slice(0, 2).join(", ")})` : ""}`;
          return `mail about ${a.items[0]}`;
        });
        const needs = (n: number) => attention.length ? `Needs you: ${needsFor(n).join("; ")}.` : (gates && pend && sess ? "No items needing you were found." : "");
        const workLine = (n: number) => {
          if (!sess) return "";
          if (!working.length) return counts.unknown ? `No confirmed working activity; ${plural(counts.unknown, "agent")} with unknown activity.` : counts.idle ? "No working activity is shown." : "";
          const xs = shown.slice(0, n).map((w) => (w.title ? `${spokenName(w.s)} (task: ${w.title})` : spokenName(w.s)));
          const rest = working.length - xs.length;
          return `${working.length === 1 ? "1 agent is" : `${working.length} agents are`} working: ${rest > 0 ? `${xs.join(", ")} and ${rest} more` : andList(xs)}.`;
        };
        const lead = last === undefined ? "In the last 12 hours" : `Since your last briefing ${howLong(windowMs)} ago`;
        const doneLine = (n: number) => {
          if (!events) return "";
          if (!real.length) return `${lead}, no closed tasks were found.`;
          const names = finishedTitles.slice(0, n);
          return `${lead}, ${plural(real.length, "task")} closed${names.length ? `, including ${andList(names)}` : ""}.`;
        };
        const unavailPhrase = unavailable.length ? `I couldn't read ${andList(unavailable.map((u) => `the ${u}`))}` : "";
        const mailLine = mail && !flagged.length && unread > 0 ? (unread > 50 ? "Unread mail, none flagged" : plural(unread, "unread mail", "unread mail")) : "";
        const build = (nAsks: number, nWork: number, nDone: number, withMail: boolean, withDone: boolean) =>
          [needs(nAsks), workLine(nWork), withDone ? doneLine(nDone) : "", withMail && mailLine ? `${mailLine}.` : "", unavailPhrase ? `${unavailPhrase}.` : ""].filter(Boolean);
        const lock = unlockState(d.stepup, who);
        let text = "";
        if (format === "text") text = textBriefing();
        else for (const [a2, w, f, m, dn] of [[2, 3, 2, true, true], [2, 3, 2, false, true], [2, 2, 1, false, true], [1, 2, 0, false, true], [1, 1, 0, false, true], [1, 1, 0, false, false], [0, 1, 0, false, false]] as const) {
          text = build(a2, w, f, m, dn).join(" ");
          if (text.length <= BRIEFING_MAX) break;
        }
        if (format === "voice") {
          const room = BRIEFING_MAX - (lock ? lock.line.length + 1 : 0);   // the lock line is never cut: it decides whether the next request can work
          if (text.length > room) {
            for (const [a2, w] of [[1, 1], [0, 1], [0, 0]] as const) { text = build(a2, w, 0, false, false).join(" "); if (text.length <= room) break; }
            if (text.length > room) text = clip(text.slice(0, room - 1), room).replace(/[\s,;:(]+\S*$/, "") + ".";
          }
          if (!text) text = `I couldn't read ${andList(unavailable.map((u) => `the ${u}`))}.`;
          if (lock) text = `${text} ${lock.line}`;
        }

        /** The text shape: the same facts with nothing scrubbed or collapsed. Untrusted titles are redacted and links dropped, never clipped short. */
        function textBriefing(): string {
          const out: string[] = [];
          const ids = (xs: SessionRef[]) => xs.map((s) => `${fullName(s)} (${s.id})`);
          const atLeast = (gates as any)?.truncated ? "at least " : "";
          const nNeeds = humanGates.length + waiting.length + Math.max(stuck.length, quarantined) + reportedErrors.length + flagged.length;
          if (nNeeds) {
            out.push(`Needs you (${atLeast}${nNeeds}):`);
            if (humanGates.length) out.push(stale ? `- ${atLeast}${humanGates.length} open decisions, oldest ${days(oldestMs)} old. Newest first:`
              : `- ${atLeast}${plural(humanGates.length, "decision")}, newest first:`);
            out.push(...listed(decisions.map((x) => `- Decision ${x.id}${x.asker ? `, asked by ${x.asker}` : ""}${x.created_at ? `, ${howLong(Math.max(0, now - (Date.parse(String(x.created_at)) || now)))} old` : ""}: ${x.question_full || "(no question text)"}`),
              (n) => `- ${n} older decisions not listed here (all are in structured decisions).`));
            if (waiting.length) out.push(...listed(ids(waiting).map((n) => `- Waiting for input: ${n}`), (n) => `- ${n} more agents waiting for input.`));
            if (stuck.length) out.push(...listed(ids(stuck).map((n) => `- Stuck: ${n}`), (n) => `- ${n} more stuck agents.`));
            if (quarantined > stuck.length) out.push(`- ${quarantined} agents quarantined by the city.`);
            if (reportedErrors.length) out.push(...listed(ids(reportedErrors).map((n) => `- Reported an error: ${n}`), (n) => `- ${n} more agents reporting errors.`));
            for (const m of mailFull.filter((m) => m.flagged)) out.push(`- Mail ${m.id} from ${m.from}: ${m.subject_full}`);
          } else if (gates && pend && sess) out.push("No items needing you were found.");
          if (sess) {
            out.push(`Working (${working.length}):`);
            out.push(...listed(working.map((w) => `- ${fullName(w.s)}: ${w.task ? `${w.task.id} ${field(w.task.title) || "(title unavailable)"}` : isReadDenied(d, w.s) ? "(protected; not shown)" : "(task not visible)"}`),
              (n) => `- ${n} more working agents (all are in structured agents).`));
            const by = (st: AgentState) => sessions.filter((s) => stateOf.get(s.id) === st).map(fullName);
            for (const [label, st] of [["Idle", "idle"], ["Not running", "not running"], ["Activity unknown", "unknown"]] as const) {
              const xs = by(st); if (xs.length) out.push(`${label} (${xs.length}): ${xs.join(", ")}.`);
            }
            if ((sess as any).truncated) out.push(`The session list was cut short by the city: counted ${sessions.length} of ${(sess as any).total}.`);
          }
          if (events) {
            const fin = [...new Map(real.map((e: any) => [String(e?.payload?.bead?.id ?? e?.payload?.bead?.title), e?.payload?.bead])).values()];
            out.push(fin.length ? `Closed ${last === undefined ? "in the last 12 hours" : `since your last briefing ${howLong(windowMs)} ago`} (${fin.length}${closed.length >= 100 ? "+" : ""}): ${fin.slice(0, TEXT_LIST_MAX).map((b: any) => `${b.id ? `${b.id} ` : ""}${field(b.title)}`).join("; ")}.`
              : `No closed tasks were found ${last === undefined ? "in the last 12 hours" : "since your last briefing"}.`);
          }
          if (mail) out.push(`Mail: ${unread} unread${flagged.length ? `, ${flagged.length} flagged above` : ""}.`);
          if (unavailable.length) out.push(`I couldn't read ${andList(unavailable.map((u) => `the ${u}`))}; nothing there was guessed.`);
          if (lock) out.push(lock.line);
          out.push(EXPAND_HINT);
          return out.join("\n");
        }

        return { text, structured: { format, counts, attention, decisions, mail_items: mailFull,
          agents: sessions.slice(0, 1000).map((s) => { const task = tasksBySession.get(s.id); return { name: fullName(s), session_id: s.id, state: stateOf.get(s.id) ?? "unknown", ...(task ? { task: { id: task.id, title: field(task.title) } } : {}) }; }),
          ...(lock ? { unlock: lock.status } : {}),
          busiest: shown.map((w) => ({ name: spokenName(w.s), title: w.title })), finished: { count: real.length, titles: finishedTitles.slice(0, 5), capped: closed.length >= 100 },
          mail: { unread: mail ? unread : undefined, flagged: flagged.length }, decision_summary: { open: humanGates.length, oldest_ms: oldestMs, stale }, unavailable, since_ms: windowMs,
          first_briefing: last === undefined, untrusted: true,
          truncated: { sessions: !!(sess as any)?.truncated, decisions: !!(gates as any)?.truncated, finished: closed.length >= 100 },
          partial: [sess, gates, mail].some((p: any) => p?.partial) || undefined,
          // HOW each number was worked out, so nothing here passes for something the API said outright
          derived: {
            working: "counted as working only when deriveState reports working from program status, turn, or activity; in-progress beads are reported separately as task",
            decisions: "open gate beads whose await_type is human, described from their Decision-needed or Reason line, else their title",
            flagged_mail: "a heuristic: sender is the mayor or the owner, or the subject says it needs them; the system's own reminders are excluded",
            finished: "bead.closed events, keeping task-like types with a multi-word title that is not automation (a heuristic filter)",
            states: "sessions are classified by deriveState from program_status, turn, activity and state, in that order of trust",
          } } };
      }),
    },
    {
      name: "what_is_working_on", title: "What is an agent working on",
      description: "Use when the person asks what is Steve working on. Reports observed activity and the active task separately. working_on is the in-progress task title. A missing active task does not rule out queued work. Use read_session for recent activity. Say a name, or leave it out for your own session.",
      inputShape: { session: z.string().min(1).max(128).optional() }, annotations: RO,
      handler: guard(async (a): Promise<ToolResult> => {
        const f = await target(d, who, a.session);
        if ("say" in f) return f.say;
        const hit = f.hit, name = spokenName(hit);
        let full: any = hit;
        let detailOk = false;
        try {
          full = await gc.get(`/session/${encodeURIComponent(hit.id)}`);
          detailOk = true;
        } catch { /* keep the list observation */ }
        let waitingFor = "";
        let isWaiting = false;
        try { isWaiting = itemsOf(await gc.get("/pending")).some((p: any) => String(p.session_id) === hit.id); } catch { /* fall back to the session's own pending */ }
        try {
          const p: any = await gc.get(`/session/${encodeURIComponent(hit.id)}/pending`);
          if (p?.pending && (p.pending.request_id || p.pending.prompt)) { isWaiting = true; waitingFor = spokenTitle(p.pending.prompt ?? "", 120); }
        } catch { /* none or unsupported */ }
        const state = deriveState(full, hit, isWaiting);
        const beadId = String(full?.active_bead ?? "");
        let title = "";
        if (beadId) { try { title = spokenTitle(((await gc.get(`/bead/${encodeURIComponent(beadId)}`)) as any).title, 80); } catch { /* no title */ } }
        const assigned = title || (beadId ? "a task" : "");
        const prompt = waitingFor && !/[.!?]$/.test(waitingFor) ? `${waitingFor}.` : waitingFor;
        const assignment = detailOk
          ? (assigned ? ` Its session shows ${assigned} in progress.` : "")
          : ` I couldn't confirm its current task.${assigned ? ` Last seen showing ${assigned} in progress.` : ""}`;
        const text = state === "working" ? (!detailOk ? `${name} is busy.${assignment}` : assigned
          ? `${name} is busy. Its session shows ${assigned} in progress, but I can't confirm that's what it's working on.`
          : `${name} is busy, with no active task shown. Check read_session for recent activity.`)
          : state === "waiting for input" ? `${name} is waiting for input${prompt ? `: ${prompt}` : "."}${assignment}`
          : state === "stuck" ? `${name} looks stuck.${assignment}`
          : state === "not running" ? `${name} is not running.${assignment}`
          : state === "idle" ? (!detailOk ? `${name} is idle.${assignment}` : assigned
            ? `${name} is idle. Its session shows ${assigned} in progress.`
            : `${name} is idle with no active task shown.`)
          : state === "reporting an error" ? `${name} is reporting an error.${assignment}`
          : `I can't see whether ${name} is active${(!detailOk || assigned) ? `.${assignment}` : ". The session shows no active task."}`;
        return { text: clip(text, 280), structured: { found: true, name, state, derived: true, source: stateSource(full, hit, isWaiting), ...(detailOk ? { working_on: title || undefined } : { assignment_known: false, last_seen_working_on: title || undefined }), waiting_for: waitingFor || undefined, untrusted: !!(title || waitingFor) } };
      }),
    },
  ];
}
