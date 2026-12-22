// External sessions (gci-xxp82w): the owner's @gc-agent-tagged tmux sessions outside Gas City, only behind an active step-up unlock.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ExternalTmux, externalFromEnv, literalArgs, PEEK_MAX_CHARS, type TmuxExec } from "../src/external.js";
import { LOCKED_TEXT, totp } from "../src/stepup.js";
import { boot, CB, CLAUDE, GPT, GPT_CB, type Booted } from "./fixtures/e2e.js";

/** A fake tmux: one entry per -L server (absent = not running), recording every argument array it is given. */
function fakeTmux(servers: Record<string, { list: string; pane?: Record<string, string> }>) {
  const calls: string[][] = [];
  const exec: TmuxExec = async (args) => {
    calls.push(args);
    const [flag, socket, cmd] = args;
    if (flag !== "-L") throw new Error("no -L");
    const srv = servers[socket];
    if (!srv) throw new Error(`no server running on /tmp/tmux-501/${socket}`);
    if (cmd === "list-sessions") return srv.list;
    if (cmd === "capture-pane") {
      const t = args[args.indexOf("-t") + 1];
      const pane = srv.pane?.[t.slice(1, -1)];
      if (pane === undefined) throw new Error(`can't find session: ${t}`);
      return pane;
    }
    if (cmd === "send-keys") return "";
    throw new Error(`unexpected ${cmd}`);
  };
  return { exec, calls, sends: () => calls.filter((c) => c[2] === "send-keys"), servers };
}
const KEN = "agy_protocol-handwriting-scanner\tchess-protocol\ncodex_Locksafe\tsecurity-mcp\nzsh_scratch\t\nclaude_private\t\n";

describe("configuration from the environment", () => {
  it("unset or empty means off; on needs step-up; names are tmux -L server names", () => {
    expect(externalFromEnv({})).toBeUndefined();
    expect(externalFromEnv({ GC_MCP_EXTERNAL_TMUX_SOCKETS: " , " })).toBeUndefined();
    expect(() => externalFromEnv({ GC_MCP_EXTERNAL_TMUX_SOCKETS: "ken" })).toThrow(/GC_MCP_STEPUP_TOTP=1/);
    expect(externalFromEnv({ GC_MCP_EXTERNAL_TMUX_SOCKETS: "ken, other,ken", GC_MCP_STEPUP_TOTP: "1" })).toEqual({ sockets: ["ken", "other"] });
    expect(() => externalFromEnv({ GC_MCP_EXTERNAL_TMUX_SOCKETS: "/tmp/tmux-501/ken", GC_MCP_STEPUP_TOTP: "1" })).toThrow(/invalid tmux server name/);
    expect(() => externalFromEnv({ GC_MCP_EXTERNAL_TMUX_SOCKETS: "ken;rm", GC_MCP_STEPUP_TOTP: "1" })).toThrow(/invalid/);
  });
});

describe("ExternalTmux", () => {
  it("lists only sessions with a non-empty @gc-agent, by that name, with an argument array and no shell", async () => {
    const f = fakeTmux({ ken: { list: KEN } });
    const d = await new ExternalTmux({ sockets: ["ken"], exec: f.exec }).discover();
    expect(f.calls).toEqual([["-L", "ken", "list-sessions", "-F", "#{session_name}\t#{@gc-agent}"]]);
    expect(d.sessions).toEqual([
      { name: "chess-protocol", socket: "ken", session: "agy_protocol-handwriting-scanner" },
      { name: "security-mcp", socket: "ken", session: "codex_Locksafe" },
    ]);
    expect(JSON.stringify(d)).not.toMatch(/zsh_scratch|claude_private/);
    expect(d).toMatchObject({ rejected: [], unreachable: [] });
  });
  it("rejects a tag that is not a simple slug and every session sharing a duplicated tag, across servers", async () => {
    const f = fakeTmux({
      ken: { list: "a\tdup\nb\tBad Name\nc\tok-one\nd\t../x\ne\t-lead\n" },
      other: { list: "f\tdup\n" },
    });
    const d = await new ExternalTmux({ sockets: ["ken", "other"], exec: f.exec }).discover();
    expect(d.sessions.map((s) => s.name)).toEqual(["ok-one"]);
    expect(d.rejected).toEqual(expect.arrayContaining([
      { socket: "ken", session: "b", reason: "bad_name" }, { socket: "ken", session: "d", reason: "bad_name" }, { socket: "ken", session: "e", reason: "bad_name" },
      { socket: "ken", session: "a", reason: "duplicate" }, { socket: "other", session: "f", reason: "duplicate" },
    ]));
  });
  it("a tmux server that is not running is reported, not fatal", async () => {
    const f = fakeTmux({ ken: { list: KEN } });
    const d = await new ExternalTmux({ sockets: ["gone", "ken"], exec: f.exec }).discover();
    expect(d.unreachable).toEqual(["gone"]);
    expect(d.sessions).toHaveLength(2);
  });
  it("captures and types into the exact session (=name:), literal text then a separate Enter", async () => {
    const f = fakeTmux({ ken: { list: KEN, pane: { codex_Locksafe: "a\nb\nc\n\n\n" } } });
    const t = new ExternalTmux({ sockets: ["ken"], exec: f.exec, debounceMs: 0 });
    const s = { name: "security-mcp", socket: "ken", session: "codex_Locksafe" };
    expect(await t.capture(s, 2)).toBe("b\nc");
    await t.send(s, "-n run it;");
    expect(f.calls).toEqual([
      ["-L", "ken", "capture-pane", "-p", "-J", "-t", "=codex_Locksafe:", "-S", "-2"],
      ["-L", "ken", "send-keys", "-t", "=codex_Locksafe:", "-l", "--", "-n run it\\;"],
      ["-L", "ken", "send-keys", "-t", "=codex_Locksafe:", "Enter"],
    ]);
  });
  it("literalArgs leaves ordinary text alone", () => {
    expect(literalArgs("hello; world")).toEqual(["hello; world"]);
    expect(literalArgs("x;")).toEqual(["x\\;"]);
    expect(literalArgs("-x")).toEqual(["--", "-x"]);
  });
});

// ---------------------------------------------------------------- end to end: gating, audit
const SECRET = Buffer.from("0123456789abcdefghij");
const T0 = 1_800_000_000_000;
let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; });
async function start(f = fakeTmux({ ken: { list: KEN, pane: { codex_Locksafe: "$ make test\nok 12 tests\n", "agy_protocol-handwriting-scanner": "board ready\n" } } })) {
  const t = T0;
  s = await boot({ writes: { enabled: true }, stepup: { secret: SECRET }, external: { sockets: ["ken"], exec: f.exec, debounceMs: 0 }, now: () => t, callsPerMinute: 1000 });
  return { s, f, code: () => totp(SECRET, Math.floor(t / 1000)) };
}
const text = (r: { content: { text: string }[] }) => r.content[0].text;
const TOOLS = ["list_external_sessions", "peek_external_session", "send_to_external_session"];
const extLines = () => s!.audit().filter((e) => e.kind === "write" && String(e.intent).startsWith("external_"));

describe("external sessions end to end", () => {
  it("are listed only to gc:write tokens, carry the unlock hint, and are absent when not configured", async () => {
    const { s } = await start();
    const read = (await s.login(CLAUDE, CB, "gc:read")).token.access_token;
    expect((await s.tools(read)).map((t: any) => t.name)).not.toEqual(expect.arrayContaining([TOOLS[0]]));
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const tools = (await s.tools(tok)).filter((t: any) => TOOLS.includes(t.name));
    expect(tools.map((t: any) => t.name)).toEqual(TOOLS);
    for (const t of tools) expect(t.description).toMatch(/Check unlock_status before retrying/);
    expect(tools[2].annotations).toMatchObject({ destructiveHint: true, openWorldHint: true });
    const plain = await boot({ writes: { enabled: true }, stepup: { secret: SECRET } });
    const ptok = (await plain.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    expect((await plain.tools(ptok)).map((t: any) => t.name).filter((n: string) => TOOLS.includes(n))).toEqual([]);
    plain.close();
  });
  it("while locked, list, peek and send all answer Locked, touch no tmux server, and are audited", async () => {
    const { s, f } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    for (const [name, args] of [["list_external_sessions", {}], ["peek_external_session", { name: "security-mcp" }], ["send_to_external_session", { name: "security-mcp", text: "hi" }]] as const) {
      const r = await s.call(tok, name, args);
      expect(text(r)).toBe(LOCKED_TEXT);
      expect(r.structuredContent).toMatchObject({ ok: false, reason: "not_unlocked" });
    }
    expect(f.calls).toEqual([]);
    expect(extLines().map((e) => [e.intent, e.result, e.ok])).toEqual([
      ["external_list", "not_unlocked", false], ["external_peek", "not_unlocked", false], ["external_send", "not_unlocked", false]]);
    expect(s.audit().filter((e) => e.note === "stepup write_refused_not_unlocked").map((e) => e.intent)).toEqual(["external_list", "external_peek", "external_send"]);
  });
  it("unlocked: lists the tagged sessions, peeks a bounded redacted pane, and types literal text plus Enter into the exact session", async () => {
    const f = fakeTmux({ ken: { list: KEN, pane: { codex_Locksafe: `token ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4"}\n${"x".repeat(9000)}\ntail line\n` } } });
    const { s, code } = await start(f);
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    const list = await s.call(tok, "list_external_sessions", {});
    expect(text(list)).toBe("2 external sessions: chess-protocol, security-mcp.");
    expect(list.structuredContent.sessions).toEqual([
      { name: "chess-protocol", source: "external", tmux_socket: "ken", tmux_session: "agy_protocol-handwriting-scanner" },
      { name: "security-mcp", source: "external", tmux_socket: "ken", tmux_session: "codex_Locksafe" },
    ]);
    const peek = await s.call(tok, "peek_external_session", { name: "security-mcp", lines: 5 });
    expect(peek.structuredContent).toMatchObject({ ok: true, name: "security-mcp", truncated: true, lines: 5 });
    expect(peek.structuredContent.pane.length).toBe(PEEK_MAX_CHARS);
    expect(peek.structuredContent.pane.endsWith("tail line")).toBe(true);
    expect(JSON.stringify(peek)).not.toContain("ghp_A1b2");
    const sent = await s.call(tok, "send_to_external_session", { name: "security-mcp", text: "run the tests\nthen report" });
    expect(sent.structuredContent).toMatchObject({ ok: true, sent: true, name: "security-mcp" });
    expect(f.sends()).toEqual([
      ["-L", "ken", "send-keys", "-t", "=codex_Locksafe:", "-l", "run the tests then report"],
      ["-L", "ken", "send-keys", "-t", "=codex_Locksafe:", "Enter"],
    ]);
    expect(extLines().map((e) => [e.intent, e.result, e.target])).toEqual([
      ["external_list", "listed:2", "external"], ["external_peek", "read", "security-mcp"], ["external_send", "sent", "security-mcp"]]);
    const send = extLines()[2];
    expect(send).toMatchObject({ length: 25, preview: "run the tests then report", ok: true });
    // the generic tool line never carries the arguments (the sent text)
    expect(s.audit().filter((e) => e.kind === "tool" && e.tool === "send_to_external_session").every((e) => e.args === undefined)).toBe(true);
  });
  it("an untagged or unknown session cannot be peeked or typed into, even by its tmux name", async () => {
    const { s, f, code } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    for (const name of ["zsh_scratch", "claude-private", "nobody"]) {
      const r = await s.call(tok, "send_to_external_session", { name, text: "hi" });
      expect(r.structuredContent).toMatchObject({ sent: false });
      expect(["bad_input", "not_found"]).toContain(r.structuredContent.reason);
      expect((await s.call(tok, "peek_external_session", { name })).structuredContent.ok).toBe(false);
    }
    expect(f.sends()).toEqual([]);
    expect(f.calls.filter((c) => c[2] === "capture-pane")).toEqual([]);
  });
  it("removing the tag revokes access at once (every call discovers afresh)", async () => {
    const f = fakeTmux({ ken: { list: KEN, pane: { codex_Locksafe: "x\n" } } });
    const { s, code } = await start(f);
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    expect((await s.call(tok, "peek_external_session", { name: "security-mcp" })).structuredContent.ok).toBe(true);
    f.servers.ken.list = "codex_Locksafe\t\n";
    const r = await s.call(tok, "send_to_external_session", { name: "security-mcp", text: "hi" });
    expect(r.structuredContent).toMatchObject({ sent: false, reason: "not_found" });
    expect(f.sends()).toEqual([]);
  });
  it("refuses control characters and empty text without typing anything", async () => {
    const { s, f, code } = await start();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "unlock", { code: code() });
    expect((await s.call(tok, "send_to_external_session", { name: "security-mcp", text: "a\u001b[2Jb" })).structuredContent).toMatchObject({ sent: false, reason: "bad_text" });
    expect((await s.call(tok, "send_to_external_session", { name: "security-mcp", text: " \n " })).structuredContent).toMatchObject({ sent: false, reason: "bad_text" });
    expect(f.sends()).toEqual([]);
  });
  it("the WRITES_DISABLED kill switch stops all three; another app's unlock does not count", async () => {
    const { s, f, code } = await start();
    const claude = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const gpt = (await s.login(GPT, GPT_CB, "gc:read gc:write")).token.access_token;
    await s.call(gpt, "unlock", { code: code() });
    expect(text(await s.call(claude, "list_external_sessions", {}))).toBe(LOCKED_TEXT);
    fs.writeFileSync(path.join(s.dir, "WRITES_DISABLED"), "");
    const r = await s.rpc(gpt, "tools/call", { name: "send_to_external_session", arguments: { name: "security-mcp", text: "hi" } });
    expect(!!(r.error || r.result?.isError || r.result?.structuredContent?.sent === false)).toBe(true);
    expect(f.sends()).toEqual([]);
  });
  it("cannot be configured without step-up", async () => {
    await expect(boot({ writes: { enabled: true }, external: { sockets: ["ken"] } })).rejects.toThrow(/step-up/);
  });
});
