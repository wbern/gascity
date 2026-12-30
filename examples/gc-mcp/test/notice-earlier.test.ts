// Attention notices: an unheard answer is not dropped when a newer send to the same agent supersedes it (gcw-569gk). Fakes, a fake clock and a real notice-state.json.
// The fake city models what a real conversation projection does (checked on GC3, 2026-12-30): a message the person sent while the agent's turn was running is queued and is NOT
// a user-role entry; tool results ARE user-role entries whose text starts with "[result".
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient } from "../src/gc-client.js";
import { SendMarkers } from "../src/reply-state.js";
import { buildTools, type ToolDef, type ToolResult } from "../src/tools.js";
import { ownerScope, SharedTurnCache } from "../src/anything-back.js";
import { NoticeStore, answeredId } from "../src/notice-state.js";
import { attachNotice, NoticeRefresher } from "../src/notices.js";
import { UNTRUSTED_MARK } from "../src/voice.js";
import { keptEarlier, sendWindows } from "../src/notice-seen.js";

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const CLAUDE = "claude-static", GPT = "chatgpt-static";
const who = (principal = CLAUDE) => ({ client: "app", principal, scopes: ["gc:read"] });
const NAMES: Record<string, string> = { s1: "luna", s2: "steve", s3: "mara" };

interface Entry { role: "user" | "assistant"; text: string; at: number }
function world() {
  let t = T0;
  const entries: Record<string, Entry[]> = {};
  const running = new Set<string>();
  const log = { transcripts: [] as string[], details: [] as string[] };
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string) => {
    const m = /\/session\/([^/]+)(\/transcript)?$/.exec(new URL(url).pathname);
    if (!m) return Response.json({});
    const id = decodeURIComponent(m[1]);
    const all = entries[id] ?? [];
    if (m[2]) { log.transcripts.push(id); return Response.json({ id, format: "conversation", turns: all.map((e) => ({ role: e.role, text: e.text, timestamp: iso(e.at) })) }); }
    log.details.push(id);
    const last = all.at(-1);
    return Response.json({ id, alias: NAMES[id] ?? id, state: "active", running: true, turn: { state: running.has(id) ? "running" : "ended" }, activity: running.has(id) ? "working" : "idle", last_active: iso(last ? last.at : T0) });
  }) as unknown as typeof fetch });
  const clock = { now: () => t, sleep: () => new Promise<void>(() => {}) };
  const markers = new SendMarkers({ now: () => t });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notice-earlier-"));
  const store = new NoticeStore({ file: path.join(dir, "notice-state.json"), now: () => t });
  const shared = new SharedTurnCache();
  const refresher = new NoticeRefresher({ store, shared, now: () => t });
  const d: any = { gc, markers, mailAgent: "human", now: () => new Date(t), clock, defaultSession: "s1", scopeOf: ownerScope([CLAUDE, GPT]), attentionNotices: true, noticeStore: store, noticeRefresher: refresher, sharedTurns: shared };
  const push = (session: string, e: Entry) => { (entries[session] ??= []).push(e); t = Math.max(t, e.at); };
  /** The person's send: the handle, and (when the agent was idle, so the message was delivered) the user entry. */
  const send = (session: string, o: { queued?: boolean } = {}) => { const h = markers.create(CLAUDE, session, t); if (!o.queued) push(session, { role: "user", text: `message ${h.slice(1, 5)}`, at: t }); return h; };
  const reply = (session: string, text: string, at = t + 1_000) => push(session, { role: "assistant", text, at });
  const tool = (over: { name?: string; structured?: Record<string, unknown>; isWrite?: true; principal?: string; deps?: Record<string, unknown> } = {}) => {
    const r: ToolResult = { text: "ok", structured: over.structured ?? { ok: true } };
    return { r, att: attachNotice({ ...d, ...over.deps }, who(over.principal), { name: over.name ?? "list_sessions", isWrite: over.isWrite } as Pick<ToolDef, "name" | "isWrite">, {}, r) };
  };
  const call = async (over: Parameters<typeof tool>[0] = {}) => { const x = tool(over); return { r: x.r, att: await x.att }; };
  const real = async (name: string, args: Record<string, unknown>) => buildTools(d, who()).find((x) => x.name === name)!.handler(args);
  const advance = (ms: number) => { t += ms; };
  return { d, store, markers, send, reply, push, call, real, advance, running, log, now: () => t };
}
const ABOUT_S1 = { name: "wait_for_reply", structured: { found: true, id: "s1" } };
const HOLD = { name: "wait_for_reply", structured: { found: true, id: "s1", keep_following: true, elapsed_s: 5 }, deps: { noticesMidWait: true } };
const EARLIER = `luna answered your earlier message ${UNTRUSTED_MARK}: `;

describe("an unheard earlier answer is kept and announced (S1-S4, N1)", () => {
  it("1: send 2 does not drop the answer to send 1; it rides send 2's own result once, then nothing", async () => {
    const w = world();
    const h1 = w.send("s1");
    w.reply("s1", "Report one is done.");
    w.advance(5_000);                                       // nothing refreshed in between: handle 1 has no cursor (N1)
    w.send("s1");
    w.advance(11_000);
    const first = await w.call({ ...ABOUT_S1 });
    expect(first.att?.text).toBe(`Attention: ${EARLIER}Report one is done.`);
    expect(first.att!.structured.notices).toEqual([expect.objectContaining({ id: answeredId(h1), kind: "answered", handle: h1, earlier: true, summary: "Report one is done." })]);
    expect(w.store.get(answeredId(h1))?.announced).toBe(true);
    w.advance(11_000);
    expect((await w.call({ ...ABOUT_S1 })).att).toBeUndefined();
    expect((await w.call()).att).toBeUndefined();
  });

  it("1b: a send to the same agent whose result is the carrier is not special: any later result may carry it", async () => {
    const w = world();
    w.send("s1");
    w.reply("s1", "Report one is done.");
    w.advance(5_000);
    w.send("s1");
    w.advance(11_000);
    expect((await w.call()).att?.text).toContain("answered your earlier message");
  });

  it("2: when the answer was read first (latest_reply of the session), nothing is announced", async () => {
    const w = world();
    w.send("s1");
    w.reply("s1", "Report one is done.");
    w.advance(5_000);
    w.send("s1");
    await w.real("read_session", { session: "s1" }).catch(() => undefined);
    await w.real("latest_reply", { session: "s1" });
    w.advance(11_000);
    expect((await w.call({ ...ABOUT_S1 })).att).toBeUndefined();
  });

  it("3: an answer that arrives only after send 2 is not an earlier item", async () => {
    const w = world();
    w.send("s1");
    w.advance(5_000);
    const h2 = w.send("s1");
    w.reply("s1", "Answer after the second send.");
    w.advance(11_000);
    const got = await w.call();
    expect(got.att?.text).toBe(`Attention: luna answered ${UNTRUSTED_MARK}: Answer after the second send.`);
    expect((got.att!.structured.notices as any)[0]).toMatchObject({ handle: h2 });
    expect((got.att!.structured.notices as any)[0].earlier).toBeUndefined();
  });

  it("4a: turn 1 still running when send 2 is queued: no earlier item", async () => {
    const w = world();
    w.send("s1");
    w.reply("s1", "Let me look into that first.");        // mid-turn text
    w.running.add("s1");
    w.advance(5_000);
    w.send("s1", { queued: true });                       // queued: not a user entry in the projection
    w.advance(11_000);
    expect((await w.call()).att).toBeUndefined();
    expect(w.store.unannounced()).toEqual([]);
  });

  it("4b: the queued message 2 was answered in the same turn: mid-turn text of turn 1 is not an answer", async () => {
    const w = world();
    w.send("s1");
    w.reply("s1", "Let me look into that first.");
    w.running.add("s1");
    w.advance(5_000);
    w.send("s1", { queued: true });
    w.advance(1_000);
    w.reply("s1", "Both questions answered together.");   // after since2
    w.running.delete("s1");
    w.advance(11_000);
    const got = await w.call();
    expect(got.att?.text).toBe(`Attention: luna answered ${UNTRUSTED_MARK}: Both questions answered together.`);
    expect(w.store.get(answeredId(w.markers.openFor([CLAUDE], 9).at(-1)!.handle))).toBeUndefined();
  });

  it("4c: tool results between turn-1 text and later text do not make the text an answer", async () => {
    const w = world();
    w.send("s1");
    w.reply("s1", "Checking the repo now.");
    w.push("s1", { role: "user", text: "[result] 42 files", at: w.now() + 500 });
    w.advance(3_000);
    w.send("s1", { queued: true });
    w.reply("s1", "Here is everything.", w.now() + 2_000);
    w.advance(11_000);
    const got = await w.call();
    expect(got.att?.text).not.toContain("earlier message");
  });

  it("5: three sends, two unheard answers: only the newest older one is kept", async () => {
    const w = world();
    const h1 = w.send("s1");
    w.reply("s1", "Answer one.");
    w.advance(2_000);
    await w.call(HOLD);                                     // item 1 exists (held back: a keep_following result about s1)
    const h2 = w.send("s1");
    w.reply("s1", "Answer two.");
    w.advance(2_000);
    await w.call(HOLD);                                     // item 2 exists under the newest handle
    w.advance(11_000);
    w.send("s1");
    w.advance(11_000);
    const got = await w.call({ ...ABOUT_S1 });
    expect(got.att?.text).toBe(`Attention: ${EARLIER}Answer two.`);
    expect(w.store.get(answeredId(h1))).toBeUndefined();
    expect(w.store.get(answeredId(h2))?.announced).toBe(true);
  });

  it("6: a newest-handle item still never rides its own agent's result", async () => {
    const w = world();
    w.send("s1");
    w.reply("s1", "The answer.");
    w.advance(11_000);
    expect((await w.call({ ...ABOUT_S1 })).att).toBeUndefined();
    expect((await w.call({ name: "send_to_session", structured: { id: "s1", sent: true }, isWrite: true })).att).toBeUndefined();
    expect((await w.call({ structured: { id: "s2" } })).att?.text).toContain("luna answered");
  });

  it("7: on a write tool the earlier item is announced without the agent's text", async () => {
    const w = world();
    const h1 = w.send("s1");
    w.reply("s1", "Secret-ish answer text.");
    w.advance(5_000);
    w.send("s1");
    w.advance(11_000);
    const got = await w.call({ name: "send_to_session", structured: { id: "s1", sent: true }, isWrite: true });
    expect(got.att?.text).toBe("Attention: luna answered your earlier message.");
    expect(JSON.stringify(got.att!.structured)).not.toContain("Secret-ish");
    expect((got.att!.structured.notices as any)[0]).toMatchObject({ handle: h1, earlier: true });
  });

  it("N6: it never rides that agent's keep_following result, even with the mid-wait flag", async () => {
    const w = world();
    w.send("s1");
    w.reply("s1", "Report one is done.");
    w.advance(5_000);
    w.send("s1");
    w.advance(11_000);
    const mid = await w.call({ name: "wait_for_reply", structured: { found: true, id: "s1", keep_following: true, elapsed_s: 5 }, deps: { noticesMidWait: true } });
    expect(mid.att).toBeUndefined();
    const fin = await w.call({ ...ABOUT_S1, deps: { noticesMidWait: true } });
    expect(fin.att?.text).toContain("answered your earlier message");
  });

  it("S5: with another agent waiting too, the older reply goes first among equal ranks and the other agent is named after it", async () => {
    const w = world();
    w.send("s1");
    w.reply("s1", "Report one is done.");
    w.advance(5_000);
    w.send("s2");
    w.reply("s2", "Steve is done.");
    w.advance(5_000);
    w.send("s1");
    w.advance(11_000);
    const got = await w.call({ structured: { id: "s3" } });
    expect(got.att?.text).toContain(`luna answered your earlier message ${UNTRUSTED_MARK}: Report one is done.`);
    expect(got.att?.text).toContain("steve");
  });

  it("N10: an external handle: only its newest send is looked at, never the previous one", async () => {
    const w = world();
    w.send("ext:thing");
    w.advance(5_000);
    w.send("ext:thing");
    w.advance(11_000);
    await w.call();
    expect(w.log.details.filter((s) => s === "ext:thing")).toHaveLength(1);   // the newest handle, as before: never a second look at the previous one
  });

  it("N8: a previous handle assessed to a final verdict is not read again", async () => {
    const w = world();
    w.send("s1");
    w.reply("s1", "Report one is done.");
    w.advance(5_000);
    w.send("s1");
    w.advance(11_000);
    await w.call({ ...ABOUT_S1 });
    const reads = w.log.transcripts.length;
    for (let i = 0; i < 3; i++) { w.advance(11_000); await w.call(); }
    expect(w.log.transcripts.length).toBe(reads);
  });
});

describe("a newer reply does not close the earlier item (N3)", () => {
  it("R2 read via latest_reply: the earlier item stays unseen; it is seen only by its own reply id", async () => {
    const w = world();
    const h1 = w.send("s1");
    w.reply("s1", "Report one is done.");
    w.advance(5_000);
    w.send("s1");
    w.advance(1_000);
    w.reply("s1", "Report two is done.");
    w.advance(11_000);
    // hold the earlier item back from announcing: the call is about s1 and is a keep_following result under the mid-wait flag
    await w.call({ name: "wait_for_reply", structured: { found: true, id: "s1", keep_following: true, elapsed_s: 5 }, deps: { noticesMidWait: true } });
    expect(w.store.get(answeredId(h1))).toMatchObject({ announced: false, seen: false });
    await w.real("latest_reply", { session: "s1" });        // returns reply two
    expect(w.store.get(answeredId(h1))).toMatchObject({ seen: false });
    expect(w.store.cursor(h1)?.replyId).toBe(w.store.get(answeredId(h1))!.ref);   // the newer reply did not advance handle 1's cursor
    const fin = await w.call({ ...ABOUT_S1 });
    expect(fin.att?.text).toContain("answered your earlier message");
    const ref = w.store.get(answeredId(h1))!.ref;
    await w.real("read_more", { session: "s1", offset: 0, reply_id: ref });
    expect(w.store.get(answeredId(h1))).toMatchObject({ seen: true });
  });
});

describe("the kept item in the other readers (N9)", () => {
  it("whos_next lists the kept earlier answer, says earlier, and names the same agent 'again' when it holds both items", async () => {
    const w = world();
    w.send("s1");
    w.reply("s1", "Report one is done.");
    w.advance(5_000);
    w.send("s1");
    w.advance(1_000);
    w.reply("s1", "Report two is done.");
    w.advance(11_000);
    await w.call(HOLD);                                       // creates both items without announcing either to a luna result
    const r = await w.real("whos_next", {});
    expect(r.text).toContain(`luna answered your earlier message ${UNTRUSTED_MARK}: Report one is done.`);
    expect(r.text).toMatch(/luna again/);
    expect((r.structured.notices as any)[0]).toMatchObject({ earlier: true });
  });

  it("the earlier flag is derived, never stored (the item schema is strict)", async () => {
    const w = world();
    const h1 = w.send("s1");
    w.reply("s1", "Report one is done.");
    w.advance(5_000);
    w.send("s1");
    w.advance(11_000);
    await w.call(HOLD);
    expect(JSON.stringify(fs.readFileSync(path.join(path.dirname((w.store as any).o.file), "notice-state.json"), "utf8"))).not.toContain("earlier");
    expect(w.store.get(answeredId(h1))).toBeDefined();
  });
});

describe("windows and the keep rule (N3, N4)", () => {
  const H = (n: number) => `h${String(n).padStart(8, "0")}-0000-0000-0000-000000000000`;
  const open = [{ handle: H(3), client: "c", session: "s1", since: 300 }, { handle: H(2), client: "c", session: "s1", since: 200 }, { handle: H(1), client: "c", session: "s1", since: 100 }, { handle: H(9), client: "c", session: "s2", since: 150 }];
  it("a handle's window ends at the since of the next newer send to the same session", () => {
    const { newest, end } = sendWindows(open);
    expect(newest.get("s1")).toBe(H(3));
    expect(end.get(H(3))).toBe(Infinity);
    expect(end.get(H(2))).toBe(300);
    expect(end.get(H(1))).toBe(200);
    expect(end.get(H(9))).toBe(Infinity);
  });
  it("keeps only answered, unannounced items inside their window whose cursor is still on that reply, and one per agent", () => {
    const store = new NoticeStore({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "kept-")), "n.json"), now: () => 1 });
    const mk = (n: number, since: number, ref: string, over: Record<string, unknown> = {}) => ({ id: answeredId(H(n)), kind: "answered" as const, rank: 1 as const, agent: "luna", session: "s1", handle: H(n), since, ref, summary: "x", untrusted: true as const, ...over });
    store.upsert(mk(1, 150, "aaaaaaaaaaaa"), 1e15); store.advanceCursor(H(1), "aaaaaaaaaaaa", 150, 1e15);
    store.upsert(mk(2, 250, "bbbbbbbbbbbb"), 1e15); store.advanceCursor(H(2), "bbbbbbbbbbbb", 250, 1e15);
    store.upsert(mk(3, 350, "cccccccccccc"), 1e15); store.advanceCursor(H(3), "cccccccccccc", 350, 1e15);
    expect([...keptEarlier(store, open, store.unannounced())]).toEqual([answeredId(H(2))]);                         // the newest handle's item and the older one are not kept
    store.advanceCursor(H(2), "dddddddddddd", 260, 1e15);                                                         // a read moved handle 2's cursor
    expect([...keptEarlier(store, open, store.unannounced())]).toEqual([answeredId(H(1))]);
    store.upsert(mk(1, 250, "aaaaaaaaaaaa"), 1e15);                                                               // reply after the window (since 200)
    expect([...keptEarlier(store, open, store.unannounced())]).toEqual([]);
    store.upsert({ ...mk(4, 100, "eeeeeeeeeeee"), kind: "needs_you", rank: 0, id: "needs_you:7" }, 1e15);
    expect([...keptEarlier(store, open, store.unannounced())]).toEqual([]);                                       // needs_you drops as today
  });
});
