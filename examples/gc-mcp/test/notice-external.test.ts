// Attention notices for external agents (GC_MCP_EXTERNAL_UNIFIED + GC_MCP_ATTENTION_NOTICES): one content-free item per answer, only to an unlocked caller,
// never on its own agent's results, marked seen by a peek or a final wait, and the unheard EARLIER answer kept when a newer send supersedes it.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Booted } from "./fixtures/e2e.js";
import { totp } from "../src/stepup.js";
import { GPT, GPT_CB } from "./fixtures/e2e.js";
import { LONG, SECRET, STATE, startWorld, text, world, type W } from "./fixtures/external-world.js";

const dirs: string[] = [];
let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

async function start(w: W, extra: { midWait?: boolean; dir?: string; catchUp?: boolean } = {}) {
  const dir = extra.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-notice-ext-")); if (!extra.dir) dirs.push(dir);
  const noticeFile = path.join(dir, "notice-state.json");
  const r = await startWorld(w, (b) => { s = b; }, dir, { noticeStateFile: noticeFile, ...(extra.catchUp ? { catchUpStateFile: path.join(dir, "catch-up-state.json") } : {}),
    deps: { attentionNotices: true, ...(extra.midWait ? { noticesMidWait: true } : {}), ...(extra.catchUp ? { catchUpOn: true } : {}) } });
  return { ...r, noticeFile, dir };
}
/** One unrelated read, 11 s after the last (past the notice cache), and what it carried. */
const probe = async (w: W, tok: string) => { w.clk.t += 11_000; const r = await s!.call(tok, "list_sessions", {}); return { text: r.content[0].text, notices: r.structuredContent.notices as any[] | undefined, r }; };
const finished = (w: W, lines = ["done"]) => (_t: string, p: { lines: string[] }) => { w.agentState("busy"); p.lines.push(...lines); };

describe("an external answer becomes one content-free item", () => {
  it("provider_idle: announced once, to an unlocked caller, with the wait call; no pane text is stored", async () => {
    const w = world({ paced: true }); const { tok, unlock, noticeFile } = await start(w); await unlock();
    w.steve.onEnter = finished(w, LONG);
    const sent = await s!.call(tok, "send_to_session", { session: "steve", text: "write it" });
    w.clk.t += 1000; w.agentState("idle", w.clk.t);
    expect((await probe(w, tok)).notices).toBeUndefined();            // first idle observation: not yet confirmed
    const n = await probe(w, tok);
    expect(n.text).toBe(`Attention: steve answered. Call wait_for_reply with handle ${sent.structuredContent.handle}.`);
    expect(n.notices).toEqual([expect.objectContaining({ kind: "answered", source: "external", session: "ext:ken:1:steve", handle: sent.structuredContent.handle, summary: "" })]);
    expect((await probe(w, tok)).notices).toBeUndefined();            // once
    const stored = fs.readFileSync(noticeFile, "utf8");
    expect(stored).not.toContain("paragraph");
    expect(stored).toContain('"source":"external"');
  });
  it("terminal_quiet says the terminal has gone quiet, not that it answered", async () => {
    const w = world({ unified: { stateDirs: [] }, paced: true }); const { tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = (_t, p) => { p.lines.push("thinking..."); };
    await s!.call(tok, "send_to_session", { session: "steve", text: "go" });
    w.clk.t += 7000;
    const n = await probe(w, tok);
    expect(n.text).toMatch(/^Attention: steve's terminal has gone quiet\. Call wait_for_reply with handle h/);
    expect(n.notices![0].quiet).toBe(true);
  });
  it("only an unlocked caller: locked, nothing is looked at (no tmux, ps or file) and nothing is said; unlocked again, it is", async () => {
    const w = world({ paced: true }); const { tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = finished(w);
    await s!.call(tok, "send_to_session", { session: "steve", text: "go" });
    await s!.call(tok, "lock_now", {});
    w.clk.t += 1000; w.agentState("idle", w.clk.t);
    w.srv.reset(); w.reads.ps = w.reads.read = 0;
    for (let i = 0; i < 3; i++) expect((await probe(w, tok)).notices).toBeUndefined();
    expect(w.srv.calls).toEqual([]);
    expect(w.reads).toEqual({ ps: 0, read: 0 });
    await unlock();
    await probe(w, tok);
    const n = await probe(w, tok);
    expect(n.notices?.[0]).toMatchObject({ source: "external" });
  });
  it("never on its own agent's results: the wait that delivers the answer carries no notice, and the item is seen", async () => {
    const w = world({ paced: true }); const { tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = finished(w, ["the answer"]);
    const sent = await s!.call(tok, "send_to_session", { session: "steve", text: "go" });
    w.clk.t += 1000; w.agentState("idle", w.clk.t);
    await probe(w, tok);
    w.clk.t += 11_000;
    const waited = await s!.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 5 });
    expect(waited.structuredContent).toMatchObject({ turn_complete: true });
    expect(waited.structuredContent.notices).toBeUndefined();
    expect((await probe(w, tok)).notices).toBeUndefined();            // reading it made it seen
  });
  it("a successful peek of the agent marks its items seen", async () => {
    const w = world({ paced: true }); const { tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = finished(w); w.owl.onEnter = finished(w);
    await s!.call(tok, "send_to_session", { session: "steve", text: "go" });
    await s!.call(tok, "send_to_session", { session: "owl", text: "go" });
    w.clk.t += 1000; w.agentState("idle", w.clk.t);
    await probe(w, tok);
    const first = await probe(w, tok);
    expect(first.notices).toBeDefined();
    const other = first.notices![0].session.endsWith("steve") ? "owl" : "steve";
    await s!.call(tok, "peek_external_session", { name: other });
    expect((await probe(w, tok)).notices).toBeUndefined();
  });
});

describe("AC12 (external): a superseded, undelivered answer is kept and announced once", () => {
  it("a newer send to the same agent keeps the earlier output, announced on the first later result as 'answered your earlier message', readable from its snapshot", async () => {
    const w = world({ unified: { stateDirs: [] }, paced: true }); const { tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = (typed, p) => { p.lines.push(typed.includes("first") ? "EARLIER ANSWER TEXT" : "later working"); };
    const one = await s!.call(tok, "send_to_session", { session: "steve", text: "first question" });
    w.clk.t += 7000;                                   // the terminal has gone quiet: an answer nobody heard
    const two = await s!.call(tok, "send_to_session", { session: "steve", text: "second question" });
    expect(two.structuredContent.handle).not.toBe(one.structuredContent.handle);
    // it rides the newer send's own result: its own agent, but an earlier answer
    const note = two.content[0].text;
    expect(note).toMatch(/^Attention: steve's terminal went quiet after your earlier message; it has not been read out\. Read it with peek_external_session, name steve, snapshot [0-9a-f-]{36}, offset 0\./);
    const snap = /snapshot ([0-9a-f-]{36})/.exec(note)![1];
    const page = await s!.call(tok, "peek_external_session", { name: "steve", snapshot: snap, offset: 0 });
    expect(page.structuredContent.pane).toContain("EARLIER ANSWER TEXT");
    expect((await probe(w, tok)).text).not.toContain("earlier message");   // once (the newer send's own quiet terminal may be news, but not the earlier answer again)
  });
});

describe("mid-wait", () => {
  it("GC_MCP_NOTICES_MID_WAIT=1: an external keep_following result carries another agent's notice and keeps continue_wait; off, it does not", async () => {
    for (const midWait of [true, false]) {
      const w = world({ unified: { stateDirs: [] }, paced: true }); const { tok, unlock } = await start(w, { midWait }); await unlock();
      w.owl.onEnter = (_t, p) => { p.lines.push("owl done"); };
      w.steve.onEnter = (_t, p) => { p.lines.push("tick"); };
      let n = 0; w.clk.hooks.push(() => { w.steve.lines.splice(w.steve.lines.length - 1, 0, `tick ${++n}`); });   // steve keeps changing: never quiet
      await s!.call(tok, "send_to_session", { session: "owl", text: "go" });
      const sent = await s!.call(tok, "send_to_session", { session: "steve", text: "go" });
      w.clk.t += 11_000;
      const r = await s!.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 1 });
      expect(r.structuredContent.continue_wait).toBeDefined();
      expect(r.structuredContent.keep_following).toBeDefined();
      if (midWait) { expect(text(r)).toMatch(/^Attention: owl's terminal has gone quiet\./); expect(r.structuredContent.notices?.[0]).toMatchObject({ source: "external" }); }
      else expect(r.structuredContent.notices).toBeUndefined();
      s!.close(); s = undefined;
    }
  });
});

/** Two agents have answered: the first probe announces one, the other stays unannounced (and unseen). */
async function twoAnswered(w: W, extra: { dir?: string } = {}) {
  const r = await start(w, { catchUp: true, ...extra }); await r.unlock();
  w.steve.onEnter = finished(w); w.owl.onEnter = finished(w);
  await s!.call(r.tok, "send_to_session", { session: "steve", text: "go" });
  await s!.call(r.tok, "send_to_session", { session: "owl", text: "go" });
  w.clk.t += 1000; w.agentState("idle", w.clk.t);
  await probe(w, r.tok);
  const first = await probe(w, r.tok);
  expect(first.notices?.[0]?.source).toBe("external");
  return r;
}
const mentionsExternal = (v: unknown) => /ext:|steve|owl|external/i.test(JSON.stringify(v));

describe("a locked caller is told nothing about external answers (whos_next, catch_up)", () => {
  it("locked: whos_next and catch_up leave the unannounced external item alone; unlocked again, whos_next says it", async () => {
    const w = world({ paced: true }); const { tok, unlock } = await twoAnswered(w);
    await s!.call(tok, "lock_now", {});
    w.srv.reset();
    const next = await s!.call(tok, "whos_next", {});
    expect(next.structuredContent.notices).toEqual([]);
    expect(mentionsExternal(next.content)).toBe(false);
    const catchUp = await s!.call(tok, "catch_up", { format: "text" });
    expect(mentionsExternal(catchUp.structuredContent?.sections?.needs_you)).toBe(false);
    expect(w.srv.calls).toEqual([]);
    await unlock();
    w.clk.t += 11_000;
    const later = await s!.call(tok, "whos_next", {});
    expect(later.structuredContent.notices[0]).toMatchObject({ source: "external" });   // it was not marked seen while locked
  });
  it("catch_up lists it for an unlocked caller", async () => {
    const w = world({ paced: true }); const { tok } = await twoAnswered(w);
    const catchUp = await s!.call(tok, "catch_up", { format: "text" });
    expect(JSON.stringify(catchUp.structuredContent?.sections?.needs_you)).toMatch(/ext:ken/);
  });
  it("flag off after a rollback: the stored external item is invisible to whos_next and catch_up, and stays unseen", async () => {
    const w = world({ paced: true }); const first = await twoAnswered(w);
    const dir = first.dir; s!.stop(); s = undefined;
    const off = world({ unified: false, paced: true });
    const { tok, unlock } = await start(off, { dir, catchUp: true }); await unlock();
    const next = await s!.call(tok, "whos_next", {});
    expect(next.structuredContent.notices).toEqual([]);
    expect(mentionsExternal(next.content)).toBe(false);
    const catchUp = await s!.call(tok, "catch_up", { format: "text" });
    expect(mentionsExternal(catchUp.structuredContent?.sections?.needs_you)).toBe(false);
    expect(fs.readFileSync(path.join(dir, "notice-state.json"), "utf8")).toMatch(/"source":"external"/);
  });
});

describe("the kill switch, a lock mid-window, and another principal", () => {
  it("writes switched off with a live unlock: a wait, a name wait and the notice refresh touch no tmux, ps or file", async () => {
    const w = world({ paced: true }); const { tok, unlock, dir } = await start(w); await unlock();
    w.steve.onEnter = finished(w);
    const sent = await s!.call(tok, "send_to_session", { session: "steve", text: "go" });
    fs.writeFileSync(path.join(dir, "WRITES_DISABLED"), "");
    w.srv.reset(); w.reads.ps = w.reads.read = 0;
    const waited = await s!.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 2 });
    expect(waited.structuredContent).toMatchObject({ ok: false, reason: "writes_disabled" });
    await s!.call(tok, "wait_for_reply", { session: "steve", max_seconds: 1 });
    await probe(w, tok); await probe(w, tok);
    expect(w.srv.calls).toEqual([]);
    expect(w.reads).toEqual({ ps: 0, read: 0 });
  });
  it("a lock landing mid-window ends the wait as Locked and hands out nothing", async () => {
    const w = world({ unified: { stateDirs: [] }, paced: true }); const { tok, unlock, dir } = await start(w); await unlock();
    w.steve.onEnter = (_t, p) => { p.lines.push("a secret answer"); };
    const sent = await s!.call(tok, "send_to_session", { session: "steve", text: "go" });
    w.clk.hooks.push((t) => { if (t > w.clk.t - 1 && w.clk.t > 0) fs.writeFileSync(path.join(dir, "STEPUP_LOCK"), ""); });   // the lock file lands as soon as the wait starts to sleep
    const r = await s!.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(r.structuredContent).toMatchObject({ allowed: false, reason: "not_unlocked" });
    expect(JSON.stringify(r)).not.toContain("secret answer");
    expect(r.structuredContent.snapshot).toBeUndefined();
  });
  it("a second principal cannot wait on another principal's handle or read its snapshot", async () => {
    const w = world({ unified: { stateDirs: [] }, paced: true }); const { s: b, tok, unlock } = await start(w); await unlock();
    w.steve.onEnter = (_t, p) => { p.lines.push("private answer"); };
    const sent = await b.call(tok, "send_to_session", { session: "steve", text: "go" });
    const mine = await b.call(tok, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 20 });
    expect(mine.structuredContent.snapshot).toBeDefined();
    const other = (await b.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token;
    await b.call(other, "unlock", { code: totp(SECRET, Math.floor(w.clk.t / 1000)) });
    const theirs = await b.call(other, "wait_for_reply", { handle: sent.structuredContent.handle, max_seconds: 1 });
    expect(theirs.structuredContent).toMatchObject({ found: false, reason: "unknown_handle" });
    const peek = await b.call(other, "peek_external_session", { name: "steve", snapshot: mine.structuredContent.snapshot, offset: 0 });
    expect(peek.structuredContent).toMatchObject({ ok: false, reason: "snapshot_expired" });
    expect(JSON.stringify([theirs, peek])).not.toContain("private answer");
  });
});

describe("flag off: peek_external_session is not wrapped", () => {
  it("with notices on and the switch off, a peek runs no notice code and marks nothing", async () => {
    const w = world({ unified: false, paced: true }); const { tok, unlock } = await start(w); await unlock();
    const r = await s!.call(tok, "peek_external_session", { name: "steve" });
    expect(r.structuredContent).toMatchObject({ ok: true });
    expect(r.structuredContent.notices).toBeUndefined();
  });
});
