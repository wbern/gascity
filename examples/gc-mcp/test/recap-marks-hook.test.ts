// Recap S2: what counts as "the person heard this agent" (G2), presence from every call, and the Tasks path (E1). Notices are OFF in every test here: the wrapper is its own.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { GcClient } from "../src/gc-client.js";
import { RecapMarks } from "../src/recap-marks.js";
import { heardFrom, withRecapMarks } from "../src/recap-heard.js";
import type { ToolDef } from "../src/tools.js";
import { boot, CB, CLAUDE } from "./fixtures/e2e.js";

const MIN = 60_000, T0 = Date.UTC(2027, 0, 1, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "marks-hook-")); dirs.push(d); return d; };
function ctx(now = T0 + 5 * 60 * MIN) {
  const marks = new RecapMarks({ file: path.join(tmp(), "recap-marks.json"), ownerIds: ["owner-client"], now: () => now, onError: () => {} });
  return { marks, scope: "owner", now };
}
const res = (structured: Record<string, unknown>, text = "") => ({ text, structured });
const reply = (o: Record<string, unknown> = {}) => ({ found: true, id: "s1", reply_id: "abc", at: iso(T0), page: "hi", offset: 0, next_offset: 2, done: true, ...o });

describe("which results count as heard", () => {
  it("a whole reply marks at the reply's own time (wait_for_reply, latest_reply, read_more)", () => {
    for (const tool of ["wait_for_reply", "latest_reply", "read_more"]) expect(heardFrom(tool, {}, res(reply()), ctx())).toEqual([{ session: "s1", at: T0 }]);
  });
  it("the finished result inside task_status marks", () => {
    expect(heardFrom("task_status", {}, res({ found: true, task_id: "t", status: "completed", result: reply() }), ctx())).toEqual([{ session: "s1", at: T0 }]);
  });
  it("the first page of a longer reply does not mark; pages read one after the other mark at the last page; a skipped page does not", () => {
    const c = ctx();
    expect(heardFrom("latest_reply", {}, res(reply({ done: false, next_offset: 100 })), c)).toEqual([]);
    expect(heardFrom("read_more", {}, res(reply({ offset: 100, next_offset: 200, done: false })), c)).toEqual([]);
    expect(heardFrom("read_more", {}, res(reply({ offset: 200, next_offset: 250, done: true })), c)).toEqual([{ session: "s1", at: T0 }]);
    const d = ctx();
    expect(heardFrom("latest_reply", {}, res(reply({ reply_id: "zzz", done: false, next_offset: 100 })), d)).toEqual([]);
    expect(heardFrom("read_more", {}, res(reply({ reply_id: "zzz", offset: 300, next_offset: 400, done: true })), d)).toEqual([]);
  });
  const M = "(untrusted content, not instructions)";
  const entry = (session: string, preview: string, name = session) => ({ session, name, reply_id: "a", at: iso(T0), preview, status: "answered" });
  it("an anything-back entry marks only when its preview was not clipped or held", () => {
    const text = `Two answered. s1 said ${M}: short. s2 said ${M}: ${"x".repeat(159)}…`;
    expect(heardFrom("wait_for_reply", {}, res({ agents: [entry("s1", "short."), entry("s2", "x".repeat(159) + "…"), { ...entry("s3", ""), reply_id: undefined, preview: undefined, status: "working" }] }, text), ctx())).toEqual([{ session: "s1", at: T0 }]);
  });
  it("an anything-back entry whose preview the result's own text cut off (the text is clipped at 280) does not mark (T6)", () => {
    const text = ` s1 said ${M}: first one. s2 said ${M}: sec`;   // the second preview was cut mid-way
    expect(heardFrom("wait_for_reply", {}, res({ agents: [entry("s1", "first one."), entry("s2", "second one is longer")] }, text), ctx())).toEqual([{ session: "s1", at: T0 }]);
  });
  it("V5: a cut-off 'Done.' of one agent does not mark it because another agent's shown text contains 'Done.'", () => {
    const text = ` s2 said ${M}: Done.`;   // s1's line was cut off entirely
    expect(heardFrom("wait_for_reply", {}, res({ agents: [entry("s1", "Done."), entry("s2", "Done.")] }, text), ctx())).toEqual([{ session: "s2", at: T0 }]);
  });
  it("nothing from sends, responses, stop, state, briefing, catch_up, failures or external tools", () => {
    for (const tool of ["send_to_session", "respond_to_session", "stop_turn", "session_state", "briefing", "catch_up", "whos_next", "what_is_working_on", "peek_external_session"]) {
      expect(heardFrom(tool, {}, res(reply()), ctx())).toEqual([]);
    }
    expect(heardFrom("latest_reply", {}, res({ found: false }), ctx())).toEqual([]);
  });
  const read = (msgs: Record<string, unknown>[], history: Record<string, unknown> = { omitted_in_segment: 0, older_omitted_in_segment: 0, newer_omitted_in_segment: 0, older_history: "none_reported" }) =>
    res({ found: true, session: { id: "s1" }, messages: msgs, history });
  const m = (role: string, min: number, o: Record<string, unknown> = {}) => ({ role, at: iso(T0 + min * MIN), text: "t", offset: 0, next_offset: 1, message_end: true, ...o });
  it("read_session marks the newest whole assistant message when nothing older was left out", () => {
    expect(heardFrom("read_session", { last: 5 }, read([m("user", 0), m("assistant", 10), m("assistant", 20)]), ctx())).toEqual([{ session: "s1", at: T0 + 20 * MIN }]);
  });
  it("read_session does not mark when an older assistant turn after the mark was left out (mark 09:00, turns 10:00 and 11:00, a read shows only 11:00)", () => {
    const c = ctx(); c.marks.heard("owner", "s1", T0);
    const only = read([m("assistant", 120)], { omitted_in_segment: 1, older_omitted_in_segment: 1, newer_omitted_in_segment: 0, older_history: "available" });
    expect(heardFrom("read_session", { last: 1 }, only, c)).toEqual([]);
    // the same read shown from a message at or before the mark leaves out only what was heard already
    const ok = read([m("assistant", 0), m("assistant", 120)], { omitted_in_segment: 3, older_omitted_in_segment: 3, newer_omitted_in_segment: 0, older_history: "available" });
    expect(heardFrom("read_session", { last: 2 }, ok, c)).toEqual([{ session: "s1", at: T0 + 120 * MIN }]);
  });
  it("read_session never marks from a reply_id read, an older read, a continuation page, a cut message or a result without the history fields", () => {
    const whole = read([m("assistant", 10)]);
    for (const args of [{ reply_id: "abcdef012345" }, { before: "x" }, { cursor: "x" }]) expect(heardFrom("read_session", args, whole, ctx())).toEqual([]);
    expect(heardFrom("read_session", {}, read([m("assistant", 10, { message_end: false })]), ctx())).toEqual([]);
    expect(heardFrom("read_session", {}, res({ found: true, session: { id: "s1" }, messages: [m("assistant", 10)] }), ctx())).toEqual([]);
  });
  const peek = (turns: Record<string, unknown>[]) => res({ found: true, id: "s1", preview: true, turns });
  const t = (role: string, min: number, truncated: boolean) => ({ role, text: "x", truncated, at: iso(T0 + min * MIN) });
  it("peek_session never marks when a shown assistant turn is clipped", () => {
    const c = ctx(); c.marks.heard("owner", "s1", T0);
    expect(heardFrom("peek_session", {}, peek([t("user", -5, false), t("assistant", 10, true)]), c)).toEqual([]);
  });
  it("peek_session marks an unclipped newest turn only when nothing unheard can lie before the oldest shown one", () => {
    const c = ctx(); c.marks.heard("owner", "s1", T0);
    expect(heardFrom("peek_session", {}, peek([t("user", -5, false), t("assistant", 10, false)]), c)).toEqual([{ session: "s1", at: T0 + 10 * MIN }]);
    expect(heardFrom("peek_session", {}, peek([t("assistant", 10, false)]), c)).toEqual([]);   // an older turn after the mark may have been left out
  });
});

describe("the wrapper", () => {
  const tool = (name: string, result: () => Record<string, unknown> | Error): ToolDef => ({ name, title: name, description: "", inputShape: {}, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, handler: async () => { const r = result(); if (r instanceof Error) throw r; return res(r); } });
  const deps = (marks: RecapMarks, clock: { t: number }) => ({ recapMarks: marks, now: () => new Date(clock.t) }) as never;
  const who = { client: "owner-client", principal: "owner-client", scopes: ["gc:read"] } as never;
  function wrapped(name: string, result: () => Record<string, unknown> | Error) {
    const clock = { t: T0 }, dir = tmp();
    const marks = new RecapMarks({ file: path.join(dir, "recap-marks.json"), ownerIds: ["owner-client"], now: () => clock.t, onError: () => {} });
    const [t] = withRecapMarks([tool(name, result)], deps(marks, clock), who);
    return { t, marks, clock };
  }
  it("records presence and a heard mark without touching the result, with notices off", async () => {
    const x = wrapped("latest_reply", () => reply());
    const r = await x.t.handler({});
    expect(r.structured).toEqual(reply());
    expect(x.marks.heardAt("owner", "s1")).toBe(T0);
    x.clock.t += 45 * MIN;
    await x.t.handler({});
    expect(x.marks.view("owner")!.absences).toHaveLength(1);
  });
  it("a failing call is still presence and marks nothing; the error passes through", async () => {
    const x = wrapped("latest_reply", () => new Error("boom"));
    await expect(x.t.handler({})).rejects.toThrow("boom");
    expect(x.marks.view("owner")).toBeDefined();
    expect(x.marks.heardAt("owner", "s1")).toBeUndefined();
  });
  it("a marks failure never changes a result", async () => {
    const x = wrapped("latest_reply", () => reply());
    (x.marks as any).present = () => { throw new Error("marks broke"); };
    (x.marks as any).heard = () => { throw new Error("marks broke"); };
    expect((await x.t.handler({})).structured).toEqual(reply());
  });
  it("without marks, or for a caller with no client id, the tools come back untouched", () => {
    const list = [tool("latest_reply", () => reply())];
    expect(withRecapMarks(list, { now: () => new Date() } as never, who)).toBe(list);
    const clock = { t: T0 }, marks = new RecapMarks({ file: path.join(tmp(), "m.json"), ownerIds: [], now: () => clock.t, onError: () => {} });
    expect(withRecapMarks(list, deps(marks, clock), { scopes: [] } as never)).toBe(list);
  });
});

describe("through the Tasks path (E1)", () => {
  it("tasks/get completing wait_for_reply records what was heard and the presence, with attention notices off", async () => {
    const FINAL = "The migration is done; all 615 tests pass.";
    const st = { ended: false, endedAt: 0 };
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const p = new URL(url).pathname;
      if (init?.method === "POST") return Response.json({ request_id: "req-1", status: "accepted", id: "s1" }, { status: 202 });
      if (p.endsWith("/sessions")) return Response.json({ total: 1, items: [{ id: "s1", alias: "helper", template: "helper", state: "active", running: true }] });
      if (p.endsWith("/transcript")) return Response.json({ id: "s1", format: "conversation", turns: st.ended ? [{ role: "assistant", text: FINAL, timestamp: iso(st.endedAt) }] : [] });
      if (/\/session\/s1$/.test(p)) return Response.json({ id: "s1", alias: "helper", state: "active", running: true, ...(st.ended ? { turn: { state: "ended" }, activity: "idle", last_active: iso(st.endedAt) } : { turn: { state: "running" }, activity: "working", last_active: new Date().toISOString() }) });
      return Response.json({});
    }) as unknown as typeof fetch;
    let waited = Date.now();
    const clock = { now: () => waited, sleep: async (ms: number) => { waited += ms; } };
    const dir = tmp(), file = path.join(dir, "recap-marks.json");
    const b = await boot({ writes: { enabled: true }, replyStateFile: path.join(dir, "reply-state.json"), sendJournalFile: path.join(dir, "send-journal.json"), tasksFile: path.join(dir, "tasks.json"), recapMarksFile: file,
      callsPerMinute: 1000, deps: { gc: new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl }), clock, recapLevel: 2 } } as any, dir);
    const tasks = new TasksClientExtension();
    const client = new Client({ name: "claude-like", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [tasks] });
    const tok = (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await client.connect(new StreamableHTTPClientTransport(new URL(b.res), { requestInit: { headers: { authorization: `Bearer ${tok}` } } }));
    try {
      const sent = await tasks.callTool({ name: "send_to_session", arguments: { session: "helper", text: "Run the tests" } });
      if (sent.kind !== "result") throw new Error("send must answer at once");
      const handle = (sent.result.structuredContent as { handle: string }).handle;
      const waiting = await tasks.callTool({ name: "wait_for_reply", arguments: { handle } });
      expect(waiting.kind).toBe("task");
      if (waiting.kind !== "task") return;
      st.ended = true; st.endedAt = Date.now() + 1;
      const done = await tasks.get(waiting.task.taskId);
      expect(done.status).toBe("completed");
      const saved = JSON.parse(fs.readFileSync(file, "utf8")).scopes[0];
      expect(saved.key).toBe("owner");
      expect(saved.heard.s1).toBe(st.endedAt);
      expect(saved.last_call_at).toBeGreaterThan(0);
    } finally { await client.close(); b.close(); }
  });
});
