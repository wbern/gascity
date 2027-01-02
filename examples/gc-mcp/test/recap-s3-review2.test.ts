// Recap S3, second review of b7060bdce5 (J1-J6): each test here fails on that commit.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";
import { saidIds } from "../src/catch-up-said.js";
import { rememberReplies } from "../src/catch-up-replies.js";
import { composeS3, RECAP_BYTES_MAX, type S3Input } from "../src/catch-up-s3.js";
import type { LandedItem } from "../src/catch-up-s3-landed.js";
import type { WindowEvent } from "../src/order-failures.js";
import { GcClient } from "../src/gc-client.js";
import { WINDOW_START } from "./fixtures/catch-up-replay.js";
import { CB, CLAUDE, GPT, GPT_CB, HASH } from "./fixtures/e2e.js";
import { cleanWorld, world, MIN } from "./fixtures/recap-s3-world.js";

afterEach(cleanWorld);
const at = (m: number): string => new Date(WINDOW_START + m * MIN).toISOString();
const bytes = (v: unknown): number => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");
const failed = (subject: string, min: number, message = "exit status 1: boom"): WindowEvent => ({ seq: 0, ts: at(min), type: "order.failed", subject, message });
const closeEv = (id: string, actor: string, bead: Record<string, unknown> = {}, min = 70): WindowEvent => ({ seq: 0, ts: at(min), type: "bead.closed", actor, subject: id, payload: { bead: { id, title: `Title of ${id}`, issue_type: "task", ...bead } } as never });

describe("J1: a close nobody can name", () => {
  it("with a deny list set, a close reason that only the cache copy carries is not given; the title stays", async () => {
    const w = world({ events: [closeEv("gcw-j1", "cache-reconcile", { close_reason: "UNKNOWN CLOSER WORDS" })], deps: { readDeny: ["secret/spy"] } as never });
    for (const format of ["voice", "text"]) { const r = await w.h.bare({ format }); expect(JSON.stringify(r)).not.toMatch(/UNKNOWN CLOSER WORDS/); }
    expect((await w.h.bare({ format: "text" })).text).toMatch(/Title of gcw-j1/);
  });
  it("with no list set the close reason is given as before", async () => {
    const w = world({ events: [closeEv("gcw-j1", "cache-reconcile", { close_reason: "GIVEN WORDS" })] });
    expect((await w.h.bare({ format: "text" })).text).toMatch(/GIVEN WORDS/);
  });
  it("a denied creator makes the bead gone, with its title", async () => {
    const w = world({ events: [closeEv("gcw-j1", "rig-a/worker-1", { created_by: "secret/spy", title: "SPY TITLE" })], deps: { readDeny: ["secret/spy"] } as never });
    expect(JSON.stringify(await w.h.bare({ format: "text" }))).not.toMatch(/SPY TITLE/);
  });
});

describe("J2b: recovered inside the window and broke again", () => {
  it("a success between the old failures and the first failure in the window makes it new, not 'still failing from before'", async () => {
    const w = world({ events: [failed("flap-job", -600), failed("flap-job", 30)], history: { "flap-job": [{ created_at: at(-5), labels: ["exec"] }, { created_at: at(-200), labels: ["exec-failed"] }] } });
    const s = w.st(await w.h.bare({ format: "text", since: "4h" }));
    expect(s.broke.ongoing.map((o: any) => o.order)).not.toContain("flap-job");
    expect(s.broke.new.find((o: any) => o.order === "flap-job")?.last_ok_before).toBe(at(-5));
  });
});

describe("J3: only the sessions really named are told", () => {
  it("45 questions: the voice names a few and only those are recorded as told", async () => {
    const sessions: Record<string, unknown>[] = [], pending: unknown[] = [], detail: Record<string, unknown> = {}, sp: Record<string, unknown> = {};
    for (let i = 0; i < 45; i++) { const id = `s-q${i}`; sessions.push({ id, alias: `qrig/questioner-${i}`, state: "active", running: true, last_active: at(-5000) }); pending.push({ session_id: id, request_id: `r${i}`, kind: "question" }); detail[id] = { state: "active" }; sp[id] = { request_id: `r${i}`, kind: "question", prompt: "Which one?", options: ["a", "b"] }; }
    const w = world({ sessions, pending: pending as never, detail: detail as never, sessionPending: sp });
    const r = await w.h.bare({ format: "voice" });
    expect(r.text.length).toBeLessThanOrEqual(2000);
    const named = new Set([...r.text.matchAll(/questioner (\d+)/g)].map((m) => m[1]));
    const told = (saidIds(r) ?? []).filter((x) => x.startsWith("pending:"));
    expect(named.size).toBeLessThan(45); expect(told.length).toBe(named.size);
    for (const id of told) expect(named.has(id.replace("pending:s-q", ""))).toBe(true);
  });
});

describe("J4, J5, J6", () => {
  const item = (i: number, len = 10): LandedItem => ({ bead: `gcw-${i}`, title: `Title ${i}`, type: "task", closed_at: new Date(1_800_000_000_000 - i * 1000).toISOString(), landed: { extra: {} }, close_reason: "Reason words here. ".repeat(len), heard_worker_since: false, untrusted: true, spoken: {} } as never);
  let tokenPad = 0;
  const base = (over: Partial<S3Input["facts"]> = {}, n = 0, len = 10): S3Input => ({
    read: { needs: true, broke: true, landed: true, agents: true }, needs: { id: "needs_you", items: [], extra: {} } as never, now: 1_800_000_000_000, voice: false,
    win: { from: 1_799_990_000_000, through: 1_800_000_000_000, source: "bookmark", cappedAtWeek: false }, notes: [], unavailable: [], bookmark: { state: "committed", pending_set: true, unconfirmed_recap: false }, complete: true, derived: {},
    token: (b, s) => `c2.${100}.${1_799_990_000_000}.${200}.${1_800_000_000_000}.${b}.${s}${"9".repeat(tokenPad)}`,
    facts: { broke: { new: [], ongoing: [], unknown: [], unchecked: [], recovered: [] }, lookback: "read", stuck: [], landed: { items: Array.from({ length: n }, (_, i) => item(i, len)), not_work: 0 }, agents: { quiet: [], unchecked: [], agents: [] }, ...over },
  });
  it("J5: the page token counts toward the 24 KB, for every number of landed items", () => {
    let worst = 0; tokenPad = 2_000;
    for (let len = 1; len <= 25; len++) for (let n = 1; n <= 120; n++) { const r = composeS3({ ...base({}, n, len), voice: true }); worst = Math.max(worst, bytes(r.structured)); expect(bytes(r.structured), `n=${n} len=${len}`).toBeLessThanOrEqual(RECAP_BYTES_MAX); }
    expect(worst).toBeGreaterThan(20_000); tokenPad = 0;
  });
  it("J5: 600 agents that were not checked give way to a count, in structured and in text", () => {
    const unchecked = Array.from({ length: 600 }, (_, i) => ({ agent: `rig with a fairly long agent name number ${i}`, reason: "over_limit" }));
    const r = composeS3(base({ agents: { quiet: [], unchecked, agents: [] } } as never));
    expect(bytes(r.structured)).toBeLessThanOrEqual(RECAP_BYTES_MAX); expect((r.structured as any).agents_unchecked.length + (r.structured as any).agents_unchecked_not_listed).toBe(600);
    expect(bytes(r.text)).toBeLessThanOrEqual(RECAP_BYTES_MAX);
  });
  it("J4: text never says 'they are in structured'; what is left out is 'not listed here'", async () => {
    const ev = Array.from({ length: 45 }, (_, i) => failed(`long-${i}`, 100 + (i % 50), `exit status 1: ${"élan—ü ".repeat(60)}`));
    const w = world({ events: ev });
    const r = await w.h.bare({ format: "text", since: "4h" });
    expect(r.text).not.toMatch(/in structured/); expect(r.text).toMatch(/not listed here|I didn't check/);
  });
  it("J4: every 'not listed here' line is true: nothing claims structured holds what it dropped, and the limits hold", () => {
    const many = <T,>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));
    const facts = { broke: { new: many(800, (i) => ({ order: `n-${i}`, count: 1, first: "2027-01-01T00:00:00Z", last: "2027-01-01T00:00:00Z", reason: "boom ".repeat(40), history_checked: true })), ongoing: many(800, (i) => ({ order: `o-${i}`, count_in_window: 1, failing_since: "2027-01-01T00:00:00Z", since_at_least: true, reason: "boom ".repeat(40), reason_changed: false, history_checked: true })), unknown: many(800, (i) => ({ order: `u-${i}`, count: 1, why: "not_checked" })), unchecked: many(800, (i) => ({ order: `c-${i}`, count: 1, last: "2027-01-01T00:00:00Z" })), recovered: [] }, lookback: "read", stuck: many(800, (i) => ({ agent: `st-${i}`, session_id: `s-${i}`, state: "stuck" })), landed: { items: [], not_work: 0 }, agents: { quiet: [], unchecked: [], agents: [] } } as never;
    const r = composeS3({ ...base({}, 0), facts });
    expect(r.text).not.toMatch(/in structured/); expect(r.text).toMatch(/more new failures are not listed here/); expect(r.text).toMatch(/more orders could not be checked, not listed here/); expect(r.text).toMatch(/more agents are stuck or in error, not listed here/); expect(r.text).toMatch(/more orders are still failing, not listed here/);
    expect(bytes(r.text)).toBeLessThanOrEqual(RECAP_BYTES_MAX); expect(bytes(r.structured)).toBeLessThanOrEqual(RECAP_BYTES_MAX);
  });
  it("J6: orders past the first 12 are neither new nor ongoing; said as not checked, in all three forms", async () => {
    const ev = Array.from({ length: 16 }, (_, i) => failed(`many-${i}`, 100 + i));
    const w = world({ events: ev });
    const v = await w.h.bare({ format: "voice", since: "4h" }), t = await w.h.bare({ format: "text", since: "4h" }), s = w.st(t);
    const listed = [...s.broke.new, ...s.broke.ongoing].map((o: any) => o.order);
    expect(s.broke.unchecked.length + (s.broke.unchecked_not_listed ?? 0)).toBeGreaterThan(0);
    for (const u of s.broke.unchecked) expect(listed).not.toContain(u.order);
    expect(v.text).toMatch(/\d+ more orders? failed; I didn't check whether they recovered/); expect(t.text).toMatch(/I didn't check whether it recovered/);
    expect(s.window.complete).toBe(false); expect(s.unavailable.join(" ")).not.toMatch(/order|history/); expect(v.text).not.toMatch(/Nothing new broke/);
  });
  it("J6: a history read that FAILED is still 'couldn't check', only for the orders that were asked about", async () => {
    const w = world({ fail: ["/orders/history"], events: Array.from({ length: 14 }, (_, i) => failed(`many-${i}`, 100 + i)) });
    const s = w.st(await w.h.bare({ format: "text", since: "4h" }));
    expect(s.unavailable).toContain("the run history of failed orders"); expect(s.broke.unchecked.length + (s.broke.unchecked_not_listed ?? 0)).toBeGreaterThan(0);
  });
});

describe("createApp passes the recap level to the commit hook", () => {
  const build = (level: number) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-hook-"));
    const { deps } = createApp({
      deps: { gc: new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async () => new Response("{}")) as never }), mailAgent: "human", now: () => new Date(), catchUpOn: true, attentionNotices: true, recapLevel: level },
      publicUrl: new URL("http://127.0.0.1:9"), ownerHash: HASH, staticClientId: CLAUDE, chatgpt: { clientId: GPT, redirectUris: [GPT_CB] },
      stateFile: path.join(dir, "state.json"), auditFile: path.join(dir, "audit.jsonl"), controlDir: dir, catchUpStateFile: path.join(dir, "catch-up.json"), noticeStateFile: path.join(dir, "notice.json"),
    } as never);
    return { deps, dir };
  };
  it.each([[3, 1], [2, 0]])("level %i: a confirmed commit marks %i replies seen", (level, want) => {
    const { deps, dir } = build(level);
    let marked = 0; (deps.noticeStore as any).markSeen = () => { marked++; return true; };
    const scope = deps.catchUp!.scopeOf(CLAUDE)!;
    deps.catchUp!.begin(scope, { from: { seq: 0, at: Date.now() - 1000 }, through: { seq: 5, at: Date.now() }, answered_at: Date.now() });
    rememberReplies(deps.catchUp!, scope, ["answered:a"]);
    deps.catchUp!.touch(scope, { tool: "city_status", page: false });
    expect(marked).toBe(want); fs.rmSync(dir, { recursive: true, force: true });
    void CB;
  });
});
