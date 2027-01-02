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
const stub = (items: any[]) => ({ enabled: true, unseen: () => items, markSeen: () => true, retireSession: () => 0, peekRetired: () => [], clearRetired: () => {} });
const PENDING = { pending: [{ session_id: "s-w2", request_id: "req-1", kind: "approval" }, { session_id: "s-w3", request_id: "req-2", kind: "question" }],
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
    expect((r.structured.sections as any).needs_you.items).toEqual([expect.objectContaining({ kind: "waiting_for_input", session_id: "s-w3", request_id: "req-1", unconfirmed: true })]);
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

describe("level 1 review points (P2-P8)", () => {
  const down = { fail: ["/pending"] };
  it("P3: with /pending unreadable and nothing else listed, the headline says it could not read who is waiting, never 'nothing new needs you'; a failed mail read does not say 'decisions and mail'", async () => {
    const r = await harness({ ...down, deps: { recapLevel: 1 } }).bare({ format: "text" });
    expect(r.structured.headline as string).toContain("couldn't read who is waiting");
    expect(r.structured.headline as string).not.toMatch(/nothing new needs you/);
    const mailDown = await harness({ fail: ["/mail"], deps: { recapLevel: 1 } }).bare({ format: "text" });
    expect(mailDown.structured.headline as string).not.toContain("decisions and mail");
    expect(mailDown.structured.headline as string).not.toContain("couldn't read who is waiting");
  });
  it("Q1: a PARTIAL city-wide /pending at level 1 is 'who is waiting for input' unavailable, with nothing listed and with one listed; level 0 is as it was", async () => {
    const none = await harness({ pendingPartial: true, deps: { recapLevel: 1 } }).bare({ format: "text" });
    expect(none.structured.unavailable).toContain("who is waiting for input");
    expect(none.structured.headline as string).toContain("couldn't read who is waiting");
    const one = await harness({ ...PENDING, pending: [PENDING.pending[0]], pendingPartial: true, deps: { recapLevel: 1 } }).bare({ format: "text" });
    expect((one.structured.sections as any).needs_you.items.map((i: any) => i.id)).toEqual(["pending:s-w2"]);                // what was read is listed
    expect(one.structured.unavailable).toContain("who is waiting for input");                                              // and it says the list may be incomplete
    const level0 = await harness({ ...PENDING, pending: [PENDING.pending[0]], pendingPartial: true }).bare({ format: "text" });
    expect(level0.structured.unavailable).not.toContain("who is waiting for input");  });
  it("P4: when mail could not be read, unread_mail is omitted (not 0)", async () => {
    const r = await harness({ fail: ["/mail"], deps: { recapLevel: 1 } }).bare({ format: "text" });
    expect((r.structured.sections as any).needs_you.unread_mail).toBeUndefined();
    expect(r.structured.headline as string).not.toContain("unread mail");
  });
  it("P5: an unconfirmed item says 'may' aloud and in text; an unknown kind is 'waiting for you', never a claim about permission", async () => {
    const one = (kind: string) => harness({ pending: [{ session_id: "s-w2", request_id: "req-1", kind }], detail: { "s-w2": { state: "active" } }, failSessionPending: ["s-w2"], deps: { recapLevel: 1 } });
    const perm = await one("approval").bare({ format: "voice" });
    expect(perm.text).toContain("may need your permission");
    const q = await one("question").bare({ format: "voice" });
    expect(q.text).toContain("may have a question");
    const unknown = one("tool-approval");
    const spoken = await unknown.bare({ format: "voice" });
    expect(spoken.text).toContain("may be waiting for you");
    expect(spoken.text).not.toMatch(/permission|tool-approval/);
    const text = await unknown.bare({ format: "text" });
    expect(text.text).toMatch(/Waiting for input from rig a worker 2 \(s-w2, request req-1\) \(not confirmed\)/);
    expect(((text.structured.sections as any).needs_you.items as any[])[0]).toMatchObject({ kind: "waiting_for_input", unconfirmed: true });
  });
  it("P5: a live pending of an unknown kind is 'waiting for input', with its prompt, not a permission", async () => {
    const h = harness({ pending: [{ session_id: "s-w2", request_id: "req-1", kind: "x" }], detail: { "s-w2": { state: "active" } }, sessionPending: { "s-w2": { request_id: "req-1", kind: "prompt-for-input", prompt: "Continue?" } }, deps: { recapLevel: 1 } });
    const v = ((await h.bare({ format: "text" })).structured.sections as any).needs_you.items[0];
    expect(v).toMatchObject({ kind: "waiting_for_input", prompt: "Continue?", request_id: "req-1" });
  });
  it("P7: two city-wide entries for one session are one item", async () => {
    const pending = [{ session_id: "s-w2", request_id: "req-1", kind: "approval" }, { session_id: "s-w2", request_id: "req-9", kind: "approval" }];
    const h = harness({ pending, detail: { "s-w2": { state: "active" } }, sessionPending: { "s-w2": { request_id: "req-9", kind: "approval", prompt: "Run it?" } }, deps: { recapLevel: 1 } });
    const items = ((await h.bare({ format: "text" })).structured.sections as any).needs_you.items as any[];
    expect(items.map((i) => i.id)).toEqual(["pending:s-w2"]);
    expect(items[0].request_id).toBe("req-9");                                        // the live one
  });
  it("P8: a prompt is clipped to 400 characters, not 300, and options to 200", async () => {
    const long = "P".repeat(500), opt = "O".repeat(300);
    const h = harness({ pending: [{ session_id: "s-w3", request_id: "req-2", kind: "question" }], detail: { "s-w3": { state: "active" } }, sessionPending: { "s-w3": { request_id: "req-2", kind: "question", prompt: long, options: [opt] } }, deps: { recapLevel: 1 } });
    const v = ((await h.bare({ format: "text" })).structured.sections as any).needs_you.items[0];
    expect(v.prompt.length).toBeGreaterThan(300);
    expect(v.prompt.length).toBeLessThanOrEqual(400);
    expect(v.options[0].length).toBeLessThanOrEqual(200);
  });
  it("P8: level 0, unset and 0, give the same result as each other (and the recap S1 rules change nothing at level 0)", async () => {
    const a = await harness({ ...PENDING, mail: { total: 1, items: [{ id: "m1", from: "rig-a/worker-2", to: "human", subject: "Hello there plan", created_at: new Date(NOW.getTime() - 20 * MIN).toISOString() }] } }).bare({ format: "text" });
    const b = await harness({ ...PENDING, mail: { total: 1, items: [{ id: "m1", from: "rig-a/worker-2", to: "human", subject: "Hello there plan", created_at: new Date(NOW.getTime() - 20 * MIN).toISOString() }] }, deps: { recapLevel: 0 } }).bare({ format: "text" });
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(JSON.stringify(a)).not.toMatch(/, [0-9]+ unread mail|\"unread_mail\"|"unconfirmed":true|notices_expired|dig_deeper/);
    expect(needs(a).items.map((i) => i.id)).toContain("mail:m1");                    // level 0 still lists mail, as it always did
  });
});

describe("level 1 retirement review points (P2, P6)", () => {
  const { s: _unused } = { s: 0 }; void _unused;
  const mk = (session = "s-gone") => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recap-s1-p2-"));
    const s = new NoticeStore({ file: path.join(dir, "notice-state.json"), now: () => NOW.getTime() });
    const handle = `h${"3".repeat(8)}-3333-3333-3333-${"3".repeat(12)}`;
    s.upsert({ id: answeredId(handle), kind: "answered", rank: 1, agent: "ops/worker-3", session, handle, since: NOW.getTime() - 5 * MIN, ref: "abcdef012345", summary: "x", untrusted: true }, NOW.getTime() + 86_400_000);
    return { s, dir, handle };
  };
  it("P2/R3: a reply the refresher retired is counted by this caller's level 1 catch_up (and voice says so), again until that answer is delivered, then forgotten; another caller's is neither counted nor cleared; a page call neither counts nor clears", async () => {
    const mine = mk(), other = mk("s-other");
    mine.s.retireSession("s-gone");                                                  // what the refresher did earlier
    other.s.retireSession("s-other");
    const resolve = (c: string, h: string) => (h === mine.handle ? ({}) : undefined);
    const h = harness({ deps: { recapLevel: 1, noticeStore: mine.s as never, markers: { resolve } as never } });
    const first = await h.bare({ format: "voice" });
    expect(first.structured.notices_expired).toBe(1);
    expect(first.text).toContain("1 message from a session that has closed was dropped.");
    const undelivered = await h.bare({ format: "voice" });                           // the first answer was never confirmed heard: the count is still owed
    expect(undelivered.structured.notices_expired).toBe(1);
    const page = (first.structured.page ?? undelivered.structured.page) as string | undefined;
    if (page) expect((await h.bare({ page, format: "voice" })).structured.notices_expired).toBeUndefined();   // a page call is the same answer's continuation
    h.touch();                                                                        // a later tool result proves the answer was heard: the window commits
    const after = await h.bare({ format: "text" });
    expect(after.structured.notices_expired).toBeUndefined();
    expect(mine.s.peekRetired(() => true)).toEqual([]);                              // forgotten once delivered
    expect(other.s.peekRetired(() => true).length).toBe(1);                          // the other store's item was never touched by this caller
    for (const x of [mine, other]) fs.rmSync(x.dir, { recursive: true, force: true });
  });
  it("P6: a session NAMED closed by a truncated closed-state read is retired; absence still needs a complete list", async () => {
    const { s, dir } = mk();
    const h = harness({ closedSessions: [{ id: "s-old-1", state: "closed" }, { id: "s-gone", state: "closed" }], closedPartial: true, deps: { recapLevel: 1, noticeStore: s as never, markers: { resolve: () => ({}) } as never } });
    const r = await h.bare({ format: "text" });
    expect(r.structured.notices_expired).toBe(1);
    expect(s.unseen()).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("level 1 independent-check points (R1-R7, R9)", () => {
  const stubs = (items: any[] = []) => ({ recapLevel: 1, noticeStore: stub(items) as never, markers: { resolve: () => ({}) } as never });
  it("R2: when the session list cannot be read, a pending's prompt and options are never fetched or shown (a name-based deny cannot match a bare id): the session is listed by id, unconfirmed", async () => {
    const h = harness({ ...PENDING, fail: ["/sessions"], writes: { deny: ["rig-a/worker-2"] }, deps: { recapLevel: 1 } });
    const r = await h.bare({ format: "text" });
    expect(h.city.calls.some((c) => /\/session\/[^/]+\/pending$/.test(c.path))).toBe(false);
    const items = (r.structured.sections as any).needs_you.items as any[];
    expect(items.length).toBe(2);
    for (const v of items) { expect(v.unconfirmed).toBe(true); expect(v.prompt).toBeUndefined(); expect(v.options).toBeUndefined(); }
    expect(JSON.stringify(r)).not.toContain("Run rm -rf build?");
    expect(JSON.stringify(r)).not.toContain("Which branch?");
  });
  it("R2: a listed session the caller may not read is never detail-read and never listed", async () => {
    const h = harness({ ...PENDING, writes: { deny: ["rig-a/worker-2"] }, deps: { recapLevel: 1 } });
    const r = await h.bare({ format: "text" });
    expect(h.city.calls.some((c) => c.path === "/session/s-w2/pending")).toBe(false);
    expect((r.structured.sections as any).needs_you.items.map((v: any) => v.session_id)).toEqual(["s-w3"]);
    expect(JSON.stringify(r)).not.toContain("Run rm -rf build?");
  });
  it("R4: the text body says it could not read who is waiting where it would say 'nothing new'", async () => {
    const r = await harness({ fail: ["/pending"], deps: { recapLevel: 1 } }).bare({ format: "text" });
    expect(r.text).toContain("Needs you: couldn't read who is waiting.");
    expect(r.text).not.toContain("Needs you: nothing new.");
    const level0 = await harness({ fail: ["/pending"] }).bare({ format: "text" });
    expect(level0.text).toContain("Needs you: nothing new.");                                  // level 0 is as it was
  });
  it("R5: partial gates are unread decisions (headline, unavailable, no bookmark commit); partial mail omits unread_mail; level 0 is as before", async () => {
    const g = await harness({ gatesPartial: true, deps: { recapLevel: 1 } }).bare({ format: "text" });
    expect(g.structured.headline as string).toContain("couldn't read decisions");
    expect((g.structured.unavailable as string[])).toContain("decisions");
    expect((g.structured.bookmark as any).pending_set).toBe(false);
    const m = await harness({ mailPartial: true, mail: { total: 2, items: [] }, deps: { recapLevel: 1 } }).bare({ format: "text" });
    expect((m.structured.sections as any).needs_you.unread_mail).toBeUndefined();
    expect(m.structured.unavailable as string[]).toContain("mail");
    const level0 = await harness({ gatesPartial: true }).bare({ format: "text" });
    expect((level0.structured.bookmark as any).pending_set).toBe(true);                        // level 0 never looked at partial
  });
  it("R6: external notices and sessions the list shows open cause no closed-state read", async () => {
    const ext = { ...notice("answered", "ext:ken:1:steve", "answered:hx"), agent: "steve" };
    const a = harness({ deps: stubs([ext]) });
    await a.bare({ format: "text" });
    expect(a.city.calls.filter((c) => c.query.state === "closed")).toEqual([]);
    const open = harness({ deps: stubs([notice("answered", "s-w3")]) });                       // s-w3 is listed and open
    await open.bare({ format: "text" });
    expect(open.city.calls.filter((c) => c.query.state === "closed")).toEqual([]);
  });
  it("R7: the derived text for needs_you is level specific", async () => {
    const one = await harness({ deps: { recapLevel: 1 } }).bare({ format: "text" });
    const zero = await harness({}).bare({ format: "text" });
    expect((one.structured.derived as any).needs_you).toMatch(/never answered notices or mail/);
    expect((zero.structured.derived as any).needs_you).toMatch(/unread mail dated inside the window/);
  });
  it("R9: a PARTIAL session list names a closed session (retired), but absence from it proves nothing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recap-s1-r9-"));
    const store = new NoticeStore({ file: path.join(dir, "notice-state.json"), now: () => NOW.getTime() });
    const mkItem = (n: number, session: string) => { const handle = `h${String(n).repeat(8)}-${String(n).repeat(4)}-${String(n).repeat(4)}-${String(n).repeat(4)}-${String(n).repeat(12)}`; store.upsert({ id: answeredId(handle), kind: "answered", rank: 1, agent: "a", session, handle, since: NOW.getTime() - 5 * MIN, ref: "abcdef012345", summary: "x", untrusted: true }, NOW.getTime() + 86_400_000); };
    mkItem(1, "s-named"); mkItem(2, "s-absent");
    const h = harness({ sessions: [{ id: "s-named", alias: "a", running: false, state: "closed" }], sessionsPartial: true, closedSessions: [], deps: { recapLevel: 1, noticeStore: store as never, markers: { resolve: () => ({}) } as never } });
    await h.bare({ format: "text" });
    expect(store.unseen().map((i) => i.session)).toEqual(["s-absent"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it("R9: past the 20-session cap, entries are listed by id, unconfirmed, not read; a read that hangs past the budget leaves its item listed, unconfirmed", async () => {
    const rows = Array.from({ length: 22 }, (_, i) => ({ id: `s-p${i}`, alias: `rig-a/p${i}`, running: true, state: "active", last_active: new Date(NOW.getTime() - 60_000).toISOString() }));
    const pending = rows.map((r, i) => ({ session_id: r.id, request_id: `req-${i}`, kind: "approval" }));
    const detail = Object.fromEntries(rows.map((r) => [r.id, { state: "active" }]));
    const sessionPending = Object.fromEntries(rows.map((r, i) => [r.id, { request_id: `req-${i}`, kind: "approval", prompt: `Run ${i}?` }]));
    const h = harness({ sessions: rows, pending, detail, sessionPending, deps: { recapLevel: 1 } });
    const items = ((await h.bare({ format: "text" })).structured.sections as any).needs_you.items as any[];
    expect(items.length).toBe(22);
    expect(items.filter((v) => v.unconfirmed === true).length).toBe(2);                        // only the two past the cap
    expect(h.city.calls.filter((c) => /\/session\/[^/]+\/pending$/.test(c.path)).length).toBe(20);
    const hang = harness({ ...PENDING, hang: ["/session/s-w2/pending"], deps: { recapLevel: 1 } });
    const r = await hang.bare({ format: "text" });
    const v = ((r.structured.sections as any).needs_you.items as any[]).find((x) => x.session_id === "s-w2");
    expect(v).toMatchObject({ unconfirmed: true, request_id: "req-1" });
  }, 20_000);
});
