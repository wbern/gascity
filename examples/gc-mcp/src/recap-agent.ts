// ask_for_recap (GC_MCP_RECAP_AGENT): after a catch_up, the person can ask one configured agent to dig deeper into the recap window, or name another agent. The
// request is a fixed brief sent through the same WriteGate as send_to_session, so scope, deny and allow lists, step-up, replay protection, rate limit and audit all
// apply; the answer comes back through latest_reply on a later call. The target's state is read first and only an idle target is sent to, or a busy one that
// accepts a queued follow-up when the person says to queue it. interrupt_now is never used. No role name appears here: the agent is configuration.
import { z } from "zod";
import { readVerdict } from "./access.js";
import { hardBudget, readHead, FIRST_WINDOW_MS, MAX_WINDOW_MS } from "./catch-up-read.js";
import { decodePage } from "./catch-up-shape.js";
import type { Mark } from "./catch-up-state.js";
import { labelOf, resolveSession, type SessionRef } from "./sessions.js";
import { clip, guard, speakName, type ToolResult } from "./text.js";
import { redactText } from "./redact.js";
import { deriveState, type AgentState } from "./voice.js";
import { WRITE_SCOPE, type Intent, type Precheck, type PrecheckVerdict, type WriteCtx, type WriteGate } from "./writes.js";
import type { Deps, ToolDef } from "./tools.js";

/** GC_MCP_RECAP_AGENT takes what GC_MCP_DEFAULT_SESSION takes: a plain session name. */
export const RECAP_AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/ -]{0,127}$/;
/** The two session reads that tell a target's state each get this long. */
export const STATE_READ_TIMEOUT_MS = 2_000;

export const ASK_FOR_RECAP_DESCRIPTION = "Use when the person wants the recap dug into after catch_up, like dig deeper or have <agent> look into it. Asks the configured agent, or the one named in agent, to dig into the recap window and answer in its own words. Returns at once; the answer comes with latest_reply on a later call. A busy agent is only asked when queue is true.";

const brief = (from: Mark, through: Mark): string =>
  `The owner asks for a deeper recap of Gas City from ${new Date(from.at).toISOString()} to ${new Date(through.at).toISOString()}. Use only dated sources (event times, dated transcript entries, PR and commit times); never undated log lines. `
  + "Cover, in this order: what needs the owner; what broke, with each failure's reason; what landed (closed work, PRs); who moved what. Say when a source could not be read. At most 150 words, spoken style, no lists or ids.";

/** True when ask_for_recap is listed for this caller: a target is configured, catch-up is on, writes are on, and the token holds gc:write. */
export function recapAvailable(d: Deps, who: WriteCtx | undefined): d is Deps & { recapAgent: string; writes: WriteGate } {
  return typeof d.recapAgent === "string" && d.catchUpOn === true && d.writes?.active === true && !!who?.scopes.includes(WRITE_SCOPE);
}

/** What a read of the target shows: its derived state and whether it takes a queued follow-up. */
interface Observed { state: AgentState; followUp: boolean }

/** The target's state, from its session record and any pending interaction. A session record that cannot be read throws; a pending read that fails counts as none. */
async function observe(d: Deps, hit: SessionRef): Promise<Observed> {
  const id = encodeURIComponent(hit.id);
  const [detail, pending] = await Promise.all([
    d.gc.get<{ submission_capabilities?: { supports_follow_up?: unknown } }>(`/session/${id}`, {}, STATE_READ_TIMEOUT_MS),
    d.gc.get<{ pending?: { request_id?: unknown; prompt?: unknown } | null }>(`/session/${id}/pending`, {}, STATE_READ_TIMEOUT_MS).catch(() => undefined),
  ]);
  const waiting = !!pending?.pending && !!(pending.pending.request_id || pending.pending.prompt);
  return { state: deriveState(detail, hit, waiting), followUp: detail?.submission_capabilities?.supports_follow_up === true };
}

const nameOf = (hit: SessionRef): string => speakName(clip(redactText(labelOf(hit)), 60));

/** The state gate of the design table: idle sends, a busy agent sends only when queueing was asked for and it supports it, and every other state refuses with its own words. */
function decide(name: string, o: Observed, queue: boolean): PrecheckVerdict {
  const refuse = (reason: string, say: string, more: Record<string, unknown> = {}): PrecheckVerdict => ({ reason, say, more: { state: o.state, ...more } });
  switch (o.state) {
    case "idle": return { intent: o.followUp ? "follow_up" : "default" };
    case "working": case "unknown":
      if (queue) return o.followUp ? { intent: "follow_up" } : refuse("cannot_queue", `${name} can't take a queued request; ask someone else.`, { busy: true });
      return refuse("busy", o.followUp ? `${name} is busy right now. I can queue it for after its current step, or ask someone else.` : `${name} is busy right now; ask someone else or try again later.`, { busy: true, can_queue: o.followUp });
    case "waiting for input": return refuse("waiting_for_input", `${name} is waiting on you.`);
    case "stuck": return refuse("stuck", `${name} is stuck.`);
    case "reporting an error": return refuse("reporting_error", `${name} is reporting an error.`);
    case "not running": return refuse("not_running", `${name} isn't running.`);
  }
}

/** The gate's precheck for one request: the target must be readable by the owner's read policy, then its state decides. */
function precheckFor(d: Deps, who: WriteCtx | undefined, queue: boolean): Precheck {
  return async (hit) => {
    const name = nameOf(hit);
    if (!readVerdict(d, who, hit).ok) return { reason: "read_denied", say: `I can't read ${name}'s state, so nothing was sent.` };
    let seen: Observed;
    try { seen = await observe(d, hit); }
    catch { return { reason: "state_unreadable", say: `I couldn't read ${name}'s state, so nothing was sent.` }; }
    return decide(name, seen, queue);
  };
}

/** The offer catch_up ends with: what was said, and what the structured result carries. Absent whenever the request would not go. */
export interface Offer { say: string; structured: { agent: string; state: AgentState; queue: boolean } }

/**
 * Whether to offer a deeper look at the default target, from its current state. Nothing is read for a target the write policy or the read policy refuses;
 * an unreadable state, an ambiguous or missing target and every state that would be refused all give no offer. Never throws, so it cannot block a recap.
 */
export async function recapOffer(d: Deps, who: WriteCtx | undefined): Promise<Offer | undefined> {
  if (!recapAvailable(d, who)) return undefined;
  try {
    const res = await resolveSession(d.gc, d.recapAgent);
    if (res.kind !== "one" || !d.writes.permits(res.hit).ok || !readVerdict(d, who, res.hit).ok) return undefined;
    const name = nameOf(res.hit), seen = await observe(d, res.hit);
    if (seen.state === "idle") return { say: `Want ${name} to dig deeper?`, structured: { agent: name, state: seen.state, queue: false } };
    if ((seen.state === "working" || seen.state === "unknown") && seen.followUp) return { say: `${name} is busy; queue it?`, structured: { agent: name, state: seen.state, queue: true } };
    return undefined;
  } catch { return undefined; }   // an offer is only ever a convenience: any failure to read the target leaves it out
}

const error = (text: string, kind: string): ToolResult => ({ text, structured: { error: true, kind, sent: false, reason: kind } });

/** The window the brief covers: a page token, else the answer just given, else the newest recap heard, else the last 12 hours. */
async function windowFor(d: Deps, who: WriteCtx | undefined, token: string | undefined, now: number): Promise<{ from: Mark; through: Mark; source: string } | ToolResult> {
  if (token !== undefined) {
    const tok = decodePage(token);
    const bad = () => error("That window is no longer valid. Ask for the recap again.", "invalid_window");
    if (!tok || tok.from.seq > tok.through.seq || tok.through.at - tok.from.at > MAX_WINDOW_MS) return bad();
    const hard = hardBudget();
    try { if (tok.through.seq > await readHead(d.gc, hard)) return bad(); }
    catch { return error("I couldn't read where the city's log stands, so I can't check that window. Nothing was sent.", "head_unreadable"); }
    finally { hard.stop(); }
    return { from: tok.from, through: tok.through, source: "window" };
  }
  const store = d.catchUp, scope = store?.scopeOf(who?.principal ?? who?.client);
  const state = store?.enabled && scope ? store.get(scope) : undefined;
  if (state?.pending) return { from: state.pending.from, through: state.pending.through, source: "pending" };
  if (state?.last_recap) return { from: state.last_recap.from, through: state.last_recap.through, source: "last_recap" };
  return { from: { seq: 0, at: now - FIRST_WINDOW_MS }, through: { seq: 0, at: now }, source: "first_window" };
}

/** ask_for_recap, listed only when `recapAvailable`. */
export function buildRecapAgentTools(d: Deps, who: WriteCtx | undefined): ToolDef[] {
  if (!recapAvailable(d, who) || !who) return [];
  const gate = d.writes, target = d.recapAgent;
  return [{
    name: "ask_for_recap", title: "Ask an agent to dig deeper into the recap", isWrite: true, description: ASK_FOR_RECAP_DESCRIPTION,
    inputShape: { agent: z.string().min(1).max(128).optional(), queue: z.boolean().optional(), window: z.string().max(400).optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
    handler: guard(async (a: { agent?: string; queue?: boolean; window?: string }): Promise<ToolResult> => {
      const win = await windowFor(d, who, a?.window, d.now().getTime());
      if ("text" in win) return win;
      const asked = a?.agent === undefined ? target : String(a.agent);
      const intent: Intent = "follow_up";
      const sent = await gate.submit(who, asked, brief(win.from, win.through), intent, undefined, { precheck: precheckFor(d, who, a?.queue === true) });
      if (sent.structured.sent !== true || sent.structured.replayed === true) return sent;
      const name = speakName(clip(redactText(String(sent.structured.name ?? asked)), 60));
      return { text: `I've asked ${name}; ask me for its answer in a minute or two.`, structured: { ...sent.structured, recap: { window: win.source, from: new Date(win.from.at).toISOString(), through: new Date(win.through.at).toISOString() } } };
    }),
  }];
}
