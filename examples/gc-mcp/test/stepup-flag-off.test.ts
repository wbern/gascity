// GC_MCP_STEPUP_TOTP unset must leave the server exactly as it was. The digests below were recorded from 41e57253e8 (the
// Re-recorded for gcw-e2p74 (C8): mail_send's description and its `to` field now say to use the full name from list_sessions; only the write-token digests moved, every read digest is unchanged.
// Re-recorded for gcw-odsfd (recap S1): whats_new's description says it counts raw events and is not a recap; the read and write digests moved and nothing else changed (frozen-tools.json is untouched).
// commit this feature branches from) BEFORE any step-up code existed: tools/list for each kind of token, the consent page and
// the protected-resource metadata. Any byte that changes in what a client sees fails here. Re-recorded once for a deliberate
// tool-description change for gcw-pswkf: wait_for_reply (final answer vs interim progress), briefing (format: text|voice) and read_more (recent_replies); and again for gcw-0un4k: the write tools send_to_session and respond_to_session (answering a question with select) and the new stop_turn; then respond_to_session again for dismiss. Re-recorded for gcw-1ocss (MCP SDK v2): only the SDK's framing moved, every tool
// dropping execution {taskSupport: "forbidden"} (the spec default) and inputSchema.$schema moving from draft-07 to 2020-12 (the spec
// default dialect); re-framed the v1 way the lists are byte-identical to the previous digests (evidence in the PR).
// Re-recorded for gcw-1j6ex (MCP tasks): one added read tool, task_status; with it removed the lists hash to the previous digests.
// Re-recorded for gcw-62llz (skills catalog): three added read tools, list_skills, read_skill and agent_info; with GC_MCP_CATALOG=0 the lists hash to the previous digests (test below).
// gcw-lfhh4: spawn_session is listed for every gc:write token when writes are on, like the other write tools (no switch, by decision).
// Every digest here is taken with it removed (listed() below), and the lists then hash exactly to the recorded digests; the gcw-lfhh4
// test pins that it is the only addition, never reaches a read token, and records its own digest (schema and description).
// Re-recorded for gcw-nlcd0: send_to_session's description (returns at once; follow-ups OK) and its new repeat argument, and
// wait_for_reply's description (never resend an unknown outcome; follow-ups are fine). A tools/list diff against develop showed exactly
// those three changes and nothing else (evidence in the PR).
// Re-recorded again for the gcw-nlcd0 review (Fable #349 nit 8): task_status's description no longer names send_to_session; a tools/list
// diff against a6569ee027 showed that as the only change, for read and write tokens.
// Re-recorded for gcw-9nq84: what_is_working_on describes activity and assignment separately.
// Re-recorded for gcw-1tnxu (item 9, S1): every write tool now says readOnlyHint false; the write-token digests moved and nothing else did (the read digests are unchanged).
// Re-recorded again for gcw-1tnxu (item 9, S2): the voice-loop definitions are frozen. wait_for_reply and briefing read the same on every host, whats_new has one description and the
// "Locked? Ask for the unlock code first." suffix is gone from the write tools. The seven switches xbixf, lads7, 5vp0x and ijh0a introduced are retired (always on), so their
// before-the-switch digests and tests are deleted; the catalog switch stays and its digest is re-recorded. The unlock text is not in these (step-up off).
import { describe, it, expect, afterEach } from "vitest";
import { boot, CB, CLAUDE, digestTools, GPT, GPT_CB, type Booted } from "./fixtures/e2e.js";

/** tools/list for a token without spawn_session (gcw-lfhh4), so the recorded digests keep pinning every other byte. */
const listed = async (token: string) => (await s!.tools(token)).filter((t: any) => t.name !== "spawn_session");

const BASELINE = {
  writesOffRead: "9c3f30199d5f1168bfb53c6d8b5d8d71b4a72e334c23fc0350de3e8a596948b1",
  writesOnRead: "9c3f30199d5f1168bfb53c6d8b5d8d71b4a72e334c23fc0350de3e8a596948b1",
  writesOnWrite: "1c524ebf58399ed48d64262e347aabdbacfa03a7ce3defa68bfb71d0d5c03b18",
  writesOnWriteChatgpt: "1c524ebf58399ed48d64262e347aabdbacfa03a7ce3defa68bfb71d0d5c03b18",
  spawnSessionTool: "70c3f2748769e72da205bf29506ff4f4bbc806877c05457c3429efb108c19925",   // gcw-lfhh4: spawn_session alone
};
// The lists before gcw-62llz (8333a8c1c8): what GC_MCP_CATALOG=0 must still serve, with the current voice description.
const BEFORE_GCW_62LLZ = {
  read: "6c483046277601a188ed58cea2369c93f77e5880c6e544ca34a12e05a8046f10",
  write: "483de5c2cfa84ab2a02dbdc0d95e198d68377a4d0cdd732ad61b53007f085587",
};

let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; });
const stripRid = (html: string) => html.replace(/name=rid value="[^"]+"/, "name=rid value=\"\"");

describe("step-up OFF (GC_MCP_STEPUP_TOTP unset): recorded tool lists", () => {
  it("writes off: a read token sees the same tools", async () => {
    s = await boot();
    const { token } = await s.login(CLAUDE, CB, "gc:read gc:write");
    const d = digestTools(await listed(token.access_token));
    expect(d).toBe(BASELINE.writesOffRead);
  });
  it("writes on: read and write tokens (Claude and ChatGPT) see the same tools, and no unlock tool exists", async () => {
    s = await boot({ writes: { enabled: true } });
    const r = await s.login(CLAUDE, CB, "gc:read");
    const w = await s.login(CLAUDE, CB, "gc:read gc:write");
    const g = await s.login(GPT, GPT_CB, "gc:read gc:write");
    const [tr, tw, tg] = [await listed(r.token.access_token), await listed(w.token.access_token), await listed(g.token.access_token)];
    const seen = [["writesOnRead", tr], ["writesOnWrite", tw], ["writesOnWriteChatgpt", tg]] as const;
    for (const [k, t] of seen) {
      expect(digestTools(t)).toBe(BASELINE[k]);
      for (const n of ["unlock", "lock_now", "unlock_status", "run_command"]) expect(t.map((x: any) => x.name)).not.toContain(n);
    }
  });
  it("gcw-lfhh4: writes on lists spawn_session to write tokens only, and it is the only addition", async () => {
    s = await boot({ writes: { enabled: true } });
    const read = await s.tools((await s.login(CLAUDE, CB, "gc:read")).token.access_token);
    expect(read.map((t: any) => t.name)).not.toContain("spawn_session");
    expect(digestTools(read)).toBe(BASELINE.writesOnRead);
    for (const [client, cb, key] of [[CLAUDE, CB, "writesOnWrite"], [GPT, GPT_CB, "writesOnWriteChatgpt"]] as const) {
      const write = await s.tools((await s.login(client, cb, "gc:read gc:write")).token.access_token);
      expect(write.filter((t: any) => t.name === "spawn_session")).toHaveLength(1);
      expect(digestTools(write.filter((t: any) => t.name === "spawn_session"))).toBe(BASELINE.spawnSessionTool);
      expect(digestTools(write.filter((t: any) => t.name !== "spawn_session"))).toBe(BASELINE[key]);
    }
    s.close();
    s = await boot();
    expect((await s.tools((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token)).map((t: any) => t.name)).not.toContain("spawn_session");
  });
  it("gcw-62llz switch off (catalog): read and write tokens see the lists from before gcw-62llz, and no catalog tool", async () => {
    const off = { catalog: false };
    s = await boot({ deps: off });
    const t = await listed((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token);
    expect(digestTools(t)).toBe(BEFORE_GCW_62LLZ.read);
    for (const n of ["list_skills", "read_skill", "agent_info"]) expect(t.map((x: any) => x.name)).not.toContain(n);
    s.close();
    s = await boot({ writes: { enabled: true }, deps: off });
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read")).token.access_token))).toBe(BEFORE_GCW_62LLZ.read);
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_62LLZ.write);
    expect(digestTools(await listed((await s.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_62LLZ.write);
  });
  it("gcw-62llz switch on (the default): read tokens see the three catalog tools", async () => {
    s = await boot();
    const t = await listed((await s.login(CLAUDE, CB, "gc:read")).token.access_token);
    for (const n of ["list_skills", "read_skill", "agent_info"]) expect(t.map((x: any) => x.name)).toContain(n);
  });
  it("writes on: a write is sent at once with no unlock, and audits exactly as before", async () => {
    s = await boot({ writes: { enabled: true } });
    const { token } = await s.login(CLAUDE, CB, "gc:read gc:write");
    const out = await s.call(token.access_token, "send_to_session", { session: "mayor", text: "hello" });
    expect(out.structuredContent).toMatchObject({ sent: true, session: "gc2-wisp-ccc" });
    expect(s.sup.posts()).toHaveLength(1);
    const out2 = await s.call(token.access_token, "mail_send", { to: "mayor", subject: "Hi" });
    expect(out2.structuredContent).toMatchObject({ sent: true, operation: "mail_send" });
    const writes = s.audit().filter((e) => e.kind === "write");
    expect(writes.map((e) => e.result)).toEqual(["sent", "sent"]);
    expect(s.audit().some((e) => typeof e.note === "string" && e.note.startsWith("stepup"))).toBe(false);
  });
  it("writes on: the consent page is unchanged", async () => {
    s = await boot({ writes: { enabled: true } });
    const { html } = await s.login(CLAUDE, CB, "gc:read gc:write");
    expect(stripRid(html)).toMatchSnapshot();
  });
});
