// F1/F2 (gcw-e2p74, round 7): directories recreated while running are made durable before a send, and the audit lines for an unsaved revocation are not repeated.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient } from "../src/gc-client.js";
import { AuditLog } from "../src/audit.js";
import { SendMarkers, WriteGate, WRITE_SCOPE } from "../src/writes.js";
import { ensurePrivateDir, isAtOrAbove, savePrivateJson } from "../src/private-json.js";
import { OwnerApprovalProvider, hashPassphrase } from "../src/oauth.js";

const dirs: string[] = [];
let logs: string[];
beforeEach(() => { logs = []; vi.spyOn(console, "error").mockImplementation((m: unknown) => { logs.push(String(m)); }); });
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const A = { client: "Phone", principal: "oauth-a", scopes: [WRITE_SCOPE] };
const tmp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc-dirs-"))); dirs.push(d); return d; };

/** Records which directories are fsynced, in order, and fails the fsync of those in `failing` while it is non-empty. */
function watchSyncs(failing: Set<string> = new Set(), code = "EIO") {
  const real = fs.fsyncSync, order: string[] = [];
  const fdDir = new Map<number, string>();
  const realOpen = fs.openSync;
  vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => { const fd = (realOpen as (...a: unknown[]) => number)(p, ...rest); try { if (fs.fstatSync(fd).isDirectory()) fdDir.set(fd, String(p)); } catch { /* ignore */ } return fd; }) as typeof fs.openSync);
  const realClose = fs.closeSync;
  vi.spyOn(fs, "closeSync").mockImplementation((fd) => { fdDir.delete(fd); return realClose(fd); });
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    const d = fdDir.get(fd);
    if (d !== undefined) { order.push(d); if (failing.has(d)) throw Object.assign(new Error(code), { code }); }
    return real(fd);
  });
  return { order };
}

function world(root: string) {
  const journalFile = path.join(root, "a", "b", "state", "send-journal.json"), markerFile = path.join(root, "a", "b", "state", "reply-state.json");
  let posts = 0;
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "test", fetchImpl: (async (_u: string, init: RequestInit) => {
    if (init.method === "POST") { posts++; return new Response(JSON.stringify({ status: "accepted", request_id: "req-1" }), { status: 202 }); }
    return new Response(JSON.stringify({ total: 1, items: [{ id: "s1", alias: "agent", running: true }] }));
  }) as typeof fetch });
  const gate = new WriteGate(gc, { enabled: true, journalFile, replayWindowMs: 60000 }, () => {}, Date.now, new SendMarkers({ file: markerFile }));
  return { gate, posts: () => posts, stateDir: path.dirname(journalFile) };
}

it("F1: a state dir removed while running (two levels deep) and a parent fsync that fails refuse the send; the next one too; after heal it POSTs exactly once", async () => {
  const root = tmp(), w = world(root);
  expect((await w.gate.submit(A, "agent", "warm up")).structured.sent).toBe(true);   // creates a/b/state
  const posts0 = w.posts();
  fs.rmSync(path.join(root, "a"), { recursive: true, force: true });
  const failing = new Set([root]);                                                    // the parent of the first recreated level ("a")
  const watch = watchSyncs(failing);
  const one = await w.gate.submit(A, "agent", "after the dir vanished");
  expect(one.structured).toMatchObject({ sent: false, reason: "state_unsaved" });
  expect(w.posts()).toBe(posts0);
  const two = await w.gate.submit(A, "agent", "after the dir vanished");             // the directories exist now, but the entry stays pending (first trap)
  expect(two.structured).toMatchObject({ sent: false, reason: "state_unsaved" });
  expect(w.posts()).toBe(posts0);
  failing.clear();
  const ok = await w.gate.submit(A, "agent", "after the dir vanished");
  expect(ok.structured.sent).toBe(true);
  expect(w.posts()).toBe(posts0 + 1);
  expect(watch.order).toContain(root);
});

it("F1: the same when another writer (the audit log) recreated the directory first (second trap)", async () => {
  const root = tmp(), w = world(root);
  await w.gate.submit(A, "agent", "warm up");
  const posts0 = w.posts();
  fs.rmSync(path.join(root, "a"), { recursive: true, force: true });
  const failing = new Set([root]);
  watchSyncs(failing);
  new AuditLog(path.join(w.stateDir, "audit.jsonl"));                                 // creates a/b/state through the same helper, before any strict save
  const r = await w.gate.submit(A, "agent", "after the dir vanished");
  expect(r.structured).toMatchObject({ sent: false, reason: "state_unsaved" });
  expect(w.posts()).toBe(posts0);
  failing.clear();
  expect((await w.gate.submit(A, "agent", "after the dir vanished")).structured.sent).toBe(true);
  expect(w.posts()).toBe(posts0 + 1);
});

it("F1: with no fault, the parent of every newly created level is fsynced before the save returns (and so before a POST)", () => {
  const root = tmp(), file = path.join(root, "x", "y", "z", "s.json");
  const watch = watchSyncs();
  savePrivateJson(file, { v: 1 }, { durable: true });
  const idx = (d: string) => watch.order.indexOf(d);
  for (const parent of [root, path.join(root, "x"), path.join(root, "x", "y")]) expect(idx(parent), parent).toBeGreaterThanOrEqual(0);   // parents of x, y, z
  expect(idx(path.join(root, "x", "y", "z"))).toBeGreaterThanOrEqual(0);                                                                // the file's own directory
  savePrivateJson(file, { v: 2 }, { durable: true });                                                                                     // nothing pending any more
  const before = watch.order.length;
  savePrivateJson(file, { v: 3 }, { durable: true });
  expect(watch.order.slice(before)).toEqual([path.join(root, "x", "y", "z")]);
});

it("F1: a tolerant save never fails because of a pending parent, keeps it pending, and a later strict save still syncs it", () => {
  const root = tmp(), file = path.join(root, "p", "q", "s.json");
  const failing = new Set([root]);
  watchSyncs(failing);
  ensurePrivateDir(path.dirname(file));
  expect(() => savePrivateJson(file, { v: 1 })).not.toThrow();                        // tolerant: warns, does not throw
  expect(() => savePrivateJson(file, { v: 2 }, { durable: true })).toThrow(/could not be saved/);
  failing.clear();
  expect(() => savePrivateJson(file, { v: 3 }, { durable: true })).not.toThrow();
});

it("F1: a parent sync failure after the rename is visible, so an OAuth rotation stays committed", () => {
  const root = tmp(), file = path.join(root, "m", "s.json");
  watchSyncs(new Set([root]));
  let err: unknown;
  try { savePrivateJson(file, { v: 1 }, { durable: true }); } catch (e) { err = e; }
  expect(err).toMatchObject({ unsaved: true, visible: true });
});

// F2
it("F2: replaying one used refresh token three times while the disk fails writes one 'not yet saved' line and, after the heal, one 'revoked' line; REVOKE_ALL gets its own", async () => {
  const root = tmp(), stateFile = path.join(root, "oauth-state.json"), events: string[] = [];
  const p = new OwnerApprovalProvider({ resource: new URL("https://x.example/mcp"), ownerHash: hashPassphrase("pw"), staticClientId: "cid", stateFile, onEvent: (n) => events.push(n) });
  const client = { client_id: "cid", redirect_uris: [] } as never;
  const issue = (p as unknown as { issue: (c: string, s: string[], f: string) => { refresh_token: string } }).issue.bind(p);
  const first = issue("cid", ["gc:read"], "fam1");
  const second = await p.exchangeRefreshToken(client, first.refresh_token);
  void second;
  const real = fs.renameSync;
  const spy = vi.spyOn(fs, "renameSync").mockImplementation((a, b) => { if (String(b) === stateFile) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); return real(a, b); });
  for (let i = 0; i < 3; i++) await expect(p.exchangeRefreshToken(client, first.refresh_token)).rejects.toMatchObject({ errorCode: "invalid_grant" });   // reuse, three times
  p.revokeAll();                                                                       // during the unsaved family revocation
  spy.mockImplementation(real);
  expect(p.revocationSaved()).toBe(false);                                             // throttled: the interval has not passed
  const wait = (p as unknown as { lastRevocationTry: number }); wait.lastRevocationTry = -Infinity;
  expect(p.revocationSaved()).toBe(true);
  expect(events.filter((e) => /not yet saved/.test(e))).toEqual(["refresh token REUSE detected, family revoked in memory, not yet saved", "ALL tokens revoked in memory, not yet saved"]);
  expect(events.filter((e) => e === "refresh token REUSE detected, family revoked")).toHaveLength(1);
  expect(events.filter((e) => e === "ALL tokens revoked")).toHaveLength(1);
});

it("F1: the 'is at or above' test handles the root and does not confuse siblings with a shared prefix", () => {
  expect(isAtOrAbove("/", "/data")).toBe(true);            // a directory created directly under / : its parent is "/"
  expect(isAtOrAbove("/", "/")).toBe(true);
  expect(isAtOrAbove("/a/b", "/a/b")).toBe(true);
  expect(isAtOrAbove("/a/b", "/a/b/c/d")).toBe(true);
  expect(isAtOrAbove("/a/b", "/a/bc")).toBe(false);
  expect(isAtOrAbove("/a/b", "/a")).toBe(false);
  expect(isAtOrAbove("/a/b", "/x")).toBe(false);
});

it("F1: a directory created directly under the root has the root itself synced (mocked; nothing is written under /)", () => {
  const synced: string[] = [];
  vi.spyOn(fs, "mkdirSync").mockImplementation((() => "/gcmcp-rootdir") as never);
  vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike) => { synced.push(String(p)); return 99; }) as never);
  vi.spyOn(fs, "fsyncSync").mockImplementation(() => {});
  vi.spyOn(fs, "closeSync").mockImplementation(() => {});
  vi.spyOn(fs, "writeFileSync").mockImplementation(() => {});
  vi.spyOn(fs, "renameSync").mockImplementation(() => {});
  vi.spyOn(fs, "unlinkSync").mockImplementation(() => {});
  savePrivateJson("/gcmcp-rootdir/s.json", { v: 1 }, { durable: true });
  expect(synced).toContain("/");                              // the parent of /gcmcp-rootdir
});

// H4
it("H4 (a): a mkdir -p that creates the first level and then fails still owes that level's parent a sync", () => {
  const root = tmp(), file = path.join(root, "a", "b", "s.json");
  const realMkdir = fs.mkdirSync;
  vi.spyOn(fs, "mkdirSync").mockImplementationOnce(((p: fs.PathLike, o?: unknown) => { realMkdir(path.join(root, "a")); throw Object.assign(new Error("EACCES"), { code: "EACCES" }); }) as never);
  expect(() => savePrivateJson(file, { v: 1 }, { durable: true })).toThrow();        // the failed mkdir: a exists, a/b does not
  const watch = watchSyncs();
  savePrivateJson(file, { v: 2 });                                                    // tolerant: no ancestor walk, so only the recorded pending parent can put root in the order
  expect(watch.order).toContain(root);                                                // the parent of "a" was recorded before the mkdir and is synced now
});

it("H4 (b): a directory another process created is not trusted: the first strict save fsyncs its owned ancestors, and a failure there fails the save", () => {
  const root = tmp(), dir = path.join(root, "x", "y");
  fs.mkdirSync(dir, { recursive: true });                                             // created elsewhere: nothing is pending
  const file = path.join(dir, "s.json");
  const failing = new Set([path.join(root, "x")]);
  watchSyncs(failing);
  expect(() => savePrivateJson(file, { v: 1 }, { durable: true })).toThrow(/could not be saved/);
  failing.clear();
  vi.restoreAllMocks(); vi.spyOn(console, "error").mockImplementation(() => {});
  const watch = watchSyncs();
  savePrivateJson(file, { v: 2 }, { durable: true });                                 // the failed ancestor sync was not remembered as done
  expect(watch.order).toEqual(expect.arrayContaining([path.join(root, "x"), root]));
  const before = watch.order.length;
  savePrivateJson(file, { v: 3 }, { durable: true });                                 // once per directory
  expect(watch.order.slice(before)).toEqual([dir]);
});

it("H4 (restart): a fresh process (module instance) syncs the existing ancestors again", async () => {
  const root = tmp(), dir = path.join(root, "p", "q");
  const file = path.join(dir, "s.json");
  savePrivateJson(file, { v: 1 }, { durable: true });
  vi.resetModules();
  const fresh = await import("../src/private-json.js");
  const watch = watchSyncs();
  fresh.savePrivateJson(file, { v: 2 }, { durable: true });
  expect(watch.order).toEqual(expect.arrayContaining([path.join(root, "p"), root]));
});

it("H4 (review): the same device and inode with a different creation time is a new directory", () => {
  const root = tmp(), dir = path.join(root, "r", "s"), file = path.join(dir, "f.json");
  fs.mkdirSync(dir, { recursive: true });
  savePrivateJson(file, { v: 1 }, { durable: true });                                  // ancestors synced once for this identity
  const realStat = fs.statSync;
  const st = realStat(dir);
  vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, o?: unknown) => {
    const r = (realStat as (...a: unknown[]) => fs.Stats)(p, o);
    return String(p) === dir ? Object.assign(Object.create(Object.getPrototypeOf(r)), r, { dev: st.dev, ino: st.ino, birthtimeMs: st.birthtimeMs + 1000 }) : r;   // recreated: same inode number, later birth
  }) as typeof fs.statSync);
  const watch = watchSyncs();
  savePrivateJson(file, { v: 2 }, { durable: true });
  expect(watch.order).toEqual(expect.arrayContaining([path.join(root, "r"), root]));   // treated as new: its ancestors are synced again
});

// K1, K2
it("K1: a pending parent this user can neither read nor write is dropped, so strict saves recover with no restart", () => {
  const root = tmp(), file = path.join(root, "locked", "d", "s.json");
  ensurePrivateDir(path.dirname(file));                                               // records root and root/locked as owed
  const realOpen = fs.openSync;
  vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
    if (String(p) === root) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return (realOpen as (...a: unknown[]) => number)(p, ...rest);
  }) as typeof fs.openSync);
  expect(() => savePrivateJson(file, { v: 1 }, { durable: true })).not.toThrow();    // on EACCES the entry is dropped, not owed forever
  expect(() => savePrivateJson(file, { v: 2 }, { durable: true })).not.toThrow();
});

it("K2: an owned existing ancestor on a filesystem that rejects directory fsync (EINVAL, ENOTSUP) is skipped; EIO still fails the save", () => {
  for (const code of ["EINVAL", "ENOTSUP"]) {
    const root = tmp(), file = path.join(root, "x", "y", "s.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fail = watchSyncs(new Set([path.join(root, "x")]), code);
    expect(() => savePrivateJson(file, { v: 1 }, { durable: true }), code).not.toThrow();
    vi.restoreAllMocks(); vi.spyOn(console, "error").mockImplementation(() => {});
    void fail;
  }
  const root = tmp(), file = path.join(root, "x", "y", "s.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  watchSyncs(new Set([path.join(root, "x")]), "EIO");
  expect(() => savePrivateJson(file, { v: 1 }, { durable: true })).toThrow(/could not be saved/);
});
