// GC_MCP_STEPUP_TOTP unset must leave the server exactly as it was. The digests below were recorded from 41e57253e8 (the
// commit this feature branches from) BEFORE any step-up code existed: tools/list for each kind of token, the consent page and
// the protected-resource metadata. Any byte that changes in what a client sees fails here. Re-recorded once for a deliberate
// tool-description change for gcw-pswkf: wait_for_reply (final answer vs interim progress), briefing (format: text|voice) and read_more (recent_replies); and again for gcw-0un4k: the write tools send_to_session and respond_to_session (answering a question with select) and the new stop_turn; then respond_to_session again for dismiss. Re-recorded for gcw-1ocss (MCP SDK v2): only the SDK's framing moved, every tool
// dropping execution {taskSupport: "forbidden"} (the spec default) and inputSchema.$schema moving from draft-07 to 2020-12 (the spec
// default dialect); re-framed the v1 way the lists are byte-identical to the previous digests (evidence in the PR).
// Re-recorded for gcw-1j6ex (MCP tasks): one added read tool, task_status; with it removed the lists hash to the previous digests.
import { describe, it, expect, afterEach } from "vitest";
import { boot, CB, CLAUDE, digestTools, GPT, GPT_CB, type Booted } from "./fixtures/e2e.js";

const BASELINE = {
  writesOffRead: "dc367f7cb3067335560b90659e30dd31aa51d57351cb509675b4fc80e3eb2d64",
  writesOnRead: "dc367f7cb3067335560b90659e30dd31aa51d57351cb509675b4fc80e3eb2d64",
  writesOnWrite: "c260f879af148e75d098a3ba7f486c555999833258829729d2f5a3b70d867519",
  writesOnWriteChatgpt: "c260f879af148e75d098a3ba7f486c555999833258829729d2f5a3b70d867519",
};

let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; });
const stripRid = (html: string) => html.replace(/name=rid value="[^"]+"/, "name=rid value=\"\"");

describe("step-up OFF (GC_MCP_STEPUP_TOTP unset): byte-for-byte what 41e57253e8 serves", () => {
  it("writes off: a read token sees the same tools", async () => {
    s = await boot();
    const { token } = await s.login(CLAUDE, CB, "gc:read gc:write");
    const d = digestTools(await s.tools(token.access_token));
    expect(d).toBe(BASELINE.writesOffRead);
  });
  it("writes on: read and write tokens (Claude and ChatGPT) see the same tools, and no unlock tool exists", async () => {
    s = await boot({ writes: { enabled: true } });
    const r = await s.login(CLAUDE, CB, "gc:read");
    const w = await s.login(CLAUDE, CB, "gc:read gc:write");
    const g = await s.login(GPT, GPT_CB, "gc:read gc:write");
    const [tr, tw, tg] = [await s.tools(r.token.access_token), await s.tools(w.token.access_token), await s.tools(g.token.access_token)];
    const seen = [["writesOnRead", tr], ["writesOnWrite", tw], ["writesOnWriteChatgpt", tg]] as const;
    for (const [k, t] of seen) {
      expect(digestTools(t)).toBe(BASELINE[k]);
      for (const n of ["unlock", "lock_now", "unlock_status", "run_command"]) expect(t.map((x: any) => x.name)).not.toContain(n);
    }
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
