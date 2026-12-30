// GC_MCP_EXTERNAL_REPLY_SOURCE=transcript, end to end through the real app: an agent on tmux's alternate screen, a provider state file, and a SYNTHETIC Claude transcript in an
// in-memory filesystem. Nothing here is, or is derived from, a real transcript.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { totp } from "../src/stepup.js";
import { GPT, GPT_CB, type Booted } from "./fixtures/e2e.js";
import { SID, assistant, jsonl, prompt, queued, text as block, thinking, toolUse, turn, turnEnd, type Ctx } from "./fixtures/claude-transcript.js";
import { SECRET, startWorld, text, world, type W } from "./fixtures/external-world.js";

const dirs: string[] = [];
let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
const start = (w: W, extra: Parameters<typeof startWorld>[3] = {}, dir?: string) => startWorld(w, (b) => { s = b; }, dir, extra);
const w0 = () => world({ transcript: true, sessions: [{ alt: true }] });
const PARA = (i: number) => `Paragraph ${String(i).padStart(3, "0")} of the draft: ${"the quick brown fox jumps over the lazy dog ".repeat(2).trim()}.`;
const DRAFT = Array.from({ length: 480 }, (_, i) => PARA(i)).join("\n\n");   // about 40k characters

/** A fake Claude Code on the alternate screen: busy on Enter, appends its transcript, idle two seconds later. */
function claude(w: W, o: { reply?: string; tools?: boolean; withEnd?: boolean; endTurn?: boolean; records?: (c: Ctx, typed: string) => string[] } = {}) {
  w.steve.onEnter = (typed, p) => {
    w.agentState("busy");
    const c: Ctx = { at: w.clk.t };
    w.tr.append(o.records ? o.records(c, typed) : turn(c, typed, o.reply ?? DRAFT, { tools: o.tools, withEnd: o.withEnd, endTurn: o.endTurn }));
    p.lines.push("(the alternate screen redraws)");
    const doneAt = w.clk.t + 2000; let done = false;
    w.clk.hooks.push((t) => { if (!done && t >= doneAt) { done = true; w.agentState("idle", doneAt); } });
  };
}
const waitAll = async (b: Booted, tok: string, handle: string) => {
  const r = await b.call(tok, "wait_for_reply", { handle, max_seconds: 20 });
  const sc = r.structuredContent;
  let pages = String(sc.page ?? ""), offset = sc.next_offset as number, done = sc.done as boolean, guard = 0;
  while (sc.snapshot && !done && guard++ < 100) {
    const p = await b.call(tok, "peek_external_session", { name: "steve", snapshot: sc.snapshot, offset });
    pages += ` ${p.structuredContent.pane}`; offset = p.structuredContent.next_offset; done = p.structuredContent.done;
  }
  return { r, sc, all: pages };
};
const audit = (b: Booted) => b.audit().filter((e) => e.kind === "write" && e.intent === "external_peek");

describe("AC2 a 40k reply on the alternate screen is read whole from the transcript", () => {
  it("wait + peek paging: every paragraph, reply_source transcript, no delta, and the page is not the screen", async () => {
    const w = w0(); claude(w);
    const { s: b, tok, unlock } = await start(w); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "write the full draft" });
    const { sc, all } = await waitAll(b, tok, sent.structuredContent.handle);
    expect(sc).toMatchObject({ turn_complete: true, turn_end_evidence: "provider_idle", reply_source: "transcript", total_chars: DRAFT.length });
    expect(sc.delta).toBeUndefined();
    expect(sc.reply_source_fallback).toBeUndefined();
    for (let i = 0; i < 480; i++) expect(all).toContain(`Paragraph ${String(i).padStart(3, "0")} of the draft`);
    expect(all).not.toContain("alternate screen redraws");
    expect(audit(b).find((e) => e.result === "wait_reply")).toMatchObject({ reply_source: "transcript" });
    expect(JSON.stringify(b.audit())).not.toContain("quick brown fox");   // the audit carries the source, never text
  });
  it("a short reply within the voice budget comes whole, from the transcript", async () => {
    const w = w0(); claude(w, { reply: "Done: all 42 tests pass." });
    const { s: b, tok, unlock } = await start(w); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "run them", voice: true });
    const r = await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent).toMatchObject({ reply_source: "transcript", done: true, speak_as_is: true });
    expect(text(r)).toContain("Done: all 42 tests pass.");
  });
  it("the reply is redacted before it is kept or spoken", async () => {
    const w = w0(); claude(w, { reply: `The key is ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4"} and that is all.` });
    const { s: b, tok, unlock } = await start(w); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "what is the key", reply_words: 100 });
    const r = await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(JSON.stringify(r)).not.toContain("ghp_A1b2");
    expect(r.structuredContent.reply_source).toBe("transcript");
  });
});

describe("AC3 tool-call turns", () => {
  it("only the text blocks, in order: no thinking, no tool input, no tool output, anywhere in the result or the pages", async () => {
    const w = w0(); claude(w, { reply: "FINAL ANSWER", tools: true });
    const { s: b, tok, unlock } = await start(w); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "check it", reply_words: 100 });
    const { r, all } = await waitAll(b, tok, sent.structuredContent.handle);
    expect(r.structuredContent.page).toBe("Let me look.\n\nFINAL ANSWER");
    expect(JSON.stringify([r, all])).not.toMatch(/PRIVATE THINKING|SECRET-TOOL/);
  });
});

describe("AC4 every failure falls back to the terminal, with its reason", () => {
  type Setup = (w: W) => void;
  const cases: [string, string, Setup][] = [
    ["no transcript file", "not_found", (w) => { w.tr.files.clear(); w.tr.dirs.delete("/state/projects/-work-project"); }],
    ["a symlinked slug directory", "symlink", (w) => { w.tr.dirs.set("/state/projects/-work-project", { uid: 1000, symlink: true }); }],
    ["a symlinked transcript file", "symlink", (w) => { for (const f of w.tr.files.values()) f.symlink = true; }],
    ["a file owned by someone else", "foreign_owner", (w) => { for (const f of w.tr.files.values()) f.uid = 0; }],
    ["an anchor beyond 16 MiB", "anchor_not_found", (w) => { w.tr.append(Array.from({ length: 17 }, () => JSON.stringify({ type: "attachment", sessionId: SID, attachment: { type: "hook", pad: "x".repeat(1024 * 1024 - 80) } }))); }],
    ["bad JSON throughout", "anchor_not_found", (w) => { for (const f of w.tr.files.values()) f.data = Buffer.from('{"type":"user" garbage\n{"type":"assistant" more garbage\n'); }],
    ["the time budget", "budget", (w) => { w.tr.hooks.onRead = () => { w.clk.t += 5000; }; }],
  ];
  for (const [name, reason, setup] of cases) {
    it(`${name}: reply_source terminal, reply_source_fallback ${reason}, the visible screen comes back, nothing from the file`, async () => {
      const w = w0(); claude(w, { reply: "TRANSCRIPT ONLY TEXT" });
      const { s: b, tok, unlock } = await start(w); await unlock();
      const sent = await b.call(tok, "send_to_session", { session: "steve", text: "go" });
      setup(w);
      const r = await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
      expect(r.structuredContent).toMatchObject({ turn_complete: true, reply_source: "terminal", reply_source_fallback: reason, delta: "approximate" });
      expect(r.structuredContent.last_reply).toEqual({ tool: "peek_external_session", arguments: { name: "steve" } });
      expect(JSON.stringify(r)).not.toContain("TRANSCRIPT ONLY TEXT");
      expect(audit(b).find((e) => e.result === "wait_reply")).toMatchObject({ reply_source: "terminal", reply_source_fallback: reason });
    });
  }
  it("no turn end written (and no end_turn): read again three times 300 ms apart, then turn_end_not_written", async () => {
    const w = w0(); claude(w, { withEnd: false, endTurn: false });
    const { s: b, tok, unlock } = await start(w); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "go" });
    const before = w.tr.opened.n;
    const r = await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent).toMatchObject({ reply_source: "terminal", reply_source_fallback: "turn_end_not_written" });
    expect(w.tr.opened.n - before).toBe(4);            // the first look and three re-reads
  });
  it("a turn with no text block is no_text", async () => {
    const w = w0(); claude(w, { records: (c, typed) => [prompt(c, typed), assistant({ at: c.at + 1 }, thinking("hm")), assistant({ at: c.at + 2 }, toolUse("Bash", { command: "ls" }), { stop: "tool_use" }), turnEnd({ at: c.at + 3 })] });
    const { s: b, tok, unlock } = await start(w); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "go" });
    const r = await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent).toMatchObject({ reply_source: "terminal", reply_source_fallback: "no_text" });
  });
});

describe("AC5 and AC6: terminal_quiet and locked callers never read a transcript", () => {
  it("terminal_quiet reads no transcript (and carries no fallback reason: nothing was tried)", async () => {
    const w = world({ transcript: true, sessions: [{ alt: true }] }); const { s: b, tok, unlock } = await start(w); await unlock();
    w.agentState("idle", w.clk.t - 5000);              // a stale idle file: never a provider turn end
    w.steve.onEnter = (_t, p) => { p.lines.push("the screen changed"); };
    w.tr.append(turn({ at: w.clk.t }, "go", "NEVER READ"));
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "go" });
    w.tr.calls.length = 0;
    const r = await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent).toMatchObject({ turn_end_evidence: "terminal_quiet", reply_source: "terminal" });
    expect(r.structuredContent.reply_source_fallback).toBeUndefined();
    expect(w.tr.calls).toEqual([]);
    expect(JSON.stringify(r)).not.toContain("NEVER READ");
  });
  it("locked, and with the kill switch on: no open, readdir, lstat or realpath call", async () => {
    const w = w0(); claude(w);
    const { s: b, tok, unlock } = await start(w, {}, (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-tr-")); dirs.push(d); return d; })()); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "go" });
    await b.call(tok, "lock_now", {});
    w.tr.calls.length = 0;
    const locked = await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 5 });
    expect(locked.structuredContent).toMatchObject({ allowed: false, reason: "not_unlocked" });
    const peek = await b.call(tok, "peek_external_session", { name: "steve" });
    expect(peek.structuredContent).toMatchObject({ ok: false });
    expect(w.tr.calls).toEqual([]);
    await unlock();
    fs.writeFileSync(path.join(dirs[0], "WRITES_DISABLED"), "");
    const off = await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 5 });
    expect(off.structuredContent).toMatchObject({ reason: "writes_disabled" });
    expect(w.tr.calls).toEqual([]);
  });
});

describe("T1 a plain peek of an alternate-screen pane reads its last finished reply", () => {
  const settled = async (w: W, text = "THE LAST FULL REPLY") => { claude(w, { reply: text }); };
  it("returns the screen, a pointer with a REAL snapshot id, and the pages read from it; the same id while the reply is unchanged", async () => {
    const w = w0(); await settled(w, DRAFT);
    const { s: b, tok, unlock } = await start(w); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "write the draft" });
    await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    const p1 = await b.call(tok, "peek_external_session", { name: "steve" });
    const lr = p1.structuredContent.last_reply;
    expect(lr).toMatchObject({ tool: "peek_external_session", arguments: { name: "steve", offset: 0 } });
    expect(lr.arguments.snapshot).toMatch(/^[0-9a-f-]{36}$/);
    expect(text(p1)).toContain(`To read its last full reply, call peek_external_session with name steve, snapshot ${lr.arguments.snapshot}, offset 0.`);
    const p2 = await b.call(tok, "peek_external_session", { name: "steve" });
    expect(p2.structuredContent.last_reply.arguments.snapshot).toBe(lr.arguments.snapshot);   // the same slot, the same id
    let got = "", offset = 0, done = false, guard = 0;
    while (!done && guard++ < 100) { const pg = await b.call(tok, "peek_external_session", { name: "steve", snapshot: lr.arguments.snapshot, offset }); got += ` ${pg.structuredContent.pane}`; offset = pg.structuredContent.next_offset; done = pg.structuredContent.done; }
    for (let i = 0; i < 480; i++) expect(got).toContain(`Paragraph ${String(i).padStart(3, "0")} of the draft`);
  });
  it("a new reply replaces the slot with a new id, and the slot spends none of the four per-name snapshots", async () => {
    const w = w0(); await settled(w, "FIRST REPLY");
    const { s: b, tok, unlock } = await start(w); await unlock();
    w.steve.lines.push(...Array.from({ length: 80 }, (_, i) => `row ${i} ${"x".repeat(60)}`), "> ");
    const peeks: string[] = [];
    for (let i = 0; i < 4; i++) peeks.push((await b.call(tok, "peek_external_session", { name: "steve", lines: 100 + i })).structuredContent.snapshot);
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "one" });
    await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    const a = (await b.call(tok, "peek_external_session", { name: "steve" })).structuredContent.last_reply.arguments.snapshot;
    w.clk.t += 5000; claude(w, { reply: "SECOND REPLY" });
    const sent2 = await b.call(tok, "send_to_session", { session: "steve", text: "two" });
    await b.call(tok, "wait_for_reply", { handle: sent2.structuredContent.handle, max_seconds: 20 });
    const bId = (await b.call(tok, "peek_external_session", { name: "steve" })).structuredContent.last_reply.arguments.snapshot;
    expect(bId).not.toBe(a);
    expect((await b.call(tok, "peek_external_session", { name: "steve", snapshot: bId, offset: 0 })).structuredContent.pane).toContain("SECOND REPLY");
    expect((await b.call(tok, "peek_external_session", { name: "steve", snapshot: a, offset: 0 })).structuredContent).toMatchObject({ reason: "snapshot_expired" });
    for (const id of peeks) expect((await b.call(tok, "peek_external_session", { name: "steve", snapshot: id, offset: 0 })).structuredContent).toMatchObject({ ok: true });
  });
  it("another principal cannot page it", async () => {
    const w = w0(); await settled(w, "PRIVATE LAST REPLY");
    const { s: b, tok, unlock } = await start(w); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "go" });
    await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    const id = (await b.call(tok, "peek_external_session", { name: "steve" })).structuredContent.last_reply.arguments.snapshot;
    const other = (await b.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token;
    await b.call(other, "unlock", { code: totp(SECRET, Math.floor(w.clk.t / 1000)) });
    const r = await b.call(other, "peek_external_session", { name: "steve", snapshot: id, offset: 0 });
    expect(r.structuredContent).toMatchObject({ ok: false, reason: "snapshot_expired" });
    expect(JSON.stringify(r)).not.toContain("PRIVATE LAST REPLY");
  });
  it("on failure the peek is unchanged plus last_reply_unavailable; with no provider file it is exactly the old peek", async () => {
    const w = w0(); claude(w);
    const { s: b, tok, unlock } = await start(w); await unlock();
    w.agentState("idle");                              // a provider ref, but no transcript at all
    const p = await b.call(tok, "peek_external_session", { name: "steve" });
    expect(p.structuredContent).toMatchObject({ ok: true, last_reply_unavailable: "not_found" });
    expect(p.structuredContent.last_reply).toBeUndefined();
    w.files.clear();
    const bare = await b.call(tok, "peek_external_session", { name: "steve" });
    expect(bare.structuredContent.last_reply_unavailable).toBeUndefined();
    expect(bare.structuredContent.last_reply).toBeUndefined();
  });
  it("T10: a lock landing during the peek's capture: no transcript call follows and no last reply is offered", async () => {
    const w = w0(); claude(w);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-trl-")); dirs.push(dir);
    let armed = false;
    const orig = w.procs.readState;
    w.procs.readState = async (p: string) => { if (armed) fs.writeFileSync(path.join(dir, "STEPUP_LOCK"), ""); return orig(p); };
    const { s: b, tok, unlock } = await start(w, {}, dir); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "go" });
    await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    w.tr.calls.length = 0; armed = true;
    const p = await b.call(tok, "peek_external_session", { name: "steve" });
    expect(p.structuredContent.ok).toBe(true);
    expect(p.structuredContent.last_reply).toBeUndefined();
    expect(p.structuredContent.last_reply_unavailable).toBeUndefined();
    expect(w.tr.calls).toEqual([]);
  });
  it("a pane that is not on the alternate screen gets no pointer, and the switch terminal never reads a transcript", async () => {
    const plain = world({ transcript: true }); claude(plain);
    const a = await start(plain); await a.unlock(); plain.agentState("idle");
    expect((await a.s.call(a.tok, "peek_external_session", { name: "steve" })).structuredContent.last_reply).toBeUndefined();
    s!.close(); s = undefined;
    const term = world({ sessions: [{ alt: true }] });
    const b = await start(term); await b.unlock(); term.agentState("idle");
    const r = await b.s.call(b.tok, "peek_external_session", { name: "steve" });
    expect(r.structuredContent.last_reply).toBeUndefined();
    expect(term.tr.calls).toEqual([]);
  });
});

describe("AC8 and T2/T3/T4/T9", () => {
  it("a changed sessionId in the state file is followed; records of another sessionId are ignored", async () => {
    const w = w0(); const OTHER = "99999999-9999-4999-8999-999999999999";
    w.steve.onEnter = (typed, p) => {
      w.agentState("busy", w.clk.t, { sessionId: OTHER });            // the agent started a new conversation
      w.tr.append([prompt({ at: w.clk.t, sessionId: OTHER }, typed), assistant({ at: w.clk.t + 1, sessionId: OTHER }, block("NEW CONVERSATION ANSWER"), { stop: "end_turn" }), turnEnd({ at: w.clk.t + 2, sessionId: OTHER })], OTHER);
      w.tr.append([prompt({ at: w.clk.t }, typed), assistant({ at: w.clk.t + 1 }, block("OLD CONVERSATION"), { stop: "end_turn" }), turnEnd({ at: w.clk.t + 2 })]);
      p.lines.push("redraw");
      const at = w.clk.t + 2000; let done = false; w.clk.hooks.push((t) => { if (!done && t >= at) { done = true; w.agentState("idle", at, { sessionId: OTHER }); } });
    };
    const { s: b, tok, unlock } = await start(w); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "go", reply_words: 100 });
    const r = await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent).toMatchObject({ reply_source: "transcript", page: "NEW CONVERSATION ANSWER" });
  });
  it("identical text sent twice: two handles, each reads its own turn", async () => {
    const w = w0(); let n = 0;
    claude(w, { records: (c, typed) => turn(c, typed, `ANSWER NUMBER ${++n}`) });
    const { s: b, tok, unlock } = await start(w); await unlock();
    const h1 = (await b.call(tok, "send_to_session", { session: "steve", text: "same words", reply_words: 100 })).structuredContent.handle;
    const r1 = await b.call(tok, "wait_for_reply", { handle: h1, max_seconds: 20 });
    w.clk.t += 60_000; w.agentState("idle", w.clk.t - 59_000);
    const h2 = (await b.call(tok, "send_to_session", { session: "steve", text: "same words", reply_words: 100, repeat: true })).structuredContent.handle;
    const r2 = await b.call(tok, "wait_for_reply", { handle: h2, max_seconds: 20 });
    expect(r1.structuredContent.page).toBe("ANSWER NUMBER 1");
    expect(r2.structuredContent.page).toBe("ANSWER NUMBER 2");
    expect(r2.structuredContent.reply_id).not.toBe(r1.structuredContent.reply_id);
  });
  it("a message queued mid-turn is anchored through its queued_command record", async () => {
    const w = w0();
    claude(w, { records: (c, typed) => [prompt({ at: c.at - 30_000 }, "an earlier long job"), assistant({ at: c.at - 20_000 }, block("working"), { id: "e" }), queued(c, typed), assistant({ at: c.at + 1000 }, block("BOTH DONE"), { id: "f", stop: "end_turn" }), turnEnd({ at: c.at + 2000 })] });
    const { s: b, tok, unlock } = await start(w); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "also this one", reply_words: 100 });
    const r = await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent).toMatchObject({ reply_source: "transcript" });
    expect(r.structuredContent.page).toContain("BOTH DONE");
  });
  it("a read that found a written turn end is cached for the handle's life: no second open, on a retry, a later wait or the notice path", async () => {
    const w = w0(); claude(w, { reply: "CACHED ANSWER" });
    const { s: b, tok, unlock } = await start(w); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "go", reply_words: 100 });
    const h = sent.structuredContent.handle;
    const first = await b.call(tok, "wait_for_reply", { handle: h, max_seconds: 20 });
    const opened = w.tr.opened.n;
    expect(opened).toBe(1);
    const retry = await b.call(tok, "wait_for_reply", { handle: h, max_seconds: 20 });
    expect(retry.structuredContent.reply_id).toBe(first.structuredContent.reply_id);
    const again = await b.call(tok, "wait_for_reply", { handle: h, after_reply_id: first.structuredContent.reply_id, max_seconds: 1 });
    expect(again.structuredContent.reply_available).toBe(false);
    expect(w.tr.opened.n).toBe(opened);
    expect(retry.structuredContent.reply_source).toBe("transcript");   // the retry reports the source stored with the reply
  });
});

describe("notices: the same reply_id as the wait, and no text stored", () => {
  it("the notice item's ref equals the wait's reply_id; nothing from the transcript is in notice-state.json", async () => {
    const w = world({ transcript: true, sessions: [{ alt: true }], paced: true }); claude(w, { reply: "NOTICE TEST ANSWER" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-trn-")); dirs.push(dir);
    const { s: b, tok, unlock } = await start(w, { noticeStateFile: path.join(dir, "notice-state.json"), deps: { attentionNotices: true } }, dir); await unlock();
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "go", reply_words: 100 });
    const probe = async () => { w.clk.t += 11_000; return b.call(tok, "list_sessions", {}); };
    w.clk.t += 1000; w.agentState("idle", w.clk.t);
    await probe();
    const n = await probe();
    const item = n.structuredContent.notices?.[0];
    expect(item).toMatchObject({ source: "external", summary: "" });
    const r = await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent.reply_id).toBe(item.ref);
    expect(w.tr.opened.n).toBe(1);
    expect(fs.readFileSync(path.join(dir, "notice-state.json"), "utf8")).not.toContain("NOTICE TEST ANSWER");
  });
});
