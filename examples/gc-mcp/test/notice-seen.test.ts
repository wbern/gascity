// Attention notices, slice 0: the seen-marking wrapper. A read tool that returns an agent's reply (or names the item's handle) marks that session's item seen,
// whichever way the tool was reached: through buildTools, or directly through the Tasks probe (app.ts calls wait_for_reply's handler itself).
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient } from "../src/gc-client.js";
import { SendMarkers } from "../src/reply-state.js";
import { buildTools } from "../src/tools.js";
import { ownerScope } from "../src/anything-back.js";
import { NoticeStore, answeredId, NOTICE_RANK, type NoticeItem } from "../src/notice-state.js";
import { replyId } from "../src/voice.js";

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const CLAUDE = "claude-static";
const REPLY = "Everything is green.";
const DAY = 86_400_000;
const who = { client: "app", principal: CLAUDE, scopes: ["gc:read"] };

function setup(opts: { replyAt?: number } = {}) {
  const replyAt = opts.replyAt ?? T0 + 2_000;
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string) => {
    const p = new URL(url).pathname;
    if (p.endsWith("/sessions")) return Response.json({ total: 2, items: [{ id: "s1", alias: "luna", state: "active", running: true }, { id: "s2", alias: "steve", state: "active", running: true }] });
    const m = /\/session\/([^/]+)(\/transcript)?$/.exec(p);
    if (!m) return Response.json({});
    const id = decodeURIComponent(m[1]);
    if (m[2]) return Response.json({ id, format: "conversation", turns: [{ role: "assistant", text: REPLY, timestamp: iso(replyAt) }] });
    return Response.json({ id, alias: id === "s1" ? "luna" : "steve", state: "active", running: true, turn: { state: "ended" }, activity: "idle", last_active: iso(replyAt) });
  }) as unknown as typeof fetch });
  const clock = { now: () => T0 + 5_000, sleep: async () => {} };
  const markers = new SendMarkers({ now: () => T0 });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "notice-seen-")), "notice-state.json");
  const store = new NoticeStore({ file, now: () => T0 });
  const h1 = markers.create(CLAUDE, "s1", T0), h2 = markers.create(CLAUDE, "s2", T0);
  const seed = (handle: string, session: string, since: number, ref = "aaaaaaaaaaaa") => {
    const it: NoticeItem = { id: answeredId(handle), kind: "answered", rank: NOTICE_RANK.answered, agent: session, session, handle, since, ref, summary: REPLY, untrusted: true };
    store.upsert(it, T0 + DAY);
    return it.id;
  };
  const d: any = { gc, markers, mailAgent: "human", now: () => new Date(T0), clock, defaultSession: "s1", scopeOf: ownerScope([CLAUDE]), attentionNotices: true, noticeStore: store };
  const call = async (name: string, args: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
    buildTools({ ...d, ...over }, who).find((t) => t.name === name)!.handler(args);
  return { store, h1, h2, seed, call, d };
}

describe("seen-marking wrapper", () => {
  it("latest_reply for a session marks that session's item seen when the reply is at or after the item's reply time", async () => {
    const w = setup();
    const a = w.seed(w.h1, "s1", T0 + 2_000), b = w.seed(w.h2, "s2", T0 + 2_000);
    await w.call("latest_reply", { session: "s1" });
    expect(w.store.get(a)).toMatchObject({ seen: true, announced: true });
    expect(w.store.get(b)).toMatchObject({ seen: false });
  });

  it("a reply older than the item's reply time does not mark it seen", async () => {
    const w = setup({ replyAt: T0 + 1_000 });
    const a = w.seed(w.h1, "s1", T0 + 2_000);
    await w.call("latest_reply", { session: "s1" });
    expect(w.store.get(a)).toMatchObject({ seen: false });
  });

  it("read_more and wait_for_reply (by handle) mark it seen too", async () => {
    const w = setup();
    const a = w.seed(w.h1, "s1", T0 + 2_000);
    await w.call("read_more", { session: "s1", offset: 0 });
    expect(w.store.get(a)?.seen).toBe(true);
    const w2 = setup();
    const a2 = w2.seed(w2.h1, "s1", T0 + 2_000);
    await w2.call("wait_for_reply", { handle: w2.h1, max_seconds: 1 });
    expect(w2.store.get(a2)?.seen).toBe(true);
  });

  it("the no-argument anything-back answer marks every agent whose reply it returned", async () => {
    const w = setup();
    const a = w.seed(w.h1, "s1", T0 + 2_000), b = w.seed(w.h2, "s2", T0 + 2_000);
    await w.call("latest_reply", {});
    expect(w.store.get(a)?.seen).toBe(true);
    expect(w.store.get(b)?.seen).toBe(true);
  });

  it("the Tasks probe (wait_for_reply's handler called directly with the handle) marks it seen", async () => {
    const w = setup();
    const a = w.seed(w.h1, "s1", T0 + 2_000);
    const probe = buildTools(w.d, { client: "app", principal: CLAUDE, scopes: ["gc:read"] }).find((x) => x.name === "wait_for_reply")!;
    await probe.handler({ handle: w.h1, max_seconds: 1 });
    expect(w.store.get(a)).toMatchObject({ seen: true });
  });

  it("task_status carrying a finished reply marks it seen", async () => {
    const w = setup();
    const a = w.seed(w.h1, "s1", T0 + 2_000);
    const inner = await w.call("read_more", { session: "s1", offset: 0 }, { noticeStore: undefined, attentionNotices: false });   // an unwrapped result to embed
    expect(w.store.get(a)?.seen).toBe(false);
    const tasks = { get: () => ({ taskId: "t1", status: "completed", result: { content: [{ type: "text", text: "x" }], structuredContent: inner.structured } }), list: () => [] };
    const r = await w.call("task_status", { task_id: "t1" }, { tasks });
    expect(r.structured).toMatchObject({ found: true });
    expect(w.store.get(a)?.seen).toBe(true);
  });

  it("an item whose reply id the read returned is seen even when the read carries no time", async () => {
    const w = setup();
    const ref = replyId(iso(T0 + 2_000), REPLY);
    const a = w.seed(w.h1, "s1", T0 + 9_000_000, ref);
    await w.call("latest_reply", { session: "s1" });
    expect(w.store.get(a)?.seen).toBe(true);
  });

  it("never changes the tool's own result", async () => {
    const w = setup();
    w.seed(w.h1, "s1", T0 + 2_000);
    const marked = await w.call("latest_reply", { session: "s1" });
    const plain = await w.call("latest_reply", { session: "s1" }, { noticeStore: undefined, attentionNotices: false });
    expect(marked).toEqual(plain);
  });

  // Rewritten for gcw-e2p74: a failed save no longer turns notices off; the store degrades to memory, and the result is still unchanged.
  it("a store that cannot save neither throws nor changes the result, and keeps working from memory", async () => {
    const w = setup();
    const a = w.seed(w.h1, "s1", T0 + 2_000);
    fs.rmSync(path.dirname((w.store as any).o.file), { recursive: true });
    fs.writeFileSync(path.dirname((w.store as any).o.file), "not a directory");
    (w.store as any).o.onError = () => {};
    const r = await w.call("latest_reply", { session: "s1" });
    expect(r.structured).toMatchObject({ found: true });
    expect(w.store.enabled).toBe(true);
    expect(w.store.degraded).toBe(true);
    expect(w.store.get(a)).toBeDefined();
  });

  it("tools that return no reply do not mark anything", async () => {
    const w = setup();
    const a = w.seed(w.h1, "s1", T0 + 2_000);
    await w.call("city_status");
    await w.call("list_sessions");
    expect(w.store.get(a)?.seen).toBe(false);
  });

  it("with no store (flag off) the tools are the very same objects, untouched", () => {
    const w = setup();
    const on = buildTools(w.d, who), off = buildTools({ ...w.d, noticeStore: undefined, attentionNotices: false }, who);
    expect(off.map((t) => t.name)).toEqual(on.map((t) => t.name));
  });
});

describe("seen-marking: what closes a handle (merge gate B1)", () => {
  const result = (extra: Record<string, unknown>) => ({ text: "", structured: { found: true, id: "s1", reply_id: "bbbbbbbbbbbb", at: iso(T0 + 2_000), ...extra } }) as any;
  it("progress (interim, or a turn not complete) moves the cursor but leaves the handle open", async () => {
    const w = setup();
    const { markSeenFrom } = await import("../src/notice-seen.js");
    markSeenFrom(w.store, result({ interim: true, turn_complete: false }), w.d, who);
    expect(w.store.cursor(w.h1)).toMatchObject({ replyId: "bbbbbbbbbbbb", closed: false });
  });
  it("a turn-complete reply closes it, and a later progress read never reopens it", async () => {
    const w = setup();
    const { markSeenFrom } = await import("../src/notice-seen.js");
    markSeenFrom(w.store, result({ interim: false, turn_complete: true }), w.d, who);
    expect(w.store.cursor(w.h1)).toMatchObject({ closed: true });
    markSeenFrom(w.store, result({ interim: true, turn_complete: false, reply_id: "cccccccccccc", at: iso(T0 + 3_000) }), w.d, who);
    expect(w.store.cursor(w.h1)).toMatchObject({ replyId: "cccccccccccc", closed: true });
  });
  it("a turn-complete read of the reply the cursor is already open at closes the handle", async () => {
    const w = setup();
    const { markSeenFrom } = await import("../src/notice-seen.js");
    markSeenFrom(w.store, result({ interim: false, turn_complete: false }), w.d, who);   // latest_reply: the reply, no word on the turn
    expect(w.store.cursor(w.h1)).toMatchObject({ closed: false });
    markSeenFrom(w.store, result({ interim: false, turn_complete: true }), w.d, who);    // wait_for_reply: the same reply, turn over
    expect(w.store.cursor(w.h1)).toMatchObject({ closed: true });
  });
});
