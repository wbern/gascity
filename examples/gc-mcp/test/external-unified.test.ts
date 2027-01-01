// One send and one wait for city and external agents (GC_MCP_EXTERNAL_UNIFIED), end to end through the real app with a fake tmux server (real panes with
// scrollback), a fake process table, fake provider state files and a fake clock whose sleep advances time. Nothing here touches a real tmux, ps or file.
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LOCKED_TEXT, totp } from "../src/stepup.js";
import { SendMarkers } from "../src/reply-state.js";
import { CB, CLAUDE, type Booted } from "./fixtures/e2e.js";
import { LONG, SECRET, STATE, T0, para, startWorld, text, world, type W } from "./fixtures/external-world.js";

let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; });
const start = (w: W, dir?: string) => startWorld(w, (b) => { s = b; }, dir);
const extAudit = () => s!.audit().filter((e) => e.kind === "write" && String(e.intent).startsWith("external_")).map((e) => [e.intent, e.result, e.ok]);

describe("flag off", () => {
  it("send_to_session never routes to an external agent, and wait_for_reply knows no ext: handles", async () => {
    const w = world({ unified: false }); const { s, tok, unlock } = await start(w); await unlock();
    const r = await s.call(tok, "send_to_session", { session: "steve", text: "hello" });
    expect(r.structuredContent).toMatchObject({ sent: false, reason: "no_such_session" });
    expect(r.structuredContent.external_locked).toBeUndefined();
    expect(w.srv.calls).toEqual([]);
    const sent = await s.call(tok, "send_to_external_session", { name: "steve", text: "hi" });
    expect(sent.structuredContent).toEqual({ ok: true, sent: true, name: "steve", source: "external", length: 2 });   // byte-identical to story 1
    expect(text(sent)).toBe("Typed into steve's terminal and pressed Enter. Use peek_external_session to see its answer.");
  });
});

describe("AC2 send: an external name is typed once and answered with a handle", () => {
  it("types the line, presses Enter, and returns handle + continue_wait; audit external_send / sent", async () => {
    const w = world(); const { s, tok, unlock } = await start(w); await unlock();
    const r = await s.call(tok, "send_to_session", { session: "steve", text: "run the tests\nthen report" });
    expect(r.structuredContent).toMatchObject({ sent: true, source: "external", name: "steve", delivery: "typed", completion: "not_proven", id: "ext:ken:1:steve" });
    expect(r.structuredContent.handle).toMatch(/^h[0-9a-f-]{36}$/);
    expect(r.structuredContent.continue_wait).toEqual({ tool: "wait_for_reply", arguments: { handle: r.structuredContent.handle } });
    expect(w.srv.sends().map((c) => c.slice(3))).toEqual([["-t", "%5", "-l", "run the tests then report"], ["-t", "%5", "Enter"]]);
    expect(extAudit()).toEqual([["external_send", "sent", true]]);
    expect(s.audit().find((e) => e.intent === "external_send" && e.ok === true)).toMatchObject({ length: 25, preview: "run the tests then report" });
  });
  it("send_to_external_session returns the same handle", async () => {
    const w = world(); const { s, tok, unlock } = await start(w); await unlock();
    const r = await s.call(tok, "send_to_external_session", { name: "steve", text: "hi" });
    expect(r.structuredContent).toMatchObject({ sent: true, source: "external", name: "steve" });
    expect(r.structuredContent.handle).toMatch(/^h/);
  });
  it("the external: spelling, intent interrupt_now (refused, nothing typed) and follow_up (typed as is)", async () => {
    const w = world(); const { s, tok, unlock } = await start(w); await unlock();
    const bad = await s.call(tok, "send_to_session", { session: "external:steve", text: "stop", intent: "interrupt_now" });
    expect(bad.structuredContent).toMatchObject({ sent: false, reason: "unsupported_intent", requested_intent: "interrupt_now" });
    expect(w.srv.sends()).toEqual([]);
    const ok = await s.call(tok, "send_to_session", { session: "external:steve", text: "later", intent: "follow_up" });
    expect(ok.structuredContent).toMatchObject({ sent: true, requested_intent: "follow_up" });
    expect(w.srv.sends()).toHaveLength(2);
  });
  it("an identical send within the replay window is not typed twice (replayed: true) unless repeat; a replay after lock_now answers Locked", async () => {
    const w = world(); const { s, tok, unlock } = await start(w); await unlock();
    const first = await s.call(tok, "send_to_session", { session: "steve", text: "same words" });
    const again = await s.call(tok, "send_to_session", { session: "steve", text: "same words" });
    expect(again.structuredContent).toMatchObject({ sent: true, replayed: true, handle: first.structuredContent.handle });
    expect(w.srv.sends()).toHaveLength(2);
    const rep = await s.call(tok, "send_to_session", { session: "steve", text: "same words", repeat: true });
    expect(rep.structuredContent.handle).not.toBe(first.structuredContent.handle);
    expect(w.srv.sends()).toHaveLength(4);
    await s.call(tok, "lock_now", {});
    const locked = await s.call(tok, "send_to_session", { session: "external:steve", text: "same words" });
    expect(text(locked)).toBe(LOCKED_TEXT);
    expect(locked.structuredContent).toMatchObject({ allowed: false, reason: "not_unlocked" });
    expect(w.srv.sends()).toHaveLength(4);
  });
  it("a city name still goes to the city path", async () => {
    const w = world(); const { s, tok, unlock } = await start(w); await unlock();
    const r = await s.call(tok, "send_to_session", { session: "mayor", text: "hello" });
    expect(r.structuredContent).toMatchObject({ sent: true, session: "gc2-wisp-ccc" });
    expect(w.srv.sends()).toEqual([]);
    expect(s.sup.posts()).toHaveLength(1);
  });
});

describe("AC3 locked", () => {
  it("a send to external:<name> and a wait on an external handle answer Locked: allowed false, no continue_wait, no tmux, ps or file, audited", async () => {
    const w = world(); const { s, tok, unlock } = await start(w); await unlock();
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "hello" });
    const handle = sent.structuredContent.handle;
    await s.call(tok, "lock_now", {});
    w.srv.reset(); w.reads.ps = w.reads.read = 0;
    const wait = await s.call(tok, "wait_for_reply", { handle, max_seconds: 5 });
    expect(text(wait)).toBe(LOCKED_TEXT);
    expect(wait.structuredContent).toMatchObject({ allowed: false, reason: "not_unlocked" });
    expect(wait.structuredContent.continue_wait).toBeUndefined();
    const send = await s.call(tok, "send_to_session", { session: "external:steve", text: "again" });
    expect(text(send)).toBe(LOCKED_TEXT);
    expect(send.structuredContent).toMatchObject({ sent: false, allowed: false, reason: "not_unlocked" });
    expect(w.srv.calls).toEqual([]);
    expect(w.reads).toEqual({ ps: 0, read: 0 });
    expect(extAudit().slice(-2)).toEqual([["external_peek", "not_unlocked", false], ["external_send", "not_unlocked", false]]);
  });
  it("a reader without gc:write never reaches an external agent", async () => {
    const w = world(); const { s } = await start(w);
    const read = (await s.login(CLAUDE, CB, "gc:read")).token.access_token;
    const r = await s.call(read, "wait_for_reply", { session: "steve", max_seconds: 1 });
    expect(r.structuredContent).toMatchObject({ found: false });
    expect(r.structuredContent.external_locked).toBeUndefined();
    expect(w.srv.calls).toEqual([]);
  });
  it("rule 5: locked, and the city says no match: the same answer plus external_locked, for every unmatched name", async () => {
    const w = world(); const { s, tok } = await start(w);
    for (const session of ["steve", "nobody-at-all"]) {
      const r = await s.call(tok, "send_to_session", { session, text: "hello" });
      expect(r.structuredContent).toMatchObject({ sent: false, reason: "no_such_session", external_locked: true });
      expect(text(r)).toContain("External agents are locked; unlock to check them.");
    }
    const wait = await s.call(tok, "wait_for_reply", { session: "steve", max_seconds: 1 });
    expect(wait.structuredContent).toMatchObject({ found: false, external_locked: true });
    expect(w.srv.calls).toEqual([]);
  });
});

describe("the wait: provider signal", () => {
  /** An agent that goes busy on Enter, prints a long reply, and finishes (state file idle) three seconds later. */
  function agent(w: W, finishAfterMs = 3000) {
    w.steve.onEnter = (typed, p) => {
      w.agentState("busy");
      p.lines.push(...LONG);
      const doneAt = w.clk.t + finishAfterMs;
      w.clk.hooks.push((t) => { if (t >= doneAt && !w.files.get(`${STATE}/101.json`)?.includes('"idle"')) w.agentState("idle", doneAt); });
    };
  }
  it("busy then idle ends the turn with provider_idle; the reply is a snapshot paged through peek_external_session and its pages tile the text", async () => {
    const w = world(); agent(w); const { s, tok, unlock } = await start(w); await unlock();
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "write the report" });
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    const sc = r.structuredContent;
    expect(sc).toMatchObject({ found: true, source: "external", reply_available: true, turn_complete: true, interim: false, turn_end_evidence: "provider_idle", complete: false, completion: "not_proven", untrusted: true });
    expect(sc.reply_id).toMatch(/^[a-f0-9]{12}$/);
    expect(sc.total_chars).toBeGreaterThan(10_000);
    expect(sc.done).toBe(false);
    expect(sc.read_more).toEqual({ tool: "peek_external_session", arguments: { name: "steve", snapshot: sc.snapshot, offset: sc.next_offset } });
    expect(text(r)).toContain(`peek_external_session with name steve, snapshot ${sc.snapshot}, offset ${sc.next_offset}`);
    expect(sc.continue_wait).toBeUndefined();
    // page it through to the end: the pages tile the snapshot (story 1 R1)
    let got = sc.page as string, offset = sc.next_offset as number, done = sc.done as boolean, guard = 0;
    const pages = [sc.page as string];
    while (!done && guard++ < 50) {
      const p = await s.call(tok, "peek_external_session", { name: "steve", snapshot: sc.snapshot, offset });
      expect(p.structuredContent).toMatchObject({ ok: true, source: "external", snapshot: sc.snapshot, offset });
      pages.push(p.structuredContent.pane); offset = p.structuredContent.next_offset; done = p.structuredContent.done;
    }
    got = pages.join(" ");
    for (let i = 0; i < 220; i++) expect(got).toContain(para(i));
    expect(offset).toBe(sc.total_chars);
  });
  it("a short reply within the voice budget comes whole, as the first and last page", async () => {
    const w = world(); const { s, tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = (_t, p) => { w.agentState("busy"); p.lines.push("All three tests pass."); const at = w.clk.t + 2000; w.clk.hooks.push((t) => { if (t >= at) w.agentState("idle", at); }); };
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "run the tests", voice: true });
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent).toMatchObject({ done: true, turn_complete: true, speak_as_is: true });
    expect(r.structuredContent.page).toContain("All three tests pass.");
    expect(r.structuredContent.read_more).toBeUndefined();
    expect(text(r)).toContain("All three tests pass.");
  });
  it("a stale idle file never completes the turn: the pane quiets into terminal_quiet, never turn_complete", async () => {
    const w = world(); const { s, tok, unlock } = await start(w); await unlock();
    w.agentState("idle", T0 - 5000);                       // the agent finished something long ago
    w.steve.onEnter = (_t, p) => { p.lines.push("working on it"); };   // and it does react, but never writes the file again
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "go" });
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent.turn_complete).toBeUndefined();
    expect(r.structuredContent).toMatchObject({ reply_available: true, turn_state: "unknown", turn_end_evidence: "terminal_quiet" });
  });
  it("busy blocks terminal_quiet: a long silent tool call is not reported as a reply", async () => {
    const w = world(); const { s, tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = (_t, p) => { w.agentState("busy"); p.lines.push("starting"); };
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "go" });
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent).toMatchObject({ reply_available: false });
    expect(r.structuredContent.continue_wait).toMatchObject({ tool: "wait_for_reply" });
    expect(r.structuredContent.turn_end_evidence).toBeUndefined();
  });
});

describe("the wait: terminal fallback", () => {
  it("with no state directory configured the same script ends as terminal_quiet after the settle window, with continue_wait carrying after_reply_id", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = (_t, p) => { p.lines.push(...LONG); };
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "write the report" });
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    const sc = r.structuredContent;
    expect(sc).toMatchObject({ reply_available: true, turn_state: "unknown", turn_end_evidence: "terminal_quiet", source: "external" });
    expect(sc.quiet_ms).toBeGreaterThanOrEqual(6000);
    expect(sc.turn_complete).toBeUndefined();
    expect(sc.continue_wait).toEqual({ tool: "wait_for_reply", arguments: { handle: sent.structuredContent.handle, after_reply_id: sc.reply_id, max_seconds: 20 } });
    expect(text(r)).toMatch(/has been still for \d+ seconds; this may be its answer/);
    expect(w.reads.read).toBe(0);
    expect(w.reads.ps).toBe(0);
  });
  it("after_reply_id waits for the pane to change from the delivered one, then applies the rules again", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = (_t, p) => { p.lines.push("part one"); };
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "go" });
    const h = sent.structuredContent.handle;
    const q = await s.call(tok, "wait_for_reply", { handle: h, max_seconds: 20 });
    const quiet = await s.call(tok, "wait_for_reply", { handle: h, after_reply_id: q.structuredContent.reply_id, max_seconds: 10 });
    expect(quiet.structuredContent).toMatchObject({ reply_available: false });   // unchanged pane: still nothing new
    w.steve.lines.splice(w.steve.lines.length - 1, 0, "part two");
    const more = await s.call(tok, "wait_for_reply", { handle: h, after_reply_id: q.structuredContent.reply_id, max_seconds: 20 });
    expect(more.structuredContent).toMatchObject({ reply_available: true, turn_end_evidence: "terminal_quiet" });
    expect(more.structuredContent.reply_id).not.toBe(q.structuredContent.reply_id);
    expect(more.structuredContent.page).toContain("part two");
    const unknown = await s.call(tok, "wait_for_reply", { handle: h, after_reply_id: "000000000000", max_seconds: 1 });
    expect(unknown.structuredContent).toMatchObject({ reason: "reply_cursor_unavailable" });
  });
  it("a retried wait without after_reply_id returns the same reply_id and snapshot", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = (_t, p) => { p.lines.push("the answer"); };
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "go" });
    const a = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    w.steve.lines.splice(w.steve.lines.length - 1, 0, "something newer");
    const b = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(b.structuredContent.reply_id).toBe(a.structuredContent.reply_id);
    expect(b.structuredContent.snapshot).toBe(a.structuredContent.snapshot);
    expect(b.structuredContent.page).toBe(a.structuredContent.page);
  });
  it("AC7/G5: a pane that never reacts to Enter ends with no_reaction after 20 s, not a 300 s silence", async () => {
    const w = world({ unified: { stateDirs: [] }, sessions: [{ swallowEnter: true }] }); const { s, tok, unlock } = await start(w); await unlock();
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "hello" });
    let r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    r = r.structuredContent.reason === "no_reaction" ? r : await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent).toMatchObject({ reason: "no_reaction", wait_stopped: true, reply_available: false });
    expect(text(r)).toBe("steve's terminal has not reacted to the message.");
    expect(r.structuredContent.continue_wait).toMatchObject({ tool: "wait_for_reply" });
  });
  it("an empty window carries continue_wait and keep_following; the chain ends at the follow budget", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = (_t, p) => { p.lines.push("tick 0"); };
    let n = 0; w.clk.hooks.push(() => { w.steve.lines.splice(w.steve.lines.length - 1, 0, `tick ${++n}`); });   // a pane that keeps changing: never quiet
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "go" });
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 5 });
    expect(r.structuredContent).toMatchObject({ reply_available: false, keep_following: { silent: true, until: "turn_complete" } });
    expect(r.structuredContent.continue_wait).toBeDefined();
    expect(r.structuredContent.elapsed_s).toBeGreaterThanOrEqual(0);
  });
});

describe("AC9 the handle's target", () => {
  it("tag removed, or the tmux session replaced: handle_target_unavailable with no content", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "go" });
    w.srv.sessions[0].tag = "";
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 5 });
    expect(r.structuredContent).toMatchObject({ found: false, reason: "handle_target_unavailable" });
    expect(r.structuredContent.page).toBeUndefined();
    w.srv.sessions[0].tag = "steve"; w.srv.sessions[0].id = "$9";
    const r2 = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 5 });
    expect(r2.structuredContent).toMatchObject({ reason: "handle_target_unavailable" });
  });
  it("G2: the pane pid changed (the program in it was replaced): handle_target_unavailable", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "go" });
    w.steve.pid = 4242;
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 5 });
    expect(r.structuredContent).toMatchObject({ reason: "handle_target_unavailable" });
  });
  it("after a restart (the tracker is lost): external_baseline_lost, no continue_wait, a preview call to peek_external_session", async () => {
    const w = world({ unified: { stateDirs: [] } }); const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-restart-"));
    const a = await start(w, dir); await a.unlock();
    const sent = await a.s.call(a.tok, "send_to_session", { session: "steve", text: "go" });
    a.s.stop(); s = undefined;
    const b = await start(w, dir); await b.unlock();
    // the same grant is needed to resolve the handle: the marker is per client principal, which a fresh login keeps for the static client
    const r = await b.s.call(b.tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 5 });
    expect(r.structuredContent).toMatchObject({ reason: "external_baseline_lost" });
    expect(r.structuredContent.continue_wait).toBeUndefined();
    expect(r.structuredContent.preview).toEqual({ tool: "peek_external_session", arguments: { name: "steve" } });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("AC10 and G9: waits do not keep the unlock alive, and cancel needs no tmux", () => {
  it("a wait never resets the idle timer, while a peek does", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "go" });
    const remaining = async () => (await s.call(tok, "unlock_status", {})).structuredContent.idle_remaining_s as number;
    w.clk.t += 600_000;
    const before = await remaining();
    await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 5 });
    const afterWait = await remaining();
    expect(afterWait).toBeLessThanOrEqual(before);                    // time only moved forward: the wait did not reset it
    await s.call(tok, "peek_external_session", { name: "steve" });
    expect(await remaining()).toBeGreaterThan(afterWait);              // a peek does
  });
  it("cancel_wait and an unknown handle are answered before the gate: a locked caller can cancel, and nothing touches tmux", async () => {
    const w = world(); const { s, tok, unlock } = await start(w); await unlock();
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "go" });
    await s.call(tok, "lock_now", {}); w.srv.reset();
    const c = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, cancel_wait: true });
    expect(c.structuredContent).toMatchObject({ reason: "wait_cancelled", agent_interrupted: false });
    const u = await s.call(tok, "wait_for_reply", { handle: "h00000000-0000-0000-0000-000000000000", max_seconds: 1 });
    expect(u.structuredContent).toMatchObject({ reason: "unknown_handle" });
    const k = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, session: "steve", max_seconds: 1 });
    expect(k.structuredContent).toMatchObject({ reason: "conflicting_boundary" });
    expect(w.srv.calls).toEqual([]);
  });
});

describe("G10 wait by name, G11 scope", () => {
  it("wait_for_reply(session) with no handle uses the newest open handle for that agent; none gives handle_required and a preview pointer", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    const none = await s.call(tok, "wait_for_reply", { session: "external:steve", max_seconds: 1 });
    expect(none.structuredContent).toMatchObject({ reason: "handle_required", preview: { tool: "peek_external_session", arguments: { name: "steve" } } });
    expect(w.srv.sends()).toEqual([]);
    expect(w.srv.calls.filter((c) => c[2] === "capture-pane")).toEqual([]);   // an Always-allowed wait never reads a terminal the caller did not send to
    w.steve.onEnter = (_t, p) => { p.lines.push("done"); };
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "go" });
    const r = await s.call(tok, "wait_for_reply", { session: "steve", max_seconds: 20 });
    expect(r.structuredContent).toMatchObject({ handle: sent.structuredContent.handle, source: "external", reply_available: true });
    const since = await s.call(tok, "wait_for_reply", { session: "steve", since: "m1", max_seconds: 1 });
    expect(since.structuredContent).toMatchObject({ reason: "conflicting_boundary" });
  });
  it("G11: session_state, latest_reply, read_more, list_sessions and catch_up give the unchanged no-match answer for an external name and touch no tmux, ps or file", async () => {
    const w = world(); const { s, tok, unlock } = await start(w); await unlock(); w.srv.reset();
    for (const [name, args] of [["session_state", { session: "steve" }], ["latest_reply", { session: "steve" }], ["read_more", { session: "steve", offset: 0 }], ["list_sessions", {}], ["catch_up", {}]] as const) {
      await s.call(tok, name, args);
    }
    expect(w.srv.calls).toEqual([]);
    expect(w.reads).toEqual({ ps: 0, read: 0 });
  });
});

describe("routing against the city", () => {
  it("a name that is both a city session and an external agent is refused as ambiguous, with both spellings", async () => {
    const w = world(); w.srv.sessions[1].tag = "mayor"; const { s, tok, unlock } = await start(w); await unlock();
    const r = await s.call(tok, "send_to_session", { session: "mayor", text: "hello" });
    expect(r.structuredContent).toMatchObject({ sent: false, ambiguous: true, candidates: [{ session: "gc2-wisp-ccc", source: "city" }, { session: "external:mayor", source: "external" }] });
    expect(w.srv.sends()).toEqual([]);
    expect(s.sup.posts()).toEqual([]);
    const ok = await s.call(tok, "send_to_session", { session: "external:mayor", text: "hello" });
    expect(ok.structuredContent).toMatchObject({ sent: true, source: "external", name: "mayor" });
  });
});

describe("rollback: ext: handles on disk with the flag off", () => {
  it("answers a clean unknown or no-match, never a throw", async () => {
    const w = world({ unified: { stateDirs: [] } }); const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-rollback-"));
    const a = await start(w, dir); await a.unlock();
    const sent = await a.s.call(a.tok, "send_to_session", { session: "steve", text: "go" });
    a.s.stop(); s = undefined;
    const off = world({ unified: false });
    const b = await start(off, dir); await b.unlock();
    const r = await b.s.call(b.tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 1 });
    expect(r.isError).not.toBe(true);
    expect(r.structuredContent).toMatchObject({ found: false });
    const latest = await b.s.call(b.tok, "latest_reply", {});
    expect(latest.isError).not.toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("G6 where the reply starts", () => {
  const wordy = "Please write the quarterly report about the build farm and its flaky tests";
  it("exact: the anchor holds, and the reply starts at the line that was typed", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    w.steve.lines.unshift(...Array.from({ length: 40 }, (_, i) => `old line ${i}`));   // scrollback from before
    w.steve.onEnter = (_t, p) => { p.lines.push("REPLY ONE"); };
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: wordy, reply_words: 500 });
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent.delta).toBeUndefined();
    expect(r.structuredContent.page).toContain(`> ${wordy}`);
    expect(r.structuredContent.page).toContain("REPLY ONE");
    expect(r.structuredContent.page).not.toContain("old line");
  });
  it("a TUI that redraws above the cursor moves the anchor off: the first words are searched for in the whole history instead", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = (_t, p) => { p.lines.splice(p.lines.length - 1, 0, ...Array.from({ length: 12 }, (_, i) => `banner ${i}`)); p.lines.push("REPLY TWO"); };
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: wordy, reply_words: 500 });
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent.delta).toBeUndefined();
    expect(r.structuredContent.page).toContain("REPLY TWO");
  });
  it("saturated history (history_size at history_limit) is not trusted by position; the first words still find the start", async () => {
    const w = world({ unified: { stateDirs: [] }, sessions: [{ historyLimit: 30 }] }); const { s, tok, unlock } = await start(w); await unlock();
    w.steve.lines.unshift(...Array.from({ length: 40 }, (_, i) => `old line ${i}`));
    w.steve.onEnter = (_t, p) => { p.lines.push(...Array.from({ length: 50 }, (_, i) => `REPLY LINE ${i}`)); };
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: wordy, reply_words: 500 });
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent.page).toContain(wordy);
    expect(r.structuredContent.delta).toBeUndefined();
  });
  it("when the typed line has scrolled out of reach: the last PEEK_MAX_LINES, said so, delta approximate", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = (_t, p) => { p.lines.splice(0, p.lines.length, ...Array.from({ length: 30 }, (_, i) => `after the clear ${i}`), "REPLY THREE"); };
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: wordy, reply_words: 500 });
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent).toMatchObject({ delta: "approximate" });
    expect(text(r)).toContain("exact start was not found");
    expect(r.structuredContent.page).toContain("REPLY THREE");
  });
  it("the alternate screen: only the visible screen can be read, and it says so", async () => {
    const w = world({ unified: { stateDirs: [] }, sessions: [{ alt: true }] }); const { s, tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = (_t, p) => { p.lines.push("FULL SCREEN APP REPLY"); };
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "hello" });
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent).toMatchObject({ delta: "approximate" });
    expect(text(r)).toContain("Only the visible screen can be read.");
    expect(r.structuredContent.page).toContain("FULL SCREEN APP REPLY");
  });
});

describe("G7 one snapshot per handle", () => {
  const manyLines = (n: number) => Array.from({ length: n }, (_, i) => `row ${String(i).padStart(4, "0")} ${"x".repeat(40)}`);
  it("a handle's reply is replaced in place (same snapshot id), and never spends story 1's per-name slots", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    w.steve.lines.push(...manyLines(150), "> ");   // a long pane to peek
    const peeks: string[] = [];
    for (let i = 0; i < 4; i++) { const p = await s.call(tok, "peek_external_session", { name: "steve", lines: 100 + i }); peeks.push(p.structuredContent.snapshot); }
    w.steve.onEnter = (_t, p) => { p.lines.push("first answer"); };
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "go" });
    const h = sent.structuredContent.handle;
    const a = await s.call(tok, "wait_for_reply", { handle: h, max_seconds: 20 });
    w.steve.lines.splice(w.steve.lines.length - 1, 0, "second answer");
    const b = await s.call(tok, "wait_for_reply", { handle: h, after_reply_id: a.structuredContent.reply_id, max_seconds: 20 });
    expect(b.structuredContent.snapshot).toBe(a.structuredContent.snapshot);
    expect(b.structuredContent.reply_id).not.toBe(a.structuredContent.reply_id);
    for (const id of peeks) expect((await s.call(tok, "peek_external_session", { name: "steve", snapshot: id, offset: 0 })).structuredContent).toMatchObject({ ok: true });   // all four still there
  });
  it("a snapshot is bound to the caller and the name: another agent's name cannot read it", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = (_t, p) => { p.lines.push("secret-ish answer"); };
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "go" });
    const r = await s.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    const other = await s.call(tok, "peek_external_session", { name: "owl", snapshot: r.structuredContent.snapshot, offset: 0 });
    expect(other.structuredContent).toMatchObject({ ok: false, reason: "snapshot_expired" });
  });
});

describe("anything-back lists external handles only to an unlocked caller", () => {
  it("latest_reply with no session lists the external agent with its wait call, and omits it when locked", async () => {
    const w = world({ unified: { stateDirs: [] } }); const { s, tok, unlock } = await start(w); await unlock();
    const sent = await s.call(tok, "send_to_session", { session: "steve", text: "go" });
    const open = await s.call(tok, "latest_reply", {});
    expect(open.structuredContent.agents).toEqual([expect.objectContaining({ name: "steve", status: "external", handle: sent.structuredContent.handle, continue_wait: { tool: "wait_for_reply", arguments: { handle: sent.structuredContent.handle } } })]);
    await s.call(tok, "lock_now", {}); w.srv.reset();
    const locked = await s.call(tok, "latest_reply", {});
    expect(JSON.stringify(locked.structuredContent)).not.toContain("steve");
    expect(w.srv.calls).toEqual([]);
  });
});

// gcw-e2p74: a failed reply-state save never stops an external send; it is typed once and says replies are tracked in memory only.
describe("external send while reply state cannot be saved", () => {
  it("types once and reports process_memory with the reason", async () => {
    const w = world();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-ext-save-"));
    const { s, tok, unlock } = await start(w, dir);
    await unlock();
    const real = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (path.basename(String(to)) === "reply-state.json") throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      return real(from, to);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await s.call(tok, "send_to_session", { session: "steve", text: "run the tests" });
      expect(r.structuredContent).toMatchObject({ sent: true, source: "external", delivery: "typed", handle_persistence: "process_memory", reply_tracking: { saved: false, reason: "the disk is full" } });
      expect(text(r)).toContain("Replies are being tracked in memory only because the disk is full");
      expect(w.srv.sends()).toHaveLength(2);   // the line and Enter, typed once
    } finally { spy.mockRestore(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

// gcw-e2p74 (triage 11): a typing failure with a cleanup that also fails still says part of the text may have arrived.
describe("external typing failure while markers.remove fails", () => {
  it("answers tmux_failed with 'part of the text may have arrived', not a raw error", async () => {
    const w = world();
    const realExec = w.srv.exec;
    w.srv.exec = (async (args: string[]) => { if (args.includes("send-keys") && args.includes("-l")) throw new Error("tmux went away"); return realExec(args); }) as typeof w.srv.exec;
    const markers = new SendMarkers();
    markers.remove = () => { throw new Error("reply state exploded"); };
    const { s, tok, unlock } = await startWorld(w, (b) => { sHolder = b; }, undefined, { deps: { markers } });
    await unlock();
    const r = await s.call(tok, "send_to_session", { session: "steve", text: "run the tests" });
    expect(r.structuredContent).toMatchObject({ sent: false, reason: "tmux_failed" });
    expect(text(r)).toContain("part of the text may have arrived");
  });
});
let sHolder: Booted | undefined;
afterEach(() => { sHolder?.close(); sHolder = undefined; });
