// What each gc-mcp tool is, in gc's own terms (gcw-uut2h.1): the gc command that reproduces it and the API operations it calls.
// test/tool-manifest.test.ts fails when a registered tool has no entry here, or when an operationId named here is not in
// internal/api/openapi.json, so a tool cannot be added or an operation renamed without this table following.
import { redactText } from "./redact.js";
import { shellQuote, toGoDuration, type ToolResult } from "./text.js";
import { QUIET_FOLLOW_TEXT, SPOKEN_MAX } from "./voice.js";
import type { ToolDef } from "./tools.js";

export interface ToolManifestEntry {
  /** The gc command that does the same, as a template: `{arg}` is filled from the tool's argument of that name (shell-quoted), `<word>` stays as written,
   *  and `[ ... ]` is kept only when every `{arg}` inside it was given. null when no gc command does it; `reason` then says why. */
  cli: string | null;
  reason?: string;
  /** The OpenAPI operationIds the tool calls; empty only for a tool that never calls the city API. */
  api: readonly string[];
  /** The answer is spoken, so the command is added to its text only when that stays within SPOKEN_MAX. */
  spoken?: true;
  /** Turns the tool's arguments into the values the template names, where they differ (the since window). */
  args?: (a: Record<string, unknown>) => Record<string, unknown>;
}

const g = (name: string) => `get-v0-city-by-city-name-${name}`;
const p = (name: string) => `post-v0-city-by-city-name-${name}`;
const STATUS = g("status"), SESSIONS = g("sessions"), SESSION = g("session-by-id"), PENDING = g("session-by-id-pending");
const TRANSCRIPT = g("session-by-id-transcript"), AGENTS = g("agents"), SKILLS = g("skills"), BEAD = g("bead-by-id");
const AGENT = [g("agent-by-base"), g("agent-by-dir-by-base")];

const LOGS = "gc session logs {session}";

export const TOOL_MANIFEST: Readonly<Record<string, ToolManifestEntry>> = {
  agent_info: { cli: "gc agent list", api: [AGENTS, ...AGENT, SKILLS, SESSIONS, BEAD], spoken: true },
  bead_create: { cli: "gc bd create {title} --rig {rig}", api: ["create-bead"] },
  bead_show: { cli: "gc bd show {id}", api: [BEAD] },
  bead_sling: { cli: "gc sling {target} {bead} --rig {rig}", api: [p("sling")] },
  briefing: { cli: null, reason: "it combines gc status, gc session list, gc mail inbox and gc bd list, and no single command does that", api: [STATUS, SESSIONS, g("pending"), g("beads"), g("events"), g("mail"), BEAD] },
  catch_up: { cli: null, reason: "a recap with a per-owner bookmark kept by this server across the owner's apps, which no single gc command does", api: [g("events"), g("orders-history"), SESSIONS, g("pending"), g("beads"), g("mail"), TRANSCRIPT] },
  catch_up_status: { cli: null, reason: "where this server's catch_up would start for this owner, from the bookmark and the marks it keeps; no gc command has either", api: [SESSIONS] },
  city_guide: { cli: null, reason: "static guidance text from this server, with a read of the named agent or session", api: [AGENTS, SESSION, g("session-by-id-turn")] },
  city_status: { cli: "gc status", api: [STATUS, g("usage")] },
  gc_api_list_operations: { cli: null, reason: "lists this server's checked-in catalog of API reads and calls no API", api: [] },
  gc_api_read: { cli: null, reason: "reads one catalogued API operation by name, which no single gc command mirrors", api: [] },
  latest_reply: { cli: LOGS, api: [SESSIONS, SESSION, PENDING, TRANSCRIPT], spoken: true },
  list_external_sessions: { cli: null, reason: "lists tmux sessions outside Gas City, which gc does not manage", api: [] },
  list_sessions: { cli: "gc session list", api: [SESSIONS] },
  list_skills: { cli: "gc skill list", api: [SKILLS, AGENTS], spoken: true },
  lock_now: { cli: null, reason: "step-up lock of this server's own write access, not a gc object", api: [] },
  mail_inbox: { cli: "gc mail inbox", api: [g("mail"), g("mail-count")] },
  mail_mark_read: { cli: "gc mail mark-read {id}", api: [p("mail-by-id-read")] },
  mail_reply: { cli: "gc mail reply {id} -m <body> [--notify {?notify}]", api: ["reply-mail", g("mail-by-id")] },
  mail_send: { cli: "gc mail send {to} -s <subject> [--notify {?notify}] [--dedup <key> {?dedup}]", api: ["send-mail"] },
  peek_external_session: { cli: null, reason: "reads a tmux session outside Gas City, which gc does not manage", api: [] },
  peek_session: { cli: "gc session peek {session}", api: [SESSIONS, SESSION, PENDING, TRANSCRIPT] },
  read_more: { cli: LOGS, api: [SESSIONS, SESSION, PENDING, TRANSCRIPT], spoken: true },
  read_session: { cli: LOGS, api: [SESSIONS, SESSION, PENDING, TRANSCRIPT], spoken: true },
  read_skill: { cli: null, reason: "gc skill list names skills but no gc command prints a skill's files", api: [SKILLS, g("skill-by-name")], spoken: true },
  ready_work: { cli: "gc ready", api: [g("beads-ready-summary"), STATUS] },
  respond_to_session: { cli: null, reason: "no gc command answers an agent's pending permission or question", api: ["respond-session", SESSIONS, PENDING], spoken: true },
  run_command: { cli: null, reason: "runs a shell command on this host, which is not a gc command", api: [] },
  send_to_external_session: { cli: null, reason: "types into a tmux session outside Gas City, which gc does not manage", api: [] },
  send_to_session: { cli: "gc session submit {session} <message> [--intent {intent}]", api: ["submit-session", SESSIONS, SESSION], spoken: true },
  session_state: { cli: "gc session list", api: [SESSIONS, SESSION, PENDING, TRANSCRIPT], spoken: true },
  spawn_session: { cli: "gc session new {template} [--alias {alias}] [--title {title}] --no-attach", api: ["create-session", AGENTS, STATUS, "get-request-outcome", SESSIONS] },
  stop_turn: { cli: null, reason: "no gc command presses Escape on a running turn", api: [p("session-by-id-stop"), SESSIONS], spoken: true },
  task_status: { cli: null, reason: "state of this server's own MCP tasks, not a gc object", api: [] },
  whos_next: { cli: null, reason: "the next item in this server's own attention queue of agent answers and questions, not a gc object", api: [] },
  unlock: { cli: null, reason: "step-up unlock of this server's own write access, not a gc object", api: [] },
  unlock_status: { cli: null, reason: "step-up state of this server's own write access, not a gc object", api: [] },
  wait_for_reply: { cli: "gc session logs {session} --follow", api: [SESSIONS, SESSION, PENDING, TRANSCRIPT], spoken: true },
  what_is_working_on: { cli: "gc session peek {session}", api: [SESSIONS, SESSION, PENDING, BEAD], spoken: true },
  whats_new: { cli: "gc events --since {since}", api: [g("events"), g("orders-history")], args: (a) => ({ since: whatsNewWindow(a.since) }) },
};

/** whats_new's window as gc events takes it ("1d" is "24h"); undefined when it is not one. */
function whatsNewWindow(since: unknown): string | undefined {
  try { return toGoDuration(typeof since === "string" ? since : "30m"); } catch { return undefined; }
}

const MAX_VALUE = 120;
/** One argument as a value safe to show, or undefined: text or a number, short, with no control or line-break characters. */
function valueOf(v: unknown): string | undefined {
  const s = typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  if (!s || s.length > MAX_VALUE || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(s)) return undefined;
  return s;
}

/** A template with the tool's arguments filled in: shell-quoted and redacted values, `<name>` for a required argument not given, optional groups dropped.
 *  `{?name}` prints nothing and counts as given only when the argument is true or non-empty text, so a group can carry a flag (`[--notify {?notify}]`).
 *  Only the template's own separators are collapsed to one space: a value is put in after that, so it keeps its spacing inside its quotes. */
export function renderCli(template: string, args: Record<string, unknown>): string {
  const values: string[] = [];
  const hold = (v: string): string => `\u0000${values.push(v) - 1}\u0000`;
  const fill = (part: string, onMissing: "keep" | "drop"): string | undefined => {
    let missing = false;
    const out = part.replace(/\{(\??)([a-z_]+)\}/g, (_, test: string, name: string) => {
      if (test) {
        const a = args[name];
        if (a === true || (typeof a === "string" && a !== "")) return "";
        missing = true; return "";
      }
      const v = valueOf(args[name]);
      if (v === undefined) { missing = true; return `<${name}>`; }
      return hold(shellQuote(redactText(v)));
    });
    return missing && onMissing === "drop" ? undefined : out;
  };
  const withoutOptionals = template.replace(/\[([^\]]*)\]/g, (_, group: string) => fill(group, "drop") ?? "");
  return (fill(withoutOptionals, "keep") ?? "").replace(/\s+/g, " ").trim().replace(/\u0000(\d+)\u0000/g, (_, i: string) => values[Number(i)]);
}

/** A result that refused, failed, did nothing or stopped waiting on an agent blocker is not "the same as" a command, so it is left exactly as it is. */
function declined(s: Record<string, unknown>): boolean {
  return s.error === true || s.sent === false || s.ran === false || s.found === false || s.allowed === false || s.wait_stopped === true;
}

/** Each tool in the manifest that has a gc command answers with it: one short clause on the text and cli_equivalent in the structured result. */
export function withCliEquivalent(tools: ToolDef[]): ToolDef[] {
  return tools.map((t): ToolDef => {
    const e = Object.hasOwn(TOOL_MANIFEST, t.name) ? TOOL_MANIFEST[t.name] : undefined;
    if (!e) return t;
    return {
      ...t,
      handler: async (a: Record<string, unknown> | undefined): Promise<ToolResult> => {
        const r: ToolResult = await t.handler(a);
        if (declined(r.structured)) return r;
        if (e.cli === null) return r;
        const cli = renderCli(e.cli, e.args ? e.args(a ?? {}) : (a ?? {}));
        const shown = typeof r.structured.cli_equivalent === "string" ? r.structured.cli_equivalent : cli;   // a tool that already states its own (spawn_session, read_session) keeps it
        const clause = ` Same as: ${shown}`;
        // the quiet-follow directive is for the model to obey, not to speak: nothing is appended to it
        const fits = r.text !== "" && r.text !== QUIET_FOLLOW_TEXT && !r.text.includes(shown) && (!e.spoken || r.text.length + clause.length <= SPOKEN_MAX);
        return { text: fits ? r.text + clause : r.text, structured: { ...r.structured, cli_equivalent: shown } };
      },
    };
  });
}
