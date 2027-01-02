// Recap S3 "landed": per bead, attribution and what the bead records (acceptance 2 and G9).
import { describe, expect, it } from "vitest";
import { buildLandedS3, landedView, resolveActor } from "../src/catch-up-s3-landed.js";
import type { WindowEvent } from "../src/order-failures.js";
import type { Deps } from "../src/tools.js";

const T = Date.parse("2026-12-27T12:00:00Z");
const sessions = [{ id: "s-1", alias: "rig-a/worker-1" }, { id: "s-2", alias: "rig-a/worker-2" }, { id: "s-mayor", alias: "mayor" }];
const ev = (id: string, actor: string, bead: Record<string, unknown> = {}, min = 0, seq = 1): WindowEvent => ({ seq, ts: new Date(T - min * 60_000).toISOString(), type: "bead.closed", actor, subject: id, payload: { bead: { id, title: `Title ${id}`, issue_type: "task", ...bead } } as never });
const deps = (o: Partial<Deps> = {}) => ({ ...o }) as Deps;
const read = (events: WindowEvent[], o: { d?: Deps; keys?: string[]; heard?: number } = {}, earlier: WindowEvent[] = []) => buildLandedS3(o.d ?? deps(), undefined, events, earlier, sessions, { keys: o.keys ?? [], heardAt: () => o.heard });

describe("landed per bead", () => {
  it("records what the bead records, from generic keys; pr from gc.pr_number, else pr_number", () => {
    const a = read([ev("b1", "rig-a/worker-1", { close_reason: "Shipped the retry", metadata: { "gc.work_outcome": "shipped", "gc.work_commit": "abc123", "gc.work_branch": "polecat/b1", "gc.work_verification": "npm test", "gc.pr_number": "406", pr_number: "1", pr_repo: "o/r", pr_url: "https://x.test/pr/406" } })]).items[0];
    expect(a.landed).toEqual({ outcome: "shipped", commit: "abc123", branch: "polecat/b1", verification: "npm test", pr: { number: "406", repo: "o/r", url: "https://x.test/pr/406" }, extra: {} });
    expect(a.close_reason).toBe("Shipped the retry");
    expect(read([ev("b2", "rig-a/worker-1", { metadata: { pr_number: "7" } })]).items[0].landed.pr).toEqual({ number: "7" });
  });
  it("a direct push is a commit with its branch and no pr", () => {
    const l = read([ev("b1", "rig-a/worker-1", { metadata: { "gc.work_commit": "deadbee", "gc.work_branch": "main" } })]).items[0].landed;
    expect(l.commit).toBe("deadbee"); expect(l.branch).toBe("main"); expect(l.pr).toBeUndefined();
  });
  it("close_reason is verbatim but redacted and clipped to 400, and no pull request is pulled out of it", () => {
    const a = read([ev("b1", "rig-a/worker-1", { close_reason: `Merged PR 99 at abc1234 ${"x".repeat(600)} token=sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA` })]).items[0];
    expect(a.close_reason.length).toBeLessThanOrEqual(400); expect(a.close_reason).not.toMatch(/sk-ant/); expect(a.landed.pr).toBeUndefined(); expect(a.landed.commit).toBeUndefined();
  });
  it("worker only when the actor resolves to a session; the twin by cache-reconcile never wins (E10)", () => {
    const r = read([ev("b1", "cache-reconcile", {}, 0, 1), ev("b1", "rig-a/worker-1", { assignee: "rig-a/worker-1" }, 0, 2)]).items;
    expect(r).toHaveLength(1); expect(r[0].worker).toBe("rig-a/worker-1");
    const none = read([ev("b2", "someone-unknown", { assignee: "rig-a/worker-2" }), ev("b2", "cache-reconcile", {})]).items[0];
    expect(none.worker).toBeUndefined(); expect(none.assignee).toBe("rig-a/worker-2");
    expect(JSON.stringify(landedView(none))).not.toMatch(/cache-reconcile/);
  });
  it("filed_by is labelled as such and never presented as the worker", () => {
    const a = read([ev("b1", "unknown-actor", { created_by: "mayor" })]).items[0];
    expect(a.worker).toBeUndefined(); expect(a.filed_by).toBe("mayor");
  });
  it("the payload's owner is never emitted", () => expect(JSON.stringify(read([ev("b1", "rig-a/worker-1", { owner: "someone@example.com" })]).items)).not.toMatch(/example\.com|owner/));
  it("landed.extra only for the configured keys, redacted and clipped", () => {
    const e = ev("b1", "rig-a/worker-1", { metadata: { "gascity.merged_pr_number": "412", "gascity.merged_at": "2026-12-27T11:00Z", other: "secret", "gascity.x": "y".repeat(500) } });
    expect(read([e]).items[0].landed.extra).toEqual({});
    expect(read([e], { keys: ["gascity.merged_pr_number", "gascity.merged_at", "gascity.x"] }).items[0].landed.extra).toMatchObject({ "gascity.merged_pr_number": "412", "gascity.merged_at": "2026-12-27T11:00Z" });
    expect(read([e], { keys: ["gascity.x"] }).items[0].landed.extra["gascity.x"].length).toBeLessThanOrEqual(200);
  });
  it("heard_worker_since when the worker's heard mark is after the close", () => {
    expect(read([ev("b1", "rig-a/worker-1")], { heard: T + 1 }).items[0].heard_worker_since).toBe(true);
    expect(read([ev("b1", "rig-a/worker-1")], { heard: T - 1_000_000 }).items[0].heard_worker_since).toBe(false);
  });
  it("wisps and chores are counted as not work", () => { const r = read([ev("w", "rig-a/worker-1", { no_history: true }), ev("c", "rig-a/worker-1", { issue_type: "chore" }), ev("t", "rig-a/worker-1")]); expect(r.not_work).toBe(2); expect(r.items).toHaveLength(1); });
  it("P4: a denied agent's bead is not listed, its words are never sent, and it is in no count", () => {
    const d = deps({ readDeny: ["rig-a/worker-2"] });
    const r = read([ev("t1", "rig-a/worker-1", { close_reason: "visible" }), ev("t2", "rig-a/worker-2", { close_reason: "SECRET WORDS", title: "SECRET TITLE" }), ev("w2", "rig-a/worker-2", { no_history: true }), ev("t3", "rig-a/worker-1", { assignee: "rig-a/worker-2", close_reason: "SECRET2" })], { d });
    expect(r.items.map((i) => i.bead)).toEqual(["t1"]); expect(r.not_work).toBe(0);
    expect(JSON.stringify(r)).not.toMatch(/SECRET/);
  });
  it("J1: a denied creator, session name or session id is a denied assignee: the bead is gone", () => {
    const d = deps({ readDeny: ["rig-a/worker-2"] });
    for (const bead of [{ created_by: "rig-a/worker-2" }, { metadata: { "gc.session_name": "rig-a/worker-2" } }, { metadata: { "gc.session_id": "s-2" } }]) {
      const r = read([ev("t1", "rig-a/worker-1", { ...bead, close_reason: "SPY WORDS" })], { d });
      expect(r.items).toEqual([]); expect(r.not_work).toBe(0); expect(JSON.stringify(r)).not.toMatch(/SPY/);
    }
  });
  it("J1: with a deny or allow list set, a close reason is given only when some copy names a closer who may be read; the title stays", () => {
    const d = deps({ readDeny: ["secret/spy"] });
    const echoOnly = read([ev("t1", "cache-reconcile", { close_reason: "UNKNOWN CLOSER WORDS", metadata: { "gascity.k": "v" } })], { d, keys: ["gascity.k"] }).items[0];
    expect(echoOnly.title).toBe("Title t1"); expect(echoOnly.close_reason).toBe(""); expect(echoOnly.landed.extra).toEqual({});
    const named = read([ev("t2", "cache-reconcile", { close_reason: "WORDS" }, 0, 1), ev("t2", "rig-a/worker-1", { close_reason: "WORDS" }, 0, 2)], { d }).items[0];
    expect(named.close_reason).toBe("WORDS");
    const allow = read([ev("t3", "cache-reconcile", { assignee: "rig-a/worker-1", close_reason: "HIDDEN" })], { d: deps({ peekAllow: ["rig-a/worker-1"] }) }).items[0];
    expect(allow.close_reason).toBe("");
  });
  it("J1: with no list set nothing changes: the cache copy's close reason is given", () => {
    expect(read([ev("t1", "cache-reconcile", { close_reason: "Given" })]).items[0].close_reason).toBe("Given");
  });
  it("earlier closed work is flagged and a bead in both lists appears once", () => {
    const r = read([ev("a", "rig-a/worker-1")], {}, [ev("a", "rig-a/worker-1", {}, 300), ev("b", "rig-a/worker-1", {}, 400)]).items;
    expect(r.map((i) => [i.bead, i.earlier])).toEqual([["a", undefined], ["b", true]]);
  });
  it("resolveActor matches alias, template, agent name and id", () => expect(resolveActor("S-1", sessions)?.id).toBe("s-1"));
});

describe("review H1 and H3", () => {
  it("H1: a denied agent's close is gone whatever copy is newer, spy not in the session list, with its words and counts", () => {
    const d = deps({ readDeny: ["secret/spy"] });
    const spyClose = ev("t1", "secret/spy", { assignee: "rig-a/worker-2", close_reason: "SPY WORDS", title: "SPY TITLE" }, 10, 1);
    const echo = ev("t1", "cache-reconcile", { assignee: "rig-a/worker-2", close_reason: "SPY WORDS", title: "SPY TITLE" }, 0, 2);   // the newer copy
    const r = read([echo, spyClose, ev("w1", "secret/spy", { no_history: true }), ev("ok", "rig-a/worker-1")], { d });
    expect(r.items.map((i) => i.bead)).toEqual(["ok"]); expect(r.not_work).toBe(0); expect(JSON.stringify(r)).not.toMatch(/SPY/);
  });
  it("H1: the same when the denied name is a template or alias of a listed session, in either list", () => {
    const list = [{ id: "s-9", alias: "sec/agent-9", template: "secret/spy" }];
    const d = deps({ readDeny: ["secret/spy"] });
    const r = buildLandedS3(d, undefined, [ev("t1", "cache-reconcile", { close_reason: "SPY WORDS" })], [ev("t1", "s-9", { close_reason: "SPY WORDS" }, 300)], list, { keys: [], heardAt: () => undefined });
    expect(r.items).toEqual([]); expect(JSON.stringify(r)).not.toMatch(/SPY/);
  });
  it("H3c: a template that several sessions share resolves to none; the actor's own name is used, with no session", () => {
    const shared = [{ id: "s-1", alias: "a/one", template: "crew/worker" }, { id: "s-2", alias: "a/two", template: "crew/worker" }];
    const r = buildLandedS3(deps(), undefined, [ev("t1", "crew/worker")], [], shared, { keys: [], heardAt: () => T + 1e9 });
    expect(r.items[0].worker).toBe("crew/worker"); expect(r.items[0].workerSession).toBeUndefined(); expect(r.items[0].heard_worker_since).toBe(false);
    expect(resolveActor("crew/worker", shared)).toBeUndefined(); expect(resolveActor("a/one", shared)?.id).toBe("s-1");
  });
});

describe("review K1: session names and ids", () => {
  const list = [{ id: "s-1", alias: "rig-a/worker-1", session_name: "rig-a--worker-1" }, { id: "s-9", alias: "sec/x", session_name: "sec--x" }];
  const run = (events: WindowEvent[], d: Deps, sessions = list) => buildLandedS3(d, undefined, events, [], sessions, { keys: [], heardAt: () => undefined });
  it("allow list: an allowed agent's bead with its own session name and id is shown, with its words", () => {
    const r = run([ev("t1", "rig-a/worker-1", { close_reason: "Words kept", metadata: { "gc.session_name": "rig-a--worker-1", "gc.session_id": "s-1" } })], deps({ peekAllow: ["rig-a/worker-1"] }));
    expect(r.items.map((i) => i.bead)).toEqual(["t1"]); expect(r.items[0].close_reason).toBe("Words kept");
  });
  it("allow list: a worker session that no longer exists does not remove the bead; words only when the closer is known and may be read", () => {
    const meta = { "gc.session_name": "gone--worker", "gc.session_id": "s-gone" };
    const d = deps({ peekAllow: ["rig-a/worker-1"] });
    expect(run([ev("t1", "rig-a/worker-1", { close_reason: "Known closer", metadata: meta })], d).items[0].close_reason).toBe("Known closer");
    const echo = run([ev("t2", "cache-reconcile", { assignee: "rig-a/worker-1", close_reason: "Nobody known", metadata: meta })], d).items;
    expect(echo.map((i) => i.bead)).toEqual(["t2"]); expect(echo[0].close_reason).toBe("");
  });
  it("deny list: a denied session's session name, while another agent closed the bead, removes it from every count", () => {
    const d = deps({ readDeny: ["sec/x"] });
    const r = run([ev("t1", "rig-a/worker-1", { close_reason: "SPY WORDS", title: "SPY TITLE", metadata: { "gc.session_name": "sec--x" } }), ev("w1", "rig-a/worker-1", { no_history: true, metadata: { "gc.session_name": "sec--x" } }), ev("ok", "rig-a/worker-1")], d);
    expect(r.items.map((i) => i.bead)).toEqual(["ok"]); expect(r.not_work).toBe(0); expect(JSON.stringify(r)).not.toMatch(/SPY/);
  });
  it("deny list: a session name that matches no listed session is dropped only when the deny list matches it", () => {
    const d = deps({ readDeny: ["sec--*"] });
    expect(run([ev("t1", "rig-a/worker-1", { metadata: { "gc.session_name": "sec--gone" } })], d).items).toEqual([]);
    expect(run([ev("t2", "rig-a/worker-1", { metadata: { "gc.session_name": "other--gone" } })], d).items.map((i) => i.bead)).toEqual(["t2"]);
  });
  it("no list: unchanged", () => {
    expect(run([ev("t1", "rig-a/worker-1", { close_reason: "Given", metadata: { "gc.session_name": "sec--x", "gc.session_id": "s-9" } })], deps()).items[0].close_reason).toBe("Given");
  });
});
