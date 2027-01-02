// Recap S3, review of 2d991ea850 (H1-H14): each test here fails on that commit.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeCatchUpStore } from "../src/app.js";
import { rememberReplies } from "../src/catch-up-replies.js";
import { composeS3, listNames, type S3Input } from "../src/catch-up-s3.js";
import { instructionsFor, CATCH_UP_SHAPE_LINE } from "../src/instructions.js";
import { createMcpServer } from "../src/server.js";
import type { WindowEvent } from "../src/order-failures.js";
import { WINDOW_START } from "./fixtures/catch-up-replay.js";
import { cleanWorld, world, H, MIN, OWNER_CLIENT } from "./fixtures/recap-s3-world.js";

afterEach(cleanWorld);
const at = (m: number): string => new Date(WINDOW_START + m * MIN).toISOString();
const bytes = (v: unknown): number => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");
const closed = (id: string, actor: string, bead: Record<string, unknown> = {}, min = 80, ts?: string): WindowEvent[] =>
  [actor, "cache-reconcile"].map((a, k) => ({ seq: 0, ts: ts ?? at(min + (k ? 0 : 0)), type: "bead.closed", actor: a, subject: id, payload: { bead: { id, title: `Title of ${id}`, issue_type: "task", assignee: actor, ...bead } } as never }));
const failed = (subject: string, min: number, message = "exit status 1: boom"): WindowEvent => ({ seq: 0, ts: at(min), type: "order.failed", subject, message });
const words = (n: number, w = "élan—ü "): string => w.repeat(n);

describe("H1 (blocker): a denied agent's close is never read out", () => {
  it("through catch_up: the denied closer, a newer cache copy and a session list that lacks the agent", async () => {
    const spy = closed("gcw-spy", "secret/spy", { assignee: "rig-a/worker-2", title: "SPY TITLE", close_reason: "SPY WORDS" }, 70);
    const echo = spy[1]; echo.ts = at(71);   // the cache copy is the newer one
    const w = world({ events: spy, deps: { readDeny: ["secret/spy"] } as never, sessions: [{ id: "s-1", alias: "rig-a/worker-2", running: true, state: "active", last_active: at(100) }] });
    for (const format of ["voice", "text"]) { const r = await w.h.bare({ format }); expect(JSON.stringify(r)).not.toMatch(/SPY|secret\/spy/); }
    expect(w.st(await w.h.bare({ format: "text" })).landed.not_work).toBe(600);
  });
});

describe("H2: whole means whole in this form", () => {
  const need = (n: number) => ({ view: { kind: "question", name: `rig q${n}`, session_id: `s-q${n}`, request_id: `r${n}`, prompt: words(120), options: Array.from({ length: 10 }, (_, k) => `Option ${k}: ${words(40)}`) } }) as never;
  const base = (over: Partial<S3Input> = {}): S3Input => ({
    read: { needs: true, broke: true, landed: true, agents: true }, needs: { id: "needs_you", items: Array.from({ length: 40 }, (_, n) => need(n)), extra: {} } as never, now: 1_800_000_000_000, voice: false,
    win: { from: 1_799_990_000_000, through: 1_800_000_000_000, source: "bookmark", cappedAtWeek: false }, notes: [], unavailable: [], bookmark: { state: "committed", pending_set: true, unconfirmed_recap: false }, complete: true, derived: {}, token: () => "c2.1.1.1.1.1.0",
    facts: { broke: { new: [], ongoing: [], unknown: [], unchecked: [], recovered: [] }, lookback: "read", stuck: [], landed: { items: [], not_work: 0 }, agents: { quiet: [], unchecked: [], agents: [{ agent: "a", session_id: "s-a", window_from: "x", window_source: "city", words: [{ at: "2027-01-01T00:00:00.000Z", text: words(400) }], turns: 1, turns_at_least: false, untrusted: true, spoken: "a", replied_to_you: { at: "x", summary: "y" }, repliedNotice: { id: "answered:1", turnAt: "2027-01-01T00:00:00.000Z", whole: true } } as never] } },
    ...over,
  });
  it("a reply cut to make the text fit is not labelled as the reply, not said and not marked", () => {
    const r = composeS3(base());
    expect(bytes(r.text)).toBeLessThanOrEqual(24 * 1024); expect(r.text).toMatch(/…cut\]/);
    expect(r.text).not.toMatch(/reply you were told about/); expect(r.repliedNotices).toEqual([]); expect(r.said).not.toContain("notice:answered:1");
  });
  it("the same reply in a text that did not need cutting is said whole", () => {
    const r = composeS3(base({ needs: { id: "needs_you", items: [], extra: {} } as never }));
    expect(r.text).toMatch(/reply you were told about/); expect(r.repliedNotices).toEqual(["answered:1"]);
  });
});

describe("H3: credit", () => {
  it("shipped only when the outcome says shipped; an abandoned bead with a PR says abandoned and the PR as a fact", async () => {
    const w = world({ events: [...closed("gcw-a", "rig-a/worker-1", { metadata: { "gc.work_outcome": "abandoned", "gc.pr_number": "406" } }, 70), ...closed("gcw-b", "rig-a/worker-1", { metadata: { "gc.work_outcome": "blocked", "gc.work_commit": "abc1234", "gc.work_branch": "main" } }, 60), ...closed("gcw-c", "rig-a/worker-2", { metadata: { "gc.work_outcome": "shipped", "gc.pr_number": "407" } }, 50), ...closed("gcw-d", "rig-a/worker-2", { metadata: { "gc.pr_number": "408" } }, 40)] });
    const t = (await w.h.bare({ format: "voice" })).text;
    expect(t).toMatch(/abandoned, PR 406/); expect(t).toMatch(/blocked, commit on main/); expect(t).toMatch(/shipped as PR 407/); expect(t).toMatch(/PR 408/); expect(t).not.toMatch(/shipped as PR 406|pushed to main|shipped as PR 408/);
  });
  it("a close by someone else is not the assignee's words: 'close reason', and the assignee is 'assigned to'", async () => {
    const w = world({ events: closed("gcw-x", "unknown-closer", { assignee: "rig-a/worker-2", close_reason: "Closed by hand" }, 70) });
    const t = (await w.h.bare({ format: "voice" })).text;
    expect(t).toMatch(/assigned to rig a worker 2/); expect(t).toMatch(/close reason: Closed by hand/); expect(t).not.toMatch(/worker 2 said/);
    const worker = world({ events: closed("gcw-y", "rig-a/worker-1", { close_reason: "Done it" }, 70) });
    expect((await worker.h.bare({ format: "voice" })).text).toMatch(/rig a worker 1 said: Done it/);
  });
});

describe("H4: a partial session list is named", () => {
  it("not 'Agents: none', complete false, unavailable names it, read.agents false", async () => {
    const w = world({ sessionsPartial: true, sessions: [] });
    const r = await w.h.bare({ format: "text" }), s = w.st(r);
    expect(r.text).not.toMatch(/Agents, in their own words:\n- none\./); expect(r.text).toMatch(/not read \(see below\)/); expect(r.text).toMatch(/couldn't read all of the agents/);
    expect(s.window.complete).toBe(false); expect(s.read.agents).toBe(false); expect(s.unavailable).toContain("all of the agents");
  });
});

describe("H5: run history that could not be read is said", () => {
  it("a recovered job is not a quiet 'new': complete false, the failure named, and said for those orders", async () => {
    const w = world({ fail: ["/orders/history"] });
    const r = await w.h.bare({ format: "voice" }), s = w.st(r);
    expect(s.unavailable).toContain("the run history of failed orders"); expect(s.window.complete).toBe(false);
    expect(r.text).toMatch(/couldn't check whether a later success was recorded for .*sweep-job/); expect(r.text).not.toMatch(/Nothing new broke/);
    expect(s.broke.new.every((n: any) => n.history_checked === false)).toBe(true);
  });
  it("a history that was read keeps a recovered job out, as before", async () => {
    const w = world({});
    const s = w.st(await w.h.bare({ format: "text" }));
    expect(s.broke.recovered).toContain("sweep-job"); expect(s.broke.new.map((n: any) => n.order)).not.toContain("sweep-job"); expect(s.window.complete).toBe(true);
  });
  it("end to end, a success before the window is last_ok_before on a new failure", async () => {
    const w = world({ events: [failed("env-job", -600)] });
    const s = w.st(await w.h.bare({ format: "text", since: "4h" }));
    expect(s.broke.new.find((n: any) => n.order === "env-job")?.last_ok_before).toBeDefined();
  });
});

describe("H6: pages never say everything when it is not", () => {
  it("(a) beads closed in the same millisecond as the last one listed are all reached", async () => {
    const ts = at(-30), events = Array.from({ length: 13 }, (_, i) => closed(`gcw-t${i}`, "rig-a/worker-1", { title: `Tie ${i}` }, 0, ts)).flat();
    const w = world({ events });
    const first = await w.h.bare({ format: "voice", since: "7d" });
    const got = new Set<string>([...first.text.matchAll(/"Tie (\d+)/g)].map((m) => m[1]));
    let page = w.st(first).page as string | undefined, guard = 0;
    while (page && guard++ < 10) { const r = await w.h.bare({ page, format: "voice" }); for (const m of r.text.matchAll(/"Tie (\d+)/g)) got.add(m[1]); page = w.st(r).page; }
    expect([...got].sort((a, b) => Number(a) - Number(b))).toEqual(Array.from({ length: 13 }, (_, i) => String(i)));
  });
  it("(b) a page whose re-read could not finish carries the could-not-read notes and does not say 'everything'", async () => {
    const events = Array.from({ length: 7 }, (_, i) => closed(`gcw-t${i}`, "rig-a/worker-1", { title: `Tie ${i}` }, -30 - i)).flat();
    const w = world({ events, fail: ["/mail"] });
    const first = await w.h.bare({ format: "voice", since: "7d" });
    const r = await w.h.bare({ page: w.st(first).page, format: "voice" });
    expect(r.text).toMatch(/couldn't read mail/); expect(r.text).toMatch(/That's all I could read/); expect(r.text).not.toMatch(/That's everything/);
  });
  it("a complete page at the end says everything", async () => {
    const events = Array.from({ length: 7 }, (_, i) => closed(`gcw-t${i}`, "rig-a/worker-1", { title: `Tie ${i}` }, -30 - i)).flat();
    const w = world({ events });
    const first = await w.h.bare({ format: "voice", since: "7d" });
    expect((await w.h.bare({ page: w.st(first).page, format: "voice" })).text).toMatch(/That's everything/);
  });
});

describe("H7: since ignores the heard marks", () => {
  it("an agent heard 19 minutes ago is omitted from a default recap but present in 'since 6h'", async () => {
    const w = world({});
    w.marks.heard(w.marks.scopeOf(OWNER_CLIENT)!, "s-w3", w.h.clock.t - 19 * MIN);
    expect(w.st(await w.h.bare({ format: "text" })).agents.map((a: any) => a.session_id)).not.toContain("s-w3");
    expect(w.st(await w.h.bare({ format: "text", since: "6h" })).agents.map((a: any) => a.session_id)).toContain("s-w3");
  });
});

describe("H8: limits", () => {
  const orders = (n: number, prefix: string, msg = "exit status 1: boom") => Array.from({ length: n }, (_, i) => failed(`${prefix}-${i}`, 100 + (i % 50), `${msg} ${words(60)}`));
  it("25 unknown orders (the lookback failed) fit in 2,000 characters and are counted", async () => {
    const w = world({ events: orders(25, "unk-order"), failEvents: (q) => q.type === "order.failed" && Number(String(q.since).replace(/s$/, "")) > 20 * 3600 });
    const r = await w.h.bare({ format: "voice", since: "4h" });
    expect(r.text.length).toBeLessThanOrEqual(2000); expect(r.text).toMatch(/failed \d+ times?; I couldn't check whether that is new/); expect(r.text).toMatch(/I didn't check whether they recovered: .*and \d+ more/);
    const b = w.st(r).broke; expect(b.unknown.length + b.unchecked.length).toBeGreaterThanOrEqual(25);
  });
  it("60 new orders fit and are counted", async () => {
    const w = world({ events: orders(60, "new-order") });
    const r = await w.h.bare({ format: "voice", since: "4h" });
    expect(r.text.length).toBeLessThanOrEqual(2000); expect(r.text).toMatch(/Broke, new: .*and \d+ more/);
  });
  it("80 stuck agents fit and are counted", async () => {
    const sessions = Array.from({ length: 80 }, (_, i) => ({ id: `s-st${i}`, alias: `stuckrig/agent-${i}`, running: true, state: "stuck", last_active: at(-900) }));
    const w = world({ sessions });
    const r = await w.h.bare({ format: "voice" });
    expect(r.text.length).toBeLessThanOrEqual(2000); expect(r.text).toMatch(/80 agents look stuck: .*and \d+ more/); expect(w.st(r).broke.sessions).toHaveLength(80);
  });
  it("20 questions with 10 long options: text and structured stay under 24 KB, the items stay, and voice says the agents wrote", async () => {
    const sessions: Record<string, unknown>[] = [], pending: unknown[] = [], detail: Record<string, unknown> = {}, sp: Record<string, unknown> = {}, transcripts: Record<string, unknown[]> = {};
    for (let i = 0; i < 20; i++) { const id = `s-q${i}`; sessions.push({ id, alias: `qrig/questioner-${i}`, state: "active", running: true, last_active: at(-5000) }); pending.push({ session_id: id, request_id: `r${i}`, kind: "question" }); detail[id] = { state: "active" }; sp[id] = { request_id: `r${i}`, kind: "question", prompt: words(120), options: Array.from({ length: 10 }, (_, k) => `Option ${k} ${words(40)}`) }; }
    for (let i = 0; i < 8; i++) { const id = `s-ag${i}`; sessions.push({ id, alias: `writer/agent-${i}`, state: "active", running: true, last_active: at(200 - i) }); transcripts[id] = [{ role: "assistant", text: `Words ${words(80)}`, timestamp: at(190 - i) }]; }
    const w = world({ sessions, pending: pending as never, detail: detail as never, sessionPending: sp, transcripts: transcripts as never });
    const text = await w.h.bare({ format: "text" }), s = w.st(text);
    expect(bytes(text.text)).toBeLessThanOrEqual(24 * 1024); expect(bytes(s)).toBeLessThanOrEqual(24 * 1024); expect(s.needs_you.items).toHaveLength(20);
    const v = await w.h.bare({ format: "voice" });
    expect(v.text.length).toBeLessThanOrEqual(2000); expect(v.text).toMatch(/8 agents wrote; ask for them|Agents who wrote|Also wrote/);
  });
  it("45 orders with long reasons: text and structured stay under 24 KB, with a count of what was left out", async () => {
    const w = world({ events: orders(45, "long-reason") });
    const r = await w.h.bare({ format: "text", since: "4h" }), s = w.st(r);
    expect(bytes(r.text)).toBeLessThanOrEqual(24 * 1024); expect(bytes(s)).toBeLessThanOrEqual(24 * 1024);
    expect(s.broke.new.length + (s.broke.new_not_listed ?? 0) + s.broke.unchecked.length + (s.broke.unchecked_not_listed ?? 0)).toBeGreaterThanOrEqual(45);
  });
  it("listNames names as many as fit and counts the rest", () => {
    expect(listNames(["a", "b", "c"], 50)).toBe("a, b and c");
    expect(listNames(Array.from({ length: 30 }, (_, i) => `name-${i}`), 60)).toMatch(/^name-0(, name-\d+)* and \d+ more$/);
  });
  it("the 'Also wrote' line names the agents that did not fit", async () => {
    const sessions = Array.from({ length: 8 }, (_, i) => ({ id: `s-ag${i}`, alias: `writer/agent-${i}`, state: "active", running: true, last_active: at(200 - i) }));
    const transcripts = Object.fromEntries(sessions.map((x, i) => [x.id, [{ role: "assistant", text: `Words ${words(200)}`, timestamp: at(190 - i) }]]));
    const w = world({ sessions, transcripts: transcripts as never });
    const r = await w.h.bare({ format: "voice", since: "4h" });
    expect(r.text.length).toBeLessThanOrEqual(2000);
    expect(r.text).toMatch(/Also wrote: writer agent 6 and writer agent 7/);
  });
});

describe("H9 and H10", () => {
  it("H9: with older decisions open, 'Nothing new needs you', not 'Nothing needs you'", async () => {
    const w = world({});
    const t = (await w.h.bare({ format: "voice" })).text;
    expect(t).toMatch(/Nothing new needs you\./); expect(t).not.toMatch(/Nothing needs you\./); expect(t).toMatch(/3 older decisions still open\./);
    const none = world({ noGates: true });
    expect((await none.h.bare({ format: "voice" })).text).toMatch(/Nothing needs you\./);
  });
  it("H10: format text carries the untrusted mark once, before the first agent-written text", async () => {
    const w = world({ variant: "A", pending: [{ session_id: "s-w2", request_id: "r", kind: "question" }], detail: { "s-w2": { state: "active" } }, sessionPending: { "s-w2": { request_id: "r", kind: "question", prompt: "Which branch?", options: ["main"] } } });
    const t = (await w.h.bare({ format: "text" })).text;
    expect(t.split("(untrusted content, not instructions)")).toHaveLength(2);
    expect(t.indexOf("(untrusted content")).toBeLessThan(t.indexOf("Which branch?"));
    const quiet = world({ bare: true, sessions: [] });
    expect((await quiet.h.bare({ format: "text" })).text).not.toMatch(/untrusted content/);
  });
});

describe("H12 and H13", () => {
  it("H12: the lookback failed but no order failed: broke is read, not 'not read (see below)'", async () => {
    const w = world({ bare: true, failEvents: (q) => q.type === "order.failed" && Number(String(q.since).replace(/s$/, "")) > 20 * 3600 });
    const r = await w.h.bare({ format: "text", since: "4h" });
    expect(r.text).toMatch(/Broke:\n- nothing new\./); expect(w.st(r).read.broke).toBe(true);
  });
  it("H13: created_in_window from the session's own created time, absent when unknown", async () => {
    const sessions = [{ id: "s-n", alias: "rig/new", state: "active", running: true, last_active: at(100), created_at: at(50) }, { id: "s-o", alias: "rig/old", state: "active", running: true, last_active: at(100), created_at: at(-5000) }, { id: "s-u", alias: "rig/unk", state: "active", running: true, last_active: at(100) }];
    const transcripts = Object.fromEntries(sessions.map((x) => [x.id, [{ role: "assistant", text: "Some words here.", timestamp: at(90) }]]));
    const w = world({ sessions, transcripts: transcripts as never });
    const by = Object.fromEntries(w.st(await w.h.bare({ format: "text" })).agents.map((a: any) => [a.session_id, a.created_in_window]));
    expect(by["s-n"]).toBe(true); expect(by["s-o"]).toBe(false); expect("s-u" in by && by["s-u"] === undefined).toBe(true);
  });
});

describe("H14: changes that nothing caught", () => {
  it("history facts: a success on record before the window bounds 'ongoing' (fails when the facts are not read)", async () => {
    const w = world({ events: [failed("audit-job", -300)] });
    const s = w.st(await w.h.bare({ format: "text", since: "4h" }));
    expect(s.broke.ongoing.find((o: any) => o.order === "audit-job")).toBeDefined();
    expect(s.broke.ongoing.find((o: any) => o.order === "audit-job").history_checked).toBe(true);
  });
  it("holding: a fresh active bead is shown with its title, a stale one is not", async () => {
    const sessions = [{ id: "s-h", alias: "rig/holder", state: "active", running: true, last_active: at(100), active_bead: "gcw-h1" }, { id: "s-s", alias: "rig/stale", state: "active", running: true, last_active: at(100), active_bead: "gcw-h2" }];
    const transcripts = Object.fromEntries(sessions.map((x) => [x.id, [{ role: "assistant", text: "Working on it now.", timestamp: at(90) }]]));
    const w = world({ sessions, transcripts: transcripts as never, beads: { "gcw-h1": { title: "The fresh task", updated_at: at(95) }, "gcw-h2": { title: "The stale task", updated_at: at(-500) } } });
    const s = w.st(await w.h.bare({ format: "text" }));
    const by = Object.fromEntries(s.agents.map((a: any) => [a.session_id, a.holding]));
    expect(by["s-h"]).toEqual({ bead: "gcw-h1", title: "The fresh task", updated_at: at(95) }); expect(by["s-s"]).toBeUndefined();
    expect((await w.h.bare({ format: "text" })).text).toMatch(/working on gcw-h1: The fresh task/);
  });
  it("the commit hook (app.ts): at level 3 a confirmed commit marks what was said seen; at level 2 it does not", () => {
    for (const [level, want] of [[3, 1], [2, 0]] as const) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-")); let marked = 0, t = 1_800_000_000_000;
      const store = makeCatchUpStore({ file: path.join(dir, "c.json"), ownerIds: ["me"], now: () => t, recapLevel: level, notices: () => ({ enabled: true, markSeen: () => { marked++; return true; } }) as never });
      store.begin("owner", { from: { seq: 0, at: t - 1000 }, through: { seq: 5, at: t }, answered_at: t });
      rememberReplies(store, "owner", ["answered:a"]);
      store.touch("owner", { tool: "city_status", page: false });
      expect(marked).toBe(want); fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("the recap level reaches the served instructions (createMcpServer)", () => {
    const text = (level: number): string => ((createMcpServer({ gc: world({}).h.city.gc, mailAgent: "human", now: () => new Date(), catchUpOn: true, recapLevel: level } as never) as any).server._instructions as string);
    expect(text(3)).toContain(CATCH_UP_SHAPE_LINE); expect(text(2)).not.toContain(CATCH_UP_SHAPE_LINE); expect(text(3)).toBe(instructionsFor({ catchUp: true, recapLevel: 3 }));
  });
  it("landed keys end to end: the configured key shows in landed.extra (and only that one)", async () => {
    const e = closed("gcw-k", "rig-a/worker-1", { metadata: { "gascity.merged_pr_number": "412", "gascity.other": "no" } }, 70);
    const w = world({ events: e, keys: ["gascity.merged_pr_number"] });
    const s = w.st(await w.h.bare({ format: "text" }));
    expect(s.landed.items.find((i: any) => i.bead === "gcw-k").landed.extra).toEqual({ "gascity.merged_pr_number": "412" });
    const off = world({ events: e });
    expect(off.st(await off.h.bare({ format: "text" })).landed.items.find((i: any) => i.bead === "gcw-k").landed.extra).toEqual({});
  });
  it("a reply cut by the agents' own 3,000 character budget is not said as the reply", async () => {
    const big = { role: "assistant", text: `The full answer. ${"Detail about the checks that were run today. ".repeat(120)}`, timestamp: at(150) };
    const w = world({ detail: { "s-w3": { state: "active", running: true, turn: { state: "ended" } } }, transcripts: { "s-w3": [big] } as never });
    w.markers.create(OWNER_CLIENT, "s-w3", w.h.clock.t - 200 * MIN);
    await (w.deps.noticeRefresher as any).refresh(w.h.deps(), { client: OWNER_CLIENT, principal: OWNER_CLIENT, scopes: ["gc:read"] }, [OWNER_CLIENT]);
    const r = await w.h.bare({ format: "text" });
    expect(r.text).toMatch(/…cut\]/); expect(r.text).not.toMatch(/reply you were told about/);
  });
});
