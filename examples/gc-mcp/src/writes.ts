// Approved writes share scope, enable flag, kill switch, rate limit, size cap,
// replay protection, confirmation hook and audit. Session lists apply to terminal
// input; domain actions have strict schemas and a fixed transport table.
import crypto from "node:crypto";
import { DOMAIN_SCHEMAS, type DomainOp } from "./domain.js";
import { redactDeep } from "./redact.js";
import fs from "node:fs";
import path from "node:path";
import { GcClient, GcError, MAX_WRITE_BYTES } from "./gc-client.js";
import { RateLimiter, WRITE_SCOPE } from "./oauth.js";
import { redactText } from "./redact.js";
import { disambiguation, identifiers, labelOf, listPages, normalize, resolveSession, spokenName, validQuery, type SessionRef } from "./sessions.js";
import { clip, speakName } from "./text.js";
import { clientTag, type AuditEvent } from "./audit.js";

import { SendMarkers } from "./reply-state.js";
import { SendJournal } from "./send-journal.js";
import { ReplyStateError } from "./private-json.js";
import { QUESTION_DISMISS, QUESTION_SELECT, MAX_OPTION_CHARS, howToAnswer, isQuestion, optionNamed, readPending, spokenOptions, type Pending } from "./pending.js";
import { MAX_TITLE, SPAWN_KEY_TTL_MS, SPAWN_POLL_MS, SPAWN_STATUS_TIMEOUT_MS, SPAWN_TRACK_MS, SPAWN_WAIT_MS, TITLE_BREAK, readOutcome, sessionNewCommand, validAlias, validTemplate, type SpawnArgs, type SpawnOutcome } from "./spawn.js";
import type { SpawnAttempt } from "./send-journal.js";
import type { Clock } from "./tools.js";
import { SEND_POLL_MS, SEND_WAIT_MS, followRequest, type FollowOutcome } from "./request-follow.js";
import { PENDING_SAY, UNCONFIRMED_SAY, confirmedSay, failureSay, provesNothingLanded, readSubmitSuccess } from "./send-outcome.js";
export { SendMarkers } from "./reply-state.js";
export { WRITE_SCOPE };
export const MAX_WRITE_TEXT = 4000;
// send_to_session reply_words (always on): a REQUEST to the agent, one appended line. Nothing is ever cut server-side.
export const REPLY_WORDS_MIN = 5;
export const REPLY_WORDS_MAX = 500;
// On the argument, not the tool: send_to_session's description is already at the 420-character limit for tool descriptions.
export const REPLY_WORDS_HINT = `Adds one line asking the agent to answer in at most this many words (${REPLY_WORDS_MIN}-${REPLY_WORDS_MAX}). A request only; nothing is cut.`;
export const validReplyWords = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= REPLY_WORDS_MIN && (n as number) <= REPLY_WORDS_MAX;
/** The message with exactly one plain line appended asking for an answer of at most `n` words. */
export const withReplyWords = (text: string, n: number) => `${text}\nPlease answer in at most ${n} words.`;
// send_to_session voice (always on, gcw-ijh0a): one standard line, so the client never improvises it, and a default reply_words.
export const VOICE_REPLY_WORDS = 60;
export const VOICE_LINE = "This is a spoken conversation: answer in a few short sentences, with no lists, file paths, code or markdown.";
export const withVoiceLine = (text: string) => `${text}\n${VOICE_LINE}`;
export const INTENTS = ["default", "follow_up", "interrupt_now"] as const;
export type Intent = (typeof INTENTS)[number];
/** NO session is protected by default: the server has no opinion about whose agent is whose (gc3 is the owner's machine). An operator may set a list. */
export const DEFAULT_WRITE_DENY: string[] = [];
export const REPLAY_WINDOW_MS = 60_000;
/** How long a send waits for the session detail that tells whether its turn is running (gcw-nlcd0); unreadable means a plain send. */
export const TURN_PROBE_TIMEOUT_MS = 2_000;
/** What a precheck decides about a resolved target: refuse the send (the reason, the words and any extra structured fields), or choose the intent it goes with. */
export type PrecheckVerdict = { reason: string; say: string; more?: Record<string, unknown> } | { intent: Intent };
/** A caller's own look at the resolved target, run after every gate of `run` and before the rate spend and the send. Nothing is returned when it has no say. */
export type Precheck = (hit: SessionRef) => Promise<PrecheckVerdict | undefined>;
/** repeat: send an identical message again within the replay window on purpose (gcw-nlcd0). precheck: see Precheck. */
export interface SubmitOpts { repeat?: boolean; precheck?: Precheck }
const PATTERN = /^[A-Za-z0-9._:/*-]{1,128}$/;
const ACTION = /^[a-z][a-z0-9_-]{0,31}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const REFUSAL_CHARS = 900;                // a refusal that says what to do is never cut to a fragment

/** Why a write was refused before anything reached the agent. */
type Refusal = "waiting_for_answer" | "action_not_accepted" | "nothing_pending" | "bad_action" | "stop_unsupported";
/** The supervisor's 409 codes that prove nothing was delivered, and how each is reported. */
const REFUSAL_REASONS: Partial<Record<string, Refusal>> = { pending_interaction: "waiting_for_answer", invalid_interaction: "action_not_accepted", action_unavailable: "action_not_accepted", no_pending: "nothing_pending" };
const NO_DISMISS = "This Gas City cannot dismiss questions yet; use stop_turn or answer an option.";

/** A write refused before anything reached the agent: reported as not sent, with what to do next. */
class NotSent extends Error {
  constructor(readonly reason: Refusal, readonly pending?: Pending, readonly status?: number, readonly detail?: string, readonly action?: string) { super(reason); }
  say(who: string): string {
    const p = this.pending, gcSaid = this.detail ? ` Gas City said: ${this.detail}.` : "";
    const text = (() => {
      switch (this.reason) {
        case "waiting_for_answer":
          return p ? `${who} is waiting for your answer first: ${p.prompt || p.kind}. ${howToAnswer(p)} Then send your message again. Your message was not sent.`
            : `${who} is waiting for an answer first, so your message was not sent.${gcSaid}`;
        case "action_not_accepted":
          if (this.action === QUESTION_DISMISS) return `${NO_DISMISS}${p && isQuestion(p) && p.options.length ? ` Options: ${spokenOptions(p.options)}.` : ""} Nothing was sent.${gcSaid}`;
          return isQuestion(p) && p.options.length
            ? `That question only takes one of: ${spokenOptions(p.options)}. Answer with respond_to_session, action select and one of them; a free-text answer only works in the terminal. Nothing was sent.${gcSaid}`
            : `${who} did not accept that answer, so nothing was sent.${gcSaid}${p ? ` ${howToAnswer(p)}` : ""}`;
        case "nothing_pending": return `${who} is not waiting for an answer any more, so nothing was sent.`;
        case "bad_action": return p ? `${who} is asking for approval, not a question: answer allow or deny. Nothing was sent.`
          : "The action must be allow or deny for a permission request, or select with one option as the text for a question. Nothing was sent.";
        case "stop_unsupported": return `${who} cannot be stopped this way, so nothing was stopped.${gcSaid}`;
      }
    })();
    return clip(text, REFUSAL_CHARS);
  }
}

/** Glob with `*` only, anchored, case-insensitive. Patterns are validated, so nothing here can be a regex. */
export function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp("^" + pattern.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\:/-]/g, "\\$&")).join(".*") + "$", "i");
  return re.test(value);
}
export function validatePatterns(list: string[], what: string): string[] {
  for (const p of list) if (!PATTERN.test(p)) throw new Error(`${what}: ${JSON.stringify(p).slice(0, 60)} is not a plain session pattern (letters, digits and ._:/*- only)`);
  return list;
}

/** principal (the OAuth client id) and fam (its token family) are present only when the caller has them. */
/** session: the session written to, or for a spawn the template started. */
export interface ConfirmCtx { client: string; principal?: string; fam?: string; session: string; kind: "submit" | "respond" | "stop" | "spawn" | DomainOp; intent?: string; length: number }
/** say: the exact words to answer a refusal with; code: the audited reason; onSent: called once the write was sent. */
export interface Confirmation { allow: boolean; reason?: string; say?: string; code?: string; onSent?: () => void }
/**
 * THE hook for a second factor. Without one every write that passed the rails is allowed. The spoken-TOTP step-up (stepup.ts,
 * GC_MCP_STEPUP_TOTP=1) is installed as WriteConfig.confirm; anything else would slot in the same way.
 */
export async function confirmWrite(_ctx: ConfirmCtx): Promise<Confirmation> {
  return { allow: true };
}

/** THE provenance format: MCP-originated text (session messages, mail bodies, bead descriptions) starts with it when GC_MCP_PROVENANCE=1. */
export const PROVENANCE_FORMAT = "[via gc-mcp · {client} · {tag}]";
const PROVENANCE_LEAD = /^\s*(?:\[via gc-mcp\b[^\]\n]{0,120}\]\s*)+/i;
/**
 * The prefix for one client. The display name is unverified (a registered app picks its own), so it is reduced to one plain line that cannot close the
 * bracket; the tag (clientTag of the OAuth client id, as in the audit) is what tells two apps with the same name apart.
 */
export function provenancePrefix(client: string, tag: string): string {
  const name = client.replace(/\s+/g, " ").replace(/[^\p{L}\p{N} ._()+:@'-]/gu, "").replace(/ {2,}/g, " ").trim().slice(0, 40).trim() || "unknown client";
  return PROVENANCE_FORMAT.replace("{client}", name).replace("{tag}", /^[0-9a-f]{8}$/.test(tag) ? tag : "unknown");
}
/** Text with exactly one provenance prefix: any leading prefix the caller typed (or spoofed) is replaced by the real one. */
export function withProvenance(text: string, client: string, tag: string): string {
  const rest = text.replace(PROVENANCE_LEAD, "");
  return rest ? `${provenancePrefix(client, tag)} ${rest}` : provenancePrefix(client, tag);
}

/** A domain write's recipient: the name as the supervisor will use it, and the identifiers of each session or agent it resolves to. */
interface Party { label: string; entities: string[][] }
interface Unknown { unknown: string }
class DirectoryIncomplete extends Error {}
interface AgentRow { name?: unknown; pool?: unknown; display_name?: unknown; pool_limits?: { max?: unknown } | null }
/** The name after the last slash: the supervisor resolves a bare name to a rig-scoped named session by it. */
const basename = (n: string) => n.slice(n.lastIndexOf("/") + 1);
/** A pool instance name the supervisor's findAgent accepts: `<pool>-<N>` with N >= 1 (and within the pool's max when it has one). */
function isPoolInstance(a: AgentRow, name: string): boolean {
  const m = /^(.+)-(\d+)$/.exec(name);
  if (!m || typeof a.pool !== "string" || a.pool !== m[1] || Number(m[2]) < 1) return false;
  const max = a.pool_limits?.max;
  return typeof max !== "number" || max < 0 || Number(m[2]) <= max;
}
/** The live session list and the configured agent list, each read at most once per write and only when complete. */
class Directory {
  private sessions?: Promise<SessionRef[]>;
  private agents?: Promise<AgentRow[]>;
  constructor(private gc: GcClient) {}
  private liveSessions(): Promise<SessionRef[]> {
    return (this.sessions ??= listPages<SessionRef>(this.gc, "/sessions").then((r) => { if (r.partial || r.truncated) throw new DirectoryIncomplete("sessions"); return r.items; }));
  }
  private configuredAgents(): Promise<AgentRow[]> {
    return (this.agents ??= this.gc.get<{ items?: AgentRow[]; total?: number; partial?: boolean; next_cursor?: string }>("/agents").then((r) => {
      const items = Array.isArray(r?.items) ? r.items : undefined;
      if (!items || r.partial || r.next_cursor || (typeof r.total === "number" && r.total !== items.length)) throw new DirectoryIncomplete("agents");
      return items;
    }));
  }
  async agentExists(name: string): Promise<boolean> { return (await this.configuredAgents()).some((a) => a.name === name || a.pool === name || isPoolInstance(a, name)); }
  /** A template a session can be created from: a configured agent's own name, or a pool's name. Never a pool instance (`<pool>-<N>`). */
  /**
   * The name and everything it can reach: matched like the session resolver's exact tier (normalize), never by partial match. A slash-less name also
   * reaches sessions and agents whose name has that basename (crm/steve for steve), and a pool instance name reaches its pool. Each widening only adds
   * entities: deny gets no weaker, allow no looser.
   */
  async party(raw: string): Promise<Party | Unknown> {
    const label = raw.trim();
    if (label === "human") return { label, entities: [["human"]] };
    const key = normalize(label);
    if (!key) return { unknown: "That recipient is not a valid name, so nothing was sent." };
    const [sessions, agents] = await Promise.all([this.liveSessions(), this.configuredAgents()]);
    const named = (xs: unknown[]) => xs.filter((x): x is string => typeof x === "string" && !!x);
    const bare = !label.includes("/");
    const hits = (n: string) => normalize(n) === key || (bare && n.includes("/") && normalize(basename(n)) === key);
    const entities: string[][] = sessions.filter((s) => identifiers(s).some(hits)).map((s) => identifiers(s));
    for (const a of agents) {
      const names = named([a.name, a.pool]);
      if (!names.some(hits) && !isPoolInstance(a, label)) continue;
      const own = sessions.filter((s) => named([s.template, s.agent_name]).some((n) => names.includes(n)));
      entities.push([...names, ...named([a.display_name]), ...own.flatMap((s) => identifiers(s))]);
    }
    if (!entities.length) return { unknown: `I could not tell who ${clip(redactText(label), 40)} is, so nothing was sent.` };
    return { label, entities };
  }
}

export const markerOf = (ms: number) => `m${ms}`;
export const parseMarker = (s?: string): number | undefined => (s && /^m\d{10,16}$/.test(s) ? Number(s.slice(1)) : undefined);

export interface WriteConfig {
  enabled: boolean;
  deny?: string[];            // optional operator list; default none
  allow?: string[];           // optional: when set, ONLY these (and never a denied one)
  allowAttached?: boolean;    // default TRUE: every session is treated the same; false refuses a session a person is attached to (optional operator setting)
  perMinute?: number;         // per OAuth client (GC_MCP_WRITE_PER_MINUTE), default 20
  globalPerMinute?: number;   // outer cap across all clients (GC_MCP_WRITE_GLOBAL_PER_MINUTE), default 20 (or perMinute if higher)
  controlDir?: string;        // holds WRITES_DISABLED
  defaultSession?: string;    // what an omitted `session` means
  journalFile?: string;       // private durable submit/respond intent guard; no payloads
  replayWindowMs?: number;    // default 60 s
  provenance?: boolean;       // default FALSE (GC_MCP_PROVENANCE): true prefixes session messages, mail bodies and bead descriptions with PROVENANCE_FORMAT
  domainWrites?: boolean;     // default TRUE (GC_MCP_DOMAIN_WRITES): false hides and refuses mail_send, mail_reply, mail_mark_read, bead_create, bead_sling
  spawnDeny?: string[];       // GC_MCP_SPAWN_DENY: template patterns spawn_session never starts; empty by default (anything gc session new accepts, minus the read and write lists)
  confirm?: (ctx: ConfirmCtx) => Promise<Confirmation>;
}
export interface WriteCtx { client: string; principal?: string; fam?: string; scopes: string[]; grant?: string }   // grant: client id + token family, always set over HTTP (MCP tasks belong to it)
export interface WriteResult { text: string; structured: Record<string, unknown> }
/** spawn_session's read policy (access.ts readVerdict over the session the template would start) and its clock for the bounded outcome read. */
/**
 * resolve: what the person said, to one template `gc session new` accepts (agent_info's matcher and read policy), or the spoken
 * refusal (no match, ambiguous with candidates, unreadable, lookup failed). The gate calls it after the scope checks and audits it.
 */
export type SpawnResolution = { template: string; configured: string[]; complete: boolean } | { refusal: { text: string; structured: Record<string, unknown> } };
/** A supervisor answer to a create POST that proves nothing about whether it started: keep the key and treat the outcome as unknown. */
const spawnInFlight = (e: GcError): boolean => e.status === 408 || e.status === 429 || (e.status === 409 && e.code === "idempotency-in-flight")
  || (e.status === 422 && e.code === "idempotency-mismatch");   // the key exists server-side: whatever it started, forgetting it could start another
export interface SpawnOpts { readable: (ref: SessionRef) => { ok: true } | { ok: false; reason: string }; clock: Clock; resolve: (said: string) => Promise<SpawnResolution> }
type SpawnLog = (result: string, ok: boolean, more?: { session?: string; request_id?: string }) => void;

/** The fields of an accepted domain write's API response that are passed on: ids, and mail's notify and dedup outcome (gcw-5vp0x). */
function domainResponse(raw:Record<string,unknown>):Record<string,unknown>{
  const response:Record<string,unknown>=Object.fromEntries(['id','status','request_id','bead_id','convoy_id','run_id','notify_error'].filter(k=>typeof raw[k]==='string').map(k=>[k,clip(String(raw[k]),128)]));
  for(const k of ['notified','suppressed'])if(typeof raw[k]==='boolean')response[k]=raw[k];
  if(Array.isArray(raw.notify_op_ids))response.notify_op_ids=raw.notify_op_ids.filter((v):v is string=>typeof v==='string').slice(0,4).map(v=>clip(v,128));
  return response;
}

/** What an accepted domain write says. Mail's notify and dedup outcomes are named: the API reports notified, suppressed and notify_error only when they apply, and a failed notify still sent the mail. */
function domainSentText(response:Record<string,unknown>):string{
  if(response.suppressed===true)return `Gas City did not send it: an earlier message with this dedup key (${String(response.id??'')}) is still unarchived in the recipient's mailbox.`;
  if(response.notified===true)return 'Gas City sent the mail and asked the recipient for a turn about it.';
  if(typeof response.notify_error==='string')return `Gas City sent the mail, but could not notify the recipient (${response.notify_error}). They see it when they next start a turn.`;
  return 'Gas City accepted that action.';
}

export class WriteGate {
  private limiter: RateLimiter;          // per OAuth client
  private globalLimiter: RateLimiter;    // all clients together
  private deny: string[];
  private allow?: string[];
  private sessionPending = new Map<string, Promise<WriteResult>>();
  /** Base request (client, session, intent, text) -> when a send of it began; held while in flight or of unknown outcome, so a repeat waits. */
  private unresolvedSends = new Map<string, number>();
  private domainPending = new Map<string, Promise<WriteResult>>();
  private replays = new Map<string, { at: number; res: WriteResult }>();
  readonly markers: SendMarkers;
  private journal?: SendJournal;
  private spawnLog: SendJournal;          // the journal, or a memory-only one when no journal file is set: a spawn's key is always kept
  private spawnDeny: string[];
  constructor(private gc: GcClient, private cfg: WriteConfig, private audit: (e: AuditEvent) => void, private nowMs: () => number = Date.now, markers?: SendMarkers, private sendClock: Clock = { now: nowMs, sleep: (ms) => new Promise<void>((done) => setTimeout(done, ms)) }) {
    this.deny = validatePatterns(cfg.deny ?? DEFAULT_WRITE_DENY, "write deny list");
    this.allow = cfg.allow?.length ? validatePatterns(cfg.allow, "write allow list") : undefined;
    const perClient = cfg.perMinute ?? 20;
    this.limiter = new RateLimiter(perClient, 60_000, nowMs);
    this.globalLimiter = new RateLimiter(cfg.globalPerMinute ?? Math.max(20, perClient), 60_000, nowMs);   // unset: today's 20 in total
    this.markers = markers ?? new SendMarkers();
    this.journal = cfg.journalFile ? new SendJournal(cfg.journalFile, nowMs) : undefined;
    this.spawnLog = this.journal ?? new SendJournal(undefined, nowMs);
    this.spawnDeny = validatePatterns(cfg.spawnDeny ?? [], "spawn deny list");
  }

  /** Writes are on: enabled by config and the WRITES_DISABLED kill switch is absent. Reads are never affected by it. */
  get active(): boolean {
    if (!this.cfg.enabled) return false;
    const f = this.cfg.controlDir ? path.join(this.cfg.controlDir, "WRITES_DISABLED") : null;
    return !(f && fs.existsSync(f));
  }

  /** The write deny list (also the default for reads) and the allow-list test alone, for the read check. */
  get denyList(): string[] { return this.deny; }
  allowListOk(hit: SessionRef): boolean { return !this.allow || identifiers(hit).some((n) => this.allow!.some((p) => globMatch(p, n))); }

  /** The deny and allow lists (deny always wins). Used by writes, and by the voice read tools to decide what a gc:write holder may read. */
  permits(hit: SessionRef): { ok: true } | { ok: false; reason: "denied_session" | "not_in_allow_list" } {
    const names = identifiers(hit);
    if (names.some((n) => this.deny.some((p) => globMatch(p, n)))) return { ok: false, reason: "denied_session" };
    if (this.allow && !names.some((n) => this.allow!.some((p) => globMatch(p, n)))) return { ok: false, reason: "not_in_allow_list" };
    return { ok: true };
  }

  /** Sends text; replyWords, the reply_words the text asks for, is kept with the send's handle (it sizes the handle's voice reply budget). */
  submit(ctx: WriteCtx, session: string | undefined, text: string, intent: Intent = "default", replyWords?: number, opts: SubmitOpts = {}): Promise<WriteResult> {
    return this.run(ctx, "submit", session, text, intent, async (id, key, sendIntent) => {
      const r = (await this.gc.write("submit", id, { message: this.cfg.provenance ? this.label(ctx, text) : text, intent: sendIntent ?? intent }, key)) as Record<string, unknown>;
      return r;
    }, undefined, replyWords, opts);
  }

  /**
   * Records what wait_for_reply learned about a send that was still pending: delivered settles it; not_delivered (a failure that proves nothing landed)
   * drops its journal entry, cached answer and handle together, so the same message may be sent again; unknown (a failure that may have partly landed)
   * keeps the journal at unknown, so it is never resent automatically, and ends the handle.
   */
  settleSend(ctx: WriteCtx, handle: string, outcome: "delivered" | "not_delivered" | "unknown"): void {
    const client = ctx.principal ?? ctx.client;
    const req = this.markers.requestOf(client, handle);
    if (!req) return;
    if (outcome === "delivered") { this.markers.confirmRequest(client, handle); return; }
    const grant = this.grant(ctx);
    this.replays.delete(req.rkey);
    if (outcome === "not_delivered") {
      if (this.journal?.lookup(grant, req.rkey, "")) this.journal.drop(grant, req.rkey);
      this.unresolvedSends.delete(req.baseRkey);
    } else {
      if (this.journal?.lookup(grant, req.rkey, "")) this.journal.finish(grant, req.rkey, "unknown", req.requestId || undefined);
      this.unresolvedSends.set(req.baseRkey, this.nowMs());
    }
    this.markers.remove(client, handle);
  }

  /** follow_up when the session's turn is running and it supports follow-ups (queued for the turn boundary), else undefined. */
  private async followUpFor(id: string): Promise<Intent | undefined> {
    try {
      const d = await this.gc.get<{ turn?: { state?: unknown }; submission_capabilities?: { supports_follow_up?: unknown } }>(`/session/${encodeURIComponent(id)}`, {}, TURN_PROBE_TIMEOUT_MS);
      return d?.turn?.state === "running" && d?.submission_capabilities?.supports_follow_up === true ? "follow_up" : undefined;
    } catch { return undefined; }   // informational: an unreadable detail only means a plain send
  }

  respond(ctx: WriteCtx, session: string | undefined, action: string, text?: string, requestId?: string): Promise<WriteResult> {
    // An option said as the action ("Waive code review", "2") answers a question: select, with that option as the text.
    const optionAsAction = text === undefined && !ACTION.test(action) && action.trim().length > 0 && action.length <= MAX_OPTION_CHARS && !CONTROL.test(action);
    const [act, said] = optionAsAction ? [QUESTION_SELECT, action.trim()] : [action, text];
    return this.run(ctx, "respond", session, said ?? act, undefined, async (id, key) =>
      (await this.gc.write("respond", id, await this.answerBody(id, act, said, requestId, optionAsAction), key)) as Record<string, unknown>,
    { action: act, text: said, requestId });
  }

  /** Stops the session's current turn (Escape for Claude); the session keeps running with its conversation. No message is sent. */
  stop(ctx: WriteCtx, session: string | undefined): Promise<WriteResult> {
    return this.run(ctx, "stop", session, "", undefined, async (id, key) => (await this.gc.write("stop", id, {}, key)) as Record<string, unknown>, { action: "stop" });
  }

  /**
   * The respond body for what is pending now. A question takes only select and one of its options, so an option named by label, number, or
   * in the text is sent as select with that option's label and the question's request id; anything else is refused here, before sending.
   * An approval keeps allow/deny as given. When the pending read fails the request goes as given and the supervisor's answer is reported,
   * except an option said as the action: that is only a valid answer to a question seen open, so without one it is refused as a bad action.
   */
  private async answerBody(id: string, action: string, text: string | undefined, requestId: string | undefined, optionAsAction: boolean): Promise<Record<string, unknown>> {
    const pending = await readPending(this.gc, id).catch(() => undefined);
    // dismiss goes to core unchanged: a supervisor without it refuses, and that refusal is reported with the fallback.
    if (action === QUESTION_DISMISS) return { action, ...(requestId ?? pending?.request_id ? { request_id: requestId ?? pending?.request_id } : {}) };
    if (isQuestion(pending)) {
      const choice = action === QUESTION_SELECT
        ? optionNamed(pending.options, text) ?? (pending.options.length ? undefined : text)
        : optionNamed(pending.options, action) ?? optionNamed(pending.options, text);
      if (!choice) throw new NotSent("action_not_accepted", pending);
      return { action: QUESTION_SELECT, text: choice, request_id: requestId ?? pending.request_id };
    }
    if (optionAsAction || (pending && action === QUESTION_SELECT)) throw new NotSent("bad_action", pending);
    return { action, ...(text ? { text } : {}), ...(requestId ? { request_id: requestId } : {}) };
  }

  /** A supervisor refusal that proves nothing was delivered (409 pending_interaction, invalid_interaction, no_pending; 501 for stop). */
  private async refusalOf(e: unknown, kind: string, id: string, action?: string): Promise<NotSent | undefined> {
    if (e instanceof NotSent) return e;
    if (!(e instanceof GcError)) return undefined;
    const code = /^([a-z_]+):/.exec(e.message)?.[1];
    const reason = e.status === 409 ? (code && Object.hasOwn(REFUSAL_REASONS, code) ? REFUSAL_REASONS[code] : undefined) : e.status === 501 && kind === "stop" ? "stop_unsupported" : undefined;
    if (!reason) return undefined;
    const pending = reason === "waiting_for_answer" || reason === "action_not_accepted" ? await readPending(this.gc, id).catch(() => undefined) : undefined;
    return new NotSent(reason, pending, e.status, redactText(e.message), action);
  }

  /** What the confirmation hook sees: metadata only, never the text. principal and fam are added only when known. */
  private confirmCtx(ctx: WriteCtx, session: string, kind: ConfirmCtx["kind"], length: number, intent?: string): ConfirmCtx {
    return { client: ctx.client, ...(ctx.principal ? { principal: ctx.principal } : {}), ...(ctx.fam ? { fam: ctx.fam } : {}), session, kind, ...(kind === "submit" || kind === "respond" ? { intent } : {}), length };
  }

  /** Text as sent with provenance on: the client's display name and its OAuth client tag. */
  private label(ctx: WriteCtx, text: string): string { return withProvenance(text, ctx.client, clientTag(ctx.principal ?? ctx.client)); }

  /**
   * Whose replay cache, pending send and journal entry this is: the OAuth client id, plus the token family when the caller has one (step-up on),
   * so a locked grant never receives another grant's cached result. Without a family it is the client id, as before.
   */
  private grant(ctx: WriteCtx): string { const id = ctx.principal ?? ctx.client; return ctx.fam ? `${id}\u0000${ctx.fam}` : id; }

  /** Spend one write from the caller's own bucket AND the global one, or neither. Returns the bucket that is full, if any. */
  private spend(ctx: WriteCtx): "client" | "global" | undefined {
    const full = this.full(ctx);
    if (!full) this.hit(ctx);
    return full;
  }
  /** The bucket that is full for this caller, if any; spends nothing. */
  private full(ctx: WriteCtx): "client" | "global" | undefined {
    if (this.limiter.blocked(`client:${ctx.principal ?? ctx.client}`)) return "client";
    return this.globalLimiter.blocked("all") ? "global" : undefined;
  }
  /** Spends one write from both buckets. Called only after the last step that can refuse before the POST, so a refusal never costs a token. */
  private hit(ctx: WriteCtx): void {
    this.limiter.hit(`client:${ctx.principal ?? ctx.client}`);
    this.globalLimiter.hit("all");
  }

  /** Mail and bead tools are on: writes are active and GC_MCP_DOMAIN_WRITES is not 0. */
  get domainActive(): boolean { return this.active && this.cfg.domainWrites !== false; }
  private get listsConfigured(): boolean { return this.deny.length > 0 || !!this.allow; }

  /**
   * Who a domain write reaches, for the session lists, resolved the way the supervisor resolves it (undefined = no recipient: bead_create, mail_mark_read).
   * mail_send `to` and the mail_reply sender: rig only selects the mail store, so the name is taken as given. bead_sling `target`: `rig/target` only when
   * that rig agent exists (handler_sling.go qualifySlingTarget), else the bare target. The name then stands for every live session that has it as an id,
   * alias, session_name, template or agent name, and every configured agent or pool of that name; all of their identifiers are tested.
   * Unresolvable, or an incomplete session or agent list, is "unknown" (the caller fails closed).
   */
  private async recipientOf(kind: DomainOp, id: string, body: Record<string, unknown>): Promise<Party | Unknown | undefined> {
    if (kind !== "mail_send" && kind !== "mail_reply" && kind !== "bead_sling") return undefined;
    if (!this.listsConfigured) return undefined;   // no lists: no lookup, nothing changes
    const dir = new Directory(this.gc);
    try {
      if (kind === "mail_send") return await dir.party(String(body.to));
      if (kind === "mail_reply") {
        let from: unknown;
        try { from = ((await this.gc.get(`/mail/${encodeURIComponent(id)}`)) as { from?: unknown })?.from; }
        catch { return { unknown: "I could not look up who that mail came from, so nothing was sent." }; }
        return typeof from === "string" && from ? await dir.party(from) : { unknown: "I could not look up who that mail came from, so nothing was sent." };
      }
      const target = String(body.target), rig = typeof body.rig === "string" ? body.rig : "";
      const qualified = rig && !target.includes("/") ? `${rig}/${target}` : "";
      return await dir.party(qualified && (await dir.agentExists(qualified)) ? qualified : target);
    } catch (e) {
      if (e instanceof DirectoryIncomplete) return { unknown: "The session or agent list is incomplete, so I cannot check who that reaches. Nothing was sent." };
      return { unknown: "Gas City could not be reached to check who that reaches, so nothing was sent." };
    }
  }

  /** Deny if ANY name (the one given, or any identifier of anything it resolves to) is denied; allow only if EVERY resolved session or agent has an allowed name of its own. */
  private permitsParty(p: Party): { ok: true } | { ok: false; reason: "denied_session" | "not_in_allow_list" } {
    const all = [p.label, ...p.entities.flat()];
    if (all.some((n) => this.deny.some((g) => globMatch(g, n)))) return { ok: false, reason: "denied_session" };
    if (this.allow && !p.entities.every((names) => names.some((n) => this.allow!.some((g) => globMatch(g, n))))) return { ok: false, reason: "not_in_allow_list" };
    return { ok: true };
  }

  /** Domain writes enter the same run boundary and share its limiter, replay cache, switches and audit. */
  operation(ctx:WriteCtx,kind:DomainOp,id:string,body:Record<string,unknown>):Promise<WriteResult>{
    return this.run(ctx,kind,id,JSON.stringify(body),undefined,async(target,key)=>
      await this.gc.write(kind,target,this.outgoing(ctx,kind,body),key) as Record<string,unknown>);
  }

  /** Exactly what is POSTed: mail is sent from human; provenance is stamped when on. */
  private outgoing(ctx:WriteCtx,kind:DomainOp,body:Record<string,unknown>):Record<string,unknown>{
    const b=this.stamped(ctx,kind,body);
    return kind==='mail_send'||kind==='mail_reply'?{...b,from:'human'}:b;
  }

  /** The body as sent: with provenance on, the mail body or bead description carries the prefix (added even when it was left out). */
  private stamped(ctx:WriteCtx,kind:DomainOp,body:Record<string,unknown>):Record<string,unknown>{
    if(!this.cfg.provenance)return body;
    const field=kind==='mail_send'||kind==='mail_reply'?'body':kind==='bead_create'?'description':undefined;
    return field?{...body,[field]:this.label(ctx,typeof body[field]==='string'?String(body[field]):'')}:body;
  }

  private async runDomain(ctx:WriteCtx,kind:DomainOp,id:string,preview:string,send:(id:string,key:string)=>Promise<Record<string,unknown>>):Promise<WriteResult>{
    // Audit: the client tag, whom the write reaches and an (AuditLog-clipped, redacted) preview of mail or bead text. Raw fields are only described, never trusted.
    let raw:Record<string,unknown>={};try{const v=JSON.parse(preview);if(v&&typeof v==='object'&&!Array.isArray(v))raw=v;}catch{/* refused below as bad_input */}
    const str=(v:unknown)=>typeof v==='string'&&v?clip(redactText(v),64):undefined;
    // The mail id is logged only once it passed validation, and redacted like any other field. Rig never qualifies a name here: the resolved recipient replaces the target.
    let idOk=false,resolved:string|undefined;
    const rig=str(raw.rig),safeId=()=>idOk&&id!=='city'?clip(redactText(id),64):undefined;
    const ref=()=>kind==='bead_sling'?str(raw.bead):kind==='mail_reply'||kind==='mail_mark_read'?safeId():undefined;
    const target=()=>resolved??(kind==='mail_send'?str(raw.to):kind==='bead_sling'?str(raw.target):kind==='bead_create'?rig:safeId()?(kind==='mail_reply'?`sender of mail:${safeId()}`:`mail:${safeId()}`):undefined);
    const joined=(a:unknown,b:unknown)=>[a,b].filter((x)=>typeof x==='string'&&x).join(': ');
    const text=kind==='mail_send'?joined(raw.subject,raw.body):kind==='mail_reply'?joined(raw.body,undefined):kind==='bead_create'?joined(raw.title,raw.description):'';
    const log=(result:string,ok:boolean)=>this.audit({kind:'write',app:ctx.client,client:clientTag(ctx.principal??ctx.client),session:safeId()??(id==='city'?'city':undefined),target:target()??'unknown',rig,ref:ref(),intent:kind,length:preview.length,preview:text||undefined,result,ok});
    const refuse=(reason:string,text:string,more:Record<string,unknown>={}):WriteResult=>{log(reason,false);return{text,structured:{sent:false,reason,...more}};};
    if(!ctx.scopes.includes(WRITE_SCOPE))return refuse('no_write_scope','This connection only has read access.');
    if(!this.active)return refuse('writes_disabled','Writes are switched off by the owner.');
    if(this.cfg.domainWrites===false)return refuse('domain_writes_disabled','Mail and bead actions are switched off by the owner. Messages to sessions still work.');
    if(!Object.hasOwn(DOMAIN_SCHEMAS,kind)||!SESSION_ID.test(id)||Buffer.byteLength(preview,'utf8')>8000)return refuse('bad_input','That action has invalid or oversized input.');
    idOk=true;
    let body:unknown;try{body=JSON.parse(preview);}catch{return refuse('bad_input','That action has invalid input.');}
    const parsed=DOMAIN_SCHEMAS[kind].safeParse(body);
    if(!parsed.success)return refuse('bad_input','That action has invalid or unapproved fields.');
    // The supervisor request cap applies to the body as sent (with from and any provenance label): refuse here rather than fail after the attempt.
    if(Buffer.byteLength(JSON.stringify(this.outgoing(ctx,kind,parsed.data as Record<string,unknown>)),'utf8')>MAX_WRITE_BYTES)return refuse('bad_input','That action is too large to send.');
    // The session deny/allow lists (deny wins) also guard who mail and routed work reach.
    const to=await this.recipientOf(kind,id,parsed.data as Record<string,unknown>);
    if(to&&'unknown'in to)return refuse('recipient_unknown',to.unknown);
    if(to)resolved=clip(redactText(to.label),64);
    if(to){const perm=this.permitsParty(to);const label=clip(redactText(to.label),60);
      if(!perm.ok)return refuse(perm.reason,perm.reason==='denied_session'?`${label} is on the do-not-write list, so nothing was sent.`:`${label} is not on the write allow list, so nothing was sent.`);}
    const digest=crypto.createHash('sha256').update([this.grant(ctx),kind,id,JSON.stringify(parsed.data)].join('\0')).digest('hex');
    const now=this.nowMs(),windowMs=this.cfg.replayWindowMs??REPLAY_WINDOW_MS;
    for(const[k,v]of this.replays)if(now-v.at>windowMs)this.replays.delete(k);
    const seen=this.replays.get(digest);if(seen){log('replayed',seen.res.structured.sent===true);return{...seen.res,structured:{...seen.res.structured,replayed:true}};}
    const pending=this.domainPending.get(digest);if(pending){const r=await pending;log('replayed',r.structured.sent===true);return{...r,structured:{...r.structured,replayed:true}};}
    // Without a confirm hook the buckets are spent here, as they always were; with one (the step-up) only after it allowed the write.
    const rate=()=>{const full=this.spend(ctx);return full?refuse('rate_limited','Too many actions in the last minute. Try again shortly.',{limit:full}):undefined;};
    if(!this.cfg.confirm){const limited=rate();if(limited)return limited;}
    const attempt=(async():Promise<WriteResult>=>{
      let confirmation:Confirmation;
      try{confirmation=await(this.cfg.confirm??confirmWrite)(this.confirmCtx(ctx,id,kind,preview.length));}
      catch{return refuse('confirmation_failed','Owner confirmation could not be checked, so nothing was sent.');}
      if(!confirmation.allow)return refuse(confirmation.code??'confirmation_refused',confirmation.say??'The owner confirmation was not given, so nothing was sent.');
      // A confirmation hook is passed first, so writes it refuses cannot use up the owner's writes.
      if(this.cfg.confirm){const limited=rate();if(limited)return limited;}
      if(!this.active)return refuse('writes_disabled','Writes are switched off by the owner.');
      // A failure may have happened after acceptance. Cache that uncertain outcome too: never blindly resend.
      const key=crypto.randomUUID();let result:WriteResult;
      try{
        const raw=redactDeep(await send(id,key));
        const response=domainResponse(raw);log('sent',true);confirmation.onSent?.();
        result={text:domainSentText(response),structured:{sent:true,operation:kind,response,untrusted:true}};
      }catch(e){
        // Only mail_send: Gas City answers its 4xx before anything is stored or sent (bead_sling can fail with a 400 after it changed state).
        // Not cached, so the same mail again, with a full name, is a new send.
        // spawnInFlight excludes 408, 429, the in-flight 409 (idempotency-in-flight) and the 422 idempotency-mismatch: those prove nothing, so they stay outcome_unknown below.
        if(kind==='mail_send'&&e instanceof GcError&&e.status>=400&&e.status<500&&!spawnInFlight(e)){
          const detail=clip(redactText(e.message),160);log('refused',false);
          return{text:clip(`Gas City refused that, so nothing was sent: ${detail}`,400),structured:{sent:false,reason:'refused',status:e.status,...(e.code?{code:e.code}:{}),detail}};
        }
        log('outcome_unknown',false);
        result={text:'The action could not be confirmed. Check its result before trying again.',structured:{sent:false,reason:'outcome_unknown',status:e instanceof GcError?e.status:0,...(e instanceof GcError&&e.code?{code:e.code}:{}),...(e instanceof GcError&&e.status>0?{detail:clip(redactText(e.message),160)}:{})}};
      }
      this.replays.set(digest,{at:this.nowMs(),res:result});if(this.replays.size>200)this.replays.delete(this.replays.keys().next().value!);
      return result;
    })();
    this.domainPending.set(digest,attempt);
    try{return await attempt;}finally{this.domainPending.delete(digest);}
  }


  /**
   * spawn_session: starts what gc session new <template> accepts (create-session, kind agent), then reads the request's outcome for at most
   * SPAWN_WAIT_MS. With request_id alone it only re-checks a spawn this caller started: nothing is POSTed.
   */
  spawn(ctx: WriteCtx, a: SpawnArgs, o: SpawnOpts): Promise<WriteResult> {
    return a.request_id === undefined ? this.startSpawn(ctx, a, o) : this.recheckSpawn(ctx, a, o);
  }

  /** One audit line per spawn call, with its final outcome: who, template, alias, request, resulting session. */
  private spawnLogger(ctx: WriteCtx, template: string | undefined, alias: string | undefined, message: string): SpawnLog {
    return (result, ok, more = {}) => this.audit({ kind: "write", app: ctx.client, client: clientTag(ctx.principal ?? ctx.client), intent: "spawn_session", target: template ?? "unknown",
      ...(template ? { template } : {}), ...(alias ? { alias } : {}), length: message.length, preview: message || undefined, result, ok, ...more });
  }

  private async startSpawn(ctx: WriteCtx, a: SpawnArgs, o: SpawnOpts): Promise<WriteResult> {
    const said = (v: unknown) => (typeof v === "string" ? clip(redactText(v), 64) : undefined);
    const asked = validQuery(a.template) ? a.template.trim() : undefined, alias = validAlias(a.alias) ? a.alias : undefined;
    const message = typeof a.message === "string" ? a.message : "", title = typeof a.title === "string" ? a.title : undefined;
    let log = this.spawnLogger(ctx, asked ?? said(a.template), alias ?? said(a.alias), message);
    const refuse = (reason: string, text: string, more: Record<string, unknown> = {}): WriteResult => { log(reason, false); return { text: clip(text, 280), structured: { sent: false, reason, ...more } }; };
    // 1. input shape (the tool schema already limits these; this is the second wall)
    if (!asked) return refuse("bad_input", "Say which agent template to start. Nothing was started.");
    if (a.alias !== undefined && !alias) return refuse("bad_alias", "Gas City would refuse that alias: letters, digits, dot, dash and underscore, at most 64 characters. Nothing was started.");
    if (a.title !== undefined && (title === undefined || !title.trim() || title.length > MAX_TITLE || CONTROL.test(title) || TITLE_BREAK.test(title))) return refuse("bad_input", `The title must be 1 to ${MAX_TITLE} characters of plain text. Nothing was started.`);
    if (a.message !== undefined && (typeof a.message !== "string" || !message.trim() || message.length > MAX_WRITE_TEXT || CONTROL.test(message))) return refuse("bad_input", `The message must be 1 to ${MAX_WRITE_TEXT} characters of plain text. Nothing was started.`);
    // 2. scope, enable flag and kill switch
    if (!ctx.scopes.includes(WRITE_SCOPE)) return refuse("no_write_scope", "This connection only has read access. Reconnect and grant the gc:write scope to start sessions.");
    if (!this.active) return refuse("writes_disabled", "Writes are switched off by the owner.");
    // 3. what the person said -> one template gc session new accepts (agent_info's matcher and read policy), the owner's optional
    //    do-not-start list, then the read and write lists over the session it would start: never start what may not be read or written
    const found = await o.resolve(asked);
    if ("refusal" in found) {
      const st = found.refusal.structured;
      return refuse(typeof st.reason === "string" ? st.reason : st.ambiguous === true ? "ambiguous_template" : "unknown_template", found.refusal.text,
        Array.isArray(st.candidates) ? { candidates: st.candidates, hidden_candidates: st.hidden_candidates } : {});
    }
    const template = found.template;
    if (!validTemplate(template)) return refuse("unknown_template", "Gas City would not accept that template name, so nothing was started.");
    log = this.spawnLogger(ctx, template, alias, message);
    const body = { kind: "agent", name: template, ...(alias ? { alias } : {}), ...(title !== undefined ? { title } : {}), ...(a.message !== undefined ? { message: this.cfg.provenance ? this.label(ctx, message) : message } : {}) };
    if (Buffer.byteLength(JSON.stringify(body), "utf8") > MAX_WRITE_BYTES) return refuse("bad_input", "That request is too large to send; make the message shorter. Nothing was started.");
    const ref: SessionRef = { id: "", template, agent_name: template, ...(alias ? { alias } : {}) };
    const name = spokenName(ref);
    if (this.spawnDeny.some((p) => globMatch(p, template))) return refuse("spawn_denied", `${name} is on the do-not-start list, so nothing was started.`);
    const readable = o.readable(ref);
    if (!readable.ok) return refuse(readable.reason, readable.reason === "denied_session" ? `${name} is on the protected list, so I will not start it.` : `${name} is not on the list of agents I may read, so I will not start it.`);
    const perm = this.permits(ref);
    if (!perm.ok) return refuse(perm.reason, perm.reason === "denied_session" ? `${name} is on the do-not-write list, so nothing was started.` : `${name} is not on the write allow list, so nothing was started.`);
    // 4. a configured agent template or pool name, checked again on the same complete GET /agents read the name was resolved on
    if (!found.complete) return refuse("agents_incomplete", "The agent list is incomplete, so I cannot check that template. Nothing was started.");
    if (!found.configured.includes(template)) return refuse("unknown_template", `${name} is not a configured agent or pool in this city, so nothing was started.`);
    // A suspended city is not a security reason, so it never refuses: the session is started and the answer says why it will not work yet.
    // Security conditions refuse; everything else succeeds with an FYI (William, 2026-12-20). A failed read only marks the state unknown.
    const suspended = await this.citySuspended();
    const withCityState = (r: WriteResult): WriteResult => this.spawnAnswer(r, { template, ...(alias ? { alias } : {}), ...(title !== undefined ? { title } : {}) }, suspended);
    // 5. the same request again within the replay window (clients retry): re-check it, or re-send it under its journaled key if its response was lost
    const grant = this.grant(ctx);
    const rkey = crypto.createHash("sha256").update([grant, "spawn", template, alias ?? "", title ?? "", a.message === undefined ? "" : message].join("\u0000")).digest("hex");
    const inflight = this.sessionPending.get(rkey);
    if (inflight) { const r = await inflight; return withCityState({ text: r.text, structured: { ...r.structured, replayed: true } }); }
    const attempt = (async (): Promise<WriteResult> => {
      const earlier = this.spawnLog.spawnRetry(grant, rkey, this.nowMs() - (this.cfg.replayWindowMs ?? REPLAY_WINDOW_MS));
      if (earlier?.outcome === "accepted") return this.followSpawn(ctx, earlier, o, log, true);   // a read only: no POST
      if (earlier && earlier.since < this.nowMs() - SPAWN_KEY_TTL_MS) {   // unconfirmed, and the supervisor may have forgotten its key
        this.dropSpawn(earlier);
        return refuse("outcome_unknown_stale", `I never learned whether the earlier request to start ${name} landed, and it is too old to re-send safely. Check list_sessions; ask again only if it is not there.`);
      }
      // Every POST below, a re-send under the journaled key included, passes the same rails as a first send.
      // 6. the second-factor hook, in send_to_session's order. The write buckets, the same ones send_to_session spends (no stricter spawn bucket),
      // are checked after the hook and spent only once nothing can refuse before the POST (see the end of this block).
      let c: Confirmation;
      try { c = await (this.cfg.confirm ?? confirmWrite)(this.confirmCtx(ctx, template, "spawn", message.length)); }
      catch { return refuse("confirmation_failed", "Owner confirmation could not be checked, so nothing was started."); }
      if (!c.allow) return refuse(c.code ?? "confirmation_refused", c.say ?? `The owner confirmation was not given${c.reason ? ` (${clip(redactText(c.reason), 60)})` : ""}, so nothing was started.`);
      if (!this.active) return refuse("writes_disabled", "Writes are switched off by the owner.");
      const full = this.full(ctx);
      if (full) return refuse("rate_limited", "Too many actions in the last minute. Try again shortly.", { limit: full });
      if (earlier) {
        // The unconfirmed request again, under its own key. Its pending intent was loaded from disk, so it is saved again strictly and durably first: no POST rests on an unsynced intent.
        try { this.spawnLog.reassert(); }
        catch (e) {
          if (e instanceof ReplyStateError && e.unsaved) return refuse("state_unsaved", `I did not re-send the start request because ${e.reason ?? "the file could not be written"}. Whether the earlier one started is still unknown. Check list_sessions.`, { state_error: { code: e.code, reason: e.reason } });
          throw e;
        }
        this.hit(ctx);
        return this.postSpawn(ctx, earlier, body, o, log, true, c.onSent);
      }
      // 8. a fresh Idempotency-Key, journaled before the POST
      const key = crypto.randomUUID(), since = this.nowMs(), digest = crypto.createHash("sha256").update(`${rkey}\u0000${key}`).digest("hex");
      try { this.spawnLog.beginSpawn({ digest, requestDigest: rkey, client: grant, operation: "spawn", template, ...(alias ? { alias } : {}), ...(title !== undefined ? { title } : {}), withMessage: a.message !== undefined, key, since, expiresAt: since + SPAWN_TRACK_MS }); }
      catch (e) {
        if (e instanceof ReplyStateError && e.unsaved) return refuse("state_unsaved", `Nothing was started: I couldn't save the start record because ${e.reason ?? "the file could not be written"}. Ask again once that's fixed.`, { state_error: { code: e.code, reason: e.reason } });
        throw e;
      }
      this.hit(ctx);
      return this.postSpawn(ctx, this.spawnLog.spawnByDigest(grant, digest)!, body, o, log, false, c.onSent);
    })();
    this.sessionPending.set(rkey, attempt);
    try { return withCityState(await attempt); } finally { this.sessionPending.delete(rkey); }
  }

  /** Forgets a spawn entry if it is still journaled (a concurrent re-check may already have dropped it). */
  private dropSpawn(e: SpawnAttempt): void {
    if (this.spawnLog.spawnByDigest(e.client, e.digest)) this.spawnLog.drop(e.client, e.digest);
  }

  /** GET /status, informational only: true or false, or undefined when it could not be read in SPAWN_STATUS_TIMEOUT_MS. */
  private async citySuspended(): Promise<boolean | undefined> {
    try { return (await this.gc.get<{ suspended?: unknown }>("/status", {}, SPAWN_STATUS_TIMEOUT_MS))?.suspended === true; } catch { return undefined; }
  }

  /**
   * A started (or still starting) answer, from the first call or a request_id continuation: the suspended FYI when it applies, then the
   * gc command that does the same LAST, so it copies cleanly. Refusals and failures are returned unchanged.
   */
  private spawnAnswer(r: WriteResult, s: { template: string; alias?: string; title?: string }, suspended: boolean | undefined): WriteResult {
    if (r.structured.sent !== true) return r;
    const cli = sessionNewCommand(s.template, s.alias, s.title);
    const name = spokenName({ id: "", template: s.template, ...(s.alias ? { alias: s.alias } : {}) });
    const fyi = suspended === true ? ` FYI the city is suspended, so ${name} will not start working until you resume it.` : "";
    const state = suspended === true ? { city_suspended: true } : suspended === undefined ? { city_suspended_unknown: true } : {};
    return { text: `${r.text}${fyi} Same as: ${cli}`, structured: { ...r.structured, cli_equivalent: cli, ...state, ...(this.spawnLog.unsaved ? { journal_unsaved: true } : {}) } };
  }

  /**
   * POSTs the create under the spawn's own key. A 4xx proves nothing was started (the intent is dropped), except a 409 in-flight, 408 or
   * 429, which prove nothing either way; those and anything else may have been accepted, so the key is kept for a retry.
   */
  private async postSpawn(ctx: WriteCtx, e: SpawnAttempt, body: Record<string, unknown>, o: SpawnOpts, log: SpawnLog, replayed: boolean, onSent?: () => void): Promise<WriteResult> {
    const name = spokenName({ id: "", template: e.template, ...(e.alias ? { alias: e.alias } : {}) });
    let r: Record<string, unknown>;
    try { r = (await this.gc.write("spawn", "city", body, e.key)) as Record<string, unknown>; }
    catch (err) {
      if (err instanceof ReplyStateError) throw err;
      if (err instanceof GcError && err.status >= 400 && err.status < 500 && !spawnInFlight(err)) {
        this.dropSpawn(e);
        log("spawn_refused", false);
        const detail = clip(redactText(err.message), 120);
        return { text: clip(`Gas City refused to start ${name}: ${detail}.`, 280), structured: { sent: false, reason: "spawn_refused", status: err.status, ...(err.code ? { code: err.code } : {}), detail, ...(this.spawnLog.unsaved ? { journal_unsaved: true } : {}) } };
      }
      this.spawnLog.updateSpawn(e.client, e.digest, { outcome: "unknown" });
      log("outcome_unknown", false);
      return { text: clip(`I could not confirm that Gas City got the request to start ${name}. Ask again the same way within 25 minutes: it re-sends the same request, so it will not start twice unless Gas City restarted in between. If unsure, check list_sessions first.`, 280),
        structured: { sent: false, reason: "outcome_unknown", status: err instanceof GcError ? err.status : 0, template: e.template, idempotency_key: e.key, completion: "not_proven", ...(this.spawnLog.unsaved ? { journal_unsaved: true } : {}) } };
    }
    const requestId = typeof r.request_id === "string" && REQUEST_ID.test(r.request_id) ? r.request_id : undefined;
    const cursor = typeof r.event_cursor === "string" && REQUEST_ID.test(r.event_cursor) ? r.event_cursor : undefined;
    const accepted = this.spawnLog.updateSpawn(e.client, e.digest, { outcome: "accepted", ...(requestId ? { requestId } : {}), ...(cursor ? { cursor } : {}) });
    onSent?.();
    return this.followSpawn(ctx, accepted, o, log, replayed || r.replayed === true);
  }

  /** spawn_session{request_id}: re-checks a spawn this caller (client and token family) started. Read-only: never POSTs. */
  private async recheckSpawn(ctx: WriteCtx, a: SpawnArgs, o: SpawnOpts): Promise<WriteResult> {
    const id = typeof a.request_id === "string" && REQUEST_ID.test(a.request_id) ? a.request_id : undefined;
    const e = id ? this.spawnLog.spawnByRequest(this.grant(ctx), id) : undefined;
    const log = this.spawnLogger(ctx, e?.template, e?.alias, "");
    const refuse = (reason: string, text: string): WriteResult => { log(reason, false, id ? { request_id: id } : {}); return { text, structured: { sent: false, reason } }; };
    if (!id || a.template !== undefined || a.alias !== undefined || a.title !== undefined || a.message !== undefined) return refuse("bad_input", "To re-check a start, pass its request_id alone. Nothing was started.");
    if (!ctx.scopes.includes(WRITE_SCOPE)) return refuse("no_write_scope", "This connection only has read access. Reconnect and grant the gc:write scope to start sessions.");
    if (!e) return refuse("unknown_request", "I have no record of that start request for this connection, so there is nothing to re-check. Check list_sessions.");
    const r = await this.followSpawn(ctx, e, o, log, false);
    return this.spawnAnswer(r, { template: e.template, ...(e.alias ? { alias: e.alias } : {}), ...(e.title !== undefined ? { title: e.title } : {}) }, await this.citySuspended());
  }

  /** Reads the request outcome until it is terminal or SPAWN_WAIT_MS has passed. A created session with a message gets one send handle, from before the POST. */
  private async followSpawn(ctx: WriteCtx, e: SpawnAttempt, o: SpawnOpts, log: SpawnLog, replayed: boolean): Promise<WriteResult> {
    const name = spokenName({ id: "", template: e.template, ...(e.alias ? { alias: e.alias } : {}) });
    const base = { template: e.template, ...(e.alias ? { alias: e.alias } : {}), request_id: e.requestId, idempotency_key: e.key, ...(replayed ? { replayed: true } : {}) };
    if (!e.requestId || !e.cursor) {
      log("accepted_untracked", true);
      return { text: clip(`Gas City accepted the request to start ${name} but gave nothing to follow it by. Check list_sessions before asking again.`, 280), structured: { sent: true, state: "untracked", ...base } };
    }
    const more = { request_id: e.requestId };
    let out: SpawnOutcome | { state: "gone" } = { state: "pending" }, lastError: string | undefined;
    const f = await followRequest(this.gc, e.requestId, e.cursor, { waitMs: SPAWN_WAIT_MS, pollMs: SPAWN_POLL_MS, clock: o.clock });
    if (f.state === "gone") out = { state: "gone" };
    else if (f.state === "error") lastError = f.message;   // reported with the pending answer if it lasts
    else if (f.state !== "pending") out = readOutcome(f.state === "outcome_unknown" ? { state: "outcome_unknown" } : f.raw, e.requestId);
    switch (out.state) {
      case "created": {
        const id = out.session.id, client = ctx.principal ?? ctx.client;
        // Read fresh with no await before the write, so two concurrent re-checks never mint two handles.
        const cur = this.spawnLog.spawnByDigest(e.client, e.digest);
        let handle = cur?.handle;
        if (handle) { if (this.markers.resolve(client, handle) === undefined) this.markers.restore(client, id, e.since, handle); }   // the journal remembers it but reply state lost it (a restart): registered again under the same id
        else if ((cur ?? e).withMessage) handle = this.markers.restore(client, id, e.since);
        if (cur && (cur.session !== id || cur.handle !== handle)) this.spawnLog.updateSpawn(e.client, e.digest, { session: id, ...(handle ? { handle } : {}) });
        log("created", true, { ...more, session: id });
        const alias = out.session.alias || e.alias;
        const tracking = this.markers.tracking;
        const memoryOnly = handle && !tracking.saved ? ` Replies are being tracked in memory only because ${tracking.reason}, so a server restart would lose track of this send.` : "";
        return { text: clip(`Started ${spokenName({ id, alias, template: out.session.template || e.template })}.${handle ? " Your message is its first turn: use wait_for_reply with the handle for the answer." : ""}`, 280) + memoryOnly,
          structured: { sent: true, state: "created", session: id, name: alias || out.session.template || e.template, ...base, ...(alias ? { alias } : {}),
            ...(handle ? { handle, marker: markerOf(e.since), handle_persistence: this.markers.persistent ? "private_file" : "process_memory", completion: "not_proven", ...(tracking.saved ? {} : { reply_tracking: { saved: false, reason: tracking.reason } }) } : {}) } };
      }
      case "failed": {
        // Terminal: forget it, so the same request again starts fresh instead of replaying this failure.
        this.dropSpawn(e);
        log("spawn_failed", false, more);
        const why = clip(redactText(out.message || out.code), 160).replace(/[.\s]+$/, "");
        return { text: clip(`Gas City could not start ${name}: ${why}.`, 280),
          structured: { sent: false, reason: "spawn_failed", error_code: clip(redactText(out.code), 64), error_message: clip(redactText(out.message), 300), ...(out.session ? { session_id: out.session } : {}), ...base } };
      }
      case "unknown":
        log("outcome_unknown", false, more);
        return { text: out.why === "unreadable" ? `Gas City answered about starting ${name} in a way I cannot read. Check list_sessions before asking again.` : `Gas City lost track of whether ${name} started. Check list_sessions before asking again.`,
          structured: { sent: false, reason: "outcome_unknown", detail: out.why, ...base } };
      case "gone":
        log("request_unknown", false, more);
        return { text: `Gas City no longer knows the request to start ${name}. Check list_sessions before asking again.`, structured: { sent: false, reason: "request_unknown", ...base } };
      default:
        log("pending", true, more);
        return { text: clip(`Gas City is still starting ${name}. Check again with spawn_session and its request_id; that only re-checks and never starts another.`, 280),
          structured: { sent: true, state: "pending", ...base, continue: { tool: "spawn_session", arguments: { request_id: e.requestId } }, ...(lastError ? { last_error: lastError } : {}) } };
    }
  }

  /**
   * What a result after a POST adds when state could not be saved: journal_unsaved (the true outcome stays; a restart answers the same send "outcome
   * unknown, not resent"), and, while reply state is memory-only, reply_tracking and one plain sentence for the assistant to relay in its own words.
   */
  private sealed(r: WriteResult, hasHandle: boolean): WriteResult {
    const structured: Record<string, unknown> = { ...r.structured };
    let text = r.text;
    const t = this.markers.tracking;
    if (hasHandle && !t.saved) {
      structured.reply_tracking = { saved: false, reason: t.reason };
      if (r.structured.sent === true) text = `${text} Replies are being tracked in memory only because ${t.reason}, so a server restart would lose track of this send.`;
    }
    if (this.journal?.unsaved) structured.journal_unsaved = true;
    return { text, structured };
  }

  private async run(ctx: WriteCtx, kind: "submit" | "respond" | "stop" | DomainOp, query: string | undefined, preview: string, intent: Intent | undefined,
    send: (id: string, key: string, sendIntent?: Intent) => Promise<Record<string, unknown>>, extra?: { action: string; text?: string; requestId?: string }, replyWords?: number, opts: SubmitOpts = {}): Promise<WriteResult> {
    if(kind!=='submit'&&kind!=='respond'&&kind!=='stop')return this.runDomain(ctx,kind,query??'city',preview,send);
    const text = kind === "submit" ? preview : (extra?.text ?? "");
    const length = text.length;
    const asked = (query ?? "").trim() || (this.cfg.defaultSession ?? "");
    let chosen: Intent | undefined;   // the intent a precheck picked for this send
    const log = (result: string, ok: boolean, session: string, more: { request_id?: string; code?: string } = {}) => this.audit({ kind: "write", app: ctx.client, client: clientTag(ctx.principal ?? ctx.client), session: clip(session, 64), target: clip(session, 64) || "unknown", intent: chosen ?? intent ?? extra?.action, length, preview, result, ok, ...more });
    const refuse = (result: string, say: string, session = asked, more: Record<string, unknown> = {}): WriteResult => { log(result, false, session); return { text: say, structured: { sent: false, reason: result, ...more } }; };

    // 1. input shape (the tool schema already limits these; this is the second wall)
    if (kind === "submit") {
      if (!text.trim() || text.length > MAX_WRITE_TEXT || CONTROL.test(text)) return refuse("bad_text", `The message must be 1 to ${MAX_WRITE_TEXT} characters of plain text.`);
      if (!INTENTS.includes(intent as Intent)) return refuse("bad_intent", "The intent must be default, follow_up or interrupt_now.");
      // The supervisor request cap applies to the message as sent (with any provenance label): refuse here, before the rate bucket, rather than fail after the attempt.
      if (Buffer.byteLength(JSON.stringify({ message: this.cfg.provenance ? this.label(ctx, text) : text, intent }), "utf8") > MAX_WRITE_BYTES)
        return refuse("bad_text", `The message is too large to send${this.cfg.provenance ? " once its origin label is added" : ""}; make it shorter.`);
    } else if (kind === "respond") {
      if (!extra || !ACTION.test(extra.action)) return refuse("bad_action", "The action must be allow or deny for a permission request, or select with one option as the text for a question.");
      if (text.length > MAX_WRITE_TEXT || CONTROL.test(text)) return refuse("bad_text", `The reply text must be at most ${MAX_WRITE_TEXT} characters of plain text.`);
      if (extra.requestId && !REQUEST_ID.test(extra.requestId)) return refuse("bad_request_id", "That request id is not valid.");
    }
    // 2. scope, enable flag and kill switch
    if (!ctx.scopes.includes(WRITE_SCOPE)) return refuse("no_write_scope", "This connection only has read access. Reconnect and grant the gc:write scope to send messages.");
    if (!this.active) return refuse("writes_disabled", "Writes are switched off by the owner.");
    // 3. which session: a spoken name resolved against the live list; ambiguity or no match means NOTHING is sent
    let res;
    try { res = await resolveSession(this.gc, query, this.cfg.defaultSession); }
    catch (e) { return refuse(`lookup_failed:${e instanceof GcError ? e.status : "error"}`, "Gas City could not be reached to find that session, so nothing was sent."); }
    if (res.kind === "incomplete") return refuse("incomplete_sessions", "The session list is incomplete, so I cannot safely choose an agent. Nothing was sent.");
    if (res.kind === "nodefault") return refuse("no_session_given", "Which session? No default session is set, so nothing was sent.", "");
    if (res.kind === "bad") return refuse("bad_session_name", "That is not a valid session name, so nothing was sent.", res.query);
    if (res.kind === "none") return refuse("no_such_session", `No session matches "${clip(redactText(res.query), 40)}", so nothing was sent. Use list_sessions for the full name.`, res.query);
    if (res.kind === "many") return refuse("ambiguous_session", `${disambiguation(res.hits)} Nothing was sent. Use list_sessions for the full name.`, asked, { candidates: res.hits.slice(0, 6).map((h) => labelOf(h)) });
    const hit = res.hit;
    if (!SESSION_ID.test(String(hit.id))) return refuse("no_such_session", "That session has an id I cannot use, so nothing was sent.", asked);
    const label = clip(redactText(labelOf(hit)), 60);
    // 4. deny / allow lists (deny wins) and attached terminals
    const perm = this.permits(hit);
    if (!perm.ok) return refuse(perm.reason, perm.reason === "denied_session" ? `${label} is on the do-not-write list, so nothing was sent.` : `${label} is not on the write allow list, so nothing was sent.`, hit.id);
    if (hit.attached === true && this.cfg.allowAttached === false) return refuse("session_attached", `A person is attached to ${label} right now, so nothing was sent.`, hit.id);
    // 5. a repeated identical send within the window (voice clients retry) returns the first acknowledgement instead of sending twice
    const now = this.nowMs();
    const windowMs = this.cfg.replayWindowMs ?? REPLAY_WINDOW_MS;
    // repeat (gcw-nlcd0): a fresh replay key, so the identical message is sent again on purpose; the durable unknown-outcome guard below still holds.
    const repeat = kind === "submit" && opts.repeat === true;
    const baseRkey = crypto.createHash("sha256").update([this.grant(ctx), kind, hit.id, intent ?? "", extra?.action ?? "", extra?.requestId ?? "", text].join("\u0000")).digest("hex");
    const rkey = repeat ? crypto.createHash("sha256").update(`${baseRkey}\u0000${crypto.randomUUID()}`).digest("hex") : baseRkey;
    const requestDigest = crypto.createHash("sha256").update([this.grant(ctx), kind, query?.trim() ? normalize(query) : "$default", intent ?? "", extra?.action ?? "", extra?.requestId ?? "", text].join("\u0000")).digest("hex");
    for (const [k, v] of this.replays) if (now - v.at > windowMs) this.replays.delete(k);
    // The same message again within the window is answered with the first result; a sent one says it was not sent twice.
    const replayText = (r: WriteResult) => kind === "submit" && r.structured.sent === true && (r.structured.delivery === undefined || r.structured.delivery === "confirmed" || r.structured.delivery === "queued")
      ? `Already sent that to ${speakName(label)} moments ago, so it was not sent twice. Ask with repeat to send it again.` : r.text;
    const seen = this.replays.get(rkey);
    if (seen) { log("replayed", seen.res.structured.sent === true, hit.id); return { text: replayText(seen.res), structured: { ...seen.res.structured, replayed: true } }; }
    const pending = this.sessionPending.get(rkey);
    if (pending) {
      const result = await pending;
      log("replayed", result.structured.sent === true, hit.id);
      return { text: replayText(result), structured: { ...result.structured, replayed: true } };
    }
    // A repeat never goes while any earlier send of the same message (the original or a repeat) is in flight or has an unknown outcome:
    // in memory for this process, and in the durable journal across restarts (Fable on #349).
    for (const [k, at] of this.unresolvedSends) if (now - at > windowMs) this.unresolvedSends.delete(k);
    if (repeat && (this.unresolvedSends.has(baseRkey) || this.journal?.unresolved(this.grant(ctx), requestDigest)))
      return refuse("outcome_unknown_repeat", `An earlier send of that message to ${speakName(label)} has no confirmed outcome, so I did not send it again. Check its result first.`, hit.id);
    const durable = this.journal?.lookup(this.grant(ctx), rkey, requestDigest);
    if (durable && !(repeat && durable.outcome === "accepted")) {
      if (durable.session !== String(hit.id)) {
        const followable = !!durable.handle && this.markers.resolve(ctx.principal ?? ctx.client, durable.handle) !== undefined;   // only offer a handle reply state still knows
        return refuse("retry_target_changed", "The earlier send belongs to a different session. I did not send to the replacement; check the original result.", durable.session, { ...(followable ? { handle: durable.handle } : { untracked: true }), idempotency_key: durable.key, completion: "not_proven" });
      }
      const accepted = durable.outcome === "accepted";
      const known = !!durable.handle && this.markers.resolve(ctx.principal ?? ctx.client, durable.handle) !== undefined;   // reply state may have lost it (a restart, eviction)
      const unsettled = accepted && known && this.markers.requestOf(ctx.principal ?? ctx.client, durable.handle!)?.state === "unresolved";
      log("replayed", accepted, hit.id);
      const untracked = accepted && !known && kind === "submit" ? `Already sent that to ${speakName(label)} earlier, so it was not sent twice. I no longer track replies to it, so there is no handle to follow; check with wait_for_reply(session, since=<marker>).` : undefined;
      return { text: untracked ?? (unsettled ? `Gas City accepted that for ${speakName(label)} earlier and has not confirmed delivery, so it was not sent twice. Use wait_for_reply with its handle.` : accepted ? (kind === "submit" ? `Already sent that to ${speakName(label)} moments ago, so it was not sent twice. Ask with repeat to send it again.` : "Gas City already accepted that.") : "The earlier send outcome is unknown. I did not resend it; check its result before any new send."), structured: { sent: accepted, ...(accepted ? {} : { reason: "outcome_unknown" }), session: durable.session, name: label, ...(known ? { handle: durable.handle } : { untracked: true }), marker: markerOf(durable.since), idempotency_key: durable.key, request_id: durable.requestId, status: accepted ? "accepted" : "unknown", completion: "not_proven", replayed: true, replay_source: "private_journal", ...(known ? { handle_persistence: this.markers.persistent ? "private_file" : "process_memory" } : {}) } };
    }
    const attempt = (async (): Promise<WriteResult> => {
      // 6. rate limit (a replay or a refusal above never spends it) and 7. the second-factor hook. With a hook installed (the step-up) the
      // hook goes first, so writes it refuses cannot use up the owner's writes; without one the order is as it always was.
      // The caller's precheck sits after the second factor and before the rate spend, so a refusal of any kind never uses a token.
      const precheck = async (): Promise<WriteResult | undefined> => {
        if (!opts.precheck) return undefined;
        let v: PrecheckVerdict | undefined;
        try { v = await opts.precheck(hit); } catch { return refuse("precheck_failed", `I could not check ${speakName(label)} first, so nothing was sent.`, hit.id); }
        if (!v) return undefined;
        if ("reason" in v) return refuse(v.reason, v.say, hit.id, { session: hit.id, name: label, ...v.more });
        chosen = v.intent;
        return undefined;
      };
      if (!this.cfg.confirm) { const refused = await precheck(); if (refused) return refused; }
      let c: Confirmation;
      try { c = await (this.cfg.confirm ?? confirmWrite)(this.confirmCtx(ctx, String(hit.id), kind, length, intent)); }
      catch { return refuse("confirmation_failed", "Owner confirmation could not be checked, so nothing was sent.", hit.id); }
      if (!c.allow) return refuse(c.code ?? "confirmation_refused", c.say ?? `The owner confirmation was not given${c.reason ? ` (${clip(redactText(c.reason), 60)})` : ""}, so nothing was sent.`, hit.id);
      if (this.cfg.confirm) { const refused = await precheck(); if (refused) return refused; }
      // 7b. after the gates, a default send to an agent mid-turn goes as follow_up where supported: queued for the turn boundary (gcw-nlcd0).
      // A precheck that picked the intent has already read the session, so it is not probed again.
      const auto = kind === "submit" && intent === "default" && !chosen && hit.running !== false ? await this.followUpFor(String(hit.id)) : undefined;
      const sendIntent: Intent | undefined = chosen ?? auto ?? intent;
      // The kill switch is checked here, the last await before the send: from this point to the POST nothing awaits, so a refusal
      // can never leave a marker or a pending journal intent behind for a send that did not happen. Inside the same synchronous block:
      // the rate check, the handle, the durable intent, and only then the rate token, so no refusal spends one and concurrent sends cannot overshoot.
      if (!this.active) return refuse("writes_disabled", "Writes are switched off by the owner.", hit.id);
      const full = this.full(ctx);
      if (full) return refuse("rate_limited", "Too many messages sent in the last minute. Try again shortly.", hit.id, { limit: full });
      // 8. send: a fresh idempotency key per call, and a marker so wait_for_reply knows "since when"
      const key = crypto.randomUUID();
      const sentAt = this.nowMs();
      // The handle id is only reserved here: reply tracking (and the eviction at capacity) changes only once the journal has accepted the intent.
      const handle = this.markers.reserveHandle();
      // A repeat is its own request: a separate journal entry (the earlier one stays, and still blocks resending an unknown outcome).
      const journalDigest = repeat ? crypto.createHash("sha256").update(`${requestDigest}\u0000${rkey}`).digest("hex") : requestDigest;
      try { this.journal?.begin({ digest: rkey, requestDigest: journalDigest, ...(repeat ? { base: requestDigest } : {}), client: this.grant(ctx), operation: kind, session: String(hit.id), key, handle, since: sentAt, expiresAt: sentAt + windowMs }); }
      catch (e) {
        // Nothing was sent, and nothing in reply tracking changed: no handle was registered, no existing one evicted, the earlier last-send marker is untouched.
        if (e instanceof ReplyStateError && e.unsaved) return refuse("state_unsaved", `Nothing was sent: I couldn't save the send record because ${e.reason ?? "the file could not be written"}. Ask again once that's fixed.`, hit.id, { state_error: { code: e.code, reason: e.reason } });
        throw e;
      }
      try { this.markers.create(ctx.principal??ctx.client, String(hit.id), sentAt, replyWords, handle); }
      catch (e) { this.journal?.drop(this.grant(ctx), rkey); throw e; }   // not sent: forget the intent too
      this.hit(ctx);
      this.unresolvedSends.set(baseRkey, sentAt);   // until accepted or proven refused; an unknown outcome keeps it for the window
      try {
        const r = await send(String(hit.id), key, sendIntent);
        const requestId = typeof r.request_id === "string" ? redactText(r.request_id) : undefined;
        const journalId = requestId && REQUEST_ID.test(requestId) ? requestId : undefined;
        const client = ctx.principal ?? ctx.client;
        // Settled at the 202, as spawn is: a later failure does not refund the step-up idle window (gcw-egwly).
        this.journal?.finish(this.grant(ctx), rkey, "accepted", journalId);
        this.unresolvedSends.delete(baseRkey);
        c.onSent?.();
        const said = speakName(label);   // "crm/steve" is spoken "crm slash steve"
        const common = { session: hit.id, name: label, handle, handle_persistence: this.markers.persistent ? "private_file" : "process_memory", completion: "not_proven", marker: markerOf(sentAt), request_id: typeof r.request_id === "string" ? r.request_id : undefined, idempotency_key: key };
        let out: WriteResult;
        if (kind !== "submit") {
          log("sent", true, hit.id, { ...(journalId ? { request_id: journalId } : {}) });
          const say = kind === "stop" ? `Stopped what ${said} was doing. The session keeps running with its conversation.`
            : `Answered ${said} with "${clip(redactText(extra!.action === QUESTION_SELECT && extra!.text ? extra!.text : extra!.action), 80)}".`;
          out = { text: clip(say, 280), structured: { sent: true, ...common, action: extra!.action, status: typeof r.status === "string" ? r.status : "accepted" } };
        } else {
          const cursor = typeof r.event_cursor === "string" && REQUEST_ID.test(r.event_cursor) ? r.event_cursor : undefined;
          const followed: FollowOutcome = journalId && cursor ? await followRequest(this.gc, journalId, cursor, { waitMs: SEND_WAIT_MS, pollMs: SEND_POLL_MS, clock: this.sendClock }) : { state: "gone" };
          const sentIntent = sendIntent ?? intent ?? "default";
          const detail = { intent: sendIntent, ...(auto ? { requested_intent: intent, queued_for_turn_end: true, reply_may_merge: true } : {}) };
          const status = typeof r.status === "string" ? r.status : "accepted";
          const track = (state: "unresolved" | "confirmed") => this.markers.noteRequest(client, handle, { requestId: journalId ?? "", cursor: cursor ?? "", rkey, baseRkey, session: String(hit.id), state });
          if (followed.state === "failed") {
            const proven = provesNothingLanded(followed.code, followed.message);
            const code = clip(redactText(followed.code), 64), message = clip(redactText(followed.message), 300);
            log("send_failed", false, hit.id, { ...(journalId ? { request_id: journalId } : {}), code });
            const failure = { sent: false, reason: "send_failed", error_code: code, error_message: message, session: hit.id, name: label, request_id: common.request_id, idempotency_key: key };
            if (proven) {
              // Nothing landed: forget the intent, the handle and any cached answer, so the same message again is a new send.
              this.journal?.drop(this.grant(ctx), rkey);
              this.markers.remove(client, handle);
              return this.sealed({ text: clip(failureSay(followed.code, followed.message, said, sentIntent, true), 280), structured: { ...failure, delivery: "failed" } }, false);
            }
            // Part of it may have landed: never an automatic resend, and the handle stays so a reply can still be followed.
            this.journal?.finish(this.grant(ctx), rkey, "unknown", journalId);
            this.unresolvedSends.set(baseRkey, sentAt);
            track("unresolved");
            out = { text: clip(failureSay(followed.code, followed.message, said, sentIntent, false), 280), structured: { ...failure, delivery: "unknown", handle, marker: markerOf(sentAt), completion: "not_proven" } };
          } else if (followed.state === "succeeded") {
            const done = confirmedSay(readSubmitSuccess(followed.payload), said, sentIntent, (chosen ?? intent) === "follow_up");
            const answered = readSubmitSuccess(followed.payload) !== undefined;
            log(done.delivery === "queued" ? "send_queued" : "sent", true, hit.id, { request_id: journalId });
            track("confirmed");
            const guess = !answered && hit.running === false ? " The session is not running; delivery is not confirmed." : "";
            const busy = auto && done.delivery === "confirmed" ? " FYI it looks busy, so this is queued for when its current turn ends; one reply may answer both." : "";
            out = { text: clip(done.text + guess + busy, 280), structured: { sent: true, ...detail, ...common, status, delivery: done.delivery } };
          } else if (followed.state === "pending") {
            log("send_pending", true, hit.id, { request_id: journalId });
            track("unresolved");
            out = { text: clip(PENDING_SAY(said), 280), structured: { sent: true, ...detail, ...common, status, delivery: "pending" } };
          } else {
            if (followed.state === "outcome_unknown") { this.journal?.finish(this.grant(ctx), rkey, "unknown", journalId); this.unresolvedSends.set(baseRkey, sentAt); }
            log("send_unconfirmed", true, hit.id, { ...(journalId ? { request_id: journalId } : {}) });
            track("unresolved");
            out = { text: clip(UNCONFIRMED_SAY(said), 280), structured: { sent: true, ...detail, ...common, status, delivery: "unconfirmed" } };
          }
        }
        out = this.sealed(out, true);
        this.replays.set(rkey, { at: now, res: out });
        if (this.replays.size > 200) this.replays.delete(this.replays.keys().next().value as string);
        return out;
      } catch (e) {
        // Refused before delivery: definitely not sent. Not cached or journaled, so the same message after answering is a new send.
        const refused = await this.refusalOf(e, kind, String(hit.id), extra?.action);
        if (refused) {
          this.journal?.drop(this.grant(ctx), rkey);
          this.unresolvedSends.delete(baseRkey);
          log(refused.reason, false, hit.id);
          return this.sealed({ text: refused.say(speakName(label)), structured: { sent: false, reason: refused.reason, session: hit.id, name: label,
            ...(refused.status ? { status: refused.status } : {}), ...(refused.detail ? { detail: refused.detail } : {}), ...(refused.pending ? { pending: refused.pending, untrusted: true } : {}) } }, false);
        }
        this.journal?.finish(this.grant(ctx), rkey, "unknown");
        const status = e instanceof GcError ? e.status : 0;
        log(`error:${status || "no_response"}`, false, hit.id);
        const why = e instanceof GcError ? clip(redactText(e.message), 80) : "unexpected error";
        let out: WriteResult = { text: clip(`Delivery to ${label} could not be confirmed (${status || "no response"}: ${why}). Check before sending again.`, 280), structured: { sent: false, reason: "outcome_unknown", status, handle, idempotency_key: key, handle_persistence: this.markers.persistent ? "private_file" : "process_memory", marker: markerOf(sentAt), completion: "not_proven" } };
        out = this.sealed(out, true);
        this.replays.set(rkey, { at: now, res: out });
        if (this.replays.size > 200) this.replays.delete(this.replays.keys().next().value!);
        return out;
      }
    })();
    this.sessionPending.set(rkey, attempt);
    try { return await attempt; } finally { this.sessionPending.delete(rkey); }
  }
}
