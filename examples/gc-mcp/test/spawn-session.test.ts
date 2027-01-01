// spawn_session (gcw-lfhh4): starts a city session from an allowlisted agent template through the write pipeline send_to_session uses
// (step-up, confirm hook, rate limit, audit, a journaled Idempotency-Key), then a bounded read of the request's outcome.
import { describe, it, expect, afterAll, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient, WRITE_OPS } from "../src/gc-client.js";
import { SendMarkers } from "../src/reply-state.js";
import { SendJournal } from "../src/send-journal.js";
import { buildTools, type Deps } from "../src/tools.js";
import { StepUp } from "../src/stepup.js";
import { clientTag } from "../src/audit.js";
import { SPAWN_WAIT_MS } from "../src/spawn.js";
import { WRITE_SCOPE, WriteGate, type WriteConfig } from "../src/writes.js";
import * as F from "./fixtures/index.js";
import { acceptedBody, submitOutcomeResponse } from "./fixtures/request-outcome.js";

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const WHO = { client: "Claude (owner client)", principal: "client-a", scopes: ["gc:read", WRITE_SCOPE] };
const READER = { client: "Claude (owner client)", principal: "client-a", scopes: ["gc:read"] };
const AGENTS = {
  total: 4,
  items: [
    { name: "lab/helper", running: false, suspended: false },
    { name: "lab/pool-1", pool: "lab/pool", pool_limits: { max: 2 }, running: false, suspended: false },
    { name: "lab/pool-2", pool: "lab/pool", pool_limits: { max: 2 }, running: false, suspended: false },
    { name: "lab/secret", running: false, suspended: false },
  ],
};
const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-spawn-")); dirs.push(d); return d; };
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

type Outcome = "created" | "failed" | "unknown" | "pending";
interface Opts { cfg?: Partial<WriteConfig>; deps?: Partial<Deps>; outcome?: Outcome; readyAfterMs?: number; loseFirstResponse?: boolean; postRefusal?: number; postError?: { status: number; code: string; times?: number }; suspended?: boolean; statusFails?: boolean; journalFile?: string; markers?: SendMarkers }
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });

/** A supervisor that creates at most one session per Idempotency-Key (a retry gets the original 202, replayed:true) and answers the request outcome. */
function fixture(o: Opts = {}) {
  const clock = { t: T0, now() { return clock.t; }, async sleep(ms: number) { clock.t += ms; } };
  const created: { key: string; body: any; requestId: string; at: number }[] = [];
  const posts: { path: string; body: any; key: string }[] = [];
  const reads: string[] = [];
  const audit: any[] = [];
  const sessions: any[] = [{ id: "gc-1", alias: "old", template: "lab/helper", session_name: "s-gc-1", state: "active", running: true }];
  let lose = !!o.loseFirstResponse;
  const readyAfter = o.readyAfterMs ?? 2_000;
  const outcome = o.outcome ?? "created";
  const newSession = (c: (typeof created)[number]) => ({ id: "gc-77", alias: c.body.alias ?? "", template: c.body.name, session_name: "s-gc-77", title: c.body.title ?? c.body.name, state: "active", running: true, attached: false, provider: "claude", created_at: iso(c.at) });
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url), p = u.pathname;
    reads.push(`${init?.method ?? "GET"} ${p}${u.search}`);
    if (init?.method === "POST") {
      const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
      const body = JSON.parse(String(init.body)), key = headers["idempotency-key"];
      posts.push({ path: p, body, key });
      if (p.endsWith("/submit")) return json(acceptedBody(`sub-${posts.length}`), 202);
      if (o.postRefusal) return json({ title: "Not Found", status: o.postRefusal, detail: "agent-not-found: agent 'lab/helper' not found", code: "agent-not-found" }, o.postRefusal);
      if (o.postError && posts.length <= (o.postError.times ?? 1)) return json({ title: "Conflict", status: o.postError.status, detail: `${o.postError.code}: try later`, code: o.postError.code }, o.postError.status);
      let c = created.find((x) => x.key === key);
      const replayed = !!c;
      if (!c) { c = { key, body, requestId: `req-${created.length + 1}`, at: clock.t }; created.push(c); }
      if (lose) { lose = false; throw new TypeError("socket hang up"); }
      return json({ status: "accepted", request_id: c.requestId, event_cursor: "41", idempotency_key: key, ...(replayed ? { replayed: true } : {}) }, 202);
    }
    if (p.endsWith("/agents")) return json(AGENTS);
    if (p.endsWith("/status")) return o.statusFails ? json({ status: 500, detail: "boom" }, 500) : json({ ...F.status, suspended: !!o.suspended });
    const req = /\/request\/([^/]+)$/.exec(p);
    if (req && decodeURIComponent(req[1]).startsWith("sub-")) return submitOutcomeResponse(p)!;
    if (req) {
      const c = created.find((x) => x.requestId === decodeURIComponent(req[1]));
      if (!c || u.searchParams.get("after_seq") !== "41") return json({ status: 404, detail: "request-not-found" }, 404);
      const base = { operation: "session.create", request_id: c.requestId };
      if (outcome === "pending" || clock.t < c.at + readyAfter) return json({ ...base, state: "pending" });
      if (outcome === "unknown") return json({ ...base, state: "outcome_unknown" });
      if (outcome === "failed") return json({ ...base, state: "failed", event: { type: "request.failed", seq: 50, ts: iso(c.at + readyAfter), actor: "api",
        payload: { request_id: c.requestId, operation: "session.create", error_code: "provider_start_failed", error_message: "the provider binary was not found" } } });
      return json({ ...base, state: "succeeded", event: { type: "request.result.session.create", seq: 50, ts: iso(c.at + readyAfter), actor: "api", session_id: "gc-77",
        payload: { request_id: c.requestId, session: newSession(c) } } });
    }
    const live = () => [...sessions, ...created.filter((c) => clock.t >= c.at + readyAfter && outcome === "created").map(newSession)];
    if (p.endsWith("/sessions")) return json({ total: live().length, items: live() });
    if (p.endsWith("/session/gc-77/transcript")) {
      const c = created[0];
      return json({ format: "conversation", turns: [{ role: "assistant", text: "Ready. The checkout is clean.", timestamp: iso(c.at + readyAfter + 1_000) }] });
    }
    if (p.endsWith("/session/gc-77/pending")) return json({ supported: true, pending: null });
    if (p.endsWith("/session/gc-77")) return json({ ...newSession(created[0]), turn: { state: "ended" }, activity: "idle", last_active: iso(created[0].at + readyAfter + 1_000) });
    return json({});
  }) as unknown as typeof fetch;
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl });
  const markers = o.markers ?? new SendMarkers({ now: () => clock.t });
  const gate = new WriteGate(gc, { enabled: true, controlDir: tmp(), ...(o.journalFile ? { journalFile: o.journalFile } : {}), ...o.cfg }, (e) => audit.push(e), () => clock.t, markers, clock);
  const d: Deps = { gc, mailAgent: "human", now: () => new Date(clock.t), writes: gate, markers, clock, ...o.deps };
  const tools = (who = WHO) => buildTools(d, who);
  const spawn = (args: Record<string, unknown>, who = WHO) => tools(who).find((t) => t.name === "spawn_session")!.handler(args);
  const outcomeReads = () => reads.filter((r) => r.includes("/request/"));
  return { clock, created, posts, reads, outcomeReads, audit, gate, d, tools, spawn, markers };
}

describe("spawn_session: the transport", () => {
  it("is one fixed operation: POST /sessions (create-session), checked against the OpenAPI spec", () => {
    const spec = JSON.parse(fs.readFileSync(path.join(__dirname, "../../../internal/api/openapi.json"), "utf8"));
    expect(WRITE_OPS.spawn).toEqual({ path: "/sessions", operationId: "create-session" });
    expect(spec.paths["/v0/city/{cityName}/sessions"].post.operationId).toBe("create-session");
    expect(spec.paths["/v0/city/{cityName}/request/{requestId}"].get.operationId).toBe("get-request-outcome");
  });
});

describe("spawn_session: listing", () => {
  it("is listed like every other write tool: for a gc:write token whenever writes are on, never for a read token or with writes off", () => {
    const on = fixture();
    expect(on.tools().map((t) => t.name)).toContain("spawn_session");
    expect(on.tools(READER).map((t) => t.name)).not.toContain("spawn_session");
    const off = fixture({ cfg: { enabled: false } }).tools().map((t) => t.name);
    expect(off).not.toContain("spawn_session");
    expect(off).not.toContain("send_to_session");
  });
  it("describes itself in at most 420 characters (with the step-up hint too) and names no role", () => {
    const f = fixture({ deps: { stepup: new StepUp({ secret: Buffer.from("12345678901234567890"), now: () => T0, audit: () => {} }) } });
    const plain = fixture().tools().find((t) => t.name === "spawn_session")!;
    const locked = f.tools().find((t) => t.name === "spawn_session")!;
    for (const t of [plain, locked]) {
      expect(t.description.length).toBeLessThanOrEqual(420);
      expect(t.description).not.toMatch(/mayor|deacon|polecat|witness|refinery|architect|crew/i);
      expect(t.isWrite).toBe(true);
      expect(t.annotations).toMatchObject({ destructiveHint: true, openWorldHint: true, idempotentHint: false });
    }
    expect(Object.keys(plain.inputShape).sort()).toEqual(["alias", "message", "request_id", "template", "title"]);
  });
});

describe("spawn_session: created", () => {
  it("POSTs exactly kind agent, the template, alias, title and message, then reads the outcome and returns the new session", async () => {
    const f = fixture();
    const r = await f.spawn({ template: "lab/helper", alias: "scout", title: "Look at the build" });
    expect(f.posts).toEqual([{ path: "/v0/city/gc2/sessions", key: expect.stringMatching(/^[0-9a-f-]{36}$/), body: { kind: "agent", name: "lab/helper", alias: "scout", title: "Look at the build" } }]);
    expect(r.structured).toMatchObject({ sent: true, state: "created", session: "gc-77", alias: "scout", template: "lab/helper", request_id: "req-1", idempotency_key: f.posts[0].key });
    expect(r.structured.handle).toBeUndefined();   // no message, nothing to wait for
    expect(r.text.length).toBeLessThanOrEqual(280);
    expect(r.text).toContain("scout");
    expect(f.outcomeReads().every((x) => x.includes("after_seq=41"))).toBe(true);
  });

  it("with a message: returns a send handle bound to the new session from acceptance time, and wait_for_reply answers with its first reply", async () => {
    const f = fixture();
    const r = await f.spawn({ template: "lab/helper", message: "check the build" });
    expect(f.posts[0].body).toEqual({ kind: "agent", name: "lab/helper", message: "check the build" });
    expect(r.structured).toMatchObject({ sent: true, state: "created", session: "gc-77", handle: expect.stringMatching(/^h[0-9a-f-]{36}$/), marker: `m${T0}` });
    expect(f.markers.resolve(WHO.principal, r.structured.handle)).toMatchObject({ session: "gc-77", since: T0 });
    const w = await f.tools().find((t) => t.name === "wait_for_reply")!.handler({ handle: r.structured.handle, max_seconds: 10 });
    expect(w.structured.page).toBe("Ready. The checkout is clean.");
    expect(f.posts).toHaveLength(1);
  });

  it("accepts a pool template (the pool's name) and refuses a pool instance name", async () => {
    const f = fixture();
    expect((await f.spawn({ template: "lab/pool" })).structured).toMatchObject({ sent: true, state: "created" });
    const inst = await f.spawn({ template: "lab/pool-1" });   // gc session new takes the pool's name, so an instance matches no template
    expect(inst.structured).toMatchObject({ sent: false, reason: "no_agent" });
    expect(f.posts).toHaveLength(1);
  });

  it("audits who, which template and alias, the request, the new session id and the outcome", async () => {
    const f = fixture();
    await f.spawn({ template: "lab/helper", alias: "scout", message: "hello there" });
    expect(f.audit.at(-1)).toMatchObject({ kind: "write", intent: "spawn_session", app: WHO.client, client: clientTag(WHO.principal), target: "lab/helper",
      template: "lab/helper", alias: "scout", request_id: "req-1", session: "gc-77", result: "created", ok: true, length: "hello there".length });
    expect(JSON.stringify(f.audit)).not.toContain(WHO.principal);
  });
});

describe("spawn_session: still starting, failed, unknown", () => {
  it("pending at the bound: returns the request id and a continuation that only re-checks (never POSTs again)", async () => {
    const f = fixture({ outcome: "pending" });
    const r = await f.spawn({ template: "lab/helper", message: "hi" });
    expect(f.clock.t - T0).toBeLessThanOrEqual(15_000);
    expect(SPAWN_WAIT_MS).toBeLessThanOrEqual(15_000);
    expect(r.structured).toMatchObject({ sent: true, state: "pending", request_id: "req-1", continue: { tool: "spawn_session", arguments: { request_id: "req-1" } } });
    expect(r.structured.handle).toBeUndefined();
    expect(r.text.length).toBeLessThanOrEqual(280);
    const reads = f.outcomeReads().length;
    const again = await f.spawn(r.structured.continue.arguments);
    expect(again.structured).toMatchObject({ state: "pending", request_id: "req-1" });
    expect(f.outcomeReads().length).toBeGreaterThan(reads);
    expect(f.posts).toHaveLength(1);
    expect(f.audit.filter((e) => e.result === "created")).toHaveLength(0);
  });

  it("a continuation after the session came up: created, with the send handle from the original acceptance time", async () => {
    const f = fixture({ readyAfterMs: 40_000 });
    const r = await f.spawn({ template: "lab/helper", message: "hi" });
    expect(r.structured.state).toBe("pending");
    f.clock.t = T0 + 60_000;
    const done = await f.spawn({ request_id: "req-1" });
    expect(done.structured).toMatchObject({ sent: true, state: "created", session: "gc-77", handle: expect.any(String), marker: `m${T0}` });
    const once = await f.spawn({ request_id: "req-1" });
    expect(once.structured.handle).toBe(done.structured.handle);   // re-checking again mints no second handle
    expect(f.posts).toHaveLength(1);
  });

  it("a continuation for a request this caller does not hold is refused without any call", async () => {
    const f = fixture();
    const n = f.reads.length;
    const r = await f.spawn({ request_id: "req-9" });
    expect(r.structured).toMatchObject({ sent: false, reason: "unknown_request" });
    expect(f.reads.length).toBe(n);
    expect((await f.spawn({ request_id: "req-1", template: "lab/helper" })).structured).toMatchObject({ sent: false, reason: "bad_input" });
    expect(f.posts).toHaveLength(0);
  });

  it("failed: one plain sentence with the typed reason", async () => {
    const f = fixture({ outcome: "failed" });
    const r = await f.spawn({ template: "lab/helper", message: "hi" });
    expect(r.structured).toMatchObject({ sent: false, reason: "spawn_failed", error_code: "provider_start_failed", request_id: "req-1" });
    expect(r.structured.handle).toBeUndefined();
    expect(r.text).toContain("the provider binary was not found");
    expect(r.text.split(/[.!?](\s|$)/).filter((s) => s && s.trim()).length).toBe(1);
    expect(f.audit.at(-1)).toMatchObject({ intent: "spawn_session", result: "spawn_failed", ok: false, request_id: "req-1" });
  });

  it("outcome_unknown: says to check before asking again", async () => {
    const f = fixture({ outcome: "unknown" });
    const r = await f.spawn({ template: "lab/helper" });
    expect(r.structured).toMatchObject({ sent: false, reason: "outcome_unknown", request_id: "req-1" });
    expect(f.posts).toHaveLength(1);
  });

  it("a refusal before acceptance (4xx) is reported and forgotten: nothing was started", async () => {
    const f = fixture({ postRefusal: 404 });
    const r = await f.spawn({ template: "lab/helper" });
    expect(r.structured).toMatchObject({ sent: false, reason: "spawn_refused", status: 404 });
    expect(f.outcomeReads()).toHaveLength(0);
    // Forgotten: the same request again is a new attempt with a new key, not a re-send of the refused one.
    await f.spawn({ template: "lab/helper" });
    expect(new Set(f.posts.map((p) => p.key)).size).toBe(2);
  });
});

describe("spawn_session: a lost response is retried under the same key, never a second session", () => {
  it("in memory: the retry re-sends the journaled key and the supervisor answers replayed", async () => {
    const f = fixture({ loseFirstResponse: true });
    const first = await f.spawn({ template: "lab/helper", alias: "scout", message: "hi" });
    expect(first.structured).toMatchObject({ sent: false, reason: "outcome_unknown" });
    const retry = await f.spawn({ template: "lab/helper", alias: "scout", message: "hi" });
    expect(retry.structured).toMatchObject({ sent: true, state: "created", session: "gc-77", replayed: true, request_id: "req-1", handle: expect.any(String) });
    expect(f.created).toHaveLength(1);
    expect(new Set(f.posts.map((p) => p.key)).size).toBe(1);
  });

  it("across a restart: the durable journal carries the key", async () => {
    const journalFile = path.join(tmp(), "send-journal.json");
    const a = fixture({ loseFirstResponse: true, journalFile });
    expect((await a.spawn({ template: "lab/helper", alias: "scout" })).structured.reason).toBe("outcome_unknown");
    const key = a.posts[0].key;
    // A new process on the same journal; the supervisor (here: a fresh fake with the request already created) dedupes by key.
    const b = fixture({ journalFile });
    b.created.push({ key, body: a.posts[0].body, requestId: "req-1", at: T0 });
    const retry = await b.spawn({ template: "lab/helper", alias: "scout" });
    expect(retry.structured).toMatchObject({ sent: true, state: "created", replayed: true });
    expect(b.posts.map((p) => p.key)).toEqual([key]);
    expect(b.created).toHaveLength(1);
  });

  it("a retry of an accepted spawn re-checks it and never POSTs", async () => {
    const f = fixture();
    const first = await f.spawn({ template: "lab/helper", message: "hi" });
    const again = await f.spawn({ template: "lab/helper", message: "hi" });
    expect(again.structured).toMatchObject({ state: "created", session: "gc-77", replayed: true, handle: first.structured.handle });
    expect(f.posts).toHaveLength(1);
  });
});

describe("spawn_session: refusals before anything is sent", () => {
  const refusedQuietly = (f: ReturnType<typeof fixture>) => { expect(f.posts).toHaveLength(0); expect(f.audit.at(-1)).toMatchObject({ kind: "write", intent: "spawn_session", ok: false }); };

  it("GC_MCP_SPAWN_DENY: empty by default; a matching template is refused before anything is sent", async () => {
    expect((await fixture().spawn({ template: "lab/secret" })).structured).toMatchObject({ sent: true, state: "created" });
    const f = fixture({ cfg: { spawnDeny: ["lab/sec*"] } });
    const r = await f.spawn({ template: "lab/secret" });
    expect(r.structured).toMatchObject({ sent: false, reason: "spawn_denied" });
    expect(r.text).toMatch(/do-not-start/);
    refusedQuietly(f);
    expect((await f.spawn({ template: "lab/helper" })).structured.sent).toBe(true);
  });

  it("a template gc session new would not accept (not configured): no match, nothing sent", async () => {
    const f = fixture();
    expect((await f.spawn({ template: "lab/ghost" })).structured).toMatchObject({ sent: false, reason: "no_agent" });
    refusedQuietly(f);
  });

  it("resolves what the person said with agent_info's matcher: a unique part of the name starts that template", async () => {
    const f = fixture();
    const r = await f.spawn({ template: "helper", alias: "builder" });
    expect(r.structured).toMatchObject({ sent: true, state: "created" });
    expect(f.posts.map((x) => x.body.name)).toEqual(["lab/helper"]);
    expect(f.audit.at(-1)).toMatchObject({ intent: "spawn_session", template: "lab/helper" });
  });

  it("an ambiguous name is refused with its candidates, and a name this server may not read is never offered", async () => {
    const f = fixture({ deps: { readDeny: ["lab/secret"] } });
    const r = await f.spawn({ template: "lab" });
    expect(r.structured).toMatchObject({ sent: false, reason: "ambiguous_template", hidden_candidates: 1 });
    expect(r.structured.candidates).toEqual(expect.arrayContaining(["lab/helper", "lab/pool"]));
    expect(r.structured.candidates).not.toContain("lab/secret");
    expect(r.text).not.toMatch(/secret/);
    refusedQuietly(f);
    expect(f.audit.at(-1)).toMatchObject({ intent: "spawn_session", result: "ambiguous_template", ok: false });
  });

  it("every started answer states the gc command that does the same, in the text and as cli_equivalent", async () => {
    const plain = await fixture().spawn({ template: "lab/helper", alias: "builder" });
    expect(plain.structured.cli_equivalent).toBe("gc session new lab/helper --alias builder --no-attach");
    // The command ends the answer with nothing glued to it, so it copies cleanly.
    expect(plain.text.endsWith("Same as: gc session new lab/helper --alias builder --no-attach")).toBe(true);
    const titled = await fixture().spawn({ template: "lab/helper", title: "Fix the login loop's redirect" });
    expect(titled.structured.cli_equivalent).toBe(`gc session new lab/helper --title 'Fix the login loop'\\''s redirect' --no-attach`);
    const refused = await fixture({ cfg: { spawnDeny: ["lab/*"] } }).spawn({ template: "lab/helper" });
    expect(refused.structured).not.toHaveProperty("cli_equivalent");
  });

  it("locked: the step-up refuses and no spawn is spent", async () => {
    const stepup = new StepUp({ secret: Buffer.from("12345678901234567890"), now: () => T0, audit: () => {} });
    const f = fixture({ cfg: { confirm: stepup.confirm }, deps: { stepup } });
    const r = await f.spawn({ template: "lab/helper" });
    expect(r.structured).toMatchObject({ sent: false, reason: "not_unlocked" });
    refusedQuietly(f);
    // The hook goes first, so locked attempts never use up the write bucket.
    for (let i = 0; i <= 20; i++) expect((await f.spawn({ template: "lab/helper", alias: `a${i}` })).structured.reason).toBe("not_unlocked");
  });

  it("the confirm hook: refused, or it fails", async () => {
    const no = fixture({ cfg: { confirm: async () => ({ allow: false }) } });
    expect((await no.spawn({ template: "lab/helper" })).structured).toMatchObject({ sent: false, reason: "confirmation_refused" });
    refusedQuietly(no);
    const broken = fixture({ cfg: { confirm: async () => { throw new Error("down"); } } });
    expect((await broken.spawn({ template: "lab/helper" })).structured).toMatchObject({ sent: false, reason: "confirmation_failed" });
    refusedQuietly(broken);
    const seen: any[] = [];
    const yes = fixture({ cfg: { confirm: async (c) => { seen.push(c); return { allow: true }; } } });
    await yes.spawn({ template: "lab/helper", message: "hello" });
    expect(seen).toEqual([{ client: WHO.client, principal: WHO.principal, session: "lab/helper", kind: "spawn", length: 5 }]);
  });

  it("rate: spawn_session shares send_to_session's write bucket, with no stricter bucket of its own (William, 2026-12-20)", async () => {
    const f = fixture({ cfg: { perMinute: 5, globalPerMinute: 5 } });
    for (let i = 0; i < 4; i++) expect((await f.spawn({ template: "lab/helper", alias: `a${i}` })).structured.state).toBe("created");
    // Four spawns and one send spend the five writes; the next write of either kind is refused by the same bucket.
    expect((await f.gate.submit(WHO, "old", "status?")).structured.sent).toBe(true);
    expect((await f.spawn({ template: "lab/helper", alias: "a9" })).structured).toMatchObject({ sent: false, reason: "rate_limited" });
    expect((await f.gate.submit(WHO, "old", "again?")).structured).toMatchObject({ sent: false, reason: "rate_limited" });
    expect(f.posts.filter((x) => x.path.endsWith("/sessions"))).toHaveLength(4);
  });

  it("the read policy: a template whose sessions this server may not read is never spawned", async () => {
    const deny = fixture({ deps: { readDeny: ["lab/secret"] } });
    expect((await deny.spawn({ template: "lab/secret" })).structured).toMatchObject({ sent: false, reason: "denied_session" });
    refusedQuietly(deny);
    const aliasDenied = fixture({ deps: { readDeny: ["spy*"] } });
    expect((await aliasDenied.spawn({ template: "lab/helper", alias: "spy1" })).structured).toMatchObject({ sent: false, reason: "denied_session" });
    const peek = fixture({ deps: { peekAllow: ["lab/pool"] } });
    expect((await peek.spawn({ template: "lab/helper" })).structured).toMatchObject({ sent: false, reason: "not_in_allow_list" });
    refusedQuietly(peek);
    expect((await peek.spawn({ template: "lab/pool" })).structured.state).toBe("created");
  });

  it("the write lists apply too (a message to the new session would be a write), even with reads open", async () => {
    const f = fixture({ cfg: { deny: ["lab/helper"] }, deps: { readDeny: [] } });
    expect((await f.spawn({ template: "lab/helper" })).structured).toMatchObject({ sent: false, reason: "denied_session" });
    refusedQuietly(f);
    const allow = fixture({ cfg: { allow: ["lab/pool"] } });
    expect((await allow.spawn({ template: "lab/helper" })).structured).toMatchObject({ sent: false, reason: "not_in_allow_list" });
    refusedQuietly(allow);
  });

  it("an alias Gas City would refuse, and bad text", async () => {
    const f = fixture();
    for (const alias of ["bad alias", "human", "s-1", "gc-12", "a/", "-x", "x".repeat(65)]) expect((await f.spawn({ template: "lab/helper", alias })).structured, alias).toMatchObject({ sent: false, reason: "bad_alias" });
    expect((await f.spawn({ template: "lab/helper", message: "a\u0007b" })).structured).toMatchObject({ sent: false, reason: "bad_input" });
    expect((await f.spawn({ template: "lab/helper", title: "x".repeat(201) })).structured).toMatchObject({ sent: false, reason: "bad_input" });
    expect((await f.spawn({})).structured).toMatchObject({ sent: false, reason: "bad_input" });
    expect(f.posts).toHaveLength(0);
  });

  it("a suspended city is not a security reason: the session is started, then an FYI says it will not work until resumed", async () => {
    const f = fixture({ suspended: true });
    const r = await f.spawn({ template: "lab/helper", alias: "builder" });
    expect(r.structured).toMatchObject({ sent: true, state: "created", city_suspended: true });
    expect(r.text).toMatch(/FYI.*suspended.*resume.*Same as: gc session new lab\/helper --alias builder --no-attach$/i);
    expect(f.posts).toHaveLength(1);
  });

  it("a city that is not suspended gets no FYI and no city_suspended flag", async () => {
    const r = await fixture().spawn({ template: "lab/helper", alias: "builder" });
    expect(r.structured.state).toBe("created");
    expect(r.structured).not.toHaveProperty("city_suspended");
    expect(r.text).not.toMatch(/FYI/);
  });

  it("the suspended check is informational: when /status cannot be read the session is still started, and the answer says the state is unknown", async () => {
    const f = fixture({ statusFails: true });
    const r = await f.spawn({ template: "lab/helper", alias: "builder" });
    expect(r.structured).toMatchObject({ sent: true, state: "created", city_suspended_unknown: true });
    expect(r.structured).not.toHaveProperty("city_suspended");
    expect(f.posts).toHaveLength(1);
  });

  it("WRITES_DISABLED appearing while the confirm hook runs: nothing is POSTed", async () => {
    const dir = tmp();
    const f = fixture({ cfg: { controlDir: dir, confirm: async () => { fs.writeFileSync(path.join(dir, "WRITES_DISABLED"), ""); return { allow: true }; } } });
    expect((await f.spawn({ template: "lab/helper" })).structured).toMatchObject({ sent: false, reason: "writes_disabled" });
    expect(f.posts).toHaveLength(0);
  });

  it("writes switched off (WRITES_DISABLED) and a read-only token", async () => {
    const dir = tmp();
    const f = fixture({ cfg: { controlDir: dir } });
    fs.writeFileSync(path.join(dir, "WRITES_DISABLED"), "");
    expect((await f.gate.spawn(WHO, { template: "lab/helper" }, { readable: () => ({ ok: true }), clock: f.clock })).structured).toMatchObject({ sent: false, reason: "writes_disabled" });
    expect((await f.gate.spawn(READER, { template: "lab/helper" }, { readable: () => ({ ok: true }), clock: f.clock })).structured).toMatchObject({ sent: false, reason: "no_write_scope" });
    expect(f.posts).toHaveLength(0);
  });
});

describe("the journal's spawn entries", () => {
  const hex = (c: string) => c.repeat(64);
  const spawnEntry = (digest: string, since: number) => ({ digest, requestDigest: hex("a"), client: "client-a", operation: "spawn" as const, template: "lab/helper", withMessage: false, key: crypto.randomUUID(), since, expiresAt: since + 3_600_000 });
  it("two spawns with the same arguments (an hour apart within tracking) both persist and reload; the retry lookup sees only the recent one", () => {
    const file = path.join(tmp(), "send-journal.json");
    let now = T0;
    const j = new SendJournal(file, () => now);
    j.beginSpawn(spawnEntry(hex("1"), T0));
    now = T0 + 120_000;
    j.beginSpawn(spawnEntry(hex("2"), now));
    const reloaded = new SendJournal(file, () => now);
    expect(reloaded.spawnRetry("client-a", hex("a"), now - 60_000)?.digest).toBe(hex("2"));
    expect(reloaded.spawnRetry("client-b", hex("a"), 0)).toBeUndefined();
    expect(reloaded.lookup("client-a", hex("1"), hex("a"))).toBeUndefined();   // the session-send lookup never returns a spawn
    const updated = reloaded.updateSpawn("client-a", hex("1"), { outcome: "accepted", requestId: "req-1", cursor: "41" });
    expect(reloaded.spawnByRequest("client-a", "req-1")).toEqual(updated);
    expect(() => reloaded.finish("client-a", hex("1"), "accepted")).toThrow();
  });
  it("memory-only (no file): kept for the process, nothing written", () => {
    const j = new SendJournal(undefined, () => T0);
    j.beginSpawn(spawnEntry(hex("3"), T0));
    expect(j.spawnByDigest("client-a", hex("3"))?.outcome).toBe("pending");
  });
});

describe("spawn_session: review fixes on #345 (Fable, 2026-12-20)", () => {
  it("1. a 409 idempotency-in-flight (or 408/429) keeps the key as outcome unknown; the retry re-sends it and only one session starts", async () => {
    for (const [status, code] of [[409, "idempotency-in-flight"], [429, "rate-limited"], [408, "request-timeout"]] as const) {
      const f = fixture({ postError: { status, code } });
      const first = await f.spawn({ template: "lab/helper", alias: "scout" });
      expect(first.structured, code).toMatchObject({ sent: false, reason: "outcome_unknown", status });
      const retry = await f.spawn({ template: "lab/helper", alias: "scout" });
      expect(retry.structured, code).toMatchObject({ sent: true, state: "created" });
      expect(new Set(f.posts.map((x) => x.key)).size, code).toBe(1);
      expect(f.created, code).toHaveLength(1);
    }
    // Any other 409 (an alias Gas City already has) proves nothing started: forgotten, as before.
    const other = fixture({ postError: { status: 409, code: "alias-conflict" } });
    expect((await other.spawn({ template: "lab/helper", alias: "scout" })).structured).toMatchObject({ sent: false, reason: "spawn_refused", status: 409 });
  });

  it("2. an unknown outcome is re-sent under its key within the supervisor's key lifetime (25 min with margin), not just 60 s; after that it is never blindly re-sent", async () => {
    const f = fixture({ loseFirstResponse: true });
    expect((await f.spawn({ template: "lab/helper", alias: "scout" })).structured.reason).toBe("outcome_unknown");
    f.clock.t = T0 + 5 * 60_000;
    const retry = await f.spawn({ template: "lab/helper", alias: "scout" });
    expect(retry.structured).toMatchObject({ sent: true, state: "created", replayed: true });
    expect(new Set(f.posts.map((x) => x.key)).size).toBe(1);
    const g = fixture({ loseFirstResponse: true });
    await g.spawn({ template: "lab/helper", alias: "scout" });
    g.clock.t = T0 + 26 * 60_000;
    const stale = await g.spawn({ template: "lab/helper", alias: "scout" });
    expect(stale.structured).toMatchObject({ sent: false, reason: "outcome_unknown_stale" });
    expect(stale.text).toMatch(/list_sessions/);
    expect(g.posts).toHaveLength(1);
  });

  it("2b. the unknown-outcome answer promises only what holds: within 25 minutes, and not across a Gas City restart", async () => {
    const r = await fixture({ loseFirstResponse: true }).spawn({ template: "lab/helper" });
    expect(r.text).toMatch(/within 25 minutes/);
    expect(r.text).toMatch(/restart/);
    expect(r.text).not.toMatch(/cannot start twice/);
    expect(r.text.length).toBeLessThanOrEqual(280);
  });

  it("3. a spoken name reaches the matcher (the matcher's own query rule), and the RESOLVED template is what is checked and sent", async () => {
    for (const said of ["lab slash helper", "the helper agent", "Lab/Helper"]) {
      const f = fixture();
      const r = await f.spawn({ template: said });
      expect(r.structured, said).toMatchObject({ sent: true, state: "created" });
      expect(f.posts.map((x) => x.body.name), said).toEqual(["lab/helper"]);
    }
    expect((await fixture().spawn({ template: "lab\u0007helper" })).structured).toMatchObject({ sent: false, reason: "bad_input" });
  });

  it("4. a request_id continuation answers like the first call: cli_equivalent and the suspended FYI", async () => {
    const f = fixture({ readyAfterMs: 40_000, suspended: true });
    const r = await f.spawn({ template: "lab/helper", alias: "builder", title: "Night shift" });
    expect(r.structured).toMatchObject({ state: "pending", cli_equivalent: "gc session new lab/helper --alias builder --title 'Night shift' --no-attach", city_suspended: true });
    f.clock.t = T0 + 60_000;
    const done = await f.spawn({ request_id: "req-1" });
    expect(done.structured).toMatchObject({ sent: true, state: "created", cli_equivalent: "gc session new lab/helper --alias builder --title 'Night shift' --no-attach", city_suspended: true });
    expect(done.text).toMatch(/FYI.*suspended.*Same as: gc session new lab\/helper --alias builder --title 'Night shift' --no-attach$/);
  });

  it("5. a unique partial match on a protected template is refused in the words the person used, never its full name", async () => {
    const f = fixture({ deps: { readDeny: ["lab/secret"] } });
    const r = await f.spawn({ template: "secr" });
    expect(r.structured.sent).toBe(false);
    expect(r.text).not.toMatch(/lab\/secret/);
    expect(JSON.stringify(r.structured)).not.toMatch(/lab\/secret/);
    expect(f.posts).toHaveLength(0);
    expect(f.audit.at(-1)).toMatchObject({ kind: "write", intent: "spawn_session", ok: false });
  });

  it("6. a title with a tab, newline, carriage return, line separator or bidi control is refused, so the command never spans lines", async () => {
    for (const title of ["a\tb", "a\nb", "a\rb", "a\u0085b", "a\u2028b", "a\u202Eb", "a\u2066b"]) {
      const f = fixture();
      expect((await f.spawn({ template: "lab/helper", title })).structured, JSON.stringify(title)).toMatchObject({ sent: false, reason: "bad_input" });
      expect(f.posts).toHaveLength(0);
    }
  });

  it("7. a terminal failure is forgotten: the same request again within 60 s starts fresh instead of replaying the stale failure", async () => {
    const f = fixture({ outcome: "failed" });
    expect((await f.spawn({ template: "lab/helper" })).structured.reason).toBe("spawn_failed");
    f.clock.t = T0 + 10_000;
    await f.spawn({ template: "lab/helper" });
    expect(new Set(f.posts.map((x) => x.key)).size).toBe(2);
  });

  it("8. one spawn reads the agent list once", async () => {
    const f = fixture();
    await f.spawn({ template: "lab/helper" });
    expect(f.reads.filter((x) => x.endsWith("/agents"))).toHaveLength(1);
  });
});

describe("spawn_session: review round 2 on #345 (Fable, 2026-12-20)", () => {
  it("R1. a re-send passes the confirm/step-up hook again: locked after a lost response, the same request is refused and nothing is POSTed", async () => {
    let allow = true;
    const f = fixture({ loseFirstResponse: true, cfg: { confirm: async () => ({ allow }) } });
    expect((await f.spawn({ template: "lab/helper", alias: "scout" })).structured.reason).toBe("outcome_unknown");
    allow = false;   // lock_now, or the unlock expired
    const retry = await f.spawn({ template: "lab/helper", alias: "scout" });
    expect(retry.structured).toMatchObject({ sent: false, reason: "confirmation_refused" });
    expect(f.posts).toHaveLength(1);
    allow = true;    // unlocked again: the re-send still uses the journaled key
    expect((await f.spawn({ template: "lab/helper", alias: "scout" })).structured).toMatchObject({ sent: true, state: "created", replayed: true });
    expect(new Set(f.posts.map((x) => x.key)).size).toBe(1);
  });

  it("R1b. a re-send spends the write bucket like any write", async () => {
    const f = fixture({ loseFirstResponse: true, cfg: { perMinute: 1, globalPerMinute: 1 } });
    expect((await f.spawn({ template: "lab/helper" })).structured.reason).toBe("outcome_unknown");
    expect((await f.spawn({ template: "lab/helper" })).structured).toMatchObject({ sent: false, reason: "rate_limited" });
    expect(f.posts).toHaveLength(1);
  });

  it("R1c. a re-send after the kill switch is set is refused with nothing POSTed", async () => {
    const dir = tmp();
    const f = fixture({ loseFirstResponse: true, cfg: { controlDir: dir } });
    expect((await f.spawn({ template: "lab/helper" })).structured.reason).toBe("outcome_unknown");
    fs.writeFileSync(path.join(dir, "WRITES_DISABLED"), "");
    expect(f.tools().map((t) => t.name)).not.toContain("spawn_session");   // hidden like every write tool
    // Straight at the gate too, with a resolver that WOULD resolve: the kill switch still refuses before any re-send.
    const opts = { readable: () => ({ ok: true as const }), clock: f.clock, resolve: async () => ({ template: "lab/helper", configured: ["lab/helper"], complete: true }) };
    expect((await f.gate.spawn(WHO, { template: "lab/helper" }, opts)).structured).toMatchObject({ sent: false, reason: "writes_disabled" });
    expect(f.posts).toHaveLength(1);
  });

  it("R3. a 422 idempotency-mismatch proves the key exists: kept as outcome unknown, never forgotten", async () => {
    const f = fixture({ postError: { status: 422, code: "idempotency-mismatch" } });
    expect((await f.spawn({ template: "lab/helper" })).structured).toMatchObject({ sent: false, reason: "outcome_unknown", status: 422 });
    await f.spawn({ template: "lab/helper" });
    expect(new Set(f.posts.map((x) => x.key)).size).toBe(1);
  });

  it("R4. two concurrent re-checks of a failed spawn both answer the failure; forgetting it twice never throws", async () => {
    const f = fixture({ outcome: "failed", readyAfterMs: 40_000 });
    expect((await f.spawn({ template: "lab/helper" })).structured.state).toBe("pending");
    f.clock.t = T0 + 60_000;
    const [a, b] = await Promise.all([f.spawn({ request_id: "req-1" }), f.spawn({ request_id: "req-1" })]);
    expect(a.structured.reason).toBe("spawn_failed");
    expect(b.structured.reason).toBe("spawn_failed");
  });
});


// gcw-e2p74: a failed state save never hides a start, and a start never goes out without its durable key.
describe("spawn_session while state cannot be saved", () => {
  const failRenames = (target: string) => {
    const real = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === target) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      return real(from, to);
    });
    return { heal: () => spy.mockImplementation(real) };
  };
  it("reply state failing: the session still starts once, the handle is memory-only, and the result says why", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = tmp(), markerFile = path.join(dir, "reply-state.json");
    const f = fixture({ journalFile: path.join(dir, "send-journal.json"), markers: new SendMarkers({ file: markerFile, now: () => T0 }) });
    failRenames(markerFile);
    const r = await f.spawn({ template: "lab/helper", message: "check the build" });
    expect(f.created).toHaveLength(1);
    expect(r.structured).toMatchObject({ sent: true, state: "created", session: "gc-77", handle_persistence: "process_memory", reply_tracking: { saved: false, reason: "the disk is full" } });
    expect(r.text).toContain("Replies are being tracked in memory only because the disk is full");
    const again = await f.spawn({ template: "lab/helper", message: "check the build" });   // the same request again: re-checked, never POSTed twice
    expect(again.structured).toMatchObject({ sent: true, state: "created", session: "gc-77" });
    expect(f.posts.filter((p) => p.path.endsWith("/sessions"))).toHaveLength(1);
    expect(f.created).toHaveLength(1);
    vi.restoreAllMocks();
  });
  it("journal failing: nothing is started, with the reason; after the fault clears the next call starts it once, with no restart", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = tmp(), journalFile = path.join(dir, "send-journal.json");
    const f = fixture({ journalFile });
    const fail = failRenames(journalFile);
    const refused = await f.spawn({ template: "lab/helper" });
    expect(refused.structured).toMatchObject({ sent: false, reason: "state_unsaved" });
    expect(refused.text).toContain("Nothing was started");
    expect(f.posts.filter((p) => p.path.endsWith("/sessions"))).toHaveLength(0);
    fail.heal();
    expect((await f.spawn({ template: "lab/helper" })).structured).toMatchObject({ sent: true, state: "created" });
    expect(f.created).toHaveLength(1);
    vi.restoreAllMocks();
  });
  it("journal failing after the create: the started session is still reported, with journal_unsaved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = tmp(), journalFile = path.join(dir, "send-journal.json");
    const f = fixture({ journalFile });
    const real = fs.renameSync;
    let saves = 0;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === journalFile && ++saves >= 2) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      return real(from, to);
    });
    const r = await f.spawn({ template: "lab/helper" });
    expect(r.structured).toMatchObject({ sent: true, state: "created", session: "gc-77", journal_unsaved: true });
    vi.restoreAllMocks();
  });
  it("a refusal or an unknown outcome after the POST says journal_unsaved when the journal cannot be saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [over, reason] of [[{ postRefusal: 404 }, "spawn_refused"], [{ postError: { status: 409, code: "idempotency-in-flight", times: 5 } }, "outcome_unknown"]] as const) {
      const dir = tmp(), journalFile = path.join(dir, "send-journal.json");
      const f = fixture({ journalFile, ...over });
      const real = fs.renameSync;
      let saves = 0;
      const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to) === journalFile && ++saves >= 2) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        return real(from, to);
      });
      const r = await f.spawn({ template: "lab/helper" });
      expect(r.structured, reason).toMatchObject({ sent: false, reason, journal_unsaved: true });
      spy.mockRestore();
    }
    vi.restoreAllMocks();
  });
  it("D1: after a restart, replaying a visible pending spawn needs a durable journal save first: refused with no POST while the directory sync fails, then exactly one POST once it clears", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = tmp(), journalFile = path.join(dir, "send-journal.json");
    const first = fixture({ journalFile, loseFirstResponse: true });
    expect((await first.spawn({ template: "lab/helper" })).structured).toMatchObject({ sent: false, reason: "outcome_unknown" });   // the entry stays on disk, unconfirmed
    const restarted = fixture({ journalFile });                                                                                    // a restart: a new gate over the same journal
    const real = fs.fsyncSync;
    const spy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => { if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("EIO"), { code: "EIO" }); return real(fd); });
    const refused = await restarted.spawn({ template: "lab/helper" });
    expect(refused.structured).toMatchObject({ sent: false, reason: "state_unsaved" });
    expect(refused.text).toBe("I did not re-send the start request because the disk reported an error. Whether the earlier one started is still unknown. Check list_sessions.");
    expect(restarted.posts.filter((p) => p.path.endsWith("/sessions"))).toHaveLength(0);
    spy.mockRestore();
    const ok = await restarted.spawn({ template: "lab/helper" });
    expect(ok.structured).toMatchObject({ sent: true, state: "created" });
    expect(restarted.posts.filter((p) => p.path.endsWith("/sessions"))).toHaveLength(1);
    vi.restoreAllMocks();
  });
  it("H5: a replayed spawn whose handle reply state lost registers it again under the same id", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = tmp(), journalFile = path.join(dir, "send-journal.json");
    const f = fixture({ journalFile });
    const first = await f.spawn({ template: "lab/helper", message: "check the build" });
    const handle = first.structured.handle as string;
    expect(f.markers.resolve(WHO.principal, handle)).toBeDefined();
    f.markers.remove(WHO.principal, handle);                               // reply state no longer knows it (a restart)
    expect(f.markers.resolve(WHO.principal, handle)).toBeUndefined();
    const again = await f.spawn({ template: "lab/helper", message: "check the build" });
    expect(again.structured.handle).toBe(handle);
    expect(f.markers.resolve(WHO.principal, handle)).toMatchObject({ session: "gc-77" });   // so "use wait_for_reply with the handle" is true
    vi.restoreAllMocks();
  });
  it("J1: re-registering a lost spawn handle keeps its original since and never moves the session's last-send marker back over a newer send", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = tmp(), journalFile = path.join(dir, "send-journal.json");
    const f = fixture({ journalFile });
    const first = await f.spawn({ template: "lab/helper", message: "check the build" });
    const handle = first.structured.handle as string, original = T0;
    expect(first.structured.marker).toBe(`m${original}`);
    const newer = original + 30_000;
    f.markers.create(WHO.principal, "gc-77", newer);                       // a newer send to the same session
    f.markers.remove(WHO.principal, handle);                               // the spawn's handle is lost (a restart)
    await f.spawn({ template: "lab/helper", message: "check the build" }); // the replay registers it again
    expect(f.markers.get(WHO.principal, "gc-77")).toBe(newer);             // a later wait_for_reply(session) still starts from the newest send
    expect(f.markers.resolve(WHO.principal, handle)).toMatchObject({ session: "gc-77", since: original });   // and the restored handle keeps its own since
    vi.restoreAllMocks();
  });
  it("J1: the same when the handle is first created on a late re-check", async () => {
    const f = fixture({ readyAfterMs: 40_000 });
    const r = await f.spawn({ template: "lab/helper", message: "hi" });
    expect(r.structured.state).toBe("pending");
    const newer = T0 + 50_000;
    f.markers.create(WHO.principal, "gc-77", newer);                       // a newer send to the session that is about to appear
    f.clock.t = T0 + 60_000;
    const done = await f.spawn({ request_id: "req-1" });
    expect(done.structured).toMatchObject({ state: "created", marker: `m${T0}` });
    expect(f.markers.get(WHO.principal, "gc-77")).toBe(newer);
    expect(f.markers.resolve(WHO.principal, done.structured.handle as string)).toMatchObject({ since: T0 });
  });
});
