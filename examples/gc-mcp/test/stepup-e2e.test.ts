// Step-up ON, end to end through real OAuth grants: the elevation follows (client id, token family), refresh keeps it
// without extending the hard cap, and every write tool is refused until the owner says a valid code.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { boot, CB, CLAUDE, digestTools, GPT, GPT_CB, type Booted } from "./fixtures/e2e.js";
import { LOCKED_WRITE_HINT } from "../src/stepup-tools.js";
import { totp, LOCKED_SEND_TEXT } from "../src/stepup.js";

const SECRET = Buffer.from("0123456789abcdefghij");
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const STEPUP_TOOLS = ["unlock", "lock_now", "unlock_status"];
const WRITES_ON_WRITE_BASELINE = "1d25ff8edc2442fc0d83fa2f234d03d6477071f999c2aa918f98df3a130fbbed";   // test/stepup-flag-off.test.ts

let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; });
async function start() {
  let t = T0;
  s = await boot({ writes: { enabled: true }, stepup: { secret: SECRET }, now: () => t, callsPerMinute: 1000 });
  const code = () => totp(SECRET, Math.floor(t / 1000));
  return { s, code, adv: (ms: number) => { t += ms; }, nextStep: () => { t += 30_000; } };
}
const text = (r: { content: { text: string }[] }) => r.content[0].text;

describe("step-up ON: tool listing", () => {
  it("a gc:write token also sees unlock, lock_now and unlock_status; every other tool is byte-identical to the step-up-off baseline", async () => {
    const { s } = await start();
    const { token } = await s.login(CLAUDE, CB, "gc:read gc:write");
    const tools = await s.tools(token.access_token);
    const names = tools.map((t: any) => t.name);
    for (const n of STEPUP_TOOLS) expect(names).toContain(n);
    // Eligible write descriptions carry the lock hint when step-up is enabled.
    const writes = tools.filter((t: any) => t.annotations?.destructiveHint === true);
    expect(writes.length).toBeGreaterThan(0);
    for (const t of writes) expect(t.description, t.name).toMatch(new RegExp(`${LOCKED_WRITE_HINT.replace(/[.?]/g, "\\$&")}$`));
    // gcw-lfhh4: spawn_session is a write tool listed whenever writes are on; it carries the hint above, and the baseline predates it.
    const unhinted = tools.filter((t: any) => !STEPUP_TOOLS.includes(t.name) && t.name !== "spawn_session").map((t: any) => (t.description?.endsWith(LOCKED_WRITE_HINT) ? { ...t, description: t.description.slice(0, -LOCKED_WRITE_HINT.length) } : t));
    expect(digestTools(unhinted)).toBe(WRITES_ON_WRITE_BASELINE);
    const unlock = tools.find((t: any) => t.name === "unlock");
    expect(unlock.annotations.readOnlyHint).toBeUndefined();
    expect(unlock.description).toMatch(/confirm writes unlocked on unlocked:true or status unlocked/i);
    expect(unlock.description).toMatch(/writes are locked now and the earlier result is unknown/i);
    expect(tools.find((t: any) => t.name === "unlock_status").annotations.readOnlyHint).toBe(true);
  });
  it("a read-only token sees none of them and cannot call them", async () => {
    const { s, code } = await start();
    const { token } = await s.login(CLAUDE, CB, "gc:read");
    const names = (await s.tools(token.access_token)).map((t: any) => t.name);
    for (const n of STEPUP_TOOLS) expect(names).not.toContain(n);
    const r = await s.rpc(token.access_token, "tools/call", { name: "unlock", arguments: { code: code() } });
    expect(!!(r.error || r.result?.isError)).toBe(true);
  });
});

describe("step-up ON: the unlock lifecycle", () => {
  it("Given a locked server, When a write is attempted, Then it is refused plainly, nothing is POSTed and it is audited", async () => {
    const { s } = await start();
    const { token } = await s.login(CLAUDE, CB, "gc:read gc:write");
    const r = await s.call(token.access_token, "send_to_session", { session: "mayor", text: "hello" });
    expect(text(r)).toMatch(/^Not sent: writes are locked\./);
    expect(r.structuredContent).toMatchObject({ sent: false, reason: "not_unlocked" });
    const m = await s.call(token.access_token, "mail_send", { to: "mayor", subject: "Hi" });
    expect(text(m)).toMatch(/^Not sent: writes are locked\./);
    const create = await s.call(token.access_token, "bead_create", { rig: "crm", title: "Check the build" });
    expect(text(create)).toMatch(/^Not run: writes are locked\./);
    expect(s.sup.posts()).toHaveLength(0);
    const a = s.audit();
    expect(a.filter((e) => e.note === "stepup write_refused_not_unlocked")).toHaveLength(3);
    expect(a.filter((e) => e.kind === "write").map((e) => e.result)).toEqual(["not_unlocked", "not_unlocked", "not_unlocked"]);
  });
  it("shows write lock state in session and city orientation reads", async () => {
    const { s, code } = await start();
    const { token } = await s.login(CLAUDE, CB, "gc:read gc:write");
    for (const name of ["list_sessions", "city_guide"]) {
      expect(text(await s.call(token.access_token, name, {}))).toContain("Writes are locked");
    }
    await s.call(token.access_token, "unlock", { code: code() });
    for (const name of ["list_sessions", "city_guide"]) {
      expect(text(await s.call(token.access_token, name, {}))).toContain("Writes unlocked");
    }
  });
  it("Given a spoken code, When unlock is called, Then writes go through, and the code never reaches the audit log", async () => {
    const { s, code } = await start();
    const { token } = await s.login(CLAUDE, CB, "gc:read gc:write");
    const c = code();
    const u = await s.call(token.access_token, "unlock", { code: c });
    expect(text(u)).toMatch(/^Unlocked/);
    expect(u.structuredContent).toMatchObject({ unlocked: true, idle_remaining_s: 1800, hard_remaining_s: 14400 });
    const r = await s.call(token.access_token, "send_to_session", { session: "mayor", text: "hello" });
    expect(r.structuredContent).toMatchObject({ sent: true });
    expect(s.sup.posts()).toHaveLength(1);
    const raw = fs.readFileSync(path.join(s.dir, "audit.jsonl"), "utf8");
    expect(raw).not.toContain(c);
    expect(s.audit().find((e) => e.tool === "unlock")).toMatchObject({ kind: "tool", ok: true });
    expect(s.audit().find((e) => e.tool === "unlock").args).toBeUndefined();
  });
  it("a wrong code and a replayed code are refused with plain words", async () => {
    const { s, code } = await start();
    const { token } = await s.login(CLAUDE, CB, "gc:read gc:write");
    const c = code();
    const wrong = String((Number(c) + 1) % 1e6).padStart(6, "0");
    expect(text(await s.call(token.access_token, "unlock", { code: wrong }))).toMatch(/not accepted/);
    expect((await s.call(token.access_token, "unlock", { code: c })).structuredContent.unlocked).toBe(true);
    const other = (await s.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token;
    const again = await s.call(other, "unlock", { code: c });
    expect(again.structuredContent).toMatchObject({ unlocked: false, reason: "replay" });
    expect(text(again)).toMatch(/already used/);
  });
  it("five wrong codes lock unlocking for everyone, and unlock_status says for how long", async () => {
    const { s, code } = await start();
    const claude = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const gpt = (await s.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token;
    const wrong = String((Number(code()) + 500_000) % 1e6).padStart(6, "0");
    for (let i = 0; i < 5; i++) await s.call(i % 2 ? claude : gpt, "unlock", { code: wrong });
    const r = await s.call(claude, "unlock", { code: code() });
    expect(r.structuredContent).toMatchObject({ unlocked: false, reason: "locked_out" });
    expect(text(r)).toMatch(/15 minutes/);
    expect((await s.call(gpt, "unlock_status", {})).structuredContent).toMatchObject({ state: "locked", unlock_blocked_s: 900 });
    expect(s.audit().filter((e) => e.note === "stepup unlock_locked_out")).toHaveLength(1);
  });
  it("a ChatGPT unlock does not unlock Claude", async () => {
    const { s, code } = await start();
    const claude = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const gpt = (await s.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token;
    expect((await s.call(gpt, "unlock", { code: code() })).structuredContent.unlocked).toBe(true);
    expect(text(await s.call(claude, "send_to_session", { session: "mayor", text: "x" }))).toBe(LOCKED_SEND_TEXT);
    expect((await s.call(gpt, "send_to_session", { session: "mayor", text: "x" })).structuredContent.sent).toBe(true);
  });
  it("a new grant (new token family) of the same client does not inherit the elevation", async () => {
    const { s, code } = await start();
    const first = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(first, "unlock", { code: code() });
    const second = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    expect(text(await s.call(second, "send_to_session", { session: "mayor", text: "x" }))).toBe(LOCKED_SEND_TEXT);
    expect((await s.call(first, "send_to_session", { session: "mayor", text: "x" })).structuredContent.sent).toBe(true);
  });
  it("a refresh within the same family keeps the elevation but never extends the hard cap", async () => {
    const { s, code, adv } = await start();
    let tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token;
    await s.call(tok.access_token, "unlock", { code: code() });
    // stay busy (a write every 25 minutes) and refresh every hour as the 1-hour access token runs out
    for (let i = 1; i <= 9; i++) {
      adv(25 * MIN);
      if (i % 2 === 0) tok = await s.refresh(CLAUDE, tok.refresh_token);
      expect((await s.call(tok.access_token, "send_to_session", { session: "mayor", text: `w${i}` })).structuredContent.sent).toBe(true);
    }
    adv(16 * MIN);                                      // 4h01m after the unlock, 16 minutes after the last write
    tok = await s.refresh(CLAUDE, tok.refresh_token);
    const r = await s.call(tok.access_token, "send_to_session", { session: "mayor", text: "late" });
    expect(text(r)).toBe(LOCKED_SEND_TEXT);
    expect(s.audit().some((e) => e.note === "stepup expired_hard")).toBe(true);
  });
  it("reads, status checks and tool listings never extend the idle timeout", async () => {
    const { s, code, adv } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    for (let i = 0; i < 6; i++) {
      adv(5 * MIN);
      await s.call(tok, "city_status", {});
      await s.call(tok, "unlock_status", {});
      await s.tools(tok);
    }
    adv(MIN);
    expect(text(await s.call(tok, "send_to_session", { session: "mayor", text: "x" }))).toBe(LOCKED_SEND_TEXT);
    expect(s.audit().some((e) => e.note === "stepup expired_idle")).toBe(true);
  });
  it("a successful write resets the idle timeout", async () => {
    const { s, code, adv } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    adv(29 * MIN);
    expect((await s.call(tok, "mail_send", { to: "mayor", subject: "a" })).structuredContent.sent).toBe(true);
    adv(29 * MIN);
    expect((await s.call(tok, "send_to_session", { session: "mayor", text: "b" })).structuredContent.sent).toBe(true);
    expect((await s.call(tok, "unlock_status", {})).structuredContent).toMatchObject({ state: "unlocked", idle_remaining_s: 1800 });
  });
  it("lock_now locks at once", async () => {
    const { s, code } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    expect(text(await s.call(tok, "lock_now", {}))).toMatch(/^Locked/);
    expect(text(await s.call(tok, "send_to_session", { session: "mayor", text: "x" }))).toBe(LOCKED_SEND_TEXT);
    expect((await s.call(tok, "unlock_status", {})).structuredContent.state).toBe("locked");
  });
  it("the elevation is never written to disk, so a restart starts locked even with the same OAuth state", async () => {
    const first = await start();
    const login = await first.s.login(CLAUDE, CB, "gc:read gc:write");
    await first.s.call(login.token.access_token, "unlock", { code: first.code() });
    const dir = first.s.dir;
    const before = fs.readdirSync(dir).sort();
    expect(before.filter((f) => /stepup|elevat|unlock|totp/i.test(f))).toEqual([]);
    // every state file the server READS back (the audit log is write-only and is expected to mention step-up events)
    for (const f of before) if (!f.startsWith("audit") && fs.statSync(path.join(dir, f)).isFile()) expect(fs.readFileSync(path.join(dir, f), "utf8")).not.toMatch(/elevat|unlocked_at|stepup/);
    // a second app on the same state directory: the refresh token still works, the elevation does not
    const second = await boot({ writes: { enabled: true }, stepup: { secret: SECRET }, callsPerMinute: 1000 }, dir);
    const tok = await second.refresh(CLAUDE, login.token.refresh_token);
    expect(text(await second.call(tok.access_token, "send_to_session", { session: "mayor", text: "x" }))).toBe(LOCKED_SEND_TEXT);
    second.close();
  });
});

describe("step-up ON: adversarial review findings", () => {
  it("[2] a locked grant never gets another grant's cached write result (replay cache, pending dedup and journal are per grant)", async () => {
    const { s, code } = await start();
    const a = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const b = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(a, "unlock", { code: code() });
    expect((await s.call(a, "send_to_session", { session: "mayor", text: "deploy now" })).structuredContent.sent).toBe(true);
    expect((await s.call(a, "mail_send", { to: "mayor", subject: "Hi" })).structuredContent.sent).toBe(true);
    const rs = await s.call(b, "send_to_session", { session: "mayor", text: "deploy now" });
    expect(text(rs)).toBe(LOCKED_SEND_TEXT);
    expect(rs.structuredContent).toMatchObject({ sent: false, reason: "not_unlocked" });
    expect(rs.structuredContent.replayed).toBeUndefined();
    const rm = await s.call(b, "mail_send", { to: "mayor", subject: "Hi" });
    expect(text(rm)).toBe(LOCKED_SEND_TEXT);
    expect(s.sup.posts()).toHaveLength(2);
    // the unlocked grant still gets its own replay protection
    expect((await s.call(a, "send_to_session", { session: "mayor", text: "deploy now" })).structuredContent.replayed).toBe(true);
    expect(s.sup.posts()).toHaveLength(2);
  });
  it("[5] refused locked writes do not use up the write rate limit", async () => {
    const { s, code } = await start();
    const thief = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const owner = (await s.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token;
    for (let i = 0; i < 25; i++) expect(text(await s.call(thief, "send_to_session", { session: "mayor", text: `spam ${i}` }))).toBe(LOCKED_SEND_TEXT);
    for (let i = 0; i < 5; i++) expect(text(await s.call(thief, "mail_send", { to: "mayor", subject: `spam ${i}` }))).toBe(LOCKED_SEND_TEXT);
    await s.call(owner, "unlock", { code: code() });
    expect((await s.call(owner, "send_to_session", { session: "mayor", text: "real" })).structuredContent.sent).toBe(true);
    expect((await s.call(owner, "mail_send", { to: "mayor", subject: "real" })).structuredContent.sent).toBe(true);
  });
});
