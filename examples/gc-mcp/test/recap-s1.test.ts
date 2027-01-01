// Recap S1 (gcw-odsfd), catch_up at GC_MCP_RECAP_LEVEL 1: needs you is only what the person must act on, mail is a count outside it, a closed session's notices are retired on
// positive evidence, and level 0 (the default) is exactly what it was. Over the fake city of catch-up-city.ts.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NoticeStore, answeredId } from "../src/notice-state.js";
import { NOW } from "./fixtures/catch-up-city.js";
import { cleanup, harness } from "./fixtures/catch-up-harness.js";

afterEach(cleanup);
const MIN = 60_000;
const needs = (r: { structured: Record<string, unknown> }) => (r.structured.sections as any).needs_you as { count: number; items: any[] } & Record<string, any>;
const notice = (kind: "answered" | "needs_you", session = "s-w3", id = `${kind}:h1`) => ({ id, kind, agent: "ops/worker-3", session, handle: "h1", since: NOW.getTime() - 5 * MIN, ref: "req-1", summary: "SECRET PREVIEW" });
const stub = (items: any[]) => ({ enabled: true, unseen: () => items, markSeen: () => true, retireSession: () => 0 });
const PENDING = { pending: [{ session_id: "s-w2", request_id: "req-1", kind: "tool-approval" }, { session_id: "s-w3", request_id: "req-2", kind: "prompt-for-input" }],
  detail: { "s-w2": { state: "active" }, "s-w3": { state: "active" } },
  sessionPending: { "s-w2": { request_id: "req-1", kind: "approval", prompt: "Run rm -rf build?" }, "s-w3": { request_id: "req-2", kind: "question", prompt: "Which branch?", options: ["main", "dev"] } } };

describe("level 1: needs you is what the person must act on", () => {
  it("lists a question and a permission with their kind, prompt, options and the request_id that answers them (the city-wide /pending carries only ids, so each session's own /pending is read)", async () => {
    const h = harness({ ...PENDING, deps: { recapLevel: 1 } });
    const r = await h.bare({ format: "text" });
    expect(needs(r).items.map((i) => i.id)).toEqual(["pending:s-w2", "pending:s-w3"]);
    const views = (r.structured.sections as any).needs_you.items as any[];
    expect(views.find((v) => v.session_id === "s-w2")).toMatchObject({ kind: "permission", request_id: "req-1", prompt: "Run rm -rf build?", untrusted: true });
    expect(views.find((v) => v.session_id === "s-w3")).toMatchObject({ kind: "question", request_id: "req-2", prompt: "Which branch?", options: ["main", "dev"] });
    expect(views.every((v) => v.unconfirmed === undefined)).toBe(true);
    expect(h.city.calls.filter((c) => /\/session\/[^/]+\/pending$/.test(c.path)).map((c) => c.path).sort()).toEqual(["/session/s-w2/pending", "/session/s-w3/pending"]);
  });
  it("an answered notice is never in needs_you, however recent the reply; at level 0 it still is (byte-identical to before)", async () => {
    const on = harness({ deps: { recapLevel: 1, noticeStore: stub([notice("answered")]) as never, markers: { resolve: () => ({}) } as never } });
    expect(needs(await on.bare({ format: "text" })).items.filter((i) => String(i.id).startsWith("notice:"))).toEqual([]);
    expect(needs(await on.bare({ format: "text" })).count).toBe(0);
    const off = harness({ deps: { noticeStore: stub([notice("answered")]) as never, markers: { resolve: () => ({}) } as never } });
    expect(needs(await off.bare({ format: "text" })).items.map((i) => i.id)).toEqual(["notice:answered:h1"]);
  });
  it("mail is never in needs_you; the unread count is beside the headline and in the section's extra", async () => {
    const mail = { total: 3, items: [{ id: "m1", from: "rig-a/worker-2", to: "human", subject: "Please review the rollout plan", created_at: new Date(NOW.getTime() - 20 * MIN).toISOString() }] };
    const on = harness({ mail, deps: { recapLevel: 1 } });
    const r = await on.bare({ format: "text" });
    expect(needs(r).items.filter((i) => String(i.id).startsWith("mail:"))).toEqual([]);
    expect(needs(r).unread_mail).toBe(3);
    expect(r.structured.headline as string).toContain(", 3 unread mail");
    const off = harness({ mail });
    const o = await off.bare({ format: "text" });
    expect(needs(o).items.map((i) => i.id)).toContain("mail:m1");
    expect(o.structured.headline as string).not.toContain("unread mail");
  });
  it("a needs_you notice is dropped when /pending is read and shows nothing for it; when /pending is unreadable it is kept, marked unconfirmed", async () => {
    const n = notice("needs_you");
    const ok = harness({ deps: { recapLevel: 1, noticeStore: stub([n]) as never, markers: { resolve: () => ({}) } as never } });
    expect(needs(await ok.bare({ format: "text" })).items).toEqual([]);
    const down = harness({ fail: ["/pending"], deps: { recapLevel: 1, noticeStore: stub([n]) as never, markers: { resolve: () => ({}) } as never } });
    const r = await down.bare({ format: "text" });
    expect((r.structured.sections as any).needs_you.items).toEqual([expect.objectContaining({ kind: "question", session_id: "s-w3", request_id: "req-1", unconfirmed: true })]);
    expect(r.structured.unavailable).toContain("who is waiting for input");
  });
  it("a needs_you notice whose question is live in /pending is merged into it: one item, not two", async () => {
    const h = harness({ ...PENDING, deps: { recapLevel: 1, noticeStore: stub([notice("needs_you")]) as never, markers: { resolve: () => ({}) } as never } });
    expect((needs(await h.bare({ format: "text" })).items as any[]).filter((i) => i.id === "pending:s-w3")).toHaveLength(1);
    expect(needs(await h.bare({ format: "text" })).count).toBe(2);
  });
  it("a session whose own /pending shows nothing is not listed (the city-wide entry was stale); one that cannot be read is kept, unconfirmed", async () => {
    const stale = harness({ ...PENDING, sessionPending: { "s-w3": PENDING.sessionPending["s-w3"] }, deps: { recapLevel: 1 } });   // s-w2 now shows no pending
    expect((needs(await stale.bare({ format: "text" })).items as any[]).map((i) => i.id)).toEqual(["pending:s-w3"]);
    const unreadable = harness({ ...PENDING, failSessionPending: ["s-w2"], deps: { recapLevel: 1 } });
    const r = await unreadable.bare({ format: "text" });
    expect((r.structured.sections as any).needs_you.items.find((v: any) => v.session_id === "s-w2")).toMatchObject({ kind: "permission", request_id: "req-1", unconfirmed: true });
    expect((r.structured.sections as any).needs_you.items.find((v: any) => v.session_id === "s-w2").prompt).toBeUndefined();
  });
  it("an agent that finished its turn with no pending interaction is never in needs_you", async () => {
    const h = harness({ deps: { recapLevel: 1 } });   // the fake city's agents all answered; nothing is pending
    expect(needs(await h.bare({ format: "text" })).items.filter((i) => ["question", "permission"].includes(i.view?.kind ?? i.kind))).toEqual([]);
  });
});

describe("level 1: a closed session's notices are retired in catch_up, on positive evidence only", () => {
  const store = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recap-s1-cu-"));
    const s = new NoticeStore({ file: path.join(dir, "notice-state.json"), now: () => NOW.getTime() });
    const handle = `h${"3".repeat(8)}-3333-3333-3333-${"3".repeat(12)}`;
    s.upsert({ id: answeredId(handle), kind: "answered", rank: 1, agent: "ops/worker-3", session: "s-gone", handle, since: NOW.getTime() - 5 * MIN, ref: "abcdef012345", summary: "x", untrusted: true }, NOW.getTime() + 86_400_000);
    return { s, dir };
  };
  const deps = (s: NoticeStore, level = 1) => ({ recapLevel: level, noticeStore: s as never, markers: { resolve: () => ({}) } as never });
  const closedRow = { id: "s-gone", alias: "ops/worker-3", running: false, state: "closed" };
  it("a complete session list that names it closed retires it, counts it in notices_expired, and the notice is gone from needs_you", async () => {
    const { s, dir } = store();
    const h = harness({ sessions: [closedRow], deps: deps(s) });
    const r = await h.bare({ format: "text" });
    expect(s.unseen()).toEqual([]);
    expect(r.structured.notices_expired).toBe(1);
    expect(needs(r).items).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it("a session omitted from the list is retired only when a complete closed-state read names it", async () => {
    const a = store();
    await harness({ closedSessions: [closedRow], deps: deps(a.s) }).bare({ format: "text" });
    expect(a.s.unseen()).toEqual([]);
    const b = store();
    await harness({ closedSessions: [], deps: deps(b.s) }).bare({ format: "text" });
    expect(b.s.unseen().length).toBe(1);                                              // omitted, and nothing names it closed: left unseen
    for (const x of [a, b]) fs.rmSync(x.dir, { recursive: true, force: true });
  });
  it("a failed or partial list retires nothing, and the notice is left unseen", async () => {
    const { s, dir } = store();
    const failed = harness({ fail: ["/sessions"], sessions: [closedRow], deps: deps(s) });
    const r = await failed.bare({ format: "text" });
    expect(s.unseen().length).toBe(1);
    expect(r.structured.notices_expired).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it("level 0 retires nothing", async () => {
    const { s, dir } = store();
    await harness({ sessions: [closedRow], deps: deps(s, 0) }).bare({ format: "text" });
    expect(s.unseen().length).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
