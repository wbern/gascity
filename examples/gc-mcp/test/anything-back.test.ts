// "Anything back?" (gcw-lads7): wait_for_reply and latest_reply with no session and no handle answer over every open send handle in the caller's
// scope: who answered (final reply, turn ended), who is still working, who needs input, who has nothing new. A client-held cursor filters what was
// already reported; the server stores nothing about it. With no open handles in scope both tools answer exactly as before.
import { describe, it, expect } from "vitest";
import { GcClient } from "../src/gc-client.js";
import { SendMarkers } from "../src/reply-state.js";
import { buildTools } from "../src/tools.js";
import { withCliEquivalent } from "../src/tool-manifest.js";
import { redactText } from "../src/redact.js";
import { CURSOR_MAX_CHARS, MAX_AGENTS, decodeCursor, encodeCursor, ownerScope } from "../src/anything-back.js";
import { buildVoiceTools, replyId, UNTRUSTED_MARK } from "../src/voice.js";

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const asst = (ms: number, text: string) => ({ role: "assistant", text, timestamp: iso(ms) });
const CLAUDE = "claude-static", GPT = "chatgpt-static", DCR = "dcr-registered";
const ended = (ms: number) => ({ turn: { state: "ended" }, activity: "idle", last_active: iso(ms) });
const running = (ms: number) => ({ turn: { state: "running" }, activity: "working", last_active: iso(ms) });
const HELPER_FINAL = "Helper final answer: the build is green.";

type Scripted<T> = T | ((t: number) => T);
interface Agent { alias: string; detail: Scripted<Record<string, unknown> | null>; turns: Scripted<unknown[]>; format?: string }
const at = <T>(v: Scripted<T>, t: number): T => (typeof v === "function" ? (v as (t: number) => T)(t) : v);

function world(agents: Record<string, Agent>) {
  const clock = { t: T0 + 5_000, now() { return clock.t; }, async sleep(ms: number) { clock.t += ms; } };
  const transcripts: Record<string, number> = {}, details: Record<string, number> = {};
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string) => {
    const p = new URL(url).pathname;
    if (p.endsWith("/sessions")) return Response.json({ total: Object.keys(agents).length, items: Object.entries(agents).map(([id, a]) => ({ id, alias: a.alias, state: "active", running: true })) });
    const m = /\/session\/([^/]+)(\/transcript)?$/.exec(p);
    if (m) {
      const id = decodeURIComponent(m[1]), a = agents[id];
      if (!a) return Response.json({ detail: "not found" }, { status: 404 });
      if (m[2]) { transcripts[id] = (transcripts[id] ?? 0) + 1; return Response.json({ id, format: a.format ?? "conversation", turns: at(a.turns, clock.t) }); }
      details[id] = (details[id] ?? 0) + 1;
      const dt = at(a.detail, clock.t);
      return dt ? Response.json({ id, alias: a.alias, state: "active", running: true, ...dt }) : Response.json({}, { status: 500 });
    }
    return Response.json({});
  }) as unknown as typeof fetch });
  const markers = new SendMarkers({ now: () => clock.t });
  const d = { gc, markers, mailAgent: "human", now: () => new Date(clock.t), clock, defaultSession: "s1", scopeOf: ownerScope([CLAUDE, GPT]) };
  const tool = (principal: string, name: "wait_for_reply" | "latest_reply", over: Record<string, unknown> = {}) =>
    buildTools({ ...d, ...over } as any, { client: "app", principal, scopes: ["gc:read"] }).find((t) => t.name === name)!;
  /** The same tool without the cross-handle answer: what a call with a session, a handle or no open send in scope must still give. */
  const base = (principal: string, name: "wait_for_reply" | "latest_reply") =>
    withCliEquivalent(buildVoiceTools(d as any, { client: "app", principal, scopes: ["gc:read"] })).find((t) => t.name === name)!;
  const call = async (principal: string, name: "wait_for_reply" | "latest_reply", args: Record<string, unknown> = {}) => (await tool(principal, name).handler(args)).structured as any;
  return { clock, markers, tool, base, call, transcripts, details };
}

/** helper (s1) answered and ended its turn; builder (s2) is still running. One send to each, from the static Claude client. */
function twoAgents() {
  const w = world({
    s1: { alias: "helper", detail: ended(T0 + 2_000), turns: [asst(T0 - 5_000, "an older answer"), asst(T0 + 1_000, "Looking first..."), asst(T0 + 2_000, HELPER_FINAL)] },
    s2: { alias: "builder", detail: running(T0 + 3_000), turns: [asst(T0 + 1_500, "Builder interim progress...")] },
  });
  const h1 = w.markers.create(CLAUDE, "s1", T0), h2 = w.markers.create(CLAUDE, "s2", T0);
  return { ...w, h1, h2 };
}
const agentOf = (r: any, name: string) => r.agents.find((a: any) => a.name === name);

describe("anything back: several agents at once", () => {
  it("one answered, one still running: both reported correctly, and only the answering one's transcript is read", async () => {
    const w = twoAgents();
    const res = await w.tool(CLAUDE, "latest_reply").handler({});
    const r = res.structured as any;
    expect(r).toMatchObject({ aggregate: true, news: true, complete: false, completion: "not_proven" });
    expect(agentOf(r, "helper")).toMatchObject({ session: "s1", handle: w.h1, status: "answered", turn_state: "ended", turn_complete: true, interim: false,
      reply_id: replyId(iso(T0 + 2_000), HELPER_FINAL), preview: HELPER_FINAL, untrusted: true,
      read_more: { tool: "read_more", arguments: { session: "s1", offset: 0, reply_id: replyId(iso(T0 + 2_000), HELPER_FINAL) } } });
    const builder = agentOf(r, "builder");
    expect(builder).toMatchObject({ session: "s2", handle: w.h2, status: "working", turn_state: "running" });
    expect(builder.preview).toBeUndefined();
    expect(builder.reply_id).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain("Builder interim progress");   // text written while a turn runs is never the answer
    expect(w.transcripts).toEqual({ s1: 1 });                             // cheap state first: the running agent's transcript is never fetched
    expect(res.text).toMatch(/^Helper answered; builder is still working\./);
    expect(res.text).toContain(UNTRUSTED_MARK);
    expect(res.text.length).toBeLessThanOrEqual(280);
  });

  it("wait_for_reply answers at once when something is already new", async () => {
    const w = twoAgents();
    const r = await w.call(CLAUDE, "wait_for_reply");
    expect(r).toMatchObject({ aggregate: true, news: true, waited_ms: 0 });
    expect(agentOf(r, "helper").status).toBe("answered");
    expect(agentOf(r, "builder").status).toBe("working");
    expect(w.transcripts).toEqual({ s1: 1 });
  });

  it("wait_for_reply polls the cheap state until an agent answers, reading its transcript only once its turn ended", async () => {
    const END = T0 + 12_000;
    const w = world({
      s1: { alias: "helper", detail: (t) => (t < END ? running(t) : ended(END)), turns: (t) => [asst(T0 + 1_000, "Looking first..."), ...(t < END ? [] : [asst(END, HELPER_FINAL)])] },
    });
    const h1 = w.markers.create(CLAUDE, "s1", T0);
    const r = await w.call(CLAUDE, "wait_for_reply", { max_seconds: 20 });
    expect(agentOf(r, "helper")).toMatchObject({ handle: h1, status: "answered", preview: HELPER_FINAL, turn_complete: true });
    expect(r.waited_ms).toBeGreaterThan(0);
    expect(r.waited_ms).toBeLessThan(20_000);
    expect(r.polls).toBeGreaterThan(1);
    expect(w.details.s1).toBe(r.polls);
    expect(w.transcripts).toEqual({ s1: 1 });
  });

  it("wait_for_reply with nothing new waits the default 10 s and says who is still working, with continue_wait carrying the cursor", async () => {
    const w = world({ s2: { alias: "builder", detail: (t) => running(t), turns: [] } });
    w.markers.create(CLAUDE, "s2", T0);
    const res = await w.tool(CLAUDE, "wait_for_reply").handler({});
    const r = res.structured as any;
    expect(r).toMatchObject({ aggregate: true, news: false, waited_ms: 10_000 });
    expect(agentOf(r, "builder").status).toBe("working");
    expect(r.continue_wait).toEqual({ tool: "wait_for_reply", arguments: { cursor: r.next_cursor, max_seconds: 10 } });
    expect(res.text).toBe("Builder is still working. Same as: gc session logs <session> --follow");
    expect(w.transcripts).toEqual({});
  });

  it("an agent waiting for input or reporting an error is reported from its state alone", async () => {
    const w = world({
      s1: { alias: "helper", detail: { program_status: { state: "blocked", kind: "question" }, last_active: iso(T0 + 1_000) }, turns: [] },
      s2: { alias: "builder", detail: { program_status: { state: "error" }, last_active: iso(T0 + 1_000) }, turns: [] },
    });
    w.markers.create(CLAUDE, "s1", T0); w.markers.create(CLAUDE, "s2", T0);
    const res = await w.tool(CLAUDE, "wait_for_reply").handler({ max_seconds: 5 });
    const r = res.structured as any;
    expect(r.news).toBe(true);
    expect(r.waited_ms).toBe(0);
    expect(agentOf(r, "helper")).toMatchObject({ status: "waiting_for_input", observation: { source: "program_status", kind: "question" } });
    expect(agentOf(r, "builder")).toMatchObject({ status: "reporting_error", observation: { source: "program_status" } });
    expect(res.text).toMatch(/helper is waiting for input/i);
    expect(w.transcripts).toEqual({});
  });

  it("an unreadable record or transcript is said per agent, never as nothing new, and the others still answer", async () => {
    const w = world({
      s1: { alias: "helper", detail: null, turns: [] },
      s2: { alias: "builder", detail: ended(T0 + 1_000), turns: [], format: "text" },
      s3: { alias: "fixer", detail: ended(T0 + 1_000), turns: [asst(T0 + 1_000, "Fixed.")] },
    });
    w.markers.create(CLAUDE, "s1", T0); w.markers.create(CLAUDE, "s2", T0 + 1); w.markers.create(CLAUDE, "s3", T0 + 2);
    const r = await w.call(CLAUDE, "latest_reply");
    expect(agentOf(r, "s1")).toMatchObject({ session: "s1", status: "state_unknown" });
    expect(agentOf(r, "builder")).toMatchObject({ status: "transcript_unavailable", reason: "conversation_unavailable", preview_tool: { tool: "peek_session", arguments: { session: "s2" } } });
    expect(agentOf(r, "fixer")).toMatchObject({ status: "answered", preview: "Fixed." });
    expect(w.transcripts.s1).toBeUndefined();
  });

  it("past eight agents the rest are counted, not read", async () => {
    const agents: Record<string, Agent> = {};
    for (let i = 1; i <= 9; i++) agents[`s${i}`] = { alias: `agent${i}`, detail: running(T0 + 1_000), turns: [] };
    const w = world(agents);
    for (let i = 1; i <= 9; i++) w.markers.create(CLAUDE, `s${i}`, T0 + i);
    const res = await w.tool(CLAUDE, "latest_reply").handler({});
    const r = res.structured as any;
    expect(r.agents).toHaveLength(8);
    expect(r.agents[0].session).toBe("s9");   // newest send first
    expect(r.omitted_agents).toBe(1);
    expect(w.details.s1).toBeUndefined();
    expect(res.text).toContain("1 more not checked.");
    expect(res.text.length).toBeLessThanOrEqual(280);
  });

  it("several sends to one agent report that agent once, under its newest handle", async () => {
    const w = twoAgents();
    const newer = w.markers.create(GPT, "s1", T0 + 100);
    const r = await w.call(CLAUDE, "latest_reply");
    expect(r.agents.filter((a: any) => a.session === "s1")).toHaveLength(1);
    expect(agentOf(r, "helper").handle).toBe(newer);
  });
});

describe("anything back: the cursor", () => {
  it("next_cursor suppresses replies already reported; a newer reply shows up again", async () => {
    const w = twoAgents();
    const first = await w.call(CLAUDE, "latest_reply");
    expect(first.next_cursor).toMatch(/^ab1\./);
    const fetchesBefore = w.transcripts.s1;
    const again = await w.call(CLAUDE, "latest_reply", { cursor: first.next_cursor });
    expect(agentOf(again, "helper")).toMatchObject({ status: "nothing_new" });
    expect(agentOf(again, "helper").preview).toBeUndefined();
    expect(again.news).toBe(false);
    expect(w.transcripts.s1).toBe(fetchesBefore);   // its activity has not moved past what the cursor saw: no transcript read
    expect(again.next_cursor).toBe(first.next_cursor);

    // the agent answers again later
    const w2 = world({
      s1: { alias: "helper", detail: ended(T0 + 8_000), turns: [asst(T0 + 2_000, HELPER_FINAL), asst(T0 + 8_000, "A newer answer.")] },
    });
    const h = w2.markers.create(CLAUDE, "s1", T0);
    const seen = encodeCursor({ v: 1, seen: { [h]: replyId(iso(T0 + 2_000), HELPER_FINAL) }, at: { [h]: T0 + 2_000 } });
    const newer = await w2.call(CLAUDE, "latest_reply", { cursor: seen });
    expect(agentOf(newer, "helper")).toMatchObject({ status: "answered", preview: "A newer answer.", reply_id: replyId(iso(T0 + 8_000), "A newer answer.") });
    expect(newer.next_cursor).not.toBe(seen);
    expect(decodeCursor(newer.next_cursor)).toEqual({ ok: true, cursor: { v: 1, seen: { [h]: replyId(iso(T0 + 8_000), "A newer answer.") }, at: { [h]: T0 + 8_000 } } });
  });

  it("a dropped response is replayed: the same cursor twice gives identical answers, from both tools", async () => {
    const w = twoAgents();
    expect(await w.call(CLAUDE, "latest_reply")).toEqual(await w.call(CLAUDE, "latest_reply"));
    const first = await w.call(CLAUDE, "latest_reply");
    const withCursor = { cursor: encodeCursor({ v: 1, seen: {}, at: {} }) };
    expect(await w.call(CLAUDE, "latest_reply", withCursor)).toEqual(await w.call(CLAUDE, "latest_reply", withCursor));
    expect(await w.call(CLAUDE, "wait_for_reply", withCursor)).toEqual(await w.call(CLAUDE, "wait_for_reply", withCursor));
    const next = { cursor: first.next_cursor };
    expect(await w.call(CLAUDE, "latest_reply", next)).toEqual(await w.call(CLAUDE, "latest_reply", next));
  });

  it("a malformed cursor is refused with a reason, before anything is read", async () => {
    const w = twoAgents();
    const b64 = (s: string) => `ab1.${Buffer.from(s).toString("base64url")}`;
    const handle = w.h1;
    const bad = [
      "garbage", "ab1.", "ab1.!!!", "ab2." + Buffer.from("{}").toString("base64url"), b64("not json"), b64("[]"), b64(JSON.stringify({ v: 2, seen: {}, at: {} })),
      b64(JSON.stringify({ v: 1, seen: { "not-a-handle": "abcdefabcdef" }, at: {} })), b64(JSON.stringify({ v: 1, seen: { [handle]: "XYZ" }, at: {} })),
      b64(JSON.stringify({ v: 1, seen: {}, at: { [handle]: -1 } })), b64(JSON.stringify({ v: 1, seen: {}, at: {}, extra: true })),
      b64(JSON.stringify({ v: 1, seen: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`h${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`, "abcdefabcdef"])), at: {} })),
      "ab1." + "A".repeat(CURSOR_MAX_CHARS),
    ];
    for (const cursor of bad) {
      for (const name of ["latest_reply", "wait_for_reply"] as const) {
        const res = await w.tool(CLAUDE, name).handler({ cursor });
        expect(res.structured, `${name} ${cursor.slice(0, 40)}`).toEqual({ found: false, reason: "bad_cursor" });
        expect(res.text).toMatch(/cursor/i);
      }
    }
    expect(w.details).toEqual({});
    expect(w.transcripts).toEqual({});
  });

  it("a cursor naming a handle outside the caller's scope leaks nothing and widens nothing", async () => {
    const w = twoAgents();
    const foreign = w.markers.create(DCR, "s2", T0);
    const cursor = encodeCursor({ v: 1, seen: { [foreign]: "abcdefabcdef", [w.h1]: "000000000000" }, at: { [foreign]: T0 } });
    const r = await w.call(CLAUDE, "latest_reply", { cursor });
    expect(JSON.stringify(r)).not.toContain(foreign);
    const next = decodeCursor(r.next_cursor);
    expect(next.ok && Object.keys(next.cursor.seen)).not.toContain(foreign);
    // the registered client's own view: its cursor naming the owner's handles shows none of them
    const own = await w.call(DCR, "latest_reply", { cursor: encodeCursor({ v: 1, seen: { [w.h1]: "abcdefabcdef", [w.h2]: "abcdefabcdef" }, at: {} }) });
    expect(own.agents.map((a: any) => a.handle)).toEqual([foreign]);
    expect(JSON.stringify(own)).not.toContain(w.h1);
    expect(JSON.stringify(own)).not.toContain(w.h2);
  });

  it("round-trips, stays bounded and survives output redaction unchanged", () => {
    const seen: Record<string, string> = {}, atMs: Record<string, number> = {};
    for (let i = 0; i < MAX_AGENTS; i++) { const h = `h${crypto.randomUUID()}`; seen[h] = replyId(String(i), `reply ${i}`); atMs[h] = T0 + i; }
    const c = { v: 1 as const, seen, at: atMs };
    const s = encodeCursor(c);
    expect(s.length).toBeLessThanOrEqual(CURSOR_MAX_CHARS);
    expect(redactText(s)).toBe(s);
    expect(decodeCursor(s)).toEqual({ ok: true, cursor: c });
    const h = `h${crypto.randomUUID()}`;
    expect(decodeCursor(encodeCursor({ ...c, seen: { ...seen, [h]: "abcdefabcdef" } })).ok).toBe(false);   // one entry more than an answer reports
  });
});

describe("anything back: scope", () => {
  it("the owner's static clients share one scope; every other client is its own; no identity has none", () => {
    const scopeOf = ownerScope([CLAUDE, GPT]);
    expect(scopeOf(CLAUDE)).toEqual([CLAUDE, GPT]);
    expect(scopeOf(GPT)).toEqual([CLAUDE, GPT]);
    expect(scopeOf(DCR)).toEqual([DCR]);
    expect(scopeOf("")).toEqual([]);
    expect(ownerScope([CLAUDE, undefined])(CLAUDE)).toEqual([CLAUDE]);
    expect(ownerScope([undefined, undefined])(DCR)).toEqual([DCR]);
  });

  it("a send from one static client is news for the other; a registered client sees neither, and its own send is invisible to them", async () => {
    const w = twoAgents();
    const dcr = w.markers.create(DCR, "s2", T0);
    const gpt = await w.call(GPT, "latest_reply");
    expect(gpt.agents.map((a: any) => a.handle).sort()).toEqual([w.h1, w.h2].sort());
    expect(JSON.stringify(gpt)).not.toContain(dcr);
    const reg = await w.call(DCR, "latest_reply");
    expect(reg.agents.map((a: any) => a.handle)).toEqual([dcr]);
  });

  it("SendMarkers.openFor lists only open handles of the given clients, newest first, bounded", () => {
    let now = T0;
    const m = new SendMarkers({ now: () => now, ttlMs: 60_000 });
    const old = m.create(CLAUDE, "s1", T0 - 1);
    now += 30_000;
    const a = m.create(CLAUDE, "s1", now), b = m.create(GPT, "s2", now + 1), c = m.create(CLAUDE, "s3", now + 2), x = m.create(DCR, "s1", now + 3);
    m.cancelWait(CLAUDE, c);
    expect(m.openFor([CLAUDE, GPT], 10).map((e) => e.handle)).toEqual([b, a, old]);
    now += 31_000;   // `old` expired
    expect(m.openFor([CLAUDE, GPT], 10).map((e) => e.handle)).toEqual([b, a]);
    expect(m.openFor([CLAUDE, GPT], 1)).toEqual([{ handle: b, client: GPT, session: "s2", since: T0 + 30_001 }]);
    expect(m.openFor([DCR], 10).map((e) => e.handle)).toEqual([x]);
    expect(m.openFor([], 10)).toEqual([]);
  });
});

describe("anything back: everything else stays as it was", () => {
  it("no open handles in scope: both tools give exactly today's default-session answer", async () => {
    const cases: [string, (w: ReturnType<typeof twoAgents>) => void][] = [
      ["no handles at all", () => {}],
      ["only another client's handles", (w) => { w.markers.create(DCR, "s2", T0); }],
      ["only cancelled handles", (w) => { const h = w.markers.create(CLAUDE, "s2", T0); w.markers.cancelWait(CLAUDE, h); }],
    ];
    for (const [label, setup] of cases) {
      for (const name of ["latest_reply", "wait_for_reply"] as const) {
        const fresh = () => { const w = world({
          s1: { alias: "helper", detail: ended(T0 + 2_000), turns: [asst(T0 + 2_000, HELPER_FINAL)] },
          s2: { alias: "builder", detail: running(T0 + 3_000), turns: [] },
        }); setup(w as any); return w; };
        const now = await fresh().tool(CLAUDE, name).handler({ max_seconds: 2 });
        const before = await fresh().base(CLAUDE, name).handler({ max_seconds: 2 });
        expect(now, `${label}: ${name}`).toEqual(before);
        expect((now.structured as any).aggregate).toBeUndefined();
      }
    }
  });

  it("a session, handle, since or after_reply_id keeps today's targeted answer, cursor or not", async () => {
    const a = twoAgents();
    const cursor = encodeCursor({ v: 1, seen: {}, at: {} });
    const targeted = { latest_reply: [{ session: "helper" }, { session: "builder" }],
      wait_for_reply: [{ session: "helper", max_seconds: 1 }, { session: "builder", max_seconds: 1 }, { since: `m${T0}`, max_seconds: 1 }, { after_reply_id: "abcdefabcdef", max_seconds: 1 }] };
    for (const [name, argSets] of Object.entries(targeted) as ["latest_reply" | "wait_for_reply", Record<string, unknown>[]][]) {
      for (const args of argSets) {
        const x = twoAgents(), y = twoAgents();
        expect(await x.tool(CLAUDE, name).handler({ ...args, cursor }), `${name} ${JSON.stringify(args)}`).toEqual(await y.base(CLAUDE, name).handler(args));
      }
    }
    const withHandle = await a.tool(CLAUDE, "wait_for_reply").handler({ handle: a.h1, cursor, max_seconds: 1 });
    expect(withHandle.structured).toMatchObject({ handle: a.h1, page: HELPER_FINAL, turn_complete: true });
    expect((withHandle.structured as any).aggregate).toBeUndefined();
    const cancelNeedsHandle = await a.tool(CLAUDE, "wait_for_reply").handler({ cancel_wait: true });
    expect(cancelNeedsHandle.structured).toEqual({ found: false, reason: "handle_required" });
  });

  it("the cursor is part of the frozen definition, described and right after session, with or without open handles", () => {
    const w = twoAgents(), bare = world({});
    for (const name of ["latest_reply", "wait_for_reply"] as const) {
      for (const tool of [w.tool(CLAUDE, name), bare.tool(CLAUDE, name)]) {
        expect(Object.keys(tool.inputShape).slice(0, 2)).toEqual(["session", "cursor"]);
        expect(tool.description.length).toBeLessThanOrEqual(420);
        expect((tool.inputShape.cursor as any).description).toMatch(/next_cursor/);
      }
      expect(w.base(CLAUDE, name).inputShape).toEqual(w.tool(CLAUDE, name).inputShape);
      expect(w.base(CLAUDE, name).description).toBe(w.tool(CLAUDE, name).description);
    }
  });
});

// gcw-e2p74 (AC5, corrected in round 8): a failed reply-state READ must never become a definite answer. The default wait_for_reply / latest_reply say reply tracking is
// unavailable (as develop did); they do not fall back to the default-session answer.
describe("default wait_for_reply and latest_reply with an unreadable reply state", () => {
  const boom = () => { throw new Error("reply state exploded"); };
  const THROWING = { resolve: boom, openFor: boom, get: boom, set: boom, requestOf: () => undefined } as never;
  for (const name of ["wait_for_reply", "latest_reply"] as const) {
    it(`${name} says reply tracking is unavailable and does not answer about the default session`, async () => {
      const w = twoAgents();
      const r = await w.tool(CLAUDE, name, { markers: THROWING }).handler({ max_seconds: 1 });
      expect(r.structured).toMatchObject({ error: true, kind: "reply_state_unavailable", automatic_retry: false });
      expect(r.text).toContain("Do not resend automatically");
      expect(r.structured.reply_available).toBeUndefined();
    });
  }
});
