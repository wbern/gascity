// gcw-nlcd0: follow-ups to a busy agent are accepted at once and delivered in order. A send to a session whose turn is running is
// sent as follow_up where the session supports it (queued for the turn boundary), with a short FYI; an identical send within the
// replay window is not sent twice unless repeat is set; a sent message is confirmed only as sent (William, 2026-12-20).
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient } from "../src/gc-client.js";
import { WRITE_SCOPE, WriteGate, type WriteConfig } from "../src/writes.js";
import { acceptedBody, submitOutcomeResponse } from "./fixtures/request-outcome.js";

/** No phrase that tells the person a reply has not come yet, that it will be reported, or that the agent is still working. */
export const PENDING_PHRASE = /no (new )?reply|not (yet )?(replied|answered)|reply yet|will (tell|let) you|tell you when|still working|not yet verified|completion is (still )?unverified|completion is unknown/i;

const SESSIONS = { total: 2, items: [
  { id: "gc2-wisp-bld", state: "active", alias: "builder", template: "lab/builder", running: true },
  { id: "gc2-wisp-old", state: "active", alias: "oldtimer", template: "lab/oldtimer", running: true },
] };

interface Detail { outcome?: (n: number) => unknown; turn?: string; followUp?: boolean; unreadable?: boolean; loseFirstPost?: boolean; losePosts?: number[]; transcriptFails?: boolean; vanishAfterPost?: boolean; abortSessionsRead?: "always" | "afterPost" }
function supervisor(detail: Detail = {}) {
  const posts: { path: string; body: any; key: string }[] = [];
  const reads: string[] = [];
  let outcomeReads = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const p = new URL(url).pathname;
    if (init?.method === "POST") {
      const n = posts.length + 1;   // this POST's 1-based index
      if ((detail.loseFirstPost && n === 1) || detail.losePosts?.includes(n)) { posts.push({ path: p, body: JSON.parse(String(init.body)), key: "lost" }); throw new TypeError("socket hang up"); }
      const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
      posts.push({ path: p, body: JSON.parse(String(init.body)), key: headers["idempotency-key"] });
      return Response.json(acceptedBody(`req-${posts.length}`), { status: 202 });
    }
    if (/\/request\/[^/]+$/.test(p) && detail.outcome) return Response.json(detail.outcome(++outcomeReads));
    { const o = submitOutcomeResponse(p); if (o) return o; }
    reads.push(p);
    if (p.endsWith("/sessions") && (detail.abortSessionsRead === "always" || (detail.abortSessionsRead === "afterPost" && posts.length))) {
      const e = new Error("The operation was aborted"); e.name = "AbortError"; throw e;   // GcClient maps this to a read timeout
    }
    if (p.endsWith("/sessions")) return Response.json(detail.vanishAfterPost && posts.length ? { total: 0, items: [] } : SESSIONS);
    if (p.endsWith("/transcript")) return detail.transcriptFails ? Response.json({ status: 500, detail: "transcript store down" }, { status: 500 }) : Response.json({ format: "conversation", turns: [] });
    if (/\/session\/gc2-wisp-[a-z]+$/.test(p)) {
      if (detail.vanishAfterPost && posts.length) return Response.json({ status: 404, detail: "session not found" }, { status: 404 });   // gone entirely, not merely closed: a closed one stays readable by id
      if (detail.unreadable) return Response.json({ status: 500, detail: "boom" }, { status: 500 });
      return Response.json({ id: p.split("/").at(-1), state: "active", running: true, ...(detail.turn ? { turn: { state: detail.turn } } : {}),
        ...(detail.followUp === undefined ? {} : { submission_capabilities: { supports_default: true, supports_follow_up: detail.followUp, supports_interrupt_now: true } }) });
    }
    return Response.json({});
  }) as unknown as typeof fetch;
  return { posts, reads, fetchImpl };
}

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
function gate(detail: Detail = {}, cfg: Partial<WriteConfig> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-fu-")); dirs.push(dir);
  const sup = supervisor(detail);
  const audit: any[] = [];
  const g = new WriteGate(new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: sup.fetchImpl }), { enabled: true, controlDir: dir, ...cfg }, (e) => audit.push(e), () => Date.now());
  return { g, sup, audit };
}
const W = { client: "Claude (owner client)", principal: "client-1", scopes: ["gc:read", WRITE_SCOPE] };

describe("send_to_session to a busy agent (gcw-nlcd0)", () => {
  it("a second, different message to an agent mid-turn is sent at once as follow_up, with a short FYI that it is queued", async () => {
    const { g, sup } = gate({ turn: "running", followUp: true });
    const first = await g.submit(W, "builder", "Run the tests");
    const second = await g.submit(W, "builder", "Also check the lint output");
    for (const r of [first, second]) {
      expect(r.structured).toMatchObject({ sent: true, intent: "follow_up", requested_intent: "default", queued_for_turn_end: true, reply_may_merge: true });
      expect(r.text).toBe("Sent to builder. FYI it looks busy, so this is queued for when its current turn ends; one reply may answer both.");
      expect(r.text).not.toMatch(PENDING_PHRASE);
    }
    expect(sup.posts.map((x) => x.body.intent)).toEqual(["follow_up", "follow_up"]);
    expect(sup.posts.map((x) => x.body.message)).toEqual(["Run the tests", "Also check the lint output"]);
  });

  it("mid-turn but follow_up unsupported: sent as default, typed in now, with no FYI", async () => {
    const { g, sup } = gate({ turn: "running", followUp: false });
    const r = await g.submit(W, "builder", "Run the tests");
    expect(r.structured).toMatchObject({ sent: true, intent: "default" });
    expect(r.structured).not.toHaveProperty("queued_for_turn_end");
    expect(sup.posts[0].body.intent).toBe("default");
    expect(r.text).toBe("Sent to builder.");
  });

  it("an idle agent, or an unreadable session detail, gets a plain default send", async () => {
    for (const detail of [{ turn: "ended", followUp: true }, { followUp: true }, { unreadable: true }] as Detail[]) {
      const { g, sup } = gate(detail);
      const r = await g.submit(W, "builder", "Run the tests");
      expect(r.structured, JSON.stringify(detail)).toMatchObject({ sent: true, intent: "default" });
      expect(sup.posts[0].body.intent, JSON.stringify(detail)).toBe("default");
    }
  });

  it("an explicit intent is never changed", async () => {
    for (const intent of ["follow_up", "interrupt_now"] as const) {
      const { g, sup } = gate({ turn: "running", followUp: true });
      const r = await g.submit(W, "builder", "Stop and look at this", intent);
      expect(r.structured.intent).toBe(intent);
      expect(sup.posts[0].body.intent).toBe(intent);
      expect(r.structured).not.toHaveProperty("requested_intent");
    }
  });

  it("the same message again within the window is not sent twice, and says so; repeat sends it again", async () => {
    const { g, sup } = gate();
    expect((await g.submit(W, "builder", "continue")).structured.sent).toBe(true);
    const again = await g.submit(W, "builder", "continue");
    expect(again.structured).toMatchObject({ replayed: true });
    expect(again.text).toMatch(/not sent twice/);
    expect(again.text).toMatch(/repeat/);
    expect(sup.posts).toHaveLength(1);
    const repeated = await g.submit(W, "builder", "continue", "default", undefined, { repeat: true });
    expect(repeated.structured).toMatchObject({ sent: true });
    expect(repeated.structured).not.toHaveProperty("replayed");
    expect(sup.posts).toHaveLength(2);
    expect(new Set(sup.posts.map((x) => x.key)).size).toBe(2);
  });

  it("a sent message is confirmed only as sent: no pending-reply or completion line", async () => {
    const { g } = gate();
    const r = await g.submit(W, "builder", "Run the tests");
    expect(r.text).toBe("Sent to builder.");
    expect(r.structured).toMatchObject({ sent: true, completion: "not_proven", handle: expect.any(String) });
  });

  it("repeat never resends a message whose earlier outcome is unknown", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-fuj-")); dirs.push(dir);
    const { g, sup } = gate({ loseFirstPost: true }, { journalFile: path.join(dir, "send-journal.json") });
    const first = await g.submit(W, "builder", "deploy now");
    expect(first.structured.sent).not.toBe(true);
    const repeated = await g.submit(W, "builder", "deploy now", "default", undefined, { repeat: true });
    expect(repeated.structured.sent).not.toBe(true);
    expect(repeated.structured.reason).toMatch(/^outcome_unknown/);
    expect(sup.posts).toHaveLength(1);
  });

  it("Fable #349 blocking: a repeat after a repeat whose outcome is unknown is refused, and nothing more is POSTed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-fuk-")); dirs.push(dir);
    const { g, sup } = gate({ losePosts: [2] }, { journalFile: path.join(dir, "send-journal.json") });
    expect((await g.submit(W, "builder", "deploy now")).structured.sent).toBe(true);
    const lost = await g.submit(W, "builder", "deploy now", "default", undefined, { repeat: true });
    expect(lost.structured.sent).not.toBe(true);
    const again = await g.submit(W, "builder", "deploy now", "default", undefined, { repeat: true });
    expect(again.structured).toMatchObject({ sent: false, reason: "outcome_unknown_repeat" });
    expect(sup.posts).toHaveLength(2);
  });

  it("without a journal file a repeat after an unknown first send is refused too (in memory)", async () => {
    const { g, sup } = gate({ loseFirstPost: true });
    expect((await g.submit(W, "builder", "deploy now")).structured.sent).not.toBe(true);
    const rep = await g.submit(W, "builder", "deploy now", "default", undefined, { repeat: true });
    expect(rep.structured).toMatchObject({ sent: false, reason: "outcome_unknown_repeat" });
    expect(sup.posts).toHaveLength(1);
  });

  it("after a restart, the journal's replay of an accepted send says it was not sent twice, with no completion line", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-fur-")); dirs.push(dir);
    const journalFile = path.join(dir, "send-journal.json");
    const one = gate({}, { journalFile });
    expect((await one.g.submit(W, "builder", "ship it")).structured.sent).toBe(true);
    const two = gate({}, { journalFile });   // a new process on the same journal
    const r = await two.g.submit(W, "builder", "ship it");
    expect(r.text).toMatch(/not sent twice/);
    expect(r.text).not.toMatch(PENDING_PHRASE);
    expect(two.sup.posts).toHaveLength(0);
  });
});

describe("send_to_session with wait speaks problems, never swallows them (Fable #349)", () => {
  it("a transcript read that fails during the wait is spoken as an error, not as 'Sent to X.'", async () => {
    const { buildTools } = await import("../src/tools.js");
    const { SendMarkers } = await import("../src/reply-state.js");
    const sup = supervisor({ transcriptFails: true });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-fuw-")); dirs.push(dir);
    const markers = new SendMarkers({});
    const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: sup.fetchImpl });
    const g = new WriteGate(gc, { enabled: true, controlDir: dir }, () => {}, () => Date.now(), markers);
    let t = Date.now();
    const clock = { now: () => t, sleep: async (ms: number) => { t += ms; } };
    const tools = buildTools({ gc, mailAgent: "human", now: () => new Date(), writes: g, markers, clock } as any, W as any);
    const r = await tools.find((x) => x.name === "send_to_session")!.handler({ session: "builder", text: "Run the tests", wait: 2 });
    expect(r.text).not.toBe("Sent to builder.");
    expect(r.structured).toMatchObject({ sent: true, error: true });
  });

  it("gcw-egwly: a send still pending when it returns is waited on, and its later failure ends the wait as not delivered", async () => {
    const { buildTools } = await import("../src/tools.js");
    const { SendMarkers } = await import("../src/reply-state.js");
    const pending = { state: "pending", operation: "session.submit", request_id: "req-1" };
    const failed = { state: "failed", operation: "session.submit", request_id: "req-1", event: { type: "request.failed", payload: { request_id: "req-1", operation: "session.submit", error_code: "resolve_failed", error_message: "session not found" } } };
    const sup = supervisor({ outcome: (n) => (n <= 21 ? pending : failed) });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-fue-")); dirs.push(dir);
    const markers = new SendMarkers({});
    const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: sup.fetchImpl });
    let t = Date.now();
    const clock = { now: () => t, sleep: async (ms: number) => { t += ms; } };
    const g = new WriteGate(gc, { enabled: true, controlDir: dir }, () => {}, clock.now, markers, clock);
    const tools = buildTools({ gc, mailAgent: "human", now: () => new Date(), writes: g, markers, clock } as any, W as any);
    const r = await tools.find((x) => x.name === "send_to_session")!.handler({ session: "builder", text: "Run the tests", wait: 2 });
    expect(r.structured).toMatchObject({ sent: false, reason: "not_delivered", send: { delivery: "pending", sent: true } });
    expect(r.text).toContain("Nothing was sent");
  });

  it("F4: a wait that cannot find the session any more (found:false, no reason) is spoken, not swallowed as 'Sent to X.'", async () => {
    const { buildTools } = await import("../src/tools.js");
    const { SendMarkers } = await import("../src/reply-state.js");
    const sup = supervisor({ vanishAfterPost: true });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-fuv-")); dirs.push(dir);
    const markers = new SendMarkers({});
    const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: sup.fetchImpl });
    const g = new WriteGate(gc, { enabled: true, controlDir: dir }, () => {}, () => Date.now(), markers);
    let t = Date.now();
    const clock = { now: () => t, sleep: async (ms: number) => { t += ms; } };
    const tools = buildTools({ gc, mailAgent: "human", now: () => new Date(), writes: g, markers, clock } as any, W as any);
    const r = await tools.find((x) => x.name === "send_to_session")!.handler({ session: "builder", text: "Run the tests", wait: 2 });
    expect(sup.posts).toHaveLength(1);
    expect(r.structured).toMatchObject({ sent: true, found: false });
    expect(r.text).not.toBe("Sent to builder.");
  });

  it("N3: a read timeout says the message was sent only when a send preceded the wait (a handle)", async () => {
    const { buildTools } = await import("../src/tools.js");
    const { SendMarkers } = await import("../src/reply-state.js");
    const toolsFor = (detail: Detail) => {
      const sup = supervisor(detail);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-fut-")); dirs.push(dir);
      const markers = new SendMarkers({});
      const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: sup.fetchImpl });
      const g = new WriteGate(gc, { enabled: true, controlDir: dir }, () => {}, () => Date.now(), markers);
      let t = Date.now();
      const clock = { now: () => t, sleep: async (ms: number) => { t += ms; } };
      return buildTools({ gc, mailAgent: "human", now: () => new Date(), writes: g, markers, clock } as any, W as any);
    };
    const noSend = await toolsFor({ abortSessionsRead: "always" }).find((x) => x.name === "wait_for_reply")!.handler({ session: "builder", max_seconds: 2 });
    expect(noSend.structured).toMatchObject({ reason: "read_timeout" });
    expect(noSend.text).toBe("Gas City did not answer the read in time, so the reply could not be checked.");
    const tools = toolsFor({ abortSessionsRead: "afterPost" });
    const sent = await tools.find((x) => x.name === "send_to_session")!.handler({ session: "builder", text: "Run the tests" });
    const after = await tools.find((x) => x.name === "wait_for_reply")!.handler({ handle: sent.structured.handle, max_seconds: 2 });
    expect(after.structured).toMatchObject({ reason: "read_timeout" });
    expect(after.text).toMatch(/The message itself was sent; do not send it again\.$/);
  });

  it("the served guide never tells the model to announce a pending reply", async () => {
    const { GUIDE } = await import("../src/guide.js");
    for (const [topic, g] of Object.entries(GUIDE)) for (const rule of g.rules) expect(rule, topic).not.toMatch(/(say|tell|announce)[^.]*(no reply|not replied|reply yet|will (tell|report))/i);
  });
});
