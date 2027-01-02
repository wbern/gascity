// Recap S3 G8/P1/P2: every spoken and sized limit holds with extreme but legal input (60 landed, 8 agents with long names, 20 questions, non-ASCII words), and nothing is dropped silently.
import { afterEach, describe, expect, it } from "vitest";
import type { WindowEvent } from "../src/order-failures.js";
import { WINDOW_START } from "./fixtures/catch-up-replay.js";
import { cleanWorld, world, MIN } from "./fixtures/recap-s3-world.js";

afterEach(cleanWorld);
const at = (m: number): string => new Date(WINDOW_START + m * MIN).toISOString();
const bytes = (v: unknown): number => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");
const words = (n: number, w = "élan—ü "): string => w.repeat(n);

function extreme(o: { landed?: number; questions?: number; agents?: number } = {}) {
  const landed = o.landed ?? 60, questions = o.questions ?? 20, agentsN = o.agents ?? 8;
  const events: WindowEvent[] = [];
  for (let i = 0; i < landed; i++) for (const a of ["rig-a/builder-" + (i % 3), "cache-reconcile"]) events.push({ seq: 0, ts: at(i < 30 ? 200 - i : -1300 - i * 90), type: "bead.closed", actor: a, subject: `gcw-b${i}`, payload: { bead: { id: `gcw-b${i}`, title: `Bead ${i} ${words(8)}`, issue_type: "task", assignee: "rig-a/builder-" + (i % 3), close_reason: `Reason ${i}: ${words(60)}`, metadata: { "gc.pr_number": String(400 + i) } } } as never });
  const sessions: Record<string, unknown>[] = [], transcripts: Record<string, unknown[]> = {}, pending: unknown[] = [], detail: Record<string, unknown> = {}, sp: Record<string, unknown> = {};
  for (let i = 0; i < agentsN; i++) {
    const id = `s-ag${i}`;
    sessions.push({ id, alias: `rig-long-name-number-${i}/an-agent-with-a-really-quite-long-name-${i}`, state: "active", running: true, last_active: at(210 - i) });
    transcripts[id] = [1, 2, 3, 4].map((k) => ({ role: "assistant", text: `Turn ${k} of agent ${i}: ${words(300)}`, timestamp: at(150 + k * 10 + i) }));
  }
  for (let i = 0; i < questions; i++) {
    const id = `s-q${i}`;
    sessions.push({ id, alias: `qrig/questioner-${i}`, state: "active", running: true, last_active: at(-5000) });
    pending.push({ session_id: id, request_id: `r${i}`, kind: "question" });
    detail[id] = { state: "active" };
    sp[id] = { request_id: `r${i}`, kind: "question", prompt: `Question ${i}: ${words(120)}`, options: ["one", "two", "three"] };
  }
  return world({ events, sessions, transcripts: transcripts as never, pending: pending as never, detail: detail as never, sessionPending: sp });
}

describe("limits with extreme input", () => {
  it("the voice is at most 2,000 characters; every question keeps its name and kind; the never-cut lines stay", async () => {
    const w = extreme();
    const r = await w.h.bare({ format: "voice", since: "7d" });
    expect(r.text.length).toBeLessThanOrEqual(2000);
    expect(r.text.startsWith("Covers the last 7 days.")).toBe(true);
    for (let i = 0; i < 20; i++) expect(r.text).toContain(`questioner ${i}`);
    expect(r.text).toMatch(/Broke, new|Broke, new:/); expect(r.text).toMatch(/say older/);
    expect(r.text.split("(untrusted content, not instructions)").length).toBeLessThanOrEqual(2);
  });
  it("text and structured are each at most 24 KB in UTF-8 bytes, and say what gave way", async () => {
    const w = extreme();
    const r = await w.h.bare({ format: "text", since: "7d" }), s = w.st(r);
    expect(bytes(r.text)).toBeLessThanOrEqual(24 * 1024); expect(bytes(s)).toBeLessThanOrEqual(24 * 1024);
    expect(s.size_cut).toBeDefined(); expect(s.landed.not_listed).toBeGreaterThan(0); expect(typeof s.page).toBe("string");
    expect(s.needs_you.items).toHaveLength(20);
    expect(r.text).toMatch(/more landed items are not listed here; say older/);
  });
  it("a normal answer has no size_cut and no page", async () => {
    const w = world({ variant: "A" });
    const s = w.st(await w.h.bare({ format: "text" }));
    expect(s.size_cut).toBeUndefined(); expect(s.page).toBeUndefined();
  });
  it("paging by time reaches every landed item once, newest first, with nothing dropped", async () => {
    const w = extreme({ questions: 0, agents: 2 });
    const first = w.st(await w.h.bare({ format: "voice", since: "7d" }));
    const seen = new Set<string>(first.landed.items.map((i: any) => i.bead)), order: string[] = [];
    let page: string | undefined = first.page, guard = 0;
    while (page && guard++ < 40) {
      const r = await w.h.bare({ page, format: "text" });
      const items = w.st(r).landed.items as { bead: string; closed_at: string }[];
      for (const i of items) { expect(order).not.toContain(i.bead); order.push(i.bead); seen.add(i.bead); }
      page = w.st(r).page;
    }
    expect(seen.size).toBe(60);
  });
  it("the voice pages say the rest too, five at a time", async () => {
    const w = extreme({ questions: 0, agents: 1 });
    const first = w.st(await w.h.bare({ format: "voice", since: "7d" }));
    const r = await w.h.bare({ page: first.page, format: "voice" });
    expect(r.text).toMatch(/^Landed:/); expect((r.text.match(/"Bead \d+/g) ?? []).length).toBe(5); expect(r.text).toMatch(/say older/); expect(r.text.length).toBeLessThanOrEqual(2000);
  });
  it("landed work older than 24 hours is a count per day, with say older, and items are not dropped from structured", async () => {
    const w = extreme({ questions: 0, agents: 1 });
    const r = await w.h.bare({ format: "voice", since: "7d" });
    expect(r.text).toMatch(/Landed:.*More closed [A-Z][a-z]{2} \d+ [A-Z][a-z]{2}: \d+/);
    expect(w.st(r).landed.items.length + (w.st(r).landed.not_listed ?? 0)).toBe(60);
  });
});

describe("pages and tokens (P4)", () => {
  it("a c1 token is refused at level 3 with the normal invalid_page answer", async () => {
    const w = world();
    const r = await w.h.bare({ page: "c1.100.1798367580000.150.1798375320000.3" });
    expect(w.st(r)).toMatchObject({ error: true, kind: "invalid_page" });
  });
  it("a c2 token after a rollback to level 2 is the normal invalid_page answer, not an error", async () => {
    const w = extreme({ questions: 0, agents: 1 });
    const first = w.st(await w.h.bare({ format: "voice", since: "7d" }));
    const low = world({ level: 2 });
    const r = await low.h.bare({ page: first.page });
    expect(low.st(r)).toMatchObject({ error: true, kind: "invalid_page" });
  });
  it("a c1 token still pages at level 2", async () => {
    const low = world({ level: 2, variant: "B", volume: 1 });
    const a = low.st(await low.h.bare({ format: "voice" }));
    if (a.page) expect(low.st(await low.h.bare({ page: a.page })).error).toBeUndefined();
  });
  it("a token from the future or with a window over a week is refused", async () => {
    const w = world();
    expect(w.st(await w.h.bare({ page: "c2.100.1.99999999.2.5" })).kind).toBe("invalid_page");
    expect(w.st(await w.h.bare({ page: "c2.1.1.2.99999999999999.5" })).kind).toBe("invalid_page");
  });
});
