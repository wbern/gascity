// GC_MCP_STEPUP_TOTP unset must leave the server exactly as it was. The digests below were recorded from 41e57253e8 (the
// commit this feature branches from) BEFORE any step-up code existed: tools/list for each kind of token, the consent page and
// the protected-resource metadata. Any byte that changes in what a client sees fails here. Re-recorded once for a deliberate
// tool-description change for gcw-pswkf: wait_for_reply (final answer vs interim progress), briefing (format: text|voice) and read_more (recent_replies); and again for gcw-0un4k: the write tools send_to_session and respond_to_session (answering a question with select) and the new stop_turn; then respond_to_session again for dismiss. Re-recorded for gcw-1ocss (MCP SDK v2): only the SDK's framing moved, every tool
// dropping execution {taskSupport: "forbidden"} (the spec default) and inputSchema.$schema moving from draft-07 to 2020-12 (the spec
// default dialect); re-framed the v1 way the lists are byte-identical to the previous digests (evidence in the PR).
// Re-recorded for gcw-1j6ex (MCP tasks): one added read tool, task_status; with it removed the lists hash to the previous digests.
// Re-recorded for gcw-xbixf: described mode/max_chars arguments and " Text chats: mode chat, max_chars." on latest_reply, read_more, read_session; wait_for_reply "wait 10 s"; a described reply_words argument on send_to_session; with GC_MCP_CHAT_READS=0, GC_MCP_WAIT_DEFAULT_10S=0 and GC_MCP_REPLY_WORDS=0 the lists hash to the previous digests (test below).
// Re-recorded for gcw-lads7: a described cursor argument on latest_reply and wait_for_reply, and latest_reply's "Say a name. Left out: news from all open sends (...), else their own session."; with GC_MCP_ANYTHING_BACK=0 the lists hash to the previous digests (test below).
// Re-recorded for gcw-5vp0x: described notify and dedup arguments on mail_send, a described notify argument on mail_reply, and one sentence on each tool pointing to them; with GC_MCP_MAIL_NOTIFY=0 the lists hash to the previous digests (test below).
// Re-recorded for gcw-ijh0a: described wait and voice arguments on send_to_session (wait_for_reply's voice reply budget changes no listing); with GC_MCP_VOICE_REPLY_BUDGET=0, GC_MCP_SEND_WAIT=0 and GC_MCP_VOICE_LINE=0 the lists hash to the previous digests (test below).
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
import { describe, it, expect, afterEach } from "vitest";
import { boot, CB, CLAUDE, digestTools, GPT, GPT_CB, type Booted } from "./fixtures/e2e.js";

/** tools/list for a token without spawn_session (gcw-lfhh4), so the recorded digests keep pinning every other byte. */
const listed = async (token: string) => (await s!.tools(token)).filter((t: any) => t.name !== "spawn_session");

const BASELINE = {
  writesOffRead: "cc2cef96d57d23de764963cab67d60989ceb0cf4d466bfc3bea948e2e126a179",
  writesOnRead: "cc2cef96d57d23de764963cab67d60989ceb0cf4d466bfc3bea948e2e126a179",
  writesOnWrite: "5280359971fa0309334e339b1a90951ba49c03fc1a7d833fce855b3ad814ff71",
  writesOnWriteChatgpt: "5280359971fa0309334e339b1a90951ba49c03fc1a7d833fce855b3ad814ff71",
  spawnSessionTool: "70c3f2748769e72da205bf29506ff4f4bbc806877c05457c3429efb108c19925",   // gcw-lfhh4: spawn_session alone
};
// The lists before gcw-62llz (8333a8c1c8): what GC_MCP_CATALOG=0 must still serve, with the current voice description.
const BEFORE_GCW_62LLZ = {
  read: "e150449e80444beb08eb620b003e916829300a9bcce34fb291276fa274286cb5",
  write: "7ab0ef77e29209f91421036ed75f83bd4b235333b61838fc408d4cfeb3f8498b",
};
// The lists before gcw-ijh0a: what its three switches set to 0 must still serve, with the current voice description.
const BEFORE_GCW_IJH0A = {
  read: "e150449e80444beb08eb620b003e916829300a9bcce34fb291276fa274286cb5",
  write: "97c0ef1b4e924a25c5aaf4439b12309f8334e500f8d1e700698066c979288315",
};
// The lists before gcw-5vp0x: what GC_MCP_MAIL_NOTIFY=0 must still serve, with the current voice description.
const BEFORE_GCW_5VP0X = {
  read: "e150449e80444beb08eb620b003e916829300a9bcce34fb291276fa274286cb5",
  write: "1519a1d80c9fd104111b1a904f42177ced6d177319fb3918dfe33fa95f3d32f6",
};
// The lists before gcw-lads7 (37b16a9673): what GC_MCP_ANYTHING_BACK=0 must still serve, with the current voice description.
const BEFORE_GCW_LADS7 = {
  read: "34013dd39d2c11729abead6477db901e1b16892b9a7a2bdf00f6aad6c73ca180",
  write: "194e6dac2386c074f12211b5e07baedf2160528b08a35af6661b459ad9f7e26f",
};
// The lists before gcw-xbixf (2c87d6823c): what all three of its switches set to 0 must still serve, with the current voice description.
const BEFORE_GCW_XBIXF = {
  read: "ca70db5f0028fc559caaca8f4764c4de364d27379ab5fec14af4d6e5bc73864a",
  write: "8dc13df4e0334d727f4c024c1a1227e2cdfcfa3a7e0b062aa559ebe5d3e1d65a",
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
  it("gcw-xbixf switches all off (chat reads, 10 s wait default, reply_words), and gcw-lads7's anything back: read and write tokens see the lists from before gcw-xbixf", async () => {
    const off = { chatReads: false, waitDefault10s: false, replyWords: false, anythingBack: false, mailNotify: false, voiceReplyBudget: false, sendWait: false, voiceLine: false, catalog: false };
    s = await boot({ deps: off });
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_XBIXF.read);
    s.close();
    s = await boot({ writes: { enabled: true }, deps: off });
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read")).token.access_token))).toBe(BEFORE_GCW_XBIXF.read);
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_XBIXF.write);
    expect(digestTools(await listed((await s.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_XBIXF.write);
  });
  it("gcw-lads7 switch off (anything back): read and write tokens see the lists from before gcw-lads7", async () => {
    s = await boot({ deps: { anythingBack: false, mailNotify: false, voiceReplyBudget: false, sendWait: false, voiceLine: false, catalog: false } });
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_LADS7.read);
    s.close();
    s = await boot({ writes: { enabled: true }, deps: { anythingBack: false, mailNotify: false, voiceReplyBudget: false, sendWait: false, voiceLine: false, catalog: false } });
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read")).token.access_token))).toBe(BEFORE_GCW_LADS7.read);
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_LADS7.write);
    expect(digestTools(await listed((await s.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_LADS7.write);
  });
  it("gcw-5vp0x switch off (mail notify): read and write tokens see the lists from before gcw-5vp0x", async () => {
    s = await boot({ deps: { mailNotify: false, voiceReplyBudget: false, sendWait: false, voiceLine: false, catalog: false } });
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_5VP0X.read);
    s.close();
    s = await boot({ writes: { enabled: true }, deps: { mailNotify: false, voiceReplyBudget: false, sendWait: false, voiceLine: false, catalog: false } });
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read")).token.access_token))).toBe(BEFORE_GCW_5VP0X.read);
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_5VP0X.write);
    expect(digestTools(await listed((await s.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_5VP0X.write);
  });
  it("gcw-ijh0a switches off (voice reply budget, send wait, voice line): read and write tokens see the lists from before gcw-ijh0a", async () => {
    const off = { voiceReplyBudget: false, sendWait: false, voiceLine: false, catalog: false };
    s = await boot({ deps: off });
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_IJH0A.read);
    s.close();
    s = await boot({ writes: { enabled: true }, deps: off });
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read")).token.access_token))).toBe(BEFORE_GCW_IJH0A.read);
    expect(digestTools(await listed((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_IJH0A.write);
    expect(digestTools(await listed((await s.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token))).toBe(BEFORE_GCW_IJH0A.write);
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
