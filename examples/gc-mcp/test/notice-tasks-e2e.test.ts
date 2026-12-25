// Attention notices, slice 1, carry-over 4: a Tasks client's wait_for_reply settles through app.ts's tasks/get, and that settle (the probe calls the handler itself,
// not through the registered tool) marks the agent's answer seen, so no notice for it ever appears.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { GcClient } from "../src/gc-client.js";
import { boot, CB, CLAUDE, type Booted } from "./fixtures/e2e.js";

const MODERN = "2026-07-28";
const FINAL = "The migration is done; all 615 tests pass.";
const dirs: string[] = [];
let b: Booted | undefined;
afterEach(() => { b?.close(); b = undefined; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

/** One session whose turn runs until end() is called; its final message lands then. */
function agent() {
  const s = { ended: false, endedAt: 0, sent: false };
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const p = new URL(url).pathname;
    if (init?.method === "POST") { s.sent = true; return Response.json({ request_id: "req-1", status: "accepted", id: "s1" }, { status: 202 }); }
    if (p.endsWith("/sessions")) return Response.json({ total: 1, items: [{ id: "s1", alias: "helper", template: "helper", state: "active", running: true }] });
    if (p.endsWith("/transcript")) return Response.json({ id: "s1", format: "conversation", turns: s.ended ? [{ role: "assistant", text: FINAL, timestamp: new Date(s.endedAt).toISOString() }] : [] });
    if (/\/session\/s1$/.test(p)) return Response.json({ id: "s1", alias: "helper", state: "active", running: true, ...(s.ended ? { turn: { state: "ended" }, activity: "idle", last_active: new Date(s.endedAt).toISOString() } : { turn: { state: "running" }, activity: "working", last_active: new Date().toISOString() }) });
    return Response.json({});
  }) as unknown as typeof fetch;
  let waited = Date.now();
  const clock = { now: () => waited, sleep: async (ms: number) => { waited += ms; } };
  return { s, end: () => { s.ended = true; s.endedAt = Date.now() + 1; }, gc: new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl }), clock };
}

describe("attention notices: a Tasks settle", () => {
  it("tasks/get completing wait_for_reply marks the answer seen: its item is seen and no later call carries a notice", async () => {
    const a = agent();
    const skew = { ms: 0 };   // the notice refresh is cached for 10 s: the test steps the app's clock past it once the turn has ended
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-notice-tasks-")); dirs.push(dir);
    const noticeFile = path.join(dir, "notice-state.json");
    b = await boot({ writes: { enabled: true }, replyStateFile: path.join(dir, "reply-state.json"), sendJournalFile: path.join(dir, "send-journal.json"), tasksFile: path.join(dir, "tasks.json"), noticeStateFile: noticeFile, now: () => Date.now() + skew.ms,
      callsPerMinute: 1000, deps: { gc: a.gc, clock: a.clock, attentionNotices: true } } as any, dir);
    const tasks = new TasksClientExtension();
    const client = new Client({ name: "claude-like", version: "1" }, { versionNegotiation: { mode: { pin: MODERN } }, extensions: [tasks] });
    const tok = (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await client.connect(new StreamableHTTPClientTransport(new URL(b.res), { requestInit: { headers: { authorization: `Bearer ${tok}` } } }));
    try {
      const sent = await tasks.callTool({ name: "send_to_session", arguments: { session: "helper", text: "Run the tests" } });
      if (sent.kind !== "result") throw new Error("send_to_session must answer at once");
      const handle = (sent.result.structuredContent as { handle: string }).handle;
      const waiting = await tasks.callTool({ name: "wait_for_reply", arguments: { handle } });
      expect(waiting.kind).toBe("task");
      if (waiting.kind !== "task") return;
      a.end();
      skew.ms = 11_000;
      // A call about this very session lets the refresher turn the answer into an item without announcing it (a call never carries its own target's item).
      const items = () => (fs.existsSync(noticeFile) ? JSON.parse(fs.readFileSync(noticeFile, "utf8")).items as { id: string; announced: boolean; seen: boolean }[] : []);
      for (let i = 0; i < 40 && !items().length; i++) { await client.callTool({ name: "peek_session", arguments: { session: "helper" } }); await new Promise((r) => setTimeout(r, 25)); }
      expect(items()).toEqual([expect.objectContaining({ id: `answered:${handle}`, announced: false, seen: false })]);
      const done = await tasks.get(waiting.task.taskId);
      expect(done.status).toBe("completed");
      expect(items()).toEqual([expect.objectContaining({ id: `answered:${handle}`, announced: true, seen: true })]);
      const later = await client.callTool({ name: "list_sessions", arguments: {} });
      expect((later.structuredContent as Record<string, unknown>).notices).toBeUndefined();
      expect(JSON.stringify(later.content)).not.toContain("Attention:");
    } finally { await client.close(); }
  });
});
