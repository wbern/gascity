// catch_up and the bookmark: the watermark, what a default answer, since, repeat and page do to the pending window, the gap, failing legs and the budget.
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decodePage } from "../src/catch-up-shape.js";
import { BOOKMARK, NOW, SESSION_ROWS } from "./fixtures/catch-up-city.js";
import { cleanup, harness, SCOPE } from "./fixtures/catch-up-harness.js";

afterEach(() => { cleanup(); vi.useRealTimers(); });
const ids = (r: { structured: Record<string, unknown> }, section: string): string[] => ((r.structured.sections as any)[section].items as { id: string }[]).map((i) => i.id);
const MIN = 60_000;

describe("the watermark and the pending window", () => {
  it("reads events only up to the head taken first: one that arrives during the transcript reads is in the next answer, not this one", async () => {
    let pushed = false;
    const h = harness({ onTranscript: (c) => { if (!pushed) { pushed = true; c.push("order.failed", { subject: "late-job", message: "exit status 1: late-job: broke" }); } } });
    const first = await h.call({ format: "text" });
    expect(first.text).not.toContain("late-job");
    expect(h.state().pending?.through.seq).toBe(h.city.head() - 1);
    h.touch();   // the answer was heard: the window commits
    const second = await h.call({ format: "text" });
    expect(second.text).toContain("late-job failed 1 time");
    expect(ids(second, "broken")).toContain("order:late-job");
  });

  it("a default answer leaves a pending window from the bookmark to the head and commits nothing", async () => {
    const h = harness();
    const r = await h.bare({ format: "voice" });
    expect(r.structured.bookmark).toMatchObject({ state: "committed", pending_set: true });
    expect(h.state()).toMatchObject({ committed: BOOKMARK, pending: { from: BOOKMARK, through: { seq: h.city.head(), at: NOW.getTime() } } });
  });

  it("first use reads the last 12 hours, says so, and sets a pending window with no bookmark yet", async () => {
    const h = harness({ bookmark: "none" });
    const r = await h.bare({ format: "voice" });
    expect(r.text).toMatch(/^In the last 12 hours: /);
    expect(r.structured.bookmark).toMatchObject({ state: "first_use", pending_set: true });
    expect(h.state().pending?.from).toEqual({ seq: 0, at: NOW.getTime() - 12 * 3_600_000 });
  });

  it("a re-ask within ten minutes with nothing in between covers the old window plus anything new, and keeps the larger pending", async () => {
    const h = harness();
    await h.bare({ format: "text" });
    const before = h.state().pending!;
    h.clock.t += 2 * MIN;
    h.city.push("order.failed", { subject: "new-job", message: "exit status 2: new-job: nope" });
    const again = await h.bare({ format: "text" });
    expect(ids(again, "broken")).toEqual(expect.arrayContaining(["order:rig-a/deps-check", "order:new-job"]));
    expect(h.state().pending).toMatchObject({ from: BOOKMARK, through: { seq: h.city.head() } });
    expect(h.state().pending!.through.seq).toBeGreaterThan(before.through.seq);
    expect(h.state().committed).toEqual(BOOKMARK);
  });

  it("starts the next answer where the committed one ended", async () => {
    const h = harness();
    await h.call({ format: "voice" });
    const through = h.state().pending!.through;
    h.touch();   // any later successful tool result
    expect(h.state().committed).toEqual(through);
    const next = await h.bare({ format: "text" });
    expect((next.structured.window as any).from).toMatchObject({ seq: through.seq });
    expect(next.text).toContain("nothing failing");
    expect(next.text).toMatch(/Since you caught up 0? ?[0-9]+ minutes? ago|Since you caught up 1 minute ago/);
  });

  it("an unreadable bookmark file turns the bookmark off: the 12 hour window, one honest sentence, nothing pending, the file untouched", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-bad-"));
    const file = path.join(dir, "catch-up-state.json");
    fs.writeFileSync(file, "{garbage", { mode: 0o600 });
    const h = harness({ file, bookmark: "none" });
    const r = await h.bare({ format: "voice" });
    expect(h.store.enabled).toBe(false);
    expect(h.errors).toHaveLength(1);
    expect(r.text).toMatch(/^I couldn't read where you left off, so this covers the last 12 hours: /);
    expect(r.structured.bookmark).toMatchObject({ state: "unavailable", pending_set: false });
    expect(fs.readFileSync(file, "utf8")).toBe("{garbage");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a caller with no principal, or the unauthenticated one, gets the default window and no pending", async () => {
    const h = harness();
    for (const who of [{ client: "", scopes: ["gc:read"] }, { client: "?", principal: "?", scopes: ["gc:read"] }]) {
      const r = await h.bare({ format: "text" }, who as never);
      expect(r.structured.bookmark).toMatchObject({ state: "none", pending_set: false });
    }
    expect(h.state().pending).toBeNull();
  });
});

describe("since", () => {
  it("a since that starts after the bookmark commits nothing; one that reaches back past it sets a pending window", async () => {
    const h = harness();
    const recent = await h.bare({ since: "2h", format: "text" });
    expect(recent.structured.bookmark).toMatchObject({ pending_set: false });
    expect(h.state().pending).toBeNull();
    const wide = await h.bare({ since: "6h", format: "text" });
    expect(wide.structured.bookmark).toMatchObject({ pending_set: true });
    expect(h.state().pending?.from.at).toBe(NOW.getTime() - 6 * 3_600_000);
  });

  it("with no bookmark yet, any since sets a pending window", async () => {
    const h = harness({ bookmark: "none" });
    await h.bare({ since: "30m", format: "voice" });
    expect(h.state().pending).not.toBeNull();
  });

  it("refuses a window under a minute or over a week, and anything that is not a duration", async () => {
    const h = harness();
    for (const since of ["0m", "8d", "10081m", "soon", "2 hours", "-1h"]) {
      const r = await h.bare({ since });
      expect(r.structured, since).toMatchObject({ error: true, kind: "invalid_since" });
    }
    expect((await h.bare({ since: "7d" })).structured.error).toBeUndefined();
  });
});

describe("repeat", () => {
  it("with nothing to repeat says so and changes nothing", async () => {
    const h = harness({ bookmark: "none" });
    const r = await h.bare({ repeat: true, format: "voice" });
    expect(r.text).toBe("There's no earlier recap to repeat.");
    expect(h.state()).toEqual({ committed: null, pending: null, last_recap: null, gap: null });
  });

  it("reads the pending window when there is one, the last recap when there is not, and never commits", async () => {
    const h = harness();
    const a = await h.bare({ format: "text" });
    const again = await h.bare({ repeat: true, format: "text" });
    expect((again.structured.window as any).through).toEqual((a.structured.window as any).through);
    expect(again.text).toMatch(/^Repeating the recap from 3 hours 49 minutes ago to now/);
    expect(h.state()).toMatchObject({ committed: BOOKMARK, pending: { through: { seq: h.city.head() } } });
    h.touch();   // the pending commits; its window is now the last recap
    const last = await h.bare({ repeat: true, format: "text" });
    expect((last.structured.window as any).through.seq).toBe(h.state().committed!.seq);
    expect(h.state().pending).toBeNull();
  });

  it("with an unconfirmed recap, the first repeat reads it and marks it heard while the newer pending stays, and the second repeat reads the pending (10a)", async () => {
    const h = harness({ bookmark: "unconfirmed" });
    expect(h.state().last_recap).toMatchObject({ confirmed: false });
    const a2 = await h.bare({ format: "voice" });
    expect(a2.text.startsWith("Earlier recap may be unheard; say repeat. ")).toBe(true);
    expect("Earlier recap may be unheard; say repeat.".length).toBeLessThanOrEqual(45);
    const p2 = h.state().pending!;
    const r1 = await h.bare({ repeat: true, format: "voice" });
    expect((r1.structured.window as any).through.seq).toBe(BOOKMARK.seq);
    expect(h.state()).toMatchObject({ last_recap: { confirmed: true }, pending: { through: p2.through }, committed: BOOKMARK });
    const r2 = await h.bare({ repeat: true, format: "voice" });
    expect((r2.structured.window as any).through.seq).toBe(p2.through.seq);
    expect(h.state()).toMatchObject({ committed: BOOKMARK, pending: { through: p2.through } });
  });

  it("an expired pending is committed unconfirmed first, becomes the recap a repeat reads, and is then confirmed", async () => {
    const h = harness();
    await h.bare({ format: "text" });
    const through = h.state().pending!.through;
    h.clock.t += 11 * MIN;
    const r = await h.bare({ repeat: true, format: "text" });
    expect((r.structured.window as any).through.seq).toBe(through.seq);
    expect(h.state()).toMatchObject({ pending: null, committed: through, last_recap: { confirmed: true } });
  });

  it("the unconfirmed sentence is spoken once: a repeat confirms the recap, and the next answer replaces it", async () => {
    const h = harness({ bookmark: "unconfirmed" });
    const a = await h.bare({ format: "voice" });
    expect(a.text.match(/Earlier recap may be unheard/g)).toHaveLength(1);
    await h.bare({ repeat: true });
    h.touch();
    const next = await h.bare({ format: "voice" });
    expect(next.text).not.toContain("Earlier recap may be unheard");
  });
});

describe("pages", () => {
  it("gives the next three items in section order, and a page call commits the pending answer, confirmed", async () => {
    const h = harness({ variant: "A" });
    const first = await h.call({ format: "voice" });
    const token = first.structured.page as string;
    expect(token).toMatch(/^c1\.\d+\.\d+\.\d+\.\d+\.3$/);
    expect(h.state().pending).not.toBeNull();
    const page = await h.call({ page: token, format: "voice" });
    const items = (page.structured.page_items as { id: string }[]).map((i) => i.id);
    expect(items).toHaveLength(3);
    const section = (id: string) => ["needs_you", "broken", "landed", "moving"].findIndex((s) => ((first.structured.sections as any)[s].items as { id: string }[]).some((i) => i.id === id));
    expect(items.map(section)).toEqual([...items.map(section)].sort((a, b) => a - b));
    expect(items.some((i) => (first.structured.top_items as string[]).includes(i))).toBe(false);
    expect(h.state()).toMatchObject({ pending: null, last_recap: { confirmed: true } });
    expect(page.structured.more).toBe((first.structured.more as number) - 3);
  });

  it("walks to the end and says so, answering from the kept answer without reading the city again", async () => {
    const h = harness();
    const first = await h.bare({ format: "voice" });
    const calls = h.city.calls.length;
    const p1 = await h.bare({ page: first.structured.page as string, format: "voice" });   // 7 items: 3, then 3, then the last
    expect(p1.structured.more).toBe(1);
    expect(p1.text).toMatch(/Want more\? 1 more\.$/);
    const p2 = await h.bare({ page: p1.structured.page as string, format: "voice" });
    expect(p2.structured.page).toBeUndefined();
    expect(p2.structured.more).toBe(0);
    expect(p2.text).not.toContain("Want more?");
    expect(h.city.calls.slice(calls).filter((c) => c.path === "/events").map((c) => c.query.limit)).toEqual(["1", "1"]);   // only the head, to check each token
  });

  it("refuses a token that is not this server's, past the head, or too far down, with an error that says to ask again", async () => {
    const h = harness();
    const first = await h.bare({ format: "voice" });
    const good = decodePage(first.structured.page as string)!;
    for (const page of ["garbage", "c1.1.2.3.4", `c1.0.0.${good.through.seq + 50}.${good.through.at}.3`, `c1.0.0.${good.through.seq}.${good.through.at}.200`, `c1.0.0.${good.through.seq}.${good.through.at + 99 * 86_400_000}.3`]) {
      const r = await h.bare({ page, format: "voice" });
      expect(r.structured, page).toMatchObject({ error: true, kind: "invalid_page" });
      expect(r.text).toMatch(/ask for the recap again/i);
    }
  });

  it("re-reads the frozen window on a cache miss and gets the same items for failed orders, closed work and agents", async () => {
    const h = harness({ variant: "A" });
    const first = await h.bare({ format: "text" });
    h.clock.t += 20 * MIN;   // the kept answer has expired
    const page = await h.bare({ page: first.structured.page as string, format: "text" });
    const all = ["needs_you", "broken", "landed", "moving"].flatMap((s) => ids(first, s));
    const ranked = (first.structured.top_items as string[]);
    const next = (page.structured.page_items as { id: string }[]).map((i) => i.id);
    expect(next.every((i) => all.includes(i) && !ranked.includes(i))).toBe(true);
  });
});

describe("legs that fail", () => {
  it("names a blocking leg that cannot be read and sets no pending: the sessions, closed work, decisions or mail", async () => {
    for (const [fail, name] of [["/sessions", "the agents"], ["/beads", "decisions"], ["/mail", "mail"]] as const) {
      const h = harness({ fail: [fail] });
      const r = await h.bare({ format: "voice" });
      expect(r.text, fail).toContain(`I couldn't read ${name}, so I'll cover this stretch again next time.`);
      expect(h.state().pending, fail).toBeNull();
      expect(r.structured.bookmark).toMatchObject({ pending_set: false });
    }
  });

  it("a bead.closed read that fails on its first page blocks the pending; an order.failed read that fails does too", async () => {
    for (const type of ["bead.closed", "order.failed"]) {
      const h = harness();
      const real = h.city.gc.get.bind(h.city.gc);
      h.city.gc.get = (async (p: string, q: Record<string, unknown> = {}, ...rest: unknown[]) => { if (p === "/events" && q.type === type) throw new Error("boom"); return (real as any)(p, q, ...rest); }) as never;
      const r = await h.bare({ format: "text" });
      expect(r.text).toMatch(/I couldn't read (closed work|order failures), so I'll cover this stretch again next time/);
      expect(h.state().pending).toBeNull();
    }
  });

  it("a plan-failure of /pending or of the order history does not block: the group stays, marked not checked", async () => {
    const h = harness({ fail: ["/pending", "/orders/history"] });
    const r = await h.bare({ format: "text" });
    expect(r.structured.bookmark).toMatchObject({ pending_set: true });
    expect(r.text).toContain("I couldn't read who is waiting for input.");
    expect(r.text).toContain("sweep-job failed 1 time");
    expect(r.text).toContain("(not checked for a later success)");
    expect(h.state().pending).not.toBeNull();
  });

  it("one transcript that times out leaves that agent not checked: said, listed, and the other agents and the pending are unaffected", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(NOW);
    const h = harness({ hang: ["/session/s-w3/transcript"] });
    const pr = h.bare({ format: "voice" });
    await vi.advanceTimersByTimeAsync(6_000);
    const r = await pr;
    expect(r.text).toContain("1 agent not checked.");
    expect((r.structured.truncated as any).moving_unchecked).toEqual([{ session_id: "s-w3", name: "ops worker 3", reason: "timed_out" }]);
    expect(ids(r, "moving")).toEqual(["session:s-w1", "session:s-w2"]);
    expect(h.state().pending).not.toBeNull();
  });

  it("reads at most eight transcripts: the rest are not checked", async () => {
    const sessions = Array.from({ length: 11 }, (_, i) => ({ id: `s-x${i}`, alias: `team/agent-${i}`, running: true, state: "active", last_active: new Date(NOW.getTime() - (i + 1) * MIN).toISOString() }));
    const transcripts = Object.fromEntries(sessions.map((s) => [s.id, [{ role: "assistant", text: "Finished the migration and ran the checks.", timestamp: new Date(NOW.getTime() - 5 * MIN).toISOString() }]]));
    const h = harness({ sessions, transcripts });
    const r = await h.bare({ format: "text" });
    expect(h.city.calls.filter((c) => c.path.endsWith("/transcript"))).toHaveLength(8);
    expect(ids(r, "moving")).toHaveLength(8);
    expect(((r.structured.truncated as any).moving_unchecked as unknown[])).toHaveLength(3);
    expect(r.text).toContain("3 agents not checked.");
    expect(h.state().pending).not.toBeNull();
  });

  it("a head read that hangs gives an answer within the 15 second budget that says it could not read, and sets nothing pending", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(NOW);
    const h = harness({ hangHead: true });
    const pr = h.bare({ format: "voice" });
    await vi.advanceTimersByTimeAsync(15_100);
    const r = await pr;
    expect(r.text).toMatch(/I couldn't read where the city's log stands/);
    expect(r.structured).toMatchObject({ error: true, kind: "head_unreadable", pending_set: false });
    expect(h.state().pending).toBeNull();
  });

  it("read-denied sessions and agents are absent everywhere: moving, stuck, waiting, closed work and mail", async () => {
    const sessions = [...SESSION_ROWS, { id: "s-bad", alias: "rig-a/broken-agent", running: true, state: "failed", last_active: SESSION_ROWS[0].last_active }];
    const h = harness({ variant: "A", sessions, pending: [{ session_id: "s-w3" }],
      mail: { total: 1, items: [{ id: "m-new", from: "ops/worker-3", to: "human", subject: "Please review the plan", created_at: new Date(NOW.getTime() - 30 * MIN).toISOString() }] },
      deps: { readDeny: ["rig-a/worker-1", "ops/worker-3", "rig-a/broken-agent"] } });
    const r = await h.bare({ format: "text" });
    expect(`${r.text}\n${JSON.stringify(r.structured)}`).not.toMatch(/worker-1|worker 1|worker-3|worker 3|broken-agent|broken agent|gcw-aa1|sync worker/);
    expect(ids(r, "moving")).toEqual(["session:s-w2"]);
    expect(ids(r, "needs_you")).toEqual([]);
  });
});

describe("the gap behind a capped bead.closed read", () => {
  it("passes the unread range to the pending, speaks it, and reads it next time in parallel as earlier closed work, then clears it", async () => {
    const h = harness({ variant: "A", volume: 55, workAtMin: 3 });
    const a1 = await h.call({ format: "voice" });
    expect(a1.text).toMatch(/Closed work before \d+ (minutes?|hours?)[^.]* ago wasn't read yet\./);
    expect(h.state().pending?.gap_next?.add).toBeTruthy();
    expect(h.state().gap).toBeNull();   // changes only on commit
    h.touch();
    const gap = h.state().gap!;
    expect(gap.from).toEqual(BOOKMARK);
    expect(gap.to.seq).toBeGreaterThan(BOOKMARK.seq);
    h.clock.t += MIN;
    const a2 = await h.bare({ format: "text" });
    expect(a2.text).toContain("[earlier closed work]");
    expect(ids(a2, "landed")).toEqual(["bead:gcw-aa2"]);   // gcw-aa1 closed later and was in the first answer; this one closed in the stretch it could not reach
    expect((a2.structured.sections as any).landed.items[0]).toMatchObject({ earlier: true });
    expect(a2.text).toContain("Landed (1):");
    expect(h.state().pending?.gap_next?.read_through).toEqual(BOOKMARK);
    h.touch();
    expect(h.state().gap).toBeNull();
  }, 60_000);

  it("a gap whose stretch is older than a week is not read, and the answer says it is not covered", async () => {
    const h = harness();
    h.store.begin(SCOPE, { from: BOOKMARK, through: BOOKMARK, answered_at: h.clock.t, gap_next: { add: { from: { seq: 100, at: NOW.getTime() - 3 * 86_400_000 }, to: { seq: 200, at: NOW.getTime() - 2 * 86_400_000 } } } });
    h.touch();
    expect(h.state().gap).not.toBeNull();
    h.clock.t += 6 * 86_400_000;   // the gap is now more than a week old; the bookmark is too
    const r = await h.bare({ format: "text" });
    expect(r.text).toContain("Anything older than a week isn't covered.");
    expect(h.city.calls.filter((c) => c.path === "/events" && c.query.type === "bead.closed")).toHaveLength(1);
  });

  it("an event log reset (the head is below the bookmark) reads by time, logs one line, and moves the bookmark to the new head", async () => {
    const h = harness();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    h.store.begin(SCOPE, { from: BOOKMARK, through: { seq: 99_999, at: NOW.getTime() - 3_600_000 }, answered_at: h.clock.t });
    h.touch();
    const r = await h.call({ format: "text" });
    expect(log.mock.calls.filter((c) => String(c[0]).includes("event log was reset"))).toHaveLength(1);
    expect(r.structured.bookmark).toMatchObject({ reason: "event log reset" });
    h.touch();
    expect(h.state().committed!.seq).toBe(h.city.head());
    log.mockRestore();
  });
});

describe("volume", () => {
  it("a 72 hour window (about 11k closes, 19 times the replay) is served in under 6 seconds with latency on every page", async () => {
    const h = harness({ volume: 19, delayMs: 30 });
    const t0 = Date.now();
    const r = await h.bare({ format: "voice" });
    expect(Date.now() - t0).toBeLessThan(6_000);
    expect(r.structured.truncated).toMatchObject({ closed_work: false });
  }, 30_000);

  it("a 7 day window (about 26k closes, 44 times the replay) is served in under 10 seconds", async () => {
    const h = harness({ volume: 44, delayMs: 30 });
    const t0 = Date.now();
    const r = await h.bare({ format: "voice" });
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(r.structured.truncated).toMatchObject({ closed_work: false });
    expect(r.structured.bookmark).toMatchObject({ pending_set: true });
  }, 60_000);
});
