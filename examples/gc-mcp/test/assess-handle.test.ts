// Attention notices, slice 0: assessHandle is anything-back's per-agent look, extracted so the notice refresher can use it too. It returns the reply's
// word count next to its preview, and takes an optional process-wide cache of SUCCESSFUL turn reads as its seventh parameter. anything-back never passes it.
import { describe, it, expect } from "vitest";
import { GcClient } from "../src/gc-client.js";
import { SendMarkers } from "../src/reply-state.js";
import { buildTools } from "../src/tools.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assessHandle, SharedTurnCache, SHARED_TURN_SESSIONS, ownerScope } from "../src/anything-back.js";
import { NoticeStore } from "../src/notice-state.js";

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const CLAUDE = "claude-static";
const REPLY = "The build is green and the deploy went out fine.";   // 10 words

interface World { detail: (id: string) => Record<string, unknown>; turns: (id: string, call: number) => unknown[] | "fail" | "text" }   // "text": the supervisor served a terminal preview, not the conversation
function world(w: World) {
  const counts = { transcripts: {} as Record<string, number>, details: 0 };
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string) => {
    const p = new URL(url).pathname;
    const m = /\/session\/([^/]+)(\/transcript)?$/.exec(p);
    if (!m) return Response.json({});
    const id = decodeURIComponent(m[1]);
    if (m[2]) {
      const n = (counts.transcripts[id] = (counts.transcripts[id] ?? 0) + 1);
      const t = w.turns(id, n);
      if (t === "text") return Response.json({ id, format: "text", turns: [] });
      return t === "fail" ? Response.json({ detail: "boom" }, { status: 500 }) : Response.json({ id, format: "conversation", turns: t });
    }
    counts.details++;
    return Response.json({ id, alias: `agent-${id}`, state: "active", running: true, ...w.detail(id) });
  }) as unknown as typeof fetch });
  const clock = { now: () => T0 + 5_000, sleep: async () => {} };
  const markers = new SendMarkers({ now: () => T0 });
  const d: any = { gc, markers, mailAgent: "human", now: () => new Date(T0), clock, defaultSession: "s1", scopeOf: ownerScope([CLAUDE]) };
  return { d, markers, counts, gc };
}
const ended = (ms: number, extra: Record<string, unknown> = {}) => ({ turn: { state: "ended" }, activity: "idle", last_active: iso(ms), ...extra });
const asst = (ms: number, text: string) => ({ role: "assistant", text, timestamp: iso(ms) });
const EMPTY = { v: 1 as const, seen: {}, at: {} };
const who = { client: "app", principal: CLAUDE, scopes: ["gc:read"] };
const handleOf = (markers: SendMarkers, session = "s1") => markers.openFor([CLAUDE], 10).find((h) => h.session === session)!;

describe("assessHandle", () => {
  it("returns the entry, whether it fetched, and the reply's word count", async () => {
    const w = world({ detail: () => ended(T0 + 2_000), turns: () => [asst(T0 + 2_000, REPLY)] });
    w.markers.create(CLAUDE, "s1", T0);
    const r = await assessHandle(w.d, who, handleOf(w.markers), EMPTY, new Map());
    expect(r.fetched).toBe(true);
    expect(r.words).toBe(10);
    expect(r.entry).toMatchObject({ status: "answered", session: "s1", preview: REPLY, untrusted: true });
    expect("words" in r.entry).toBe(false);   // anything-back's entry shape is unchanged
  });

  it("has no word count when there is no reply", async () => {
    const w = world({ detail: () => ({ turn: { state: "running" }, activity: "working", last_active: iso(T0 + 1_000) }), turns: () => [] });
    w.markers.create(CLAUDE, "s1", T0);
    const r = await assessHandle(w.d, who, handleOf(w.markers), EMPTY, new Map());
    expect(r.entry.status).toBe("working");
    expect(r.words).toBeUndefined();
  });

  it("the shared cache serves a second refresh without reading the transcript again", async () => {
    const w = world({ detail: () => ended(T0 + 2_000), turns: () => [asst(T0 + 2_000, REPLY)] });
    w.markers.create(CLAUDE, "s1", T0);
    const h = handleOf(w.markers), shared = new SharedTurnCache();
    const a = await assessHandle(w.d, who, h, EMPTY, new Map(), undefined, shared);
    const b = await assessHandle(w.d, who, h, EMPTY, new Map(), undefined, shared);
    expect(w.counts.transcripts).toEqual({ s1: 1 });
    expect(a.fetched).toBe(true);
    expect(b.fetched).toBe(false);
    expect(b.entry).toEqual(a.entry);
    expect(b.words).toBe(10);
  });

  it("without the shared cache every refresh reads again (anything-back's per-call cache is its own)", async () => {
    const w = world({ detail: () => ended(T0 + 2_000), turns: () => [asst(T0 + 2_000, REPLY)] });
    w.markers.create(CLAUDE, "s1", T0);
    const h = handleOf(w.markers);
    await assessHandle(w.d, who, h, EMPTY, new Map());
    await assessHandle(w.d, who, h, EMPTY, new Map());
    expect(w.counts.transcripts).toEqual({ s1: 2 });
  });

  it("a session that changes more than 3 times is still re-read: the 3-read cap is per call, the shared key includes the full signature", async () => {
    let active = T0 + 2_000;
    const w = world({ detail: () => ended(active), turns: (_id, n) => [asst(active, `${REPLY} v${n}`)] });
    w.markers.create(CLAUDE, "s1", T0);
    const h = handleOf(w.markers), shared = new SharedTurnCache();
    for (let i = 0; i < 5; i++) {
      active = T0 + 2_000 + i * 1_000;
      const r = await assessHandle(w.d, who, h, EMPTY, new Map(), undefined, shared);   // a fresh per-refresh cache each time
      expect(r.fetched).toBe(true);
      expect(r.entry.preview).toBe(`${REPLY} v${i + 1}`);
    }
    expect(w.counts.transcripts).toEqual({ s1: 5 });
  });

  it("one refresh still reads a changing session at most 3 times", async () => {
    let active = T0 + 2_000;
    const w = world({ detail: () => ended(active), turns: () => [asst(active, REPLY)] });
    w.markers.create(CLAUDE, "s1", T0);
    const h = handleOf(w.markers), shared = new SharedTurnCache(), cache = new Map();
    for (let i = 0; i < 6; i++) { active = T0 + 2_000 + i * 1_000; await assessHandle(w.d, who, h, EMPTY, cache, undefined, shared); }
    expect(w.counts.transcripts).toEqual({ s1: 3 });
  });

  it("a transient transcript failure is not remembered: the next refresh retries it", async () => {
    const w = world({ detail: () => ended(T0 + 2_000), turns: (_id, n) => (n === 1 ? "fail" : [asst(T0 + 2_000, REPLY)]) });
    w.markers.create(CLAUDE, "s1", T0);
    const h = handleOf(w.markers), shared = new SharedTurnCache();
    const first = await assessHandle(w.d, who, h, EMPTY, new Map(), undefined, shared);
    expect(first.entry.status).toBe("transcript_unavailable");
    expect(shared.size).toBe(0);
    const second = await assessHandle(w.d, who, h, EMPTY, new Map(), undefined, shared);
    expect(second.entry).toMatchObject({ status: "answered", preview: REPLY });
    expect(w.counts.transcripts).toEqual({ s1: 2 });
  });

  it("the shared cache holds at most 16 sessions, least recently used first out", () => {
    const shared = new SharedTurnCache();
    for (let i = 0; i < SHARED_TURN_SESSIONS + 4; i++) shared.set(`s${i}`, "sig", []);
    expect(SHARED_TURN_SESSIONS).toBe(16);
    expect(shared.size).toBe(16);
    expect(shared.get("s0", "sig")).toBeUndefined();
    expect(shared.get("s19", "sig")).toEqual([]);
    shared.get("s4", "sig");              // touched: now the newest
    shared.set("s20", "sig", []);
    expect(shared.get("s4", "sig")).toEqual([]);
    expect(shared.get("s5", "sig")).toBeUndefined();
  });

  it("a conversation that is unavailable is not a successful read, so it is never remembered", async () => {
    const w = world({ detail: () => ended(T0 + 2_000), turns: () => "text" });
    w.markers.create(CLAUDE, "s1", T0);
    const shared = new SharedTurnCache();
    const r = await assessHandle(w.d, who, handleOf(w.markers), EMPTY, new Map(), undefined, shared);
    expect(r.entry.status).toBe("transcript_unavailable");
    expect(shared.size).toBe(0);
  });

  it("a different signature is a miss even for a cached session", () => {
    const shared = new SharedTurnCache();
    shared.set("s1", "sig-a", []);
    expect(shared.get("s1", "sig-b")).toBeUndefined();
  });
});

describe("anything-back after the extraction", () => {
  const sigOf = (active: number) => `${iso(active)}|idle|ended|undefined|active`;   // assessHandle's full signature for world()'s s1

  it("fetches counts are the same with the notices flag on as off, even with a pre-warmed shared cache that anything-back must never read", async () => {
    const run = async (on: boolean) => {
      const w = world({ detail: () => ended(T0 + 2_000), turns: () => [asst(T0 + 2_000, REPLY)] });
      w.markers.create(CLAUDE, "s1", T0);
      const shared = new SharedTurnCache();
      const poison = [asst(T0 + 2_000, "POISON: read from the shared cache")];
      shared.set("s1", sigOf(T0 + 2_000), poison as any);   // exactly what the refresher would have left for s1 under today's signature
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assess-on-"));
      const noticeStore = new NoticeStore({ file: path.join(dir, "notice-state.json") });
      // The "on" run is configured as createApp configures it: the flag, the store and the shared cache are all in the deps.
      const tools = buildTools({ ...w.d, ...(on ? { attentionNotices: true, noticeStore, sharedTurns: shared } : {}) }, who);
      const out: unknown[] = [], previews: unknown[] = [];
      for (let i = 0; i < 2; i++) {
        const r = (await tools.find((t) => t.name === "latest_reply")!.handler({})).structured as any;
        out.push(r.fetches); previews.push(r.agents[0].preview);
      }
      return { out, previews, transcripts: w.counts.transcripts, shared, poison };
    };
    const off = await run(false), on = await run(true);
    expect(off.out).toEqual([1, 1]);
    expect(on.out).toEqual([1, 1]);
    expect(on.transcripts).toEqual({ s1: 2 });          // every call read the transcript itself, as it does with the flag off
    expect(on.transcripts).toEqual(off.transcripts);
    expect(on.previews).toEqual([REPLY, REPLY]);        // never the pre-warmed text
    expect(on.shared.size).toBe(1);
    expect(on.shared.get("s1", sigOf(T0 + 2_000))).toBe(on.poison);   // anything-back neither read nor changed the shared cache
  });
});
