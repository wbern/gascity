// State-save resilience at the write gate (gcw-e2p74): sends while reply state is degraded, the journal before and after the POST, audit, mail refusals.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient } from "../src/gc-client.js";
import { SendMarkers, WriteGate, WRITE_SCOPE, type WriteConfig } from "../src/writes.js";
import { AuditLog } from "../src/audit.js";

const dirs: string[] = [];
let logs: string[];
beforeEach(() => { logs = []; vi.spyOn(console, "error").mockImplementation((m: unknown) => { logs.push(String(m)); }); });
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const A = { client: "Phone", principal: "oauth-a", scopes: [WRITE_SCOPE] };
function failRenames(target: string, code = "ENOSPC") {
  const real = fs.renameSync;
  const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to) === target) throw Object.assign(new Error(`${code}: simulated`), { code });
    return real(from, to);
  });
  return { heal: () => spy.mockImplementation(real) };
}
function fixture(opts: { mailStatus?: number; mailBody?: unknown; submitRefusal?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-save-writes-")); dirs.push(dir);
  const journalFile = path.join(dir, "send-journal.json"), markerFile = path.join(dir, "reply-state.json");
  let now = 1_800_000_000_000, posts = 0, target = "s1", mail: { status: number; body: unknown } | undefined = opts.mailStatus !== undefined ? { status: opts.mailStatus, body: opts.mailBody ?? {} } : undefined;
  const audit: any[] = [];
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "test", fetchImpl: (async (u: string, init: RequestInit) => {
    if (init.method === "POST") {
      posts++;
      if (new URL(u).pathname.endsWith("/mail") && mail) { if (mail.status === 0) throw new TypeError("socket hang up"); return new Response(JSON.stringify(mail.body), { status: mail.status }); }
      if (opts.submitRefusal) return new Response(JSON.stringify({ status: 409, detail: "pending_interaction: the agent is waiting for an answer", code: "pending_interaction" }), { status: 409 });
      return new Response(JSON.stringify({ status: "accepted", request_id: "req-1" }), { status: 202 });
    }
    return new Response(JSON.stringify({ total: 1, items: [{ id: target, alias: "agent", running: true }] }));
  }) as typeof fetch });
  const make = (over: Partial<WriteConfig> = {}, sink: (e: any) => void = (e) => audit.push(e), markerOpts: { maxHandles?: number } = {}) =>
    new WriteGate(gc, { enabled: true, journalFile, replayWindowMs: 60000, ...over }, sink, () => now, new SendMarkers({ file: markerFile, now: () => now, ...markerOpts }));
  return { retarget: (id: string) => { target = id; }, make, journalFile, markerFile, dir, audit, posts: () => posts, advance: (ms: number) => { now += ms; }, setMail: (status: number, body: unknown) => { mail = { status, body }; } };
}

it("AC1/AC2: while reply state alone fails, send, respond and stop each POST once and say process_memory and why", async () => {
  const f = fixture(), gate = f.make();
  failRenames(f.markerFile);
  const sent = await gate.submit(A, "agent", "check the tests");
  expect(f.posts()).toBe(1);
  expect(sent.structured).toMatchObject({ sent: true, handle_persistence: "process_memory", reply_tracking: { saved: false, reason: "the disk is full" } });
  expect(sent.text).toContain("Replies are being tracked in memory only because the disk is full, so a server restart would lose track of this send.");
  const answered = await gate.respond(A, "agent", "allow");
  const stopped = await gate.stop(A, "agent");
  expect(f.posts()).toBe(3);
  for (const r of [answered, stopped]) expect(r.structured).toMatchObject({ sent: true, handle_persistence: "process_memory", reply_tracking: { saved: false, reason: "the disk is full" } });
  expect(logs.filter((l) => /reply state is memory-only/.test(l))).toHaveLength(1);
});

it("AC1: after the disk recovers the next send is tracked again with no restart, and the log says so once", async () => {
  const f = fixture(), gate = f.make();
  const fail = failRenames(f.markerFile);
  await gate.submit(A, "agent", "first");
  fail.heal();
  const next = await gate.submit(A, "agent", "second");
  expect(f.posts()).toBe(2);
  expect(next.structured).toMatchObject({ sent: true, handle_persistence: "private_file" });
  expect(next.structured.reply_tracking).toBeUndefined();
  expect(logs.filter((l) => /memory-only/.test(l))).toHaveLength(1);
  expect(logs.filter((l) => /saved again/.test(l))).toEqual(["gc-mcp: reply state is saved again"]);
});

it("AC3: a journal save failure before the POST refuses with the reason, posts nothing, leaves no handle, and the next call works with no restart", async () => {
  const f = fixture(), gate = f.make();
  const fail = failRenames(f.journalFile);
  const r = await gate.submit(A, "agent", "check the tests");
  expect(f.posts()).toBe(0);
  expect(r.structured).toMatchObject({ sent: false, reason: "state_unsaved", state_error: { code: "ENOSPC", reason: "the disk is full" } });
  expect(r.text).toBe("Nothing was sent: I couldn't save the send record because the disk is full. Ask again once that's fixed.");
  expect(gate.markers.openFor(["oauth-a"], 10)).toEqual([]);   // no open handle for a send that never happened
  fail.heal();
  const ok = await gate.submit(A, "agent", "check the tests");
  expect(ok.structured.sent).toBe(true);
  expect(f.posts()).toBe(1);
});

it("a pre-POST journal refusal does not spend a rate token", async () => {
  const f = fixture(), gate = f.make({ perMinute: 1 });
  const fail = failRenames(f.journalFile);
  expect((await gate.submit(A, "agent", "one")).structured.reason).toBe("state_unsaved");
  expect((await gate.submit(A, "agent", "two")).structured.reason).toBe("state_unsaved");
  fail.heal();
  expect((await gate.submit(A, "agent", "three")).structured.sent).toBe(true);
  expect((await gate.submit(A, "agent", "four")).structured.reason).toBe("rate_limited");
  expect(f.posts()).toBe(1);
});

it("AC4: a journal save failure after the POST returns the true outcome with journal_unsaved, and a restart does not resend", async () => {
  const f = fixture(), gate = f.make(), real = fs.renameSync;
  let saves = 0;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to) === f.journalFile && ++saves >= 2) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });   // begin (1) saves; everything after fails
    return real(from, to);
  });
  const first = await gate.submit(A, "agent", "check the tests");
  expect(f.posts()).toBe(1);
  expect(first.structured).toMatchObject({ sent: true, journal_unsaved: true });
  vi.restoreAllMocks(); vi.spyOn(console, "error").mockImplementation(() => {});
  const restarted = f.make();                       // a new WriteGate over the same files
  const again = await restarted.submit(A, "agent", "check the tests");
  expect(f.posts()).toBe(1);
  expect(again.structured).toMatchObject({ sent: false, reason: "outcome_unknown", replayed: true });
  expect(again.text).toMatch(/outcome is unknown\. I did not resend/);
});

it("a failed journal save of an unknown outcome still blocks a later repeat", async () => {
  const f = fixture(), gate = f.make();
  const first = await gate.submit(A, "agent", "check the tests");
  const handle = first.structured.handle as string;
  const digest = JSON.parse(fs.readFileSync(f.journalFile, "utf8")).attempts[0].digest as string;   // the send's real replay key
  (gate.markers as SendMarkers).noteRequest("oauth-a", handle, { requestId: "req-1", cursor: "1", rkey: digest, baseRkey: digest, session: "s1", state: "unresolved" });
  failRenames(f.journalFile);
  expect(() => gate.settleSend(A, handle, "unknown")).not.toThrow();
  const repeat = await gate.submit(A, "agent", "check the tests", "default", undefined, { repeat: true });
  expect(repeat.structured.sent).not.toBe(true);
  expect(f.posts()).toBe(1);
});

it("a failing audit write never changes a tool result", async () => {
  const f = fixture();
  const log = new AuditLog(path.join(f.dir, "audit.jsonl"));
  vi.spyOn(fs, "appendFileSync").mockImplementation(() => { throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); });
  expect(() => log.write({ kind: "write", app: "x", client: "abcd1234", target: "t", intent: "send", result: "sent", ok: true } as any)).not.toThrow();
  log.write({ kind: "write", app: "x", client: "abcd1234", target: "t", intent: "send", result: "sent", ok: true } as any);
  expect(logs.filter((l) => /audit log/.test(l))).toHaveLength(1);   // one line per failure episode
  const gate = f.make({}, (e) => log.write(e));
  const r = await gate.submit(A, "agent", "check the tests");
  expect(r.structured.sent).toBe(true);
  expect(f.posts()).toBe(1);
});

it("startup with an unwritable state dir does not crash and sends are refused with the reason, then work after the fault clears", async () => {
  const f = fixture();
  const fail = failRenames(f.journalFile, "EACCES");
  const gate = f.make();                       // constructs: journal and markers load with nothing to prune
  const r = await gate.submit(A, "agent", "check the tests");
  expect(r.structured).toMatchObject({ sent: false, reason: "state_unsaved" });
  expect(r.text).toContain("permission was denied");
  fail.heal();
  expect((await gate.submit(A, "agent", "check the tests")).structured.sent).toBe(true);
});

const MAIL = { to: "steve", subject: "Hi", body: "Hello" };
it("AC7: mail_send with the API's ambiguity 400 is refused, not outcome_unknown, and is not cached", async () => {
  const f = fixture({ mailStatus: 400, mailBody: { title: "Bad Request", status: 400, detail: "ambiguous: steve matches crm/steve and gas-city-wbern/steve; use the full name", code: "ambiguous-reference" } });
  const gate = f.make();
  const r = await gate.operation(A, "mail_send", "city", MAIL);
  expect(r.structured).toMatchObject({ sent: false, reason: "refused", status: 400, code: "ambiguous-reference" });
  expect(String(r.structured.detail)).toContain("crm/steve");
  expect(String(r.structured.detail)).toContain("gas-city-wbern/steve");
  expect(r.text).toMatch(/^Gas City refused that, so nothing was sent: /);
  const retry = await gate.operation(A, "mail_send", "city", MAIL);
  expect(retry.structured.replayed).toBeUndefined();   // not cached
  expect(f.posts()).toBe(2);
});
it("AC7: network errors and 5xx still return outcome_unknown and are replay-cached", async () => {
  for (const status of [0, 500, 408, 429]) {
    const f = fixture({ mailStatus: status }), gate = f.make();
    const r = await gate.operation(A, "mail_send", "city", MAIL);
    expect(r.structured, String(status)).toMatchObject({ sent: false, reason: "outcome_unknown" });
    expect((await gate.operation(A, "mail_send", "city", MAIL)).structured.replayed).toBe(true);
    expect(f.posts()).toBe(1);
  }
  const f = fixture({ mailStatus: 409, mailBody: { status: 409, detail: "idempotency-in-flight", code: "idempotency-in-flight" } }), gate = f.make();
  expect((await gate.operation(A, "mail_send", "city", MAIL)).structured.reason).toBe("outcome_unknown");
  const g = fixture({ mailStatus: 422, mailBody: { status: 422, detail: "idempotency-mismatch", code: "idempotency-mismatch" } });
  expect((await g.make().operation(A, "mail_send", "city", MAIL)).structured.reason).toBe("outcome_unknown");
});
it("A3: other domain writes keep outcome_unknown on a 400 (bead_sling can fail after a state change) but pass the reason through", async () => {
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "test", fetchImpl: (async () => new Response(JSON.stringify({ status: 400, detail: "invalid: metadata write failed" }), { status: 400 })) as typeof fetch });
  const gate = new WriteGate(gc, { enabled: true }, () => {});
  const r = await gate.operation(A, "bead_sling", "city", { target: "worker", bead: "b1", rig: "r" });
  expect(r.structured).toMatchObject({ sent: false, reason: "outcome_unknown", status: 400 });
  expect(r.text).not.toMatch(/nothing was sent/i);
});

it("C8: send_to_session refusals point at list_sessions", async () => {
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "test", fetchImpl: (async () => new Response(JSON.stringify({ total: 0, items: [] }))) as typeof fetch });
  const none = await new WriteGate(gc, { enabled: true }, () => {}).submit(A, "ghost", "hi");
  expect(none.structured.reason).toBe("no_such_session");
  expect(none.text).toContain("list_sessions");
});

it("N1: a pre-POST refusal puts back the session's earlier last-send marker", async () => {
  const f = fixture(), gate = f.make();
  const first = await gate.submit(A, "agent", "first real send");
  const earlier = gate.markers.get("oauth-a", "s1");
  expect(earlier).toBeDefined();
  f.advance(5000);
  const fail = failRenames(f.journalFile);
  expect((await gate.submit(A, "agent", "a different send")).structured.reason).toBe("state_unsaved");
  expect(gate.markers.get("oauth-a", "s1")).toBe(earlier);           // not deleted, not replaced
  expect(gate.markers.resolve("oauth-a", first.structured.handle as string)).toBeDefined();
  fail.heal();
});

it("N4: a supervisor refusal after the POST still says journal_unsaved when the journal cannot be saved", async () => {
  const f = fixture({ submitRefusal: true }), gate = f.make(), real = fs.renameSync;
  let saves = 0;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to) === f.journalFile && ++saves >= 2) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });   // begin saves; the drop after the refusal does not
    return real(from, to);
  });
  const r = await gate.submit(A, "agent", "check the tests");
  expect(r.structured).toMatchObject({ sent: false, reason: "waiting_for_answer", journal_unsaved: true });
});

it("B2: at handle capacity a send refused at the journal evicts nothing; the oldest handle survives", async () => {
  const f = fixture(), gate = f.make({}, undefined, { maxHandles: 2 });
  const a = (await gate.submit(A, "agent", "one")).structured.handle as string;
  f.advance(1000);
  const b = (await gate.submit(A, "agent", "two")).structured.handle as string;
  const fail = failRenames(f.journalFile);
  expect((await gate.submit(A, "agent", "three")).structured.reason).toBe("state_unsaved");
  expect(gate.markers.resolve("oauth-a", a)).toBeDefined();   // the oldest handle was not evicted by the refused send
  expect(gate.markers.resolve("oauth-a", b)).toBeDefined();
  expect(gate.markers.openFor(["oauth-a"], 10)).toHaveLength(2);
  fail.heal();
  const c = (await gate.submit(A, "agent", "three")).structured.handle as string;   // once the journal accepts it, eviction happens as before
  expect(gate.markers.resolve("oauth-a", c)).toBeDefined();
  expect(gate.markers.resolve("oauth-a", a)).toBeUndefined();
});

it("C1: a directory-sync failure on the pre-POST journal save refuses the send (no POST); a restart then never resends a visible pending intent", async () => {
  const f = fixture(), gate = f.make();
  const real = fs.fsyncSync;
  const spy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => { if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("EIO"), { code: "EIO" }); return real(fd); });
  const r = await gate.submit(A, "agent", "check the tests");
  expect(r.structured).toMatchObject({ sent: false, reason: "state_unsaved" });
  expect(r.text).toContain("the disk reported an error");
  expect(f.posts()).toBe(0);
  spy.mockRestore();
  // the pending entry may be visible on disk although the send never happened: a restart reports it unknown and does not send (the safe side)
  const restarted = await f.make().submit(A, "agent", "check the tests");
  expect(f.posts()).toBe(0);
  expect(restarted.structured).toMatchObject({ sent: false, reason: "outcome_unknown", replayed: true });
});

it("H5: after a restart that lost reply state, a durable send replay says it is untracked and offers no handle to follow", async () => {
  const f = fixture(), first = await f.make().submit(A, "agent", "check the tests");
  expect(first.structured.handle).toBeDefined();
  fs.rmSync(f.markerFile);                                               // reply state did not survive
  const replay = await f.make().submit(A, "agent", "check the tests");   // a new gate: the durable journal answers
  expect(f.posts()).toBe(1);
  expect(replay.structured).toMatchObject({ sent: true, replayed: true, untracked: true });
  expect(replay.structured.handle).toBeUndefined();
  expect(replay.structured.handle_persistence).toBeUndefined();
  expect(replay.text).toContain("I no longer track replies to it, so there is no handle to follow");
  expect(replay.text).not.toMatch(/Use wait_for_reply with its handle/);
});

it("K4: a retry whose target changed offers a handle only if reply state still knows it", async () => {
  const f = fixture();
  const first = await f.make().submit(A, "agent", "check the tests");
  f.retarget("s2");
  const known = await f.make().submit(A, "agent", "check the tests");                  // reply state survived the restart
  expect(known.structured).toMatchObject({ sent: false, reason: "retry_target_changed", handle: first.structured.handle });
  fs.rmSync(f.markerFile);                                                              // and now it did not
  const lost = await f.make().submit(A, "agent", "check the tests");
  expect(lost.structured).toMatchObject({ sent: false, reason: "retry_target_changed", untracked: true });
  expect(lost.structured.handle).toBeUndefined();
  expect(f.posts()).toBe(1);
});
