// State-save resilience, core stores (gcw-e2p74): a failed save degrades to memory and heals itself; the errno is kept and named.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SendMarkers } from "../src/reply-state.js";
import { SendJournal } from "../src/send-journal.js";
import { ReplyStateError, savePrivateJson } from "../src/private-json.js";

const dirs: string[] = [];
let logs: string[];
beforeEach(() => { logs = []; vi.spyOn(console, "error").mockImplementation((m: unknown) => { logs.push(String(m)); }); });
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-save-core-")); dirs.push(dir);
  let time = 1_800_000_000_000;
  return { dir, file: path.join(dir, "reply-state.json"), jfile: path.join(dir, "send-journal.json"), now: () => time, advance: (ms: number) => { time += ms; } };
}
/** Makes every rename onto `target` fail with this errno until the returned function is called. */
function failRenames(target: string, code = "ENOSPC") {
  const real = fs.renameSync;
  const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to) === target) throw Object.assign(new Error(`${code}: simulated`), { code });
    return real(from, to);
  });
  return { heal: () => spy.mockImplementation(real), calls: () => spy.mock.calls.filter((c) => String(c[1]) === target).length };
}

it("keeps the errno and says why in plain words", () => {
  const f = fixture();
  const cases: Array<[string, string]> = [["ENOSPC", "the disk is full"], ["EDQUOT", "the disk quota is used up"], ["EROFS", "the disk is read-only"],
    ["EACCES", "permission was denied"], ["EPERM", "permission was denied"], ["EIO", "a disk error"], ["EWEIRD", "the file could not be written"]];
  for (const [code, reason] of cases) {
    const fail = failRenames(f.file, code);
    let err: unknown;
    try { savePrivateJson(f.file, { a: 1 }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ReplyStateError);
    expect(err).toMatchObject({ code, reason });
    expect(fs.readdirSync(f.dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);   // the temp file never stays
    fail.heal(); vi.restoreAllMocks(); vi.spyOn(console, "error").mockImplementation(() => {});
  }
});

it("reply state degrades to memory on a failed save, reports it, and heals on the next mutation with no restart", () => {
  const f = fixture(), m = new SendMarkers({ file: f.file, now: f.now });
  const first = m.create("owner", "s1", f.now());
  expect(m.persistent).toBe(true);
  const fail = failRenames(f.file);
  const second = m.create("owner", "s2", f.now());          // does not throw
  expect(m.persistent).toBe(false);
  expect(m.lastError).toMatchObject({ code: "ENOSPC", reason: "the disk is full" });
  expect(m.resolve("owner", second)).toMatchObject({ session: "s2" });
  expect(m.resolve("owner", first)).toMatchObject({ session: "s1" });
  for (let i = 0; i < 4; i++) m.noteRunning("owner", second);   // more failed saves: still one log line
  m.pinFirstReply("owner", second, "abcdef012345");
  expect(logs.filter((l) => /memory-only/.test(l))).toEqual([`gc-mcp: reply state is memory-only: the disk is full (ENOSPC) writing reply-state.json`]);
  fail.heal();
  const third = m.create("owner", "s3", f.now());
  expect(m.persistent).toBe(true);
  expect(m.lastError).toBeUndefined();
  expect(logs.filter((l) => /saved again/.test(l))).toEqual(["gc-mcp: reply state is saved again"]);
  expect(logs).toHaveLength(2);
  const restored = new SendMarkers({ file: f.file, now: f.now });
  for (const h of [first, second, third]) expect(restored.resolve("owner", h)).toBeDefined();
});

it("does not cancel open waits on a failed save", () => {
  const f = fixture(), m = new SendMarkers({ file: f.file, now: f.now });
  const h = m.create("owner", "s1", f.now());
  let cancelled = 0;
  m.watchCancellation("owner", h, () => { cancelled++; });
  failRenames(f.file);
  m.create("owner", "s2", f.now());
  m.noteRunning("owner", h);
  expect(cancelled).toBe(0);
  expect(m.cancelWait("owner", h)).toBe(true);   // a real cancellation still notifies, saved or not
  expect(cancelled).toBe(1);
});

it("reads never throw on a failed save and retry at most once per interval", () => {
  const f = fixture(), m = new SendMarkers({ file: f.file, now: f.now, ttlMs: 1000, saveRetryMs: 30_000 });
  const a = m.create("owner", "s1", f.now());
  const fail = failRenames(f.file);
  f.advance(1001);                                  // a is expired: the read's prune wants to save
  expect(() => m.resolve("owner", a)).not.toThrow();
  expect(m.resolve("owner", a)).toBeUndefined();    // expiry applied in memory
  const after = fail.calls();
  for (let i = 0; i < 10; i++) { m.openFor(["owner"], 5); m.get("owner", "s1"); }
  expect(fail.calls()).toBe(after);                 // throttled
  f.advance(30_000);
  m.openFor(["owner"], 5);
  expect(fail.calls()).toBe(after + 1);
  fail.heal(); f.advance(30_000);
  m.openFor(["owner"], 5);
  expect(m.persistent).toBe(true);
  expect(logs.filter((l) => /memory-only/.test(l))).toHaveLength(1);
});

it("still fails closed when the file cannot be LOADED (corrupt or wrong mode)", () => {
  const f = fixture();
  fs.writeFileSync(f.file, "{not json", { mode: 0o600 });
  expect(() => new SendMarkers({ file: f.file, now: f.now })).toThrow(ReplyStateError);
  fs.writeFileSync(f.file, JSON.stringify({ version: 1, handles: [] })); fs.chmodSync(f.file, 0o644);
  expect(() => new SendMarkers({ file: f.file, now: f.now })).toThrow(ReplyStateError);
});

it("starts while the state directory is unwritable, in memory-only mode, and recovers", () => {
  const f = fixture();
  const writer = new SendMarkers({ file: f.file, now: f.now, ttlMs: 1000 });
  writer.create("owner", "s1", f.now());
  f.advance(1001);                                  // the saved handle is expired at the next start
  const fail = failRenames(f.file, "EACCES");
  const m = new SendMarkers({ file: f.file, now: f.now, ttlMs: 1000 });   // constructor prune cannot save; must not throw
  expect(m.persistent).toBe(false);
  const j = new SendJournal(f.jfile, f.now);
  expect(j.lookup("c", "x", "y")).toBeUndefined();
  fail.heal();
  m.create("owner", "s2", f.now());
  expect(m.persistent).toBe(true);
});

const entry = (n: string, since: number, expiresAt: number) => ({ digest: n.repeat(64).slice(0, 64), requestDigest: "b".repeat(64), client: "c", operation: "submit" as const, session: "s1", key: "11111111-1111-4111-8111-111111111111", handle: "h11111111-1111-4111-8111-111111111111", since, expiresAt });

it("journal begin refuses on a failed save and rolls back; every other method keeps memory and never throws", () => {
  const f = fixture(), j = new SendJournal(f.jfile, f.now);
  const fail = failRenames(f.jfile);
  let err: unknown;
  try { j.begin(entry("a", f.now(), f.now() + 60000)); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(ReplyStateError);
  expect(err).toMatchObject({ code: "ENOSPC", reason: "the disk is full", unsaved: true });
  expect(j.lookup("c", "a".repeat(64), "b".repeat(64))).toBeUndefined();   // rolled back
  fail.heal();
  j.begin(entry("a", f.now(), f.now() + 60000));
  const f2 = failRenames(f.jfile);
  expect(() => j.finish("c", "a".repeat(64), "unknown")).not.toThrow();
  expect(j.lookup("c", "a".repeat(64), "b".repeat(64))?.outcome).toBe("unknown");   // a later repeat still sees the unknown outcome
  expect(j.unresolved("c", "b".repeat(64))).toBe(true);
  expect(() => j.drop("c", "a".repeat(64))).not.toThrow();
  expect(j.lookup("c", "a".repeat(64), "z".repeat(64))).toBeUndefined();
  f2.heal();
});

it("journal reads never throw when an expired entry cannot be pruned to disk", () => {
  const f = fixture(), j = new SendJournal(f.jfile, f.now);
  j.begin(entry("a", f.now(), f.now() + 1000));
  failRenames(f.jfile);
  f.advance(2000);
  expect(() => j.lookup("c", "a".repeat(64), "b".repeat(64))).not.toThrow();
  expect(() => j.unresolved("c", "b".repeat(64))).not.toThrow();
  expect(() => j.spawnRetry("c", "b".repeat(64), 0)).not.toThrow();
});

it("journal logs once on entering degraded mode and once on recovery", () => {
  const f = fixture(), j = new SendJournal(f.jfile, f.now);
  j.begin(entry("a", f.now(), f.now() + 60000));
  const fail = failRenames(f.jfile);
  for (let i = 0; i < 5; i++) j.finish("c", "a".repeat(64), "unknown");
  fail.heal();
  j.finish("c", "a".repeat(64), "accepted", "req-1");
  expect(logs).toEqual(["gc-mcp: send journal is memory-only: the disk is full (ENOSPC) writing send-journal.json", "gc-mcp: send journal is saved again"]);
});

// A7: a failed OAuth state save must not consume the old refresh token or look like token reuse.
import { OwnerApprovalProvider, hashPassphrase } from "../src/oauth.js";
it("a refresh whose state cannot be saved fails retryably, keeps the old token valid, and the retry works once the disk is back", async () => {
  const f = fixture(), stateFile = path.join(f.dir, "oauth-state.json");
  const p = new OwnerApprovalProvider({ resource: new URL("https://x.example/mcp"), ownerHash: hashPassphrase("pw"), staticClientId: "cid", stateFile });
  const client = { client_id: "cid", redirect_uris: [] } as never;
  const first = (p as unknown as { issue: (c: string, s: string[], f: string) => { refresh_token: string; access_token: string } }).issue("cid", ["gc:read"], "fam1");
  const fail = failRenames(stateFile);
  await expect(p.exchangeRefreshToken(client, first.refresh_token)).rejects.toMatchObject({ errorCode: "temporarily_unavailable" });
  await expect(p.exchangeRefreshToken(client, first.refresh_token)).rejects.toMatchObject({ errorCode: "temporarily_unavailable" });   // still the same retryable answer, not "reuse detected"
  fail.heal();
  const second = await p.exchangeRefreshToken(client, first.refresh_token);
  expect(second.refresh_token).toBeTruthy();
  expect(second.refresh_token).not.toBe(first.refresh_token);
  await expect(p.exchangeRefreshToken(client, first.refresh_token)).rejects.toMatchObject({ errorCode: "invalid_grant" });   // rotation is real once saved
  expect(logs.filter((l) => /oauth state is memory-only/.test(l))).toHaveLength(1);
});

// A8: a task store save failure keeps the task in memory; wait_for_reply never becomes a protocol error.
import { GcTaskStore } from "../src/tasks.js";
it("creating a task while its state cannot be saved keeps it in memory, does not throw, and saves again later", async () => {
  const f = fixture(), file = path.join(f.dir, "tasks.json");
  const store = new GcTaskStore({ file, now: f.now, probe: async () => ({ state: "working", message: "still going" }) });
  const fail = failRenames(file);
  const task = await store.create({ context: { kind: "reply", handle: "h11111111-1111-4111-8111-111111111111", client: "c", principal: "p", ack: "on it" }, ttlMs: 60_000, principal: "p" } as never);
  expect(task.status).toBe("working");
  expect((await store.get(task.taskId, { principal: "p" }))?.status).toBe("working");   // served from memory; no orphan, no protocol error
  expect(logs.filter((l) => /task state is memory-only/.test(l))).toHaveLength(1);
  fail.heal();
  await store.cancel(task.taskId, { principal: "p" });
  expect(logs.filter((l) => /task state is saved again/.test(l))).toHaveLength(1);
  expect(JSON.parse(fs.readFileSync(file, "utf8")).tasks[0].status).toBe("cancelled");
});

// B1: a directory fsync that fails AFTER the rename must not leave memory and disk disagreeing.
it("a failed directory fsync after the rename commits the refresh rotation: new tokens are returned and a restart keeps the person signed in", async () => {
  const f = fixture(), stateFile = path.join(f.dir, "oauth-state.json");
  const mk = () => new OwnerApprovalProvider({ resource: new URL("https://x.example/mcp"), ownerHash: hashPassphrase("pw"), staticClientId: "cid", stateFile });
  const p = mk();
  const client = { client_id: "cid", redirect_uris: [] } as never;
  const first = (p as unknown as { issue: (c: string, s: string[], f: string) => { refresh_token: string } }).issue("cid", ["gc:read"], "fam1");
  const real = fs.fsyncSync;
  const spy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => { if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("EIO"), { code: "EIO" }); return real(fd); });
  const second = await p.exchangeRefreshToken(client, first.refresh_token);   // the rename happened, so the rotation is committed, not a retryable error
  spy.mockRestore();
  expect(second.refresh_token).toBeTruthy();
  expect(logs.filter((l) => /oauth-state.json was saved but its directory could not be synced: a disk error \(EIO\)/.test(l))).toHaveLength(1);
  const restarted = mk();                                                       // a restart loads what is on disk
  const third = await restarted.exchangeRefreshToken(client, second.refresh_token);
  expect(third.refresh_token).toBeTruthy();                                     // the client's NEW token works: not signed out
});

it("a failure before the rename still throws and leaves the old file", () => {
  const f = fixture(), file = path.join(f.dir, "x.json");
  savePrivateJson(file, { v: 1 });
  failRenames(file, "ENOSPC");
  expect(() => savePrivateJson(file, { v: 2 })).toThrow(ReplyStateError);
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ v: 1 });
});
