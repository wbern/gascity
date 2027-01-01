// MCP Tasks (gcw-1j6ex): a client that declares io.modelcontextprotocol/tasks in its per-request _meta (claude.ai on 2026-07-28) gets a
// task from send_to_session and from a wait_for_reply that would block, then follows it with tasks/get until the agent's turn ends.
// Every other client gets exactly the old answers. Through the real app: OAuth, the write gate and step-up all still apply.
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { GcClient } from "../src/gc-client.js";
import { boot, CB, CLAUDE, type Booted } from "./fixtures/e2e.js";
import { acceptedBody, submitOutcomeResponse } from "./fixtures/request-outcome.js";

const MODERN = "2026-07-28";
const FINAL = "The migration is done; all 615 tests pass.";
const INTERIM = "Looking at the failing test first...";
const SECRET = Buffer.from("0123456789abcdefghij");

const booted: Booted[] = [];
const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); booted.splice(0).forEach((b) => b.close()); dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

/**
 * A supervisor with one session whose turn runs until end() is called; the final message lands then. lookupCostMs charges
 * each session lookup that much wall time while the turn runs after the send, like a loaded runner or supervisor. It moves
 * Date.now forward instead of sleeping, so no real time passes and no runner stall can change the outcome.
 */
function agent(o: { lookupCostMs?: number; interim?: boolean } = {}) {
  const s = { ended: false, endedAt: 0, posts: [] as { path: string; body: unknown }[] };
  const realNow = Date.now.bind(Date);
  let charged = 0;
  if (o.lookupCostMs) vi.spyOn(Date, "now").mockImplementation(() => realNow() + charged);
  const slow = () => { if (o.lookupCostMs && s.posts.length && !s.ended) charged += o.lookupCostMs; };
  const turns = () => [
    { role: "assistant", text: "an older answer", timestamp: new Date(Date.now() - 600_000).toISOString() },
    ...(s.posts.length && o.interim !== false ? [{ role: "assistant", text: INTERIM, timestamp: new Date(Date.now() - 100).toISOString() }] : []),
    ...(s.ended ? [{ role: "assistant", text: FINAL, timestamp: new Date(s.endedAt).toISOString() }] : []),
  ];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const p = new URL(url).pathname;
    if (init?.method === "POST") { s.posts.push({ path: p, body: init.body ? JSON.parse(String(init.body)) : undefined }); return Response.json(acceptedBody(`req-${s.posts.length}`, { id: "s1" }), { status: 202 }); }
    { const o = submitOutcomeResponse(p); if (o) return o; }
    if (p.endsWith("/sessions")) { slow(); return Response.json({ total: 1, items: [{ id: "s1", alias: "helper", template: "helper", state: "active", running: true }] }); }
    if (p.endsWith("/transcript")) return Response.json({ id: "s1", format: "conversation", turns: turns() });
    if (/\/session\/s1$/.test(p)) return Response.json({ id: "s1", alias: "helper", state: "active", running: true, ...(s.ended ? { turn: { state: "ended" }, activity: "idle", last_active: new Date(s.endedAt).toISOString() } : { turn: { state: "running" }, activity: "working", last_active: new Date().toISOString() }) });
    return Response.json({});
  }) as unknown as typeof fetch;
  const end = () => { s.ended = true; s.endedAt = Date.now() + 1; };
  // The wait's own clock advances only when it sleeps, so its bounded deadline (one second per tasks/get) never depends on runner
  // speed. Send markers and transcript timestamps stay on real time.
  let waited = Date.now();
  const clock = { now: () => waited, sleep: async (ms: number) => { waited += ms; } };
  return { s, end, clock, deps: () => ({ gc: new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl }), mailAgent: "human", now: () => new Date(), clock }) };
}

async function start(a: ReturnType<typeof agent>, over: Record<string, unknown> = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-tasks-"))) {
  dirs.push(dir);
  const b = await boot({ writes: { enabled: true }, deps: a.deps() as any, replyStateFile: path.join(dir, "reply-state.json"), sendJournalFile: path.join(dir, "send-journal.json"), tasksFile: path.join(dir, "tasks.json"), callsPerMinute: 1000, ...over } as any, dir);
  booted.push(b);
  return b;
}

async function connect(b: Booted, token: string, o: { tasks?: boolean; modern?: boolean } = { tasks: true, modern: true }) {
  const tasks = new TasksClientExtension();
  const client = new Client({ name: "claude-like", version: "1" }, {
    ...(o.modern === false ? {} : { versionNegotiation: { mode: { pin: MODERN } } }),
    ...(o.tasks ? { extensions: [tasks] } : {}),
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(b.res), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return { client, tasks };
}

const textOf = (r: { content?: unknown }) => ((r.content as { type: string; text: string }[]) ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");

/** gcw-nlcd0: a send answers at once (never a task); its reply is followed with wait_for_reply, which is what becomes a task. */
async function sendThenFollow(tasks: TasksClientExtension, text = "Run the tests") {
  const sent = await tasks.callTool({ name: "send_to_session", arguments: { session: "helper", text } });
  if (sent.kind !== "result") throw new Error("send_to_session must answer at once, never with a task");
  const handle = (sent.result.structuredContent as { handle: string }).handle;
  return tasks.callTool({ name: "wait_for_reply", arguments: { handle } });
}

describe("a client that declares the tasks extension", () => {
  it("send_to_session answers at once with the send, never a task, so a follow-up can go out while the agent works; wait_for_reply is the task", async () => {
    const a = agent();
    const b = await start(a);
    const { client, tasks } = await connect(b, (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token);
    try {
      const t0 = a.clock.now();
      const sent = await tasks.callTool({ name: "send_to_session", arguments: { session: "helper", text: "Run the tests" } });
      expect(a.clock.now() - t0).toBeLessThan(2_000);                    // accept, then work: no blocking wait in the first answer
      expect(sent.kind).toBe("result");
      if (sent.kind !== "result") return;
      expect(sent.result.structuredContent).toMatchObject({ sent: true, handle: expect.any(String) });
      expect(textOf(sent.result).split("\n")[0]).toBe("Sent to helper. Same as: gc session submit helper <message>");
      // A follow-up right away, while the first turn runs: accepted at once too.
      const followUp = await tasks.callTool({ name: "send_to_session", arguments: { session: "helper", text: "Also check the lint output" } });
      expect(followUp.kind).toBe("result");
      expect(a.s.posts).toHaveLength(2);
      const out = await tasks.callTool({ name: "wait_for_reply", arguments: { handle: (sent.result.structuredContent as { handle: string }).handle } });
      expect(out.kind).toBe("task");
      if (out.kind !== "task") return;
      expect(out.task.pollIntervalMs).toBeGreaterThan(0);
      expect(out.task.pollIntervalMs).toBeLessThanOrEqual(30_000);
      expect(out.task.ttlMs).toBeGreaterThanOrEqual(3_600_000);
      const working = await tasks.get(out.task.taskId);
      expect(working.status).toBe("working");
      expect(working.statusMessage ?? "").not.toMatch(/still working|reply yet|will tell you/i);
      a.end();
      const done = await tasks.get(out.task.taskId);
      expect(done.status).toBe("completed");
      if (done.status !== "completed") return;
      expect(textOf(done.result)).toContain(FINAL);
      expect(done.result.structuredContent).toMatchObject({ turn_complete: true, page: FINAL });
      expect(a.s.posts).toHaveLength(2);                                 // following the task never sends again
    } finally { await client.close(); }
  });

  it("tasks/get keeps wait_for_reply's words when the probe's session lookup costs more than its one second of wall time (gcw-9z7ps)", async () => {
    const a = agent({ lookupCostMs: 1_100 });
    const b = await start(a);
    const { client, tasks } = await connect(b, (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token);
    try {
      const out = await sendThenFollow(tasks);
      expect(out.kind).toBe("task");
      if (out.kind !== "task") return;
      const working = await tasks.get(out.task.taskId);
      expect(working.status).toBe("working");
      expect(working.statusMessage ?? "").not.toMatch(/bounded wait ended/);   // never the timed-out answer, whatever the runner speed
      a.end();
      const done = await tasks.get(out.task.taskId);
      expect(done.status).toBe("completed");
    } finally { await client.close(); }
  });

  it("wait_for_reply that would block answers with a task instead; one that already has the final answer answers directly", async () => {
    const a = agent();
    const b = await start(a);
    const tok = (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const legacy = await connect(b, tok, { tasks: false, modern: false });
    const ack = await legacy.client.callTool({ name: "send_to_session", arguments: { session: "helper", text: "Run the tests" } });
    const handle = (ack.structuredContent as { handle: string }).handle;
    await legacy.client.close();
    const { client, tasks } = await connect(b, tok);
    try {
      const t0 = a.clock.now();
      const out = await tasks.callTool({ name: "wait_for_reply", arguments: { handle, max_seconds: 15 } });
      expect(a.clock.now() - t0).toBeLessThan(5_000);                    // one short look, never the 15 s wait
      expect(out.kind).toBe("task");
      if (out.kind !== "task") return;
      a.end();
      const done = await tasks.get(out.task.taskId);
      expect(done.status).toBe("completed");
      const direct = await tasks.callTool({ name: "wait_for_reply", arguments: { handle, max_seconds: 15 } });
      expect(direct.kind).toBe("result");
      if (direct.kind === "result") expect(direct.result.structuredContent).toMatchObject({ turn_complete: true, page: FINAL });
    } finally { await client.close(); }
  });

  it("wait_for_reply without a handle (anything back, gcw-lads7) stays a normal result, never a task", async () => {
    const a = agent();
    const b = await start(a);
    const tok = (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const legacy = await connect(b, tok, { tasks: false, modern: false });
    await legacy.client.callTool({ name: "send_to_session", arguments: { session: "helper", text: "Run the tests" } });
    await legacy.client.close();
    const { client, tasks } = await connect(b, tok);
    try {
      const out = await tasks.callTool({ name: "wait_for_reply", arguments: { max_seconds: 1 } });
      expect(out.kind).toBe("result");
      if (out.kind === "result") expect(out.result.structuredContent).toMatchObject({ aggregate: true, agents: [expect.objectContaining({ name: "helper", status: "working" })] });
    } finally { await client.close(); }
  });

  it("tasks/cancel stops tracking only: the agent is never interrupted and the handle reports the cancelled wait", async () => {
    const a = agent();
    const b = await start(a);
    const { client, tasks } = await connect(b, (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token);
    try {
      const out = await sendThenFollow(tasks);
      if (out.kind !== "task") throw new Error("expected a task");
      await tasks.cancel(out.task.taskId);
      expect((await tasks.get(out.task.taskId)).status).toBe("cancelled");
      a.end();
      expect((await tasks.get(out.task.taskId)).status).toBe("cancelled");   // terminal: a later reply does not revive it
      expect(a.s.posts).toHaveLength(1);                                     // no interrupt, no second send
    } finally { await client.close(); }
  });

  it("tasks/update is refused: gc-mcp never asks for input through a task", async () => {
    const a = agent();
    const b = await start(a);
    const { client, tasks } = await connect(b, (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token);
    try {
      const out = await sendThenFollow(tasks);
      if (out.kind !== "task") throw new Error("expected a task");
      await expect(tasks.update(out.task.taskId, { x: { action: "accept" } } as any)).rejects.toMatchObject({ code: -32602 });
    } finally { await client.close(); }
  });
});

describe("tasks belong to the OAuth grant and survive a restart", () => {
  it("another grant cannot see the task; after a restart a refreshed token of the same grant completes it", async () => {
    const a = agent();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-tasks-"));
    const first = await start(a, {}, dir);
    const login = await first.login(CLAUDE, CB, "gc:read gc:write");
    const one = await connect(first, login.token.access_token);
    const out = await sendThenFollow(one.tasks);
    if (out.kind !== "task") throw new Error("expected a task");
    const other = await connect(first, (await first.login(CLAUDE, CB, "gc:read gc:write")).token.access_token);
    await expect(other.tasks.get(out.task.taskId)).rejects.toMatchObject({ code: -32602 });
    await one.client.close(); await other.client.close();
    first.stop();   // the process ends; its directory (OAuth refresh state, reply state, tasks) stays

    const second = await start(a, {}, dir);
    const refreshed = await second.refresh(CLAUDE, login.token.refresh_token);
    const again = await connect(second, refreshed.access_token);
    try {
      expect((await again.tasks.get(out.task.taskId)).status).toBe("working");
      a.end();
      const done = await again.tasks.get(out.task.taskId);
      expect(done.status).toBe("completed");
      expect(fs.statSync(path.join(dir, "tasks.json")).mode & 0o077).toBe(0);   // private file, like reply-state and the send journal
    } finally { await again.client.close(); }
  });
});

describe("clients that do not declare the extension get exactly the old answers", () => {
  it("2026-07-28 without the extension and 2025-11-25 both get the ordinary send acknowledgement, never a task", async () => {
    const a = agent();
    const b = await start(a);
    const tok = (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    for (const modern of [true, false]) {
      const { client } = await connect(b, tok, { tasks: false, modern });
      try {
        const r = await client.callTool({ name: "send_to_session", arguments: { session: "helper", text: `hello ${modern}` } });
        expect(r).not.toHaveProperty("taskId");
        expect(r.structuredContent).toMatchObject({ sent: true });
        expect((r.structuredContent as { handle: string }).handle).toMatch(/^h/);
      } finally { await client.close(); }
    }
  });
});

describe("the write gate and step-up still decide before any task exists", () => {
  it("a read-only token cannot reach send_to_session at all", async () => {
    const a = agent();
    const b = await start(a);
    const { client, tasks } = await connect(b, (await b.login(CLAUDE, CB, "gc:read")).token.access_token);
    try {
      await expect(tasks.callTool({ name: "send_to_session", arguments: { session: "helper", text: "x" } })).rejects.toMatchObject({ code: -32602 });
      expect(a.s.posts).toEqual([]);
    } finally { await client.close(); }
  });

  it("with step-up on and no unlock, the refusal comes back as an ordinary result and no task is created", async () => {
    const a = agent();
    const b = await start(a, { stepup: { secret: SECRET } });
    const { client, tasks } = await connect(b, (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token);
    try {
      const out = await tasks.callTool({ name: "send_to_session", arguments: { session: "helper", text: "x" } });
      expect(out.kind).toBe("result");
      if (out.kind === "result") expect(textOf(out.result)).toMatch(/unlock|locked/i);
      expect(a.s.posts).toEqual([]);
      const listed = await client.callTool({ name: "task_status", arguments: {} });
      expect((listed.structuredContent as { tasks: unknown[] }).tasks).toEqual([]);
    } finally { await client.close(); }
  });
});

describe("task_status: a task's state without the tasks extension (after a client stops tracking it)", () => {
  it("lists this grant's tasks and reports one by id, completing it the same way tasks/get does", async () => {
    const a = agent();
    const b = await start(a);
    const tok = (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const { client, tasks } = await connect(b, tok);
    const plain = await connect(b, tok, { tasks: false, modern: false });
    try {
      const out = await sendThenFollow(tasks);
      if (out.kind !== "task") throw new Error("expected a task");
      const list = await plain.client.callTool({ name: "task_status", arguments: {} });
      expect((list.structuredContent as { tasks: { task_id: string; status: string }[] }).tasks).toEqual([expect.objectContaining({ task_id: out.task.taskId, status: "working" })]);
      a.end();
      const one = await plain.client.callTool({ name: "task_status", arguments: { task_id: out.task.taskId } });
      expect(one.structuredContent).toMatchObject({ task_id: out.task.taskId, status: "completed" });
      expect(textOf(one)).toContain(FINAL);
      const foreign = await connect(b, (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token, { tasks: false, modern: false });
      const hidden = await foreign.client.callTool({ name: "task_status", arguments: { task_id: out.task.taskId } });
      expect(hidden.structuredContent).toMatchObject({ found: false });
      await foreign.client.close();
    } finally { await client.close(); await plain.client.close(); }
  });
});

describe("tasks.json stays loadable", () => {
  it("many large completed results never push the file past the private-file size cap, and it reloads after a restart", async () => {
    const { GcTaskStore } = await import("../src/tasks.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-taskcap-")); dirs.push(dir);
    const file = path.join(dir, "tasks.json");
    const big = "x".repeat(8_000);
    const store = new GcTaskStore({ file, probe: async () => ({ state: "completed", message: "done", result: { content: [{ type: "text", text: big }], structuredContent: { page: big } } }) });
    const ids: string[] = [];
    for (let i = 0; i < 150; i++) {   // 150 x ~16 kB results = ~2.4 MB unbounded
      const t = await store.create({ ttlMs: 3_600_000, principal: "c|f", context: { kind: "reply", handle: `h${i}`, client: "c", principal: "c", ack: "sent" } });
      await store.get(t.taskId, { principal: "c|f" });   // settles it with the large result
      ids.push(t.taskId);
    }
    expect(fs.statSync(file).size).toBeLessThan(1_000_000);
    const reloaded = new GcTaskStore({ file, probe: async () => ({ state: "working", message: "-" }) });
    const newest = await reloaded.get(ids.at(-1)!, { principal: "c|f" });
    expect(newest?.status).toBe("completed");                                   // the newest results survive
    if (newest?.status === "completed") expect(JSON.stringify(newest.result)).toContain(big);
  }, 30_000);
});

describe("gcw-nlcd0: a deferred send is confirmed only as sent (William, 2026-12-20)", () => {
  const PENDING = /no (new )?reply|not (yet )?(replied|answered)|reply yet|will (tell|let) you|tell you when|still working|not yet verified/i;
  const firstLine = (r: { content?: unknown }) => textOf(r).split("\n")[0];

  it("send_to_session with wait and no final answer yet says only that it was sent; the structured result still carries continue_wait", async () => {
    const a = agent();
    const b = await start(a);
    const { client } = await connect(b, (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token, { tasks: false, modern: false });
    try {
      const r = await client.callTool({ name: "send_to_session", arguments: { session: "helper", text: "Run the tests", wait: 2 } });
      expect(firstLine(r)).toBe("Sent to helper. Same as: gc session submit helper <message>");
      expect(r.structuredContent).toMatchObject({ sent: true, continue_wait: expect.any(Object), send: { sent: true } });
    } finally { await client.close(); }
  });

  it("wait_for_reply mid-turn speaks no pending-reply line: interim progress is labelled as progress, and an empty window is silent", async () => {
    const a = agent();
    const b = await start(a);
    const { client } = await connect(b, (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token, { tasks: false, modern: false });
    try {
      const ack = await client.callTool({ name: "send_to_session", arguments: { session: "helper", text: "Run the tests" } });
      const handle = (ack.structuredContent as { handle: string }).handle;
      const r = await client.callTool({ name: "wait_for_reply", arguments: { handle, max_seconds: 2 } });
      expect(textOf(r)).not.toMatch(PENDING);
      expect(r.structuredContent).toMatchObject({ continue_wait: expect.any(Object) });
      // interim progress is labelled as progress; an empty window says nothing: no spoken block at all, only the structured JSON
      // (an empty text block is omitted, because strict non-Tasks clients are not verified to accept one)
      const blocks = (r.content as { type: string; text: string }[]).map((c) => c.text);
      expect(blocks).not.toContain("");
      const spoken = blocks[0] === JSON.stringify(r.structuredContent) ? "" : firstLine(r);
      expect(spoken === "" || /so far, progress rather than its answer/.test(spoken), spoken).toBe(true);
    } finally { await client.close(); }
  });

  it("wait_for_reply over an empty window (no interim reply at all) returns exactly one content block: the structured JSON, never an empty text block", async () => {
    const a = agent({ interim: false });
    const b = await start(a);
    const { client } = await connect(b, (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token, { tasks: false, modern: false });
    try {
      const ack = await client.callTool({ name: "send_to_session", arguments: { session: "helper", text: "Run the tests" } });
      const handle = (ack.structuredContent as { handle: string }).handle;
      const r = await client.callTool({ name: "wait_for_reply", arguments: { handle, max_seconds: 2 } });
      expect(r.structuredContent).toMatchObject({ continue_wait: expect.any(Object) });
      expect((r.content as { type: string; text: string }[]).map((c) => c.text)).toEqual([JSON.stringify(r.structuredContent)]);
    } finally { await client.close(); }
  });

  it("send_to_session takes repeat, and the instructions allow follow-ups at any time while still never resending an unknown outcome", async () => {
    const { INSTRUCTIONS } = await import("../src/instructions.js");
    expect(INSTRUCTIONS).toMatch(/follow-up messages may go at any time/i);
    expect(INSTRUCTIONS).toMatch(/never resend one whose outcome is unknown/i);
    expect(INSTRUCTIONS).not.toMatch(/Never resend\./);
    expect(INSTRUCTIONS).toMatch(/never that no reply has come yet/i);
    const a = agent();
    const b = await start(a);
    const tok = (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const listed = await b.tools(tok);
    const send = listed.find((t: any) => t.name === "send_to_session");
    expect(Object.keys(send.inputSchema.properties)).toContain("repeat");
    expect(send.description).not.toMatch(/still working|reply yet/i);
    const wait = listed.find((t: any) => t.name === "wait_for_reply");
    expect(wait.description).not.toMatch(/Never resend\./);
    const { client } = await connect(b, tok, { tasks: false, modern: false });
    try {
      await client.callTool({ name: "send_to_session", arguments: { session: "helper", text: "continue" } });
      const again = await client.callTool({ name: "send_to_session", arguments: { session: "helper", text: "continue" } });
      expect(firstLine(again)).toMatch(/not sent twice/);
      const rep = await client.callTool({ name: "send_to_session", arguments: { session: "helper", text: "continue", repeat: true } });
      expect(rep.structuredContent, textOf(rep)).toMatchObject({ sent: true });
      expect(a.s.posts).toHaveLength(2);
    } finally { await client.close(); }
  });
});

describe("gcw-i4rq1: a reply that takes minutes reaches the person without them asking again", () => {
  const THREE_MIN = 180_000;
  const spoken = (r: { content?: unknown; structuredContent?: unknown }) => textOf(r).split("\n").filter((l) => l !== JSON.stringify(r.structuredContent)).join("\n");

  it("a client without Tasks: the send confirms within seconds, then chained continue_wait calls follow silently until the final answer lands 3 minutes later", async () => {
    const a = agent();
    const b = await start(a);
    const { client } = await connect(b, (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token, { tasks: false, modern: false });
    try {
      const t0 = a.clock.now();
      let r = await client.callTool({ name: "send_to_session", arguments: { session: "helper", text: "Run the tests", wait: 20 } });
      expect(a.clock.now() - t0).toBeLessThanOrEqual(5_000);   // a send never holds the line for most of a minute
      expect(spoken(r)).toBe("Sent to helper. Same as: gc session submit helper <message>");
      let calls = 0;
      for (; calls < 40; calls++) {
        const s = r.structuredContent as { turn_complete?: boolean; continue_wait?: { tool: string; arguments: Record<string, unknown> }; keep_following?: { silent: boolean; until: string; budget_s: number; instruction: string } };
        if (s.turn_complete === true) break;
        expect(s.keep_following).toMatchObject({ silent: true, until: "turn_complete", budget_s: 300 });
        expect(s.keep_following!.instruction).toMatch(/speak nothing/);
        expect(s.continue_wait!.tool).toBe("wait_for_reply");
        expect(Number(s.continue_wait!.arguments.max_seconds)).toBe(20);   // the chain waits as long as the send asked, not the quick look
        if (a.clock.now() - t0 >= THREE_MIN) a.end();
        r = await client.callTool({ name: s.continue_wait!.tool, arguments: s.continue_wait!.arguments });
        expect(spoken(r)).not.toMatch(/timed out|time out/i);
      }
      expect(calls).toBeGreaterThanOrEqual(7);                  // 3 minutes of 20 s waits
      expect(r.structuredContent).toMatchObject({ turn_complete: true, page: FINAL });
      expect(a.clock.now() - t0).toBeLessThan(THREE_MIN + 60_000);
      expect(a.s.posts).toHaveLength(1);                         // following never sends again
    } finally { await client.close(); }
  });

  it("a Tasks client: the first look returns a task at once, and tasks/get completes it when the reply lands 3 minutes later", async () => {
    const a = agent();
    const b = await start(a);
    const { client, tasks } = await connect(b, (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token);
    try {
      const out = await sendThenFollow(tasks);
      expect(out.kind).toBe("task");
      if (out.kind !== "task") return;
      await a.clock.sleep(THREE_MIN);
      expect((await tasks.get(out.task.taskId)).status).toBe("working");
      a.end();
      const done = await tasks.get(out.task.taskId);
      expect(done.status).toBe("completed");
      if (done.status === "completed") expect(textOf(done.result)).toContain(FINAL);
    } finally { await client.close(); }
  });

  it("every tools/call audit line records the era, whether Tasks were declared and the client's name and version, and nothing it said", async () => {
    const a = agent();
    const b = await start(a);
    const tok = (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    for (const [o, want] of [
      [{ tasks: true, modern: true }, { era: "modern", tasks_declared: true, client_name: "claude-like", client_version: "1", extensions: ["io.modelcontextprotocol/tasks"] }],
      [{ tasks: false, modern: true }, { era: "modern", tasks_declared: false, client_name: "claude-like" }],
      [{ tasks: false, modern: false }, { era: "legacy", tasks_declared: false }],
    ] as const) {
      const { client } = await connect(b, tok, o);
      try { await client.callTool({ name: "send_to_session", arguments: { session: "helper", text: "SECRET-WORDS-123" } }); } finally { await client.close(); }
      const line = b.audit().filter((l) => l.kind === "tool" && l.tool === "send_to_session").at(-1);
      expect(line).toMatchObject(want);
      if (o.modern) expect(line.protocol).toBe(MODERN);
      expect(JSON.stringify(line)).not.toContain("SECRET-WORDS-123");
    }
  });
});

// gcw-e2p74 (review): an unreadable handle is "not a task".
import { neverATask } from "../src/server.js";
describe("neverATask", () => {
  it("is true when reply state cannot be read, and then follows the readable answer (an ordinary send handle may still become a task)", () => {
    let calls = 0;
    const markers = { resolve: () => { if (++calls === 1) throw new Error("reply state exploded"); return { session: "s1" }; } };
    expect(neverATask(markers, "c", "h1")).toBe(true);     // unreadable: no task is created
    expect(neverATask(markers, "c", "h1")).toBe(false);    // readable, an ordinary session: a task may be created
    expect(neverATask({ resolve: () => ({ session: "ext:ken:1:steve" }) }, "c", "h1")).toBe(true);
    expect(neverATask(undefined, "c", "h1")).toBe(false);
  });
});
