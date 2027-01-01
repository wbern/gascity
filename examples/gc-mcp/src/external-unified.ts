// One send and one wait for city and external agents (GC_MCP_EXTERNAL_UNIFIED). The routing lives in external-route.ts and the turn rules in external-turns.ts;
// this is the part that touches tmux: a tracked send (it records where the pane stood, and a handle for the send), and a wait that reads the turn tracker and
// hands back the agent's text as a snapshot the person pages through peek_external_session. Everything is gated and audited like the external tools it joins,
// except that a wait never resets the unlock's idle timer.
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { redactText } from "./redact.js";
import { PEEK_MAX_LINES, SNAPSHOT_MAX_CHARS, AGENT_NAME, type ExternalGate, type ExternalSession, type ExternalTmux, type UnifiedSettings } from "./external.js";
import { handleKey, lockedNoMatch, parseKey, routeSession, type HandleKey, type RouteInput, type Routed } from "./external-route.js";
import { claudeSource } from "./provider-reply-claude.js";
import { readProviderReply, realReplyIO, sentHashOf, type ProviderReplySource, type ReadMemo, type ReplyIO } from "./provider-reply.js";
import { defaultStateReader, EXTERNAL_IDLE_CONFIRM_MS, EXTERNAL_NO_REACTION_MS, TurnTracker, type Observation, type TurnIO } from "./external-turns.js";
import { answeredId, NOTICE_RANK, type NoticeItem, type NoticeStore } from "./notice-state.js";
import { HANDLE_TTL_MS } from "./notice-seen.js";
import type { SendMarkers, OpenHandle } from "./reply-state.js";
import { LOCKED_TEXT, type StepUp } from "./stepup.js";
import type { SessionRef } from "./sessions.js";
import { SPOKEN_MAX } from "./target.js";
import { clip, speakName, type ToolResult } from "./text.js";
import type { Clock } from "./tools.js";
import { POLL_MS, SPEAK_AS_IS, UNTRUSTED_MARK, chunkAt, voiceBudget } from "./voice.js";
import { MAX_WRITE_TEXT, REPLAY_WINDOW_MS, WRITE_SCOPE, type WriteCtx } from "./writes.js";

const CONTROLS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const MAX_SENDS = 200;
const MAX_DELIVERED = 8;
const PREFIX_CHARS = 32;
const FIRST_LINES = 5;
const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

/** What a send remembers about its pane, in memory only. */
interface SendInfo {
  key: string; target: HandleKey & { name: string };
  paneId: string; panePid: number;
  pre: { abs: number; hist: number; alt: boolean };
  prefix: string;
  /** sha256 of the collapsed line typed: the transcript is asked for the prompt that hashes to it (the line itself is never kept). */
  sentHash: string;
  sentAt: number;
  /** The reply of a turn whose end the transcript wrote, kept for the handle's life: never read twice, so one handle has one source and one reply_id per turn. */
  closedReply?: ReplyBody;
  memo: ReadMemo;
  /** replyId -> the pane hash it was delivered for (a wait after that reply waits for the pane to change from it), and whether it was a quiet or a finished one. */
  delivered: Map<string, { hash: string; quiet: boolean; source?: string; fallback?: string }>;
}
/** The reply text of a send, and where it came from (transcript or terminal; absent with the terminal switch). */
interface ReplyBody { text: string; capped: boolean; delta: "exact" | "approximate" | "screen"; source?: "transcript" | "terminal"; fallback?: string }
const cleanText = (t: string): string => redactText(t).replace(CONTROLS, "").replace(/\s+$/, "");
const SOURCES: readonly ProviderReplySource[] = [claudeSource];

export interface UnifiedDeps {
  /** GC_MCP_EXTERNAL_REPLY_SOURCE=transcript; absent means the terminal, byte for byte as before. */
  replySource?: "transcript"; replyIO?: ReplyIO;
  gate: ExternalGate; tmux: ExternalTmux; stepup: StepUp; markers: SendMarkers; tracker: TurnTracker; clock: Clock;
  sockets: readonly string[];
  cityList: () => Promise<{ items: SessionRef[]; complete: boolean }>;
  scopeOf: (client: string) => string[];
  voiceReplyBudget: () => boolean;
  /** Present when attention notices are on: an unheard earlier answer is kept for the newer send's results. */
  noticeStore?: () => NoticeStore | undefined;
}
export interface UnifiedWaitArgs { handle: string; max_seconds: number; after_reply_id?: string }
/** What a wait window tells the voice wrapper. */
const READ_CONTINUE = (handle: string, afterReplyId: string | undefined, s: number) => ({ tool: "wait_for_reply", arguments: { handle, ...(afterReplyId ? { after_reply_id: afterReplyId } : {}), max_seconds: s } });

export class ExternalUnified {
  private sends = new Map<string, SendInfo>();
  private replays = new Map<string, { at: number; res: ToolResult }>();
  private inflight = new Map<string, Promise<ToolResult>>();
  constructor(private d: UnifiedDeps) {
    if (d.replySource === "transcript") d.gate.onPeek = (who, name) => this.lastReplyFor(who, name);
  }

  get sockets(): readonly string[] { return this.d.sockets; }
  /** The person has an active unlock for external agents (a read: it extends nothing). */
  unlocked(who: WriteCtx): boolean { return who.scopes.includes(WRITE_SCOPE) && this.d.gate.active && this.d.stepup.privileged(who).ok; }
  isExternalHandleKey(session: string): boolean { return parseKey(session, this.d.sockets) !== undefined; }

  // ---- routing ----------------------------------------------------------------------------------------------------------------------------------------
  route(who: WriteCtx, i: Omit<RouteInput, "who">): Promise<Routed> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return routeSession({ who, ...i }, {
      sockets: this.d.sockets, unlocked: (w) => this.unlocked(w),
      discover: () => this.d.gate.discoverFor(),
      cityList: this.d.cityList,
      sleep: (ms) => new Promise<void>((r) => { timer = setTimeout(r, ms); timer.unref(); }),   // a real-time cap on a real tmux call, whatever the wait clock is
      cancel: () => clearTimeout(timer),
    });
  }
  /** Rule 5: external agents are locked and the city says no match. Only for a caller who holds gc:write. */
  noteLocked(who: WriteCtx, r: ToolResult, flag: "sent" | "found"): ToolResult {
    return who.scopes.includes(WRITE_SCOPE) && !this.unlocked(who) ? lockedNoMatch(r, flag) : r;
  }
  /** The caller's newest open handle for an external target by name (G10), or undefined. */
  newestHandleFor(who: WriteCtx, name: string): OpenHandle | undefined {
    const scope = this.d.scopeOf(who.principal ?? who.client);
    return this.d.markers.openFor(scope, 50).find((h) => parseKey(h.session, this.d.sockets)?.name === name);
  }

  // ---- the tracked send --------------------------------------------------------------------------------------------------------------------------------
  /** Types `text` into an external agent's terminal and returns a handle to wait on. Order: gate, validate, replay check, pre-send capture, marker, type. */
  async send(who: WriteCtx, name: string, text: string, o: { intent?: string; replyWords?: number; repeat?: boolean; found?: ExternalSession } = {}): Promise<ToolResult> {
    const line = text.replace(/\r\n|[\r\n\t]/g, " ");
    const log = this.d.gate.logger(who, "external_send", name, { length: text.length, preview: text });
    const g = this.d.gate.gate(who, "external_send", log);
    if (!g.ok) return { text: g.r.text, structured: { ...g.r.structured, sent: false, allowed: false } };
    const no = (reason: string, say: string, more: Record<string, unknown> = {}): ToolResult => { const r = g.refuse(reason, say); return { ...r, structured: { ...r.structured, sent: false, ...more } }; };
    if (!AGENT_NAME.test(name)) return no("bad_input", "That is not an external session name.");
    if (!line.trim() || line.length > MAX_WRITE_TEXT || CONTROLS.test(line)) return no("bad_text", `The message must be 1 to ${MAX_WRITE_TEXT} characters of plain text.`);
    const intent = o.intent ?? "default";
    if (intent === "interrupt_now") return no("unsupported_intent", `${name} is an external terminal, which cannot be interrupted from here, so nothing was typed. Send it as a follow-up instead.`, { requested_intent: intent });
    // An identical send within the replay window (voice clients retry) returns the first answer, and a terminal never gets the text twice.
    const grant = `${who.principal ?? who.client}|${who.fam ?? ""}`;
    const digest = sha([grant, name, intent, text].join("\u0000"));
    const now = this.d.clock.now();
    for (const [k, v] of this.replays) if (now - v.at > REPLAY_WINDOW_MS) this.replays.delete(k);
    if (!o.repeat) {
      const seen = this.replays.get(digest);
      if (seen) { log("replayed", seen.res.structured.sent === true); return { ...seen.res, structured: { ...seen.res.structured, replayed: true } }; }
      const pending = this.inflight.get(digest);
      if (pending) { const r = await pending; log("replayed", r.structured.sent === true); return { ...r, structured: { ...r.structured, replayed: true } }; }
    }
    const run = this.type(who, g, log, no, name, line, intent, o);
    this.inflight.set(digest, run);
    try {
      const res = await run;
      if (res.structured.sent === true) {
        this.replays.set(digest, { at: this.d.clock.now(), res });
        if (this.replays.size > 200) this.replays.delete(this.replays.keys().next().value!);
      }
      return res;
    } finally { if (this.inflight.get(digest) === run) this.inflight.delete(digest); }
  }

  private async type(who: WriteCtx, g: { p: { done: () => void } }, log: (r: string, ok: boolean) => void, no: (r: string, t: string, m?: Record<string, unknown>) => ToolResult,
    name: string, line: string, intent: string, o: { replyWords?: number; found?: ExternalSession }): Promise<ToolResult> {
    const hit = o.found ?? (await this.d.gate.find(name)).hit;
    if (!hit) return no("not_found", `No external session is called ${name}, so nothing was sent.`);
    let pane;
    try { pane = await this.d.tmux.paneOf(hit); } catch { return no("tmux_failed", `I could not reach ${name}'s terminal, so nothing was typed.`); }
    const key = handleKey(hit.socket, hit.id, name);
    const client = who.principal ?? who.client;
    await this.holdEarlier(who, key, name).catch((e) => console.error(`gc-mcp: keeping ${name}'s earlier answer failed: ${(e as Error).message}`));
    let handle: string;
    try { handle = this.d.markers.create(client, key, this.d.clock.now(), o.replyWords); }
    catch { return no("reply_state_unavailable", "Reply tracking is unavailable, so nothing was typed."); }
    const sentAt = this.d.clock.now();
    try {
      await this.d.tmux.typeInto(hit.socket, pane.paneId, line);
      if (this.d.tmux.debounceMs > 0) await this.d.clock.sleep(this.d.tmux.debounceMs);
      const mark = await this.hash(hit.socket, pane.paneId);
      await this.d.tmux.pressEnter(hit.socket, pane.paneId);
      const enterAt = this.d.clock.now();
      const target = { socket: hit.socket, sessionId: hit.id, name, paneId: pane.paneId, panePid: pane.panePid };
      this.d.tracker.register(handle, { target, sentAt, enterAt, mark });
      this.sends.set(handle, { key, target: { socket: hit.socket, id: hit.id, name }, paneId: pane.paneId, panePid: pane.panePid,
        pre: { abs: pane.historySize + pane.cursorY, hist: pane.historySize, alt: pane.alternateOn }, prefix: collapse(line).slice(0, PREFIX_CHARS), sentHash: sentHashOf(line), sentAt, delivered: new Map(), memo: {} });
      while (this.sends.size > MAX_SENDS) this.sends.delete(this.sends.keys().next().value!);
    } catch {
      try { this.d.markers.remove(client, handle); } catch { /* the cleanup must not hide that part of the text may have arrived */ }
      return no("tmux_failed", `Typing into ${name}'s terminal failed; part of the text may have arrived.`);
    }
    g.p.done();
    log("sent", true);
    const say = speakName(name);
    const tracking = this.d.markers.tracking;
    const memoryOnly = tracking.saved ? "" : ` Replies are being tracked in memory only because ${tracking.reason}, so a server restart would lose track of this send.`;
    return { text: `Typed into ${say}'s terminal and pressed Enter. Its answer comes through the wait.${memoryOnly}`,
      structured: {
        ...(tracking.saved ? {} : { reply_tracking: { saved: false, reason: tracking.reason } }), ok: true, sent: true, found: true, id: key, session: key, name, source: "external", length: line.length, handle, delivery: "typed", completion: "not_proven", intent,
        ...(intent !== "default" ? { requested_intent: intent } : {}), handle_persistence: this.d.markers.persistent ? "private_file" : "process_memory",
        continue_wait: { tool: "wait_for_reply", arguments: { handle } } } };
  }

  private async hash(socket: string, paneId: string): Promise<string> { return sha(await this.d.tmux.screen(socket, paneId)); }

  // ---- the wait ----------------------------------------------------------------------------------------------------------------------------------------
  /** One wait window on an external handle (the voice wrapper adds the follow budget and keep_following). Gate first: a wait is audited as external_peek and never resets the unlock. */
  async wait(who: WriteCtx, a: UnifiedWaitArgs, tracked: { replyWords?: number; firstReplyId?: string }): Promise<ToolResult> {
    const start = this.d.clock.now();
    const key = this.keyOf(who, a.handle);
    const name = key?.name ?? "";
    const log = this.d.gate.logger(who, "external_peek", name || "external");
    const g = this.d.gate.gate(who, "external_peek", log);
    if (!g.ok) return { text: LOCKED_TEXT, structured: { ...g.r.structured, allowed: false, handle: a.handle } };
    const stop = (reason: string, text: string, more: Record<string, unknown> = {}, found = false): ToolResult => {
      log(reason, false);
      return { text: clip(text, SPOKEN_MAX), structured: { found, reason, complete: false, completion: "not_proven", reply_available: false, handle: a.handle, waited_ms: this.d.clock.now() - start, ...more } };
    };
    const info = this.sends.get(a.handle);
    if (!key || !info || !this.d.tracker.has(a.handle)) {
      return stop("external_baseline_lost", `I lost track of where that message was typed${name ? ` in ${speakName(name)}'s terminal` : ""} (the server restarted), so I cannot tell its answer from older output. Look at the terminal with peek_external_session.`,
        { ...(name ? { preview: { tool: "peek_external_session", arguments: { name } } } : {}) });
    }
    const unavailable = () => stop("handle_target_unavailable", "The original send target is unavailable. This handle cannot follow a replacement agent. Do not resend automatically.");
    const here = await this.d.gate.find(key.name).then((x) => x.hit).catch(() => undefined);
    if (!here || here.socket !== key.socket || here.id !== key.id) return unavailable();
    // A reply already handed out for this handle's first wait is the same reply on a retry: from its snapshot, never a recapture.
    if (!a.after_reply_id && tracked.firstReplyId) {
      const held = this.d.gate.heldFor(who, key.name, a.handle);
      const was = info.delivered.get(tracked.firstReplyId);
      if (!held || held.replyId !== tracked.firstReplyId || !was) {
        return stop("snapshot_expired", `${speakName(key.name)}'s answer is no longer held; look at the terminal with peek_external_session.`,
          { found: true, id: info.key, name: key.name, source: "external", preview: { tool: "peek_external_session", arguments: { name: key.name } } }, true);
      }
      log("wait_reply", true);
      return this.render(who, a, key, info, held.text, held.capped, tracked.firstReplyId, was.quiet ? { kind: "terminal_quiet", hash: was.hash, quietMs: 0 } : { kind: "provider_idle", hash: was.hash }, tracked, "exact", start, held.id, undefined, { source: was.source as ReplyBody["source"], fallback: was.fallback });
    }
    let afterHash: string | undefined;
    if (a.after_reply_id) {
      afterHash = info.delivered.get(a.after_reply_id)?.hash;
      if (afterHash === undefined) return { text: "The acknowledged reply is no longer known. Continuity is unknown; look at the terminal with peek_external_session. Do not resend.",
        structured: { found: true, complete: false, completion: "not_proven", reply_available: false, reason: "reply_cursor_unavailable", handle: a.handle, waited_ms: this.d.clock.now() - start, preview: { tool: "peek_external_session", arguments: { name: key.name } } } };
    }
    const deadline = start + a.max_seconds * 1000;
    let polls = 0;
    for (;;) {
      if (!g.p.alive()) return { text: LOCKED_TEXT, structured: { ok: false, allowed: false, reason: "not_unlocked", handle: a.handle } };
      polls++;
      const obs = await this.d.tracker.observe(a.handle, { afterHash });
      if (obs.kind === "gone") return unavailable();
      if (obs.kind === "unknown") return stop("external_baseline_lost", "I lost track of where that message was typed, so I cannot tell its answer from older output.", { preview: { tool: "peek_external_session", arguments: { name: key.name } } });
      if (obs.kind === "provider_idle" || obs.kind === "terminal_quiet") {
        if (!g.p.alive()) return { text: LOCKED_TEXT, structured: { ok: false, allowed: false, reason: "not_unlocked", handle: a.handle } };   // a lock landed during the look: read nothing
        const body = await this.replyBody(info, obs).catch(() => undefined);
        if (!body) return unavailable();
        if (!g.p.alive()) return { text: LOCKED_TEXT, structured: { ok: false, allowed: false, reason: "not_unlocked", handle: a.handle } };   // ...or while it was read: keep and hand out nothing
        const { text, capped } = body;
        const replyId = sha(`${a.handle}\u0000${sha(text)}`).slice(0, 12);
        const snap = this.d.gate.keepForHandle(who, key.name, a.handle, { text, capped, replyId });
        info.delivered.set(replyId, { hash: obs.hash, quiet: obs.kind === "terminal_quiet", ...(body.source ? { source: body.source } : {}), ...(body.fallback ? { fallback: body.fallback } : {}) });
        while (info.delivered.size > MAX_DELIVERED) info.delivered.delete(info.delivered.keys().next().value!);
        if (!a.after_reply_id) this.d.markers.pinFirstReply(who.principal ?? who.client, a.handle, replyId);
        log("wait_reply", true, body.source ? { reply_source: body.source, ...(body.fallback ? { reply_source_fallback: body.fallback } : {}) } : {});
        return this.render(who, a, key, info, text, capped, replyId, obs, tracked, body.delta, start, snap, polls, body);
      }
      if (obs.kind === "no_reaction") {
        log("wait_no_reaction", true);
        return { text: `${speakName(key.name)}'s terminal has not reacted to the message.`,
          structured: { found: true, id: info.key, name: key.name, source: "external", complete: false, completion: "not_proven", reply_available: false, reason: "no_reaction", wait_stopped: true, page: "", handle: a.handle,
            waited_ms: this.d.clock.now() - start, polls, continue_wait: READ_CONTINUE(a.handle, a.after_reply_id, a.max_seconds) } };
      }
      const remaining = deadline - this.d.clock.now();
      if (remaining <= 0) break;
      await this.d.clock.sleep(Math.min(POLL_MS, remaining));
      if (this.d.clock.now() >= deadline) break;
    }
    log("wait", true);
    return { text: "", structured: { found: true, id: info.key, name: key.name, source: "external", complete: false, completion: "not_proven", reply_available: false, page: "", handle: a.handle, after_reply_id: a.after_reply_id,
      waited_ms: this.d.clock.now() - start, polls, continue_wait: READ_CONTINUE(a.handle, a.after_reply_id, a.max_seconds) } };
  }

  /** wait_for_reply(session: <external agent>) with no handle: the caller's newest open send to that agent (G10), never a terminal the caller did not send to. */
  async waitByName(who: WriteCtx, name: string, a: { max_seconds: number; since?: string; after_reply_id?: string }): Promise<ToolResult> {
    if (a.since) return { text: "Use the send handle alone so its original target and boundary are preserved.", structured: { found: false, reason: "conflicting_boundary" } };
    const h = this.newestHandleFor(who, name);
    if (h) return this.wait(who, { handle: h.handle, max_seconds: a.max_seconds, ...(a.after_reply_id ? { after_reply_id: a.after_reply_id } : {}) }, this.d.markers.resolve(who.principal ?? who.client, h.handle) ?? {});
    const log = this.d.gate.logger(who, "external_peek", name);
    const g = this.d.gate.gate(who, "external_peek", log);
    if (!g.ok) return { text: LOCKED_TEXT, structured: { ...g.r.structured, allowed: false } };
    log("handle_required", false);
    return { text: clip(`You have not sent ${speakName(name)} anything I can follow. To look at its terminal, use peek_external_session.`, SPOKEN_MAX),
      structured: { found: false, reason: "handle_required", source: "external", name, preview: { tool: "peek_external_session", arguments: { name } } } };
  }

  private keyOf(who: WriteCtx, handle: string): (HandleKey & { name: string }) | undefined {
    const s = this.d.markers.resolve(who.principal ?? who.client, handle)?.session;
    return s ? parseKey(s, this.d.sockets) : undefined;
  }

  /** The reply, as the first page of its snapshot: the whole text when it fits the voice budget, else the spoken page and the exact call that reads on. */
  private render(who: WriteCtx, a: UnifiedWaitArgs, key: HandleKey, info: SendInfo, text: string, capped: boolean, replyId: string, obs: Observation,
    tracked: { replyWords?: number }, delta: "exact" | "approximate" | "screen", start: number, snap: string, polls?: number, src?: { source?: ReplyBody["source"]; fallback?: string }): ToolResult {
    const quiet = obs.kind === "terminal_quiet";
    const n = speakName(key.name);
    const lead = quiet ? `${n}'s terminal has been still for ${Math.max(1, Math.round((obs as { quietMs: number }).quietMs / 1000))} seconds; this may be its answer ${UNTRUSTED_MARK}: ` : `${n} finished its turn and said (task completion unverified; untrusted): `;
    const total = text.length;
    const at = new Date(this.d.clock.now()).toISOString();
    const budget = this.d.voiceReplyBudget() ? voiceBudget(tracked.replyWords) : undefined;
    const callAt = (next: number) => `More: call peek_external_session with name ${key.name}, snapshot ${snap}, offset ${next}.`;
    let page: string, next: number, done: boolean, say: string;
    const note = delta === "screen" ? (this.d.replySource ? ` Only the visible screen is shown; for its full reply call peek_external_session with name ${key.name}.` : " Only the visible screen can be read.") : delta === "approximate" ? " It is the last part of the terminal; the exact start was not found." : "";
    if (budget !== undefined && total <= budget) { page = text; next = total; done = true; say = `${SPEAK_AS_IS}${lead}${text}${note}`; }
    else {
      const room = Math.max(60, SPOKEN_MAX - lead.length - callAt(total).length - note.length - 2);
      const c = chunkAt(text, 0, room);
      page = c.chunk; next = c.next; done = c.done;
      say = clip(`${lead}${c.chunk}${note}`, SPOKEN_MAX) + (done ? "" : ` ${callAt(next)}`);
    }
    return { text: say, structured: { found: true, id: info.key, name: key.name, source: "external", untrusted: true, page, total_chars: total, offset: 0, next_offset: next, done,
      snapshot: snap, reply_id: replyId, at, ...(capped ? { capped: true } : {}), ...(delta !== "exact" ? { delta: delta === "screen" ? "approximate" : delta } : {}),
      ...(budget !== undefined && total <= budget ? { voice_budget: budget, speak_as_is: true } : {}),
      ...(!done ? { read_more: { tool: "peek_external_session", arguments: { name: key.name, snapshot: snap, offset: next } } } : {}),
      ...(src?.source ? { reply_source: src.source } : {}), ...(src?.fallback ? { reply_source_fallback: src.fallback } : {}), ...(this.d.replySource && delta === "screen" ? { last_reply: { tool: "peek_external_session", arguments: { name: key.name } } } : {}),
      complete: false, completion: "not_proven", reply_available: true, handle: a.handle, after_reply_id: a.after_reply_id, waited_ms: this.d.clock.now() - start, ...(polls ? { polls } : {}),
      ...(quiet ? { turn_state: "unknown", turn_end_evidence: "terminal_quiet", quiet_ms: (obs as { quietMs: number }).quietMs, continue_wait: READ_CONTINUE(a.handle, replyId, a.max_seconds) }
        : { turn_state: "ended", interim: false, turn_complete: true, turn_end_evidence: "provider_idle" }) } };
  }

  private cap(text: string): { text: string; capped: boolean } {
    return text.length > SNAPSHOT_MAX_CHARS ? { text: text.slice(-SNAPSHOT_MAX_CHARS), capped: true } : { text, capped: false };
  }

  /** The text typed since the send, from the pre-send cursor line to the end: anchored by position when every sign says the position still holds, else found by its first words,
   *  else the last PEEK_MAX_LINES (said so). Redacted, controls stripped. */
  private async terminalText(info: SendInfo): Promise<{ text: string; delta: "exact" | "approximate" | "screen" }> {
    const { socket } = info.target;
    const here = (await this.d.gate.find(info.target.name)).hit;   // the tag and the tmux session are still the ones the send went to
    if (!here || here.socket !== socket || here.id !== info.target.id) throw new Error("gone");
    const now = await this.d.tmux.paneById(socket, info.paneId);
    if (!now || now.panePid !== info.panePid) throw new Error("gone");
    const clean = (rows: string[]) => redactText(rows.join("\n")).replace(CONTROLS, "").replace(/\s+$/, "");
    const split = (out: string) => out.replace(/\s+$/, "").split("\n");
    if (now.alternateOn || info.pre.alt) return { text: clean(split(await this.d.tmux.screen(socket, info.paneId))), delta: "screen" };
    if (now.historySize >= info.pre.hist && now.historySize < now.historyLimit) {
      const rows = split(await this.d.tmux.rangeFrom(socket, info.paneId, info.pre.abs - now.historySize));
      if (this.anchored(rows.slice(0, FIRST_LINES), info.prefix)) return { text: clean(rows), delta: "exact" };
    }
    const all = split(await this.d.tmux.allHistory(socket, info.paneId));
    for (let i = all.length - 1; i >= 0; i--) if (collapse(all[i]).includes(info.prefix)) return { text: clean(all.slice(i)), delta: "exact" };
    const rows = split(await this.d.tmux.rangeFrom(socket, info.paneId, -PEEK_MAX_LINES));
    return { text: clean(rows.slice(-PEEK_MAX_LINES)), delta: "approximate" };
  }
  /** The reply of a finished turn. With the transcript source and a provider turn end it is read from the provider's own transcript (after the gate and the kill switch: every caller
   *  of this has passed them); any failure, and every terminal_quiet, is the terminal's text, with the reason said. */
  private async replyBody(info: SendInfo, obs: Observation): Promise<ReplyBody> {
    const transcript = this.d.replySource === "transcript";
    let fallback: string | undefined;
    if (transcript && obs.kind === "provider_idle") {
      if (info.closedReply) return info.closedReply;
      if (obs.provider) {
        const out = await readProviderReply(obs.provider, { sentHash: info.sentHash, prefix: info.prefix, sentAt: info.sentAt, sessionId: obs.provider.sessionId },
          { io: this.d.replyIO ?? realReplyIO, now: () => this.d.clock.now(), sleep: (ms) => this.d.clock.sleep(ms), sources: SOURCES, memo: info.memo });
        if (out.ok) {
          const c = this.cap(cleanText(out.text));
          const body: ReplyBody = { text: c.text, capped: c.capped || out.capped === true, delta: "exact", source: "transcript" };
          if (out.closed) { info.closedReply = body; info.memo = {}; }   // the raw, unredacted text is not kept once the redacted reply is
          return body;
        }
        fallback = out.reason;
      } else fallback = "no_provider";
    }
    const ex = await this.terminalText(info);
    const c = this.cap(ex.text);
    return { text: c.text, capped: c.capped, delta: ex.delta, ...(transcript ? { source: "terminal" as const, ...(fallback ? { fallback } : {}) } : {}) };
  }

  /** What a plain peek adds for an alternate-screen pane whose agent is a known provider: its last finished reply, held in the one dedicated slot, and the call that pages it. */
  private async lastReplyFor(who: WriteCtx, name: string): Promise<{ text: string; structured: Record<string, unknown> } | undefined> {
    const hit = (await this.d.gate.find(name)).hit;
    if (!hit) return undefined;
    const pane = await this.d.tmux.paneOf(hit).catch(() => undefined);
    if (!pane?.alternateOn) return undefined;
    const ref = await this.d.tracker.providerRefFor(pane.panePid);
    if (!ref) return undefined;
    if (!this.unlocked(who)) return undefined;   // a lock landed during the capture: open nothing
    const out = await readProviderReply(ref, { sessionId: ref.sessionId }, { io: this.d.replyIO ?? realReplyIO, now: () => this.d.clock.now(), sleep: (ms) => this.d.clock.sleep(ms), sources: SOURCES });
    if (!out.ok) return { text: "", structured: { last_reply_unavailable: out.reason } };
    if (!this.unlocked(who)) return undefined;   // ...or while it was read: keep and offer nothing
    const c = this.cap(cleanText(out.text));
    const replyId = sha(`last\u0000${ref.sessionId}\u0000${sha(c.text)}`).slice(0, 12);
    const snap = this.d.gate.keepLastReply(who, name, { text: c.text, capped: c.capped || out.capped === true, replyId });
    return { text: `Only the visible screen is shown. To read its last full reply, call peek_external_session with name ${name}, snapshot ${snap}, offset 0.${out.turnInProgress ? " It is working on a newer message; this is its last finished reply." : ""}`,
      structured: { last_reply: { tool: "peek_external_session", arguments: { name, snapshot: snap, offset: 0 } }, last_reply_chars: c.text.length, ...(out.turnInProgress ? { last_reply_turn_in_progress: true } : {}) } };
  }

  /** The first lines hold the first words of what was sent (a wrapped line is read both ways). */
  private anchored(first: string[], prefix: string): boolean {
    if (!prefix) return false;
    return collapse(first.join(" ")).includes(prefix) || collapse(first.join("")).includes(prefix);
  }

  // ---- notices ----------------------------------------------------------------------------------------------------------------------------------------
  /** For the notice refresher: has the agent answered (or gone quiet)? Only for an unlocked caller; no audit line, no unlock extension, no pane text kept. */
  async noticeLook(who: WriteCtx | undefined, h: OpenHandle): Promise<{ kind: "answered" | "quiet"; replyId: string; name: string } | undefined> {
    const l = await this.look(who, h);
    return l ? { kind: l.kind, replyId: l.replyId, name: l.name } : undefined;
  }

  /** noticeLook with the reply it found (in memory only, for holdEarlier): never logged, never stored in the notice item. */
  private async look(who: WriteCtx | undefined, h: OpenHandle): Promise<{ kind: "answered" | "quiet"; replyId: string; name: string; body: ReplyBody } | undefined> {
    if (!who || !this.unlocked(who)) return undefined;
    const info = this.sends.get(h.handle);
    if (!info || !this.d.tracker.has(h.handle)) return undefined;
    const here = (await this.d.gate.find(info.target.name).catch(() => ({ hit: undefined }))).hit;
    if (!here || here.socket !== info.target.socket || here.id !== info.target.id) return undefined;
    const last = [...info.delivered.values()].at(-1);
    const obs = await this.d.tracker.observe(h.handle, { afterHash: last?.hash });
    if (obs.kind !== "provider_idle" && obs.kind !== "terminal_quiet") return undefined;
    if (!this.unlocked(who)) return undefined;   // a lock landed during the look: read nothing
    const body = await this.replyBody(info, obs).catch(() => undefined);
    if (!body) return undefined;
    return { kind: obs.kind === "provider_idle" ? "answered" : "quiet", replyId: sha(`${h.handle}\u0000${sha(body.text)}`).slice(0, 12), name: info.target.name, body };
  }

  /** How to read an external answer that has not been read out: its held snapshot, or a fresh peek. */
  howToRead(who: WriteCtx, handle: string): string {
    const info = this.sends.get(handle);
    if (!info) return "";
    const held = this.d.gate.heldFor(who, info.target.name, handle);
    return held ? `Read it with peek_external_session, name ${info.target.name}, snapshot ${held.id}, offset 0.` : `Look at it with peek_external_session, name ${info.target.name}.`;
  }

  /** A newer send to the same agent while an older handle's output was never delivered: its finished or quiet output is kept as a snapshot and as one notice item
   *  (announced once, as "answered your earlier message"), instead of being lost to the newer send. */
  private async holdEarlier(who: WriteCtx, key: string, name: string): Promise<void> {
    const store = this.d.noticeStore?.();
    if (!store?.enabled) return;
    const scope = this.d.scopeOf(who.principal ?? who.client);
    const older = this.d.markers.openFor(scope, 50).filter((h) => h.session === key)[0];   // the newest earlier send of this agent
    if (!older) return;
    const info = this.sends.get(older.handle);
    if (!info || info.delivered.size > 0) return;
    const cursor = store.cursor(older.handle);
    if (cursor?.closed || store.get(answeredId(older.handle))) return;
    const look = await this.look(who, older);
    if (!look) return;
    const { text, capped } = look.body;
    this.d.gate.keepForHandle(who, name, older.handle, { text, capped, replyId: look.replyId });
    const at = this.d.clock.now(), expiresAt = older.since + HANDLE_TTL_MS;
    const item: NoticeItem = { id: answeredId(older.handle), kind: "answered", rank: NOTICE_RANK.answered, agent: speakName(name), session: key, handle: older.handle, since: at, ref: look.replyId, summary: "", untrusted: true, source: "external", ...(look.kind === "quiet" ? { quiet: true } : {}) };
    if (store.upsert(item, expiresAt) !== "disabled") store.advanceCursor(older.handle, look.replyId, at, expiresAt, true);
  }
}

/** The real outside world of the turn tracker: tmux for the pane, ps for the process table, /proc and the state directories for files. Never a process environment. */
export interface TurnProcs { ps?: (args: string[], env?: Record<string, string>) => Promise<string>; readStat?: (pid: number) => Promise<string | undefined>; readState?: (path: string) => Promise<string | undefined> }
const defaultPs = (args: string[], env?: Record<string, string>): Promise<string> => new Promise((resolve, reject) => execFile("ps", args, { timeout: 5000, maxBuffer: 4 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) }, (e, out) => (e ? reject(e) : resolve(String(out)))));
const defaultStat = async (pid: number): Promise<string | undefined> => {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return raw.slice(raw.lastIndexOf(")") + 2).split(" ")[19];   // field 22: the fields after "(comm)" start at field 3
  } catch { return undefined; }
};
export function realTurnIO(tmux: ExternalTmux, now: () => number, p: TurnProcs = {}): TurnIO {
  const ps = p.ps ?? defaultPs;
  return {
    now,
    probe: async (t) => {
      const pane = await tmux.paneById(t.socket, t.paneId);
      if (!pane || pane.sessionId !== t.sessionId) return { gone: true };
      try { return { gone: false, pid: pane.panePid, hash: sha(await tmux.screen(t.socket, t.paneId)) }; } catch { return { gone: true }; }
    },
    procs: async () => {
      const m = new Map<number, number>();
      for (const line of (await ps(["-A", "-o", "pid=,ppid="])).split("\n")) { const f = line.trim().split(/\s+/); if (f.length === 2 && /^\d+$/.test(f[0]) && /^\d+$/.test(f[1])) m.set(Number(f[0]), Number(f[1])); }
      return m;
    },
    // UTC, whatever the host's zone: Claude Code writes procStart in UTC, and ps prints local time unless told otherwise (macOS).
    lstart: async (pid) => { try { return (await ps(["-o", "lstart=", "-p", String(pid)], { TZ: "UTC" })).trim() || undefined; } catch { return undefined; } },
    starttime: p.readStat ?? defaultStat,
    readState: p.readState ?? defaultStateReader,
  };
}

/** Builds the unified send and wait over one gate and tmux. `io` replaces the real outside world in tests. */
export function buildUnified(o: Omit<UnifiedDeps, "tracker" | "replySource" | "replyIO"> & { settings: UnifiedSettings; io?: TurnIO; pollMs?: number }): ExternalUnified {
  const io = o.io ?? realTurnIO(o.tmux, () => o.clock.now());
  const tracker = new TurnTracker(io, { stateDirs: o.settings.stateDirs, settleMs: o.settings.settleMs, idleConfirmMs: EXTERNAL_IDLE_CONFIRM_MS, noReactionMs: EXTERNAL_NO_REACTION_MS, pollMs: o.pollMs ?? POLL_MS, ...(o.settings.replySource === "transcript" ? { providers: SOURCES } : {}) });
  return new ExternalUnified({ ...o, tracker, ...(o.settings.replySource === "transcript" ? { replySource: "transcript" as const, replyIO: o.settings.replyIO } : {}) });
}
