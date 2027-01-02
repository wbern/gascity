// Recap S1 (gcw-odsfd): a closed session's notices are retired once, in the notice store, so briefing, whos_next and catch_up agree, and only on positive evidence.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient } from "../src/gc-client.js";
import { SendMarkers } from "../src/reply-state.js";
import { buildTools, type ToolDef, type ToolResult } from "../src/tools.js";
import { ownerScope, SharedTurnCache } from "../src/anything-back.js";
import { NoticeStore, answeredId } from "../src/notice-state.js";
import { attachNotice, NoticeRefresher } from "../src/notices.js";

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const CLAUDE = "claude-static";
const who = { client: "app", principal: CLAUDE, scopes: ["gc:read"] };
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

type Detail = "open" | "closed" | "404" | "404-city" | "404-nocode" | "503";
function world(level: number | undefined) {
  let t = T0;
  let detail: Detail = "open";
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string) => {
    const m = /\/session\/([^/]+)(\/transcript)?$/.exec(new URL(url).pathname);
    if (!m) return Response.json({});
    if (m[2]) return Response.json({ id: m[1], format: "conversation", turns: [{ role: "assistant", text: "Report one is done.", timestamp: iso(T0 + 1_000) }] });
    if (detail === "404") return new Response(JSON.stringify({ status: 404, detail: "session not found", code: "session-not-found" }), { status: 404 });
    if (detail === "404-city") return new Response(JSON.stringify({ status: 404, detail: "the city is not running", code: "city-not-found" }), { status: 404 });   // a supervisor restart
    if (detail === "404-nocode") return new Response(JSON.stringify({ status: 404, detail: "not found" }), { status: 404 });
    if (detail === "503") return new Response("{}", { status: 503 });
    return Response.json({ id: m[1], alias: "luna", state: detail === "closed" ? "closed" : "active", running: detail !== "closed", turn: { state: "ended" }, activity: "idle", last_active: iso(T0 + 1_000) });
  }) as unknown as typeof fetch });
  const clock = { now: () => t, sleep: () => new Promise<void>(() => {}) };
  const markers = new SendMarkers({ now: () => t });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recap-s1-")); dirs.push(dir);
  const store = new NoticeStore({ file: path.join(dir, "notice-state.json"), now: () => t });
  const refresher = new NoticeRefresher({ store, shared: new SharedTurnCache(), now: () => t });
  const d: any = { gc, markers, mailAgent: "human", now: () => new Date(t), clock, defaultSession: "s1", scopeOf: ownerScope([CLAUDE]), attentionNotices: true, noticeStore: store, noticeRefresher: refresher, ...(level === undefined ? {} : { recapLevel: level }) };
  const handle = markers.create(CLAUDE, "s1", T0);
  const refresh = async () => { t += 11_000; await refresher.refresh(d, who, [CLAUDE]); };
  return { d, store, handle, refresh, setDetail: (x: Detail) => { detail = x; }, id: answeredId(handle), advance: (ms: number) => { t += ms; } };
}

describe("the refresher retires a closed session's notices (level 1)", () => {
  it("a session read that says closed retires its unseen answer, for whos_next and the hook alike", async () => {
    const w = world(1);
    await w.refresh();
    expect(w.store.unseen().map((i) => i.id)).toEqual([w.id]);                     // the answer is news while the session is open
    w.setDetail("closed");
    await w.refresh();
    expect(w.store.unseen()).toEqual([]);
    expect(w.store.get(w.id)).toMatchObject({ seen: true, announced: true });
    const hook = await attachNotice(w.d, who, { name: "list_sessions" } as Pick<ToolDef, "name" | "isWrite">, {}, { text: "ok", structured: { ok: true } } as ToolResult);
    expect(hook).toBeUndefined();
    const next = await buildTools(w.d, who).find((t) => t.name === "whos_next")!.handler({});
    expect(next.text).not.toContain("luna");
  });
  it("R1: a reply the agent left before its session closed (a one-shot worker) is stored first and then retired, so it is counted, never lost; level 0 announces it", async () => {
    const w = world(1);
    w.setDetail("closed");                                         // the session closed before any refresh saw the reply
    await w.refresh();
    expect(w.store.unseen()).toEqual([]);                          // retired: not offered again
    expect(w.store.get(w.id)).toMatchObject({ kind: "answered", seen: true });   // it was stored (not dropped on the floor)
    expect(w.store.peekRetired(() => true).map((i) => i.id)).toEqual([w.id]);    // and the next catch_up will count it
    const zero = world(0);
    zero.setDetail("closed");
    await zero.refresh();
    expect(zero.store.unseen().map((i) => i.id)).toEqual([zero.id]);             // level 0: announced as before
  });
  it("a 404 for the session retires it too", async () => {
    const w = world(1);
    await w.refresh();
    w.setDetail("404");
    await w.refresh();
    expect(w.store.unseen()).toEqual([]);
  });
  it("a 404 that is not session-not-found proves nothing (city-not-found during a supervisor restart, or no code at all): nothing is retired", async () => {
    for (const x of ["404-city", "404-nocode"] as const) {
      const w = world(1);
      await w.refresh();
      w.setDetail(x);
      await w.refresh();
      expect(w.store.unseen().map((i) => i.id), x).toEqual([w.id]);
    }
  });
  it("a failed read (503) proves nothing: the notice stays, unseen", async () => {
    const w = world(1);
    await w.refresh();
    w.setDetail("503");
    await w.refresh();
    expect(w.store.unseen().map((i) => i.id)).toEqual([w.id]);
  });
  it("level 0 retires nothing, as before", async () => {
    for (const level of [0, undefined]) {
      const w = world(level);
      await w.refresh();
      w.setDetail("closed");
      await w.refresh();
      expect(w.store.unseen().map((i) => i.id), String(level)).toEqual([w.id]);
    }
  });
});

describe("NoticeStore.retireSession", () => {
  it("marks that session's unseen items seen, closes its cursors, counts them, touches no other session, and a second call retires nothing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recap-s1-store-")); dirs.push(dir);
    const store = new NoticeStore({ file: path.join(dir, "notice-state.json"), now: () => T0 });
    const h1 = `h${"1".repeat(8)}-1111-1111-1111-${"1".repeat(12)}`, h2 = `h${"2".repeat(8)}-2222-2222-2222-${"2".repeat(12)}`;
    const item = (handle: string, session: string) => ({ id: answeredId(handle), kind: "answered" as const, rank: 1, agent: "luna", session, handle, since: T0, ref: "abcdef012345", summary: "x", untrusted: true as const });
    store.upsert(item(h1, "s1"), T0 + 86_400_000); store.upsert(item(h2, "s2"), T0 + 86_400_000);
    store.advanceCursor(h1, "abcdef012345", T0, T0 + 86_400_000, false);
    expect(store.retireSession("s1")).toBe(1);
    expect(store.get(answeredId(h1))).toMatchObject({ seen: true, announced: true });
    expect(store.cursor(h1)?.closed).toBe(true);
    expect(store.get(answeredId(h2))?.seen).toBe(false);
    expect(store.retireSession("s1")).toBe(0);
    expect(store.retireSession("nobody")).toBe(0);
  });
});

describe("a retired reply is never silent (P2)", () => {
  it("the store keeps what the refresher retired, in memory, until the answer that reported it is delivered; peeking takes nothing, and another caller's stays", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recap-s1-ret-")); dirs.push(dir);
    const store = new NoticeStore({ file: path.join(dir, "notice-state.json"), now: () => T0 });
    const h1 = `h${"1".repeat(8)}-1111-1111-1111-${"1".repeat(12)}`, h2 = `h${"2".repeat(8)}-2222-2222-2222-${"2".repeat(12)}`;
    const item = (handle: string, session: string) => ({ id: answeredId(handle), kind: "answered" as const, rank: 1, agent: "luna", session, handle, since: T0, ref: "abcdef012345", summary: "x", untrusted: true as const });
    store.upsert(item(h1, "s1"), T0 + 86_400_000); store.upsert(item(h2, "s1"), T0 + 86_400_000);
    store.retireSession("s1");
    expect(store.peekRetired((i) => i.handle === h1).map((i) => i.handle)).toEqual([h1]);   // mine: reported
    expect(store.peekRetired((i) => i.handle === h1).map((i) => i.handle)).toEqual([h1]);   // and still owed until delivered
    store.clearRetired([answeredId(h1)]);
    expect(store.peekRetired((i) => i.handle === h1)).toEqual([]);                           // forgotten
    expect(store.peekRetired((i) => i.handle === h2).map((i) => i.handle)).toEqual([h2]);   // the other caller's was kept for them
    const file = fs.readFileSync(path.join(dir, "notice-state.json"), "utf8");
    expect(file).not.toContain("retired");                                                   // memory only: nothing about it is in the file
  });
});
