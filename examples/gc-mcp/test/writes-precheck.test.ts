// SubmitOpts.precheck: a caller's look at the resolved target, run by WriteGate.run after every gate (scope, kill switch, resolution, deny and allow lists, attached
// terminals, replay, the second factor) and before the rate spend and the send. A refusal goes out through run's own refusal path; a chosen intent is the intent sent.
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient } from "../src/gc-client.js";
import { WRITE_SCOPE, WriteGate, type Precheck, type WriteConfig } from "../src/writes.js";
import { acceptedBody, submitOutcomeResponse } from "./fixtures/request-outcome.js";

const SESSIONS = { total: 3, items: [
  { id: "gc2-wisp-aaa", state: "active", alias: "overseer", template: "ops/overseer", running: true },
  { id: "gc2-wisp-bbb", state: "active", alias: "ops/worker-3", template: "ops/worker-3", running: true },
  { id: "gc2-wisp-ccc", state: "active", alias: "ops/worker-4", template: "ops/worker-4", running: true, attached: true },
] };

function supervisor() {
  const posts: { path: string; body: any }[] = [];
  const reads: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const p = new URL(url).pathname;
    if (init?.method === "POST") { posts.push({ path: p, body: JSON.parse(String(init.body)) }); return Response.json(acceptedBody(`req-${posts.length}`), { status: 202 }); }
    { const o = submitOutcomeResponse(p); if (o) return o; }
    reads.push(p);
    if (p.endsWith("/sessions")) return Response.json(SESSIONS);
    return Response.json({ id: p.split("/").at(-1), state: "active", running: true, turn: { state: "running" }, submission_capabilities: { supports_follow_up: true } });
  }) as unknown as typeof fetch;
  return { posts, reads, fetchImpl };
}

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
function gate(cfg: Partial<WriteConfig> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-pre-")); dirs.push(dir);
  const sup = supervisor();
  const audit: any[] = [];
  const g = new WriteGate(new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: sup.fetchImpl }), { enabled: true, controlDir: dir, ...cfg }, (e) => audit.push(e), () => Date.now());
  return { g, sup, audit, dir };
}
const W = { client: "Claude (owner client)", principal: "client-1", scopes: ["gc:read", WRITE_SCOPE] };
const calls = () => { const seen: string[] = []; const pre: Precheck = async (hit) => { seen.push(hit.id); return undefined; }; return { seen, pre }; };

describe("the precheck sits after every gate", () => {
  it("is not called without gc:write, with writes off, for an ambiguous, unknown, denied or attached target, or when the message is bad", async () => {
    const { seen, pre } = calls();
    const off = gate({ enabled: false });
    const denied = gate({ deny: ["ops/worker-3"] });
    const noAttach = gate({ allowAttached: false });
    const live = gate();
    const o = { precheck: pre };
    expect((await live.g.submit({ ...W, scopes: ["gc:read"] }, "overseer", "hi", "follow_up", undefined, o)).structured.reason).toBe("no_write_scope");
    expect((await off.g.submit(W, "overseer", "hi", "follow_up", undefined, o)).structured.reason).toBe("writes_disabled");
    expect((await live.g.submit(W, "ops", "hi", "follow_up", undefined, o)).structured.reason).toBe("ambiguous_session");
    expect((await live.g.submit(W, "nobody-here", "hi", "follow_up", undefined, o)).structured.reason).toBe("no_such_session");
    expect((await denied.g.submit(W, "ops/worker-3", "hi", "follow_up", undefined, o)).structured.reason).toBe("denied_session");
    expect((await noAttach.g.submit(W, "ops/worker-4", "hi", "follow_up", undefined, o)).structured.reason).toBe("session_attached");
    expect((await live.g.submit(W, "overseer", " ", "follow_up", undefined, o)).structured.reason).toBe("bad_text");
    expect(seen).toEqual([]);
    for (const x of [off, denied, noAttach, live]) expect(x.sup.posts).toEqual([]);
  });

  it("is not called for a repeated identical send, which gets the first answer back", async () => {
    const { seen, pre } = calls();
    const { g, sup } = gate();
    await g.submit(W, "overseer", "dig into it", "follow_up", undefined, { precheck: pre });
    const again = await g.submit(W, "overseer", "dig into it", "follow_up", undefined, { precheck: pre });
    expect(again.structured.replayed).toBe(true);
    expect(seen).toEqual(["gc2-wisp-aaa"]);
    expect(sup.posts).toHaveLength(1);
  });

  it("runs after the second factor and before the rate spend when a confirmation hook is installed, and before both when none is", async () => {
    const order: string[] = [];
    const pre: Precheck = async () => { order.push("precheck"); return undefined; };
    const withHook = gate({ confirm: async () => { order.push("confirm"); return { allow: true }; } });
    await withHook.g.submit(W, "overseer", "one", "follow_up", undefined, { precheck: pre });
    expect(order).toEqual(["confirm", "precheck"]);

    // Without a hook the default confirmation always allows, so the observable order is precheck, then the rate spend: a precheck refusal never spends a token.
    const bare = gate({ perMinute: 1, globalPerMinute: 1 });
    const refuse: Precheck = async () => ({ reason: "busy", say: "overseer is busy right now." });
    expect((await bare.g.submit(W, "overseer", "one", "follow_up", undefined, { precheck: refuse })).structured.reason).toBe("busy");
    expect((await bare.g.submit(W, "overseer", "two", "follow_up", undefined, { precheck: refuse })).structured.reason).toBe("busy");
    expect((await bare.g.submit(W, "overseer", "three", "follow_up")).structured.sent).toBe(true);   // the one token was still there
    expect((await bare.g.submit(W, "overseer", "four", "follow_up")).structured.reason).toBe("rate_limited");
  });

  it("is not called when the second factor refuses, so a locked client learns nothing about the target", async () => {
    const { seen, pre } = calls();
    const { g, sup, audit } = gate({ confirm: async () => ({ allow: false, code: "locked", say: "Writes are locked. Say your code first." }) });
    const r = await g.submit(W, "overseer", "hi", "follow_up", undefined, { precheck: pre });
    expect(r.structured).toMatchObject({ sent: false, reason: "locked" });
    expect(seen).toEqual([]);
    expect(sup.posts).toEqual([]);
    expect(audit.at(-1)).toMatchObject({ result: "locked", ok: false });
  });
});

describe("what the precheck decides", () => {
  it("a refusal is answered and audited like any other refusal, carries its extra fields, and sends nothing", async () => {
    const { g, sup, audit } = gate();
    const pre: Precheck = async () => ({ reason: "busy", say: "overseer is busy right now.", more: { busy: true, state: "working" } });
    const r = await g.submit(W, "overseer", "dig", "follow_up", undefined, { precheck: pre });
    expect(r.text).toBe("overseer is busy right now.");
    expect(r.structured).toMatchObject({ sent: false, reason: "busy", busy: true, state: "working", session: "gc2-wisp-aaa", name: "overseer" });
    expect(sup.posts).toEqual([]);
    expect(audit.at(-1)).toMatchObject({ kind: "write", result: "busy", ok: false, target: "gc2-wisp-aaa", intent: "follow_up" });
  });

  it("a refusal is not remembered: the same message sent again after the target frees up is a new send", async () => {
    const { g, sup } = gate();
    const busy: Precheck = async () => ({ reason: "busy", say: "busy" });
    await g.submit(W, "overseer", "dig", "follow_up", undefined, { precheck: busy });
    const r = await g.submit(W, "overseer", "dig", "follow_up", undefined, { precheck: async () => undefined });
    expect(r.structured.sent).toBe(true);
    expect(sup.posts).toHaveLength(1);
  });

  it("a chosen intent is the intent sent, in the POST, the result and the audit line, and the session is not probed again", async () => {
    const { g, sup, audit } = gate();
    const r = await g.submit(W, "overseer", "dig", "follow_up", undefined, { precheck: async () => ({ intent: "default" }) });
    expect(sup.posts.map((x) => x.body.intent)).toEqual(["default"]);
    expect(r.structured).toMatchObject({ sent: true, intent: "default" });
    expect(audit.at(-1)).toMatchObject({ result: "sent", intent: "default" });
    expect(sup.reads.filter((p) => /\/session\/[^/]+$/.test(p))).toEqual([]);   // the mid-turn follow-up probe is for sends that did not choose
  });

  it("a precheck that returns nothing leaves the send exactly as without one", async () => {
    const withIt = gate(), without = gate();
    const a = await withIt.g.submit(W, "overseer", "dig", "follow_up", undefined, { precheck: async () => undefined });
    const b = await without.g.submit(W, "overseer", "dig", "follow_up");
    expect(a.text).toBe(b.text);
    expect(withIt.sup.posts.map((x) => x.body)).toEqual(without.sup.posts.map((x) => x.body));
  });

  it("a precheck that throws refuses the send, says nothing about the target, and spends no token", async () => {
    const { g, sup } = gate({ perMinute: 1, globalPerMinute: 1 });
    const r = await g.submit(W, "overseer", "dig", "follow_up", undefined, { precheck: async () => { throw new Error("boom"); } });
    expect(r.structured).toMatchObject({ sent: false, reason: "precheck_failed" });
    expect(r.text).not.toContain("boom");
    expect(sup.posts).toEqual([]);
    expect((await g.submit(W, "overseer", "dig", "follow_up")).structured.sent).toBe(true);
  });

  it("the kill switch is still checked after the precheck, so a switch thrown during it sends nothing", async () => {
    const { g, sup, dir } = gate();
    const pre: Precheck = async () => { fs.writeFileSync(path.join(dir, "WRITES_DISABLED"), ""); return { intent: "follow_up" }; };
    const r = await g.submit(W, "overseer", "dig", "follow_up", undefined, { precheck: pre });
    expect(r.structured).toMatchObject({ sent: false, reason: "writes_disabled" });
    expect(sup.posts).toEqual([]);
  });
});
