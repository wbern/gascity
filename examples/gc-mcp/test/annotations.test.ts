// Every tool states all three hints explicitly, and no tool that can change state outside this server is read-only (item 9, S1).
// EXPECTED is a deliberate table: a new tool fails here until someone annotates it on purpose. [readOnly, destructive, openWorld, idempotent].
// whos_next and latest_reply mark a notice seen in this server's own presentation cursor only, so they stay read-only; mail_mark_read changes Gas City and is a write.
// GATED_READS are read-only toward tmux, but sit behind the write gate: each call keeps the write unlock alive and is audited as a write.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boot, CB, CLAUDE, type Booted } from "./fixtures/e2e.js";

type Row = [readOnly: boolean, destructive: boolean, openWorld: boolean, idempotent?: boolean];
const R: Row = [true, false, false];
const EXPECTED: Record<string, Row> = {
  city_guide: R, read_session: R, gc_api_list_operations: R, gc_api_read: R, briefing: R, what_is_working_on: R, catch_up: R,
  list_skills: R, read_skill: R, agent_info: R, city_status: R, list_sessions: R, peek_session: R, mail_inbox: R, ready_work: R, bead_show: R,
  whats_new: R, session_state: R, latest_reply: R, read_more: R, wait_for_reply: R, task_status: R, whos_next: R, unlock_status: R,
  list_external_sessions: R, peek_external_session: R,
  send_to_session: [false, true, true, false], respond_to_session: [false, true, true, false], stop_turn: [false, true, false, true],
  spawn_session: [false, true, true, false], ask_for_recap: [false, true, true, false], mail_send: [false, true, true, false],
  mail_reply: [false, true, true, false], mail_mark_read: [false, true, false, true], bead_create: [false, true, false, false],
  bead_sling: [false, true, true, false], run_command: [false, true, true, false], send_to_external_session: [false, true, true, false],
  unlock: [false, false, false, false], lock_now: [false, false, false, true],
};
const GATED_READS = ["list_external_sessions", "peek_external_session"];
const FROZEN_READS = ["briefing", "session_state", "what_is_working_on", "latest_reply", "read_more", "wait_for_reply", "whos_next", "catch_up", "unlock_status", ...GATED_READS];
const KEEP_DESTRUCTIVE = ["send_to_session", "respond_to_session", "spawn_session", "mail_send", "mail_reply", "bead_sling", "ask_for_recap", "run_command", "send_to_external_session"];

const dirs: string[] = [];
let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

async function bootAllOn(scope: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-ann-")); dirs.push(dir);
  s = await boot({ writes: { enabled: true }, stepup: { secret: Buffer.from("0123456789abcdefghij") }, shell: { cwd: dir },
    external: { sockets: ["ken"], exec: (async () => ({ stdout: "", stderr: "", code: 0 })) as any, debounceMs: 0 },
    callsPerMinute: 100_000, noticeStateFile: path.join(dir, "notice-state.json"), catchUpStateFile: path.join(dir, "catch-up-state.json"),
    deps: { attentionNotices: true, catchUpOn: true, recapAgent: "recap", whatsNewFull: true, now: () => new Date("2026-12-25T12:00:00.000Z") } } as any);
  return s.tools((await s.login(CLAUDE, CB, scope)).token.access_token);
}

describe("tool annotations", () => {
  it("every listed tool is in the EXPECTED table and carries exactly the expected hints, as explicit booleans", async () => {
    const tools = await bootAllOn("gc:read gc:write");
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const t of tools) {
      const a = t.annotations, [ro, destructive, open, idem] = EXPECTED[t.name]!;
      expect(typeof a.readOnlyHint, `${t.name} readOnlyHint`).toBe("boolean");
      expect(typeof a.destructiveHint, `${t.name} destructiveHint`).toBe("boolean");
      expect(typeof a.openWorldHint, `${t.name} openWorldHint`).toBe("boolean");
      expect([a.readOnlyHint, a.destructiveHint, a.openWorldHint, a.idempotentHint], t.name).toEqual([ro, destructive, open, idem]);
    }
  });

  it("read-only implies not destructive and not open-world; not read-only states idempotentHint", async () => {
    for (const t of await bootAllOn("gc:read gc:write")) {
      const a = t.annotations;
      if (a.readOnlyHint === true) { expect(a.destructiveHint, t.name).toBe(false); expect(a.openWorldHint, t.name).toBe(false); }
      else expect(typeof a.idempotentHint, `${t.name} idempotentHint`).toBe("boolean");
    }
  });

  it("only the two gated external reads are both read-only and behind the write gate", () => {
    const writeGated = ["send_to_session", "respond_to_session", "stop_turn", "spawn_session", "ask_for_recap", "mail_send", "mail_reply", "mail_mark_read", "bead_create", "bead_sling", "run_command", ...GATED_READS, "send_to_external_session"];
    const readOnlyWrites = writeGated.filter((n) => EXPECTED[n]![0]);
    expect(readOnlyWrites.sort()).toEqual([...GATED_READS].sort());
  });

  it("unlock and lock_now change this server's state, so neither claims to be read-only", () => {
    expect(EXPECTED.unlock![0]).toBe(false);
    expect(EXPECTED.lock_now![0]).toBe(false);
  });

  it("every frozen read is exactly read-only, not destructive, not open-world", async () => {
    const by = new Map((await bootAllOn("gc:read gc:write")).map((t) => [t.name, t.annotations]));
    for (const n of FROZEN_READS) expect(by.get(n), n).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  });

  it("the writes that reach an agent or another system keep destructiveHint true (no weakening to save a prompt)", async () => {
    const by = new Map((await bootAllOn("gc:read gc:write")).map((t) => [t.name, t.annotations]));
    for (const n of KEEP_DESTRUCTIVE) { expect(by.get(n)!.destructiveHint, n).toBe(true); expect(by.get(n)!.readOnlyHint, n).toBe(false); }
  });

  it("a gc:read token never lists the gated external reads or any write", async () => {
    const names = (await bootAllOn("gc:read")).map((t) => t.name);
    for (const n of [...GATED_READS, "send_to_session", "unlock", "lock_now", "run_command"]) expect(names, n).not.toContain(n);
  });
});
