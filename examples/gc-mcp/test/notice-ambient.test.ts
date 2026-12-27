// Ambient notices: news about listed agents the person has not messaged, on a result he is already getting. It drives attachNotice the way server.ts does,
// against a fake city whose /events the test fills, a fake clock and a real notice-state.json.
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient } from "../src/gc-client.js";
import { SendMarkers } from "../src/reply-state.js";
import { buildTools, type ToolDef, type ToolResult } from "../src/tools.js";
import { ownerScope, SharedTurnCache } from "../src/anything-back.js";
import { NoticeStore, needsYouId } from "../src/notice-state.js";
import { attachNotice, NoticeRefresher } from "../src/notices.js";
import { AmbientNotices, AMBIENT_GAP_MS, CALL_GAP_MS, parseAmbientAgents } from "../src/notice-ambient.js";
import { validatePatterns } from "../src/writes.js";
import { UNTRUSTED_MARK } from "../src/voice.js";

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const CLAUDE = "claude-static", GPT = "chatgpt-static", OTHER = "dcr-client";
const DEVOPS = "gas-city-infra/devops", ARCH = "gas-city-wbern/architect";
const who = (principal = CLAUDE) => ({ client: "app", principal, scopes: ["gc:read"] });

interface Ev { type: string; seq: number; ts: string; actor: string; payload: Record<string, unknown> }
const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

function world(o: { agents?: string[]; hang?: boolean; deps?: Record<string, unknown> } = {}) {
  let t = T0;
  let seq = 100;
  const events: Ev[] = [];
  const queries: Record<string, string>[] = [];
  const gate = { hang: o.hang === true };
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string) => {
    const u = new URL(url);
    if (!u.pathname.endsWith("/events")) return Response.json({});
    queries.push(Object.fromEntries(u.searchParams));
    if (gate.hang) return new Promise<Response>(() => {});
    const type = u.searchParams.get("type"), actor = u.searchParams.get("actor");
    const items = events.filter((e) => e.type === type && (!actor || e.actor === actor)).sort((a, b) => b.seq - a.seq);
    return Response.json({ items, total: items.length });
  }) as unknown as typeof fetch });
  const markers = new SendMarkers({ now: () => t });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notice-ambient-")); dirs.push(dir);
  const store = new NoticeStore({ file: path.join(dir, "notice-state.json"), now: () => t });
  const shared = new SharedTurnCache();
  const refresher = new NoticeRefresher({ store, shared, now: () => t });
  const ambient = new AmbientNotices({ ownerIds: [CLAUDE, GPT], agents: o.agents ?? [DEVOPS, ARCH], now: () => t });
  const clock = { now: () => t, sleep: () => new Promise<void>(() => {}) };
  const d: any = { gc, markers, mailAgent: "human", now: () => new Date(t), clock, scopeOf: ownerScope([CLAUDE, GPT]), attentionNotices: true, noticeStore: store, noticeRefresher: refresher, sharedTurns: shared, ambient, ...o.deps };
  const add = (type: string, actor: string, payload: Record<string, unknown>, at = t): Ev => { const e = { type, seq: ++seq, ts: iso(at), actor, payload }; events.push(e); return e; };
  const closeBead = (actor: string, title = "retire expired campaigns", bead: Record<string, unknown> = {}, at = t) => add("bead.closed", actor, { bead: { issue_type: "task", ephemeral: false, assignee: actor, title, ...bead } }, at);
  const mail = (from: string, to = "human", at = t) => add("mail.sent", from, { message: { from, to, subject: "SECRET-SUBJECT quarterly numbers", body: "SECRET-BODY do the thing" } }, at);
  const pending = (alias: string, session: string, at = t) => add("session.pending", alias, { session_id: session, request_id: "r1", kind: "question", prompt: "SECRET-PROMPT?", options: ["a"], alias, template: alias }, at);
  const cleared = (alias: string, session: string, at = t) => add("session.pending_cleared", alias, { session_id: session, request_id: "r1", alias, template: alias }, at);
  const advance = (ms: number) => { t += ms; };
  /** One finished look (the 10 s answer cache is not under test here), without building a result. */
  const look = async () => { if (!d.ambient) return; (d.ambient as any).finishedAt = undefined; d.ambient.touch(); await d.ambient.refresh(d); };
  /** A call: the hook on a stand-in result, after the look an earlier call started has finished (so a line is never late here). */
  const call = async (over: { name?: string; structured?: Record<string, unknown>; isWrite?: true; args?: Record<string, unknown>; principal?: string; settle?: boolean } = {}) => {
    const r: ToolResult = { text: "ok", structured: over.structured ?? { ok: true } };
    const tool = { name: over.name ?? "list_sessions", isWrite: over.isWrite } as Pick<ToolDef, "name" | "isWrite">;
    if (over.settle !== false) await look();   // the look a result starts is not awaited by it; here it has finished before the result is built
    return attachNotice(d, who(over.principal), tool, over.args ?? {}, r);
  };
  /** The first call of a window, so later events count as part of the call. */
  const begin = async () => { await call({ settle: o.hang !== true }); advance(1_000); };
  return { d, ambient, look, store, markers, events, queries, add, closeBead, mail, pending, cleared, advance, call, begin, now: () => t, gate };
}

describe("ambient notices", () => {
  it("a listed agent's closed task becomes one Also line, once, with the title marked untrusted", async () => {
    const w = world();
    await w.begin();
    const e = w.closeBead(DEVOPS);
    const att = await w.call();
    expect(att!.text).toBe(`Attention: Also: devops closed ${UNTRUSTED_MARK}: 'retire expired campaigns'.`);
    expect((att!.structured.notices as any)[0]).toMatchObject({ id: `ambient:${e.seq}`, kind: "ambient", about: "closed", agent: "devops", untrusted: true, summary: "retire expired campaigns" });
    w.advance(AMBIENT_GAP_MS);
    expect(await w.call()).toBeUndefined();
  });

  it("filters bead events: other actors, unlisted agents, chores, messages, ephemeral beads give no item", async () => {
    const w = world();
    await w.begin();
    w.closeBead("cache-reconcile", "x", { assignee: DEVOPS });
    w.closeBead("order:nightly");
    w.closeBead("someone/else");
    w.closeBead(DEVOPS, "a chore", { issue_type: "chore" });
    w.closeBead(DEVOPS, "a message", { issue_type: "message" });
    w.closeBead(DEVOPS, "a wisp", { ephemeral: true });
    expect(await w.call()).toBeUndefined();
    const ok = w.closeBead(ARCH, "a real one", { issue_type: "bug" });
    w.advance(AMBIENT_GAP_MS);
    const att = await w.call();
    expect((att!.structured.notices as any)[0].id).toBe(`ambient:${ok.seq}`);
  });

  it("asks core for each listed agent's closes with the actor filter, never unfiltered", async () => {
    const w = world();
    await w.begin();
    w.queries.length = 0;
    await w.call();
    const beads = w.queries.filter((q) => q.type === "bead.closed");
    expect(beads.map((q) => q.actor).sort()).toEqual([ARCH, DEVOPS].sort());
    expect(w.queries.length).toBe(5);
  });

  it("mail to the mail agent from a listed agent says only who: subject and body appear nowhere", async () => {
    const w = world();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await w.begin();
    w.mail(DEVOPS);
    const att = await w.call();
    expect(att!.text).toBe("Attention: Also: devops mailed you.");
    const everything = JSON.stringify([att, [...(w.ambient as any).items.values()], err.mock.calls]);
    expect(everything).not.toContain("SECRET");
    expect(att!.structured.notices).toEqual([expect.not.objectContaining({ summary: expect.anything() })]);
  });

  it("mail from the mail agent itself, to anyone else, or from an unlisted agent gives no item", async () => {
    const w = world();
    await w.begin();
    w.mail("human", "human");
    w.mail(DEVOPS, "someone/else");
    w.mail("unlisted/agent");
    expect(await w.call()).toBeUndefined();
  });

  it("a listed agent's pending question says it has a question and never its prompt; a later pending_cleared drops it", async () => {
    const w = world();
    await w.begin();
    w.pending(DEVOPS, "s-dev");
    await w.look();
    w.advance(11_000);
    w.cleared(DEVOPS, "s-dev");
    expect(await w.call()).toBeUndefined();
    w.pending(ARCH, "s-arch");
    w.advance(11_000);
    const att = await w.call();
    expect(att!.text).toBe("Attention: Also: architect has a question.");
    expect(JSON.stringify(att)).not.toContain("SECRET");
  });

  it("a question whose session has an open send, or a needs_you item, is left to the needs_you path", async () => {
    const w = world();
    await w.begin();
    w.markers.create(CLAUDE, "s-dev", w.now());
    w.pending(DEVOPS, "s-dev");
    const other = w.pending(ARCH, "s-arch");
    w.store.upsert({ id: needsYouId(other.seq), kind: "needs_you", rank: 0, agent: "architect", session: "s-arch", handle: "h" + "0".repeat(36), since: w.now(), ref: "r1", summary: "p", untrusted: true }, w.now() + 60_000);
    expect(await w.call({ args: {} })).toBeUndefined();
  });

  it("his own unannounced item is attached alone and the ambient one stays unannounced", async () => {
    const w = world();
    await w.begin();
    const handle = w.markers.create(CLAUDE, "s1", w.now() - 5);
    w.closeBead(DEVOPS, "ambient close");
    w.store.upsert({ id: `answered:${handle}`, kind: "answered", rank: 1, agent: "luna", session: "s1", handle, since: w.now(), ref: "abc", summary: "done", untrusted: true }, w.now() + 60_000);
    w.store.advanceCursor(handle, "abcdef012345", w.now(), w.now() + 60_000);
    const att = await w.call();
    expect(att!.text).toContain("luna answered");
    expect(att!.text).not.toContain("Also:");
    expect([...(w.ambient as any).items.values()].every((i: any) => !i.announced)).toBe(true);
  });

  it("one line per 180 s, then the next", async () => {
    const w = world();
    await w.begin();
    w.closeBead(DEVOPS, "first one");
    w.closeBead(ARCH, "second one");
    const a = await w.call();
    expect(a!.text).toContain("devops");
    expect((a!.structured as any).notices_more).toBe(1);
    w.advance(AMBIENT_GAP_MS - 1);
    expect(await w.call()).toBeUndefined();
    w.advance(1);
    expect((await w.call())!.text).toContain("architect");
  });

  it("only events from this call count; a 10-minute gap clears the queue and starts a new window", async () => {
    const w = world();
    w.closeBead(DEVOPS, "before the call", {}, w.now() - 60_000);
    await w.begin();
    expect(await w.call()).toBeUndefined();
    w.closeBead(DEVOPS, "during");
    await w.call();
    w.advance(CALL_GAP_MS);
    await w.call({ settle: false });   // new window: the queue is gone
    expect((w.ambient as any).items.size).toBe(0);
    expect(await w.call()).toBeUndefined();
  });

  it("a write tool's line carries the name and kind only; a read's title is redacted, link-free and at most 80 characters", async () => {
    const w = world();
    await w.begin();
    w.closeBead(DEVOPS, `See https://example.com/secret?token=abc and ghp_${"a".repeat(36)} ${"long ".repeat(40)}`);
    w.closeBead(ARCH, "second");
    const write = await w.call({ isWrite: true });
    expect(write!.text).toBe("Attention: Also: devops closed a work item.");
    expect((write!.structured.notices as any)[0]).not.toHaveProperty("summary");
    const w2 = world();
    await w2.begin();
    w2.closeBead(DEVOPS, `See https://example.com/secret?token=abc and ghp_${"a".repeat(36)} ${"long ".repeat(40)}`);
    const read = await w2.call();
    const title = (read!.structured.notices as any)[0].summary as string;
    expect(title.length).toBeLessThanOrEqual(80);
    expect(read!.text).not.toMatch(/https?:|ghp_/);
    expect(read!.text).toContain(UNTRUSTED_MARK);
  });

  it("a read-denied agent gives no item, and a DCR client gets none", async () => {
    const denied = world({ deps: { readDeny: ["gas-city-infra/*"] } });
    await denied.begin();
    denied.closeBead(DEVOPS);
    expect(await denied.call()).toBeUndefined();
    const w = world();
    await w.begin();
    w.closeBead(DEVOPS);
    expect(await w.call({ principal: OTHER })).toBeUndefined();
  });

  it("an /events that hangs does not delay or change the result", async () => {
    const w = world({ hang: true });
    await w.begin();
    w.closeBead(DEVOPS);
    const att = await Promise.race([w.call({ settle: false }), new Promise((r) => setTimeout(() => r("late"), 500))]);
    expect(att).toBeUndefined();
  });

  it("a keep_following result carries no ambient line while mid-wait is off, and does when it is on", async () => {
    const w = world();
    await w.begin();
    w.closeBead(DEVOPS);
    await w.call();
    const wait = { keep_following: { instruction: "x" }, elapsed_s: 5 };
    expect(await w.call({ name: "wait_for_reply", structured: wait })).toBeUndefined();
    const on = world({ deps: { noticesMidWait: true } });
    await on.begin();
    on.closeBead(DEVOPS);
    const att = await on.call({ name: "wait_for_reply", structured: wait });
    expect(att!.text).toContain("Also: devops");
  });

  it("whos_next lists his own items first, then ambient ones, and marks them seen", async () => {
    const w = world();
    await w.begin();
    w.closeBead(DEVOPS, "ambient close");
    w.advance(11_000);
    const tool = buildTools(w.d, who()).find((x) => x.name === "whos_next")!;
    const handle = w.markers.create(CLAUDE, "s1", w.now() - 5);
    w.store.upsert({ id: `answered:${handle}`, kind: "answered", rank: 1, agent: "luna", session: "s1", handle, since: w.now(), ref: "abc", summary: "done", untrusted: true }, w.now() + 60_000);
    expect((await tool.handler({})).text).toContain("luna answered");
    const next = await tool.handler({});
    expect(next.text).toBe("devops closed " + UNTRUSTED_MARK + ": 'ambient close'.");
    expect((next.structured.notices as any)[0]).toMatchObject({ kind: "ambient", about: "closed" });
    expect((await tool.handler({})).text).toBe("Nothing is waiting.");
  });

  it("flag off: no ambient dependency means no /events read carries an actor filter", async () => {
    const w = world({ deps: { ambient: undefined } });
    expect(await w.call()).toBeUndefined();
    expect(w.queries.length).toBe(0);
  });
});

describe("GC_MCP_AMBIENT_AGENTS", () => {
  it("parses exact names, trims, and refuses wildcards, bad characters and more than eight", () => {
    expect(parseAmbientAgents(" a/b , c/d ,a/b", validatePatterns)).toEqual(["a/b", "c/d"]);
    expect(parseAmbientAgents(undefined, validatePatterns)).toEqual([]);
    expect(() => parseAmbientAgents("a/*", validatePatterns)).toThrow(/no \*/);
    expect(() => parseAmbientAgents("a b", validatePatterns)).toThrow();
    expect(() => parseAmbientAgents("a,b,c,d,e,f,g,h,i", validatePatterns)).toThrow(/at most 8/);
  });
});
