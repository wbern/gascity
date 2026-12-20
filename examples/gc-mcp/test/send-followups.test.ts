// gcw-nlcd0: follow-ups to a busy agent are accepted at once and delivered in order. A send to a session whose turn is running is
// sent as follow_up where the session supports it (queued for the turn boundary), with a short FYI; an identical send within the
// replay window is not sent twice unless repeat is set; a sent message is confirmed only as sent (William, 2026-12-20).
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient } from "../src/gc-client.js";
import { WRITE_SCOPE, WriteGate, type WriteConfig } from "../src/writes.js";

/** No phrase that tells the person a reply has not come yet, that it will be reported, or that the agent is still working. */
export const PENDING_PHRASE = /no (new )?reply|not (yet )?(replied|answered)|reply yet|will (tell|let) you|tell you when|still working|not yet verified/i;

const SESSIONS = { total: 2, items: [
  { id: "gc2-wisp-bld", state: "active", alias: "builder", template: "lab/builder", running: true },
  { id: "gc2-wisp-old", state: "active", alias: "oldtimer", template: "lab/oldtimer", running: true },
] };

interface Detail { turn?: string; followUp?: boolean; unreadable?: boolean; loseFirstPost?: boolean }
function supervisor(detail: Detail = {}) {
  const posts: { path: string; body: any; key: string }[] = [];
  const reads: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const p = new URL(url).pathname;
    if (init?.method === "POST") {
      if (detail.loseFirstPost && posts.length === 0) { posts.push({ path: p, body: JSON.parse(String(init.body)), key: "lost" }); throw new TypeError("socket hang up"); }
      const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
      posts.push({ path: p, body: JSON.parse(String(init.body)), key: headers["idempotency-key"] });
      return Response.json({ request_id: `req-${posts.length}`, status: "accepted" }, { status: 202 });
    }
    reads.push(p);
    if (p.endsWith("/sessions")) return Response.json(SESSIONS);
    if (/\/session\/gc2-wisp-[a-z]+$/.test(p)) {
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
      expect(r.structured).toMatchObject({ sent: true, intent: "follow_up", requested_intent: "default", queued_for_turn_end: true });
      expect(r.text).toMatch(/^Sent to builder\. FYI it is in the middle of a turn, so it reads this when that turn ends\.$/);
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
    expect(repeated.text).toMatch(/unknown/i);
    expect(sup.posts).toHaveLength(1);
  });
});
