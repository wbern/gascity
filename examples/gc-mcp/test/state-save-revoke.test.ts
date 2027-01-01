// E1 (gcw-e2p74): a revocation is never reported as done before it is durably saved. The kill switch (REVOKE_ALL) and /revoke keep memory revoked, keep the file or
// answer retryably until the save works, retry at most every 30 s, and never revoke (or audit) twice for one episode.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { boot, CB, CLAUDE, type Booted } from "./fixtures/e2e.js";

const booted: Booted[] = [];
let logs: string[];
beforeEach(() => { logs = []; vi.spyOn(console, "error").mockImplementation((m: unknown) => { logs.push(String(m)); }); });
afterEach(() => { vi.restoreAllMocks(); while (booted.length) { const b = booted.pop()!; b.close(); } });

const clock = { t: Date.now() };
const start = async (dir?: string) => { const s = await boot({ now: () => clock.t, writes: { enabled: true } }, dir); booted.push(s); return s; };
/** Every save of the OAuth state file fails before the rename (mode "rename") or only its directory sync fails after it (mode "dirsync"). */
function breakState(dir: string, mode: "rename" | "dirsync") {
  const state = path.join(dir, "state.json"), realRename = fs.renameSync, realSync = fs.fsyncSync;
  let attempts = 0;
  const r = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (mode === "rename" && String(to) === state) { attempts++; throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); } if (mode === "dirsync" && String(to) === state) attempts++; return realRename(from, to); });
  const f = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => { if (mode === "dirsync" && fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("EIO"), { code: "EIO" }); return realSync(fd); });
  return { attempts: () => attempts, heal: () => { r.mockImplementation(realRename); f.mockImplementation(realSync); } };
}
const status = async (s: Booted, token?: string) => (await fetch(s.res, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status;
const touchRevoke = (dir: string, when: number) => { const f = path.join(dir, "REVOKE_ALL"); fs.rmSync(f, { force: true }); fs.writeFileSync(f, ""); fs.utimesSync(f, when / 1000, when / 1000); return f; };
const notes = (s: Booted) => s.audit().map((e) => String(e.note ?? "")).filter((n) => /ALL tokens/.test(n));

for (const mode of ["rename", "dirsync"] as const) {
  it(`kill switch with a failing save (${mode}): the token dies at once, the file stays, and a restart still revokes`, async () => {
    const s = await start(); clock.t += 1;
    const { token } = await s.login(CLAUDE, CB, "gc:read");
    expect(await status(s, token.access_token)).toBe(200);
    const broken = breakState(s.dir, mode);
    const rv = touchRevoke(s.dir, clock.t);
    expect(await status(s, token.access_token)).toBe(401);       // revoked in memory at once
    expect(fs.existsSync(rv)).toBe(true);                        // and the file stays: not durably saved
    expect(notes(s)).toEqual(["ALL tokens revoked in memory, not yet saved"]);
    s.stop(); broken.heal();
    const again = await start(s.dir);                            // a restart on the same files, fault cleared
    expect((await again.refresh(CLAUDE, token.refresh_token)).access_token).toBeUndefined();   // the old refresh token is rejected: the file was applied again
  });
}

it("heal: the file is removed once saved, a token issued afterwards survives, and there is exactly one audit line per state", async () => {
  const s = await start(); clock.t += 1;
  const { token } = await s.login(CLAUDE, CB, "gc:read");
  const broken = breakState(s.dir, "rename");
  const rv = touchRevoke(s.dir, clock.t);
  await status(s, token.access_token);
  broken.heal();
  clock.t += 31_000;
  await status(s);                                              // the next request retries, saves, removes the file
  expect(fs.existsSync(rv)).toBe(false);
  const fresh = (await s.login(CLAUDE, CB, "gc:read")).token;
  expect(await status(s, fresh.access_token)).toBe(200);        // not revoked again
  expect(await status(s, fresh.access_token)).toBe(200);
  expect(notes(s)).toEqual(["ALL tokens revoked in memory, not yet saved", "ALL tokens revoked"]);
});

it("100 unauthenticated requests while degraded make at most one save attempt per interval", async () => {
  const s = await start(); clock.t += 1;
  await s.login(CLAUDE, CB, "gc:read");
  const broken = breakState(s.dir, "rename");
  touchRevoke(s.dir, clock.t);
  await status(s);                                              // the episode starts: one attempt
  const first = broken.attempts();
  for (let i = 0; i < 100; i++) await status(s);
  expect(broken.attempts()).toBe(first);                        // throttled
  clock.t += 30_000;
  for (let i = 0; i < 100; i++) await status(s);
  expect(broken.attempts()).toBe(first + 1);                    // one more, after the interval
});

it("touching the file again starts a new episode; a failing unlink does not revoke again", async () => {
  const s = await start(); clock.t += 1;
  const a = (await s.login(CLAUDE, CB, "gc:read")).token;
  touchRevoke(s.dir, clock.t);
  await status(s);
  expect(await status(s, a.access_token)).toBe(401);
  const b = (await s.login(CLAUDE, CB, "gc:read")).token;
  expect(await status(s, b.access_token)).toBe(200);            // the file is gone: nothing revokes b
  touchRevoke(s.dir, clock.t + 5_000);                          // the owner touches it again
  await status(s);
  expect(await status(s, b.access_token)).toBe(401);            // a new episode revoked again
  // a failing unlink: applied once, never again for the same file identity
  const c = (await s.login(CLAUDE, CB, "gc:read")).token;
  const realUnlink = fs.unlinkSync;
  vi.spyOn(fs, "unlinkSync").mockImplementation((p) => { if (String(p).endsWith("REVOKE_ALL")) throw Object.assign(new Error("EPERM"), { code: "EPERM" }); return realUnlink(p); });
  touchRevoke(s.dir, clock.t + 10_000);
  await status(s);
  const d = (await s.login(CLAUDE, CB, "gc:read")).token;
  for (let i = 0; i < 3; i++) expect(await status(s, d.access_token)).toBe(200);   // d survives: the same file is not applied again
  expect(logs.filter((l) => /REVOKE_ALL could not be removed/.test(l))).toHaveLength(1);
  void c;
});

it("/revoke while the save fails is retryable every time, and succeeds after the heal", async () => {
  const s = await start(); clock.t += 1;
  const { token } = await s.login(CLAUDE, CB, "gc:read");
  const broken = breakState(s.dir, "rename");
  const revoke = async () => { const r = await fetch(`${s.base}/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: CLAUDE, token: token.refresh_token }) }); return { status: r.status, body: await r.json() as Record<string, unknown> }; };
  const one = await revoke();
  expect(one.body.error).toBe("temporarily_unavailable");
  const two = await revoke();                                    // the record is already gone from memory: still not a success
  expect(two.body.error).toBe("temporarily_unavailable");
  expect(await status(s, token.access_token)).toBe(401);         // revoked in memory throughout
  broken.heal(); clock.t += 31_000;
  const three = await revoke();
  expect(three.status).toBe(200);
  expect(s.audit().map((e) => String(e.note ?? "")).filter((n) => /token family/.test(n))).toEqual(["token family revoked in memory, not yet saved", "token family revoked by client"]);
});

it("H2: a family revoked by reuse detection while the save fails is retried by an unrelated request, so a restart does not bring the token back", async () => {
  const s = await start(); clock.t += 1;
  const { token } = await s.login(CLAUDE, CB, "gc:read");
  const second = await s.refresh(CLAUDE, token.refresh_token);                    // rotates: second.refresh_token is the family's live token
  expect(second.refresh_token).toBeTruthy();
  const broken = breakState(s.dir, "rename");
  await s.refresh(CLAUDE, token.refresh_token);                                   // the old one again: reuse, the family is revoked in memory, the save fails
  broken.heal();
  clock.t += 31_000;
  await status(s);                                                                // any unrelated request retries the save
  s.stop();
  const again = await start(s.dir);                                               // a restart on the same files
  expect((await again.refresh(CLAUDE, second.refresh_token)).access_token).toBeUndefined();
});

it("J2: if the revocation saves but its audit line is dropped, touching REVOKE_ALL again writes the line once the audit log works", async () => {
  const s = await start(); clock.t += 1;
  await s.login(CLAUDE, CB, "gc:read");
  const real = fs.appendFileSync;
  let auditDown = true;
  vi.spyOn(fs, "appendFileSync").mockImplementation(((f: fs.PathOrFileDescriptor, d: string | Uint8Array, o?: fs.WriteFileOptions) => {
    if (auditDown && String(f).endsWith("audit.jsonl")) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    return real(f, d, o);
  }) as typeof fs.appendFileSync);
  const rv = touchRevoke(s.dir, clock.t);
  await status(s);
  expect(fs.existsSync(rv)).toBe(false);                      // the revocation itself was saved and the file consumed
  expect(notes(s)).toEqual([]);                               // but no audit line says so
  expect(logs.filter((l) => /audit log is not being written/.test(l))).toHaveLength(1);
  auditDown = false;
  touchRevoke(s.dir, clock.t + 5_000);                        // touch it again: a new episode
  await status(s);
  expect(notes(s)).toEqual(["ALL tokens revoked"]);
});
