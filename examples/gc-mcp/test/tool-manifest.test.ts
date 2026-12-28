// The tool manifest (gcw-uut2h.1): every registered tool says which gc command reproduces it and which API operations it calls; the
// answers carry the rendered command; and this file fails when a tool is added without an entry or an operationId stops existing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it } from "vitest";
import { buildTools, type Deps, type ToolDef } from "../src/tools.js";
import { GcClient } from "../src/gc-client.js";
import { renderCli, TOOL_MANIFEST, withCliEquivalent } from "../src/tool-manifest.js";
import { SPOKEN_MAX } from "../src/voice.js";
import { boot, CB, CLAUDE, type Booted } from "./fixtures/e2e.js";

const spec = JSON.parse(fs.readFileSync(new URL("../../../internal/api/openapi.json", import.meta.url), "utf8"));
const operationIds = new Set<string>(Object.values<any>(spec.paths).flatMap((p) => Object.values<any>(p).map((o) => o?.operationId).filter(Boolean)));

const SECRET = Buffer.from("0123456789abcdefghij");
const dirs: string[] = [];
let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

/** The names of every tool the server can register with every switch on: writes, step-up, shell, external tmux, attention notices, catch-up and its recap agent. */
async function allRegisteredTools(): Promise<string[]> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-manifest-")); dirs.push(cwd);
  s = await boot({ writes: { enabled: true }, stepup: { secret: SECRET }, shell: { cwd }, external: { sockets: ["ken"], exec: (async () => ({ stdout: "", stderr: "", code: 0 })) as any, debounceMs: 0 },
    noticeStateFile: path.join(cwd, "notice-state.json"), catchUpStateFile: path.join(cwd, "catch-up-state.json"), deps: { attentionNotices: true, catchUpOn: true, recapAgent: "overseer" } } as any);
  const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
  return (await s.tools(tok)).map((t) => t.name as string);
}

describe("the manifest covers every registered tool", () => {
  it("has an entry for each tool, and none for a tool that does not exist", async () => {
    const names = await allRegisteredTools();
    for (const n of ["spawn_session", "mail_send", "bead_sling", "run_command", "task_status", "unlock", "list_external_sessions", "whos_next", "ask_for_recap"]) expect(names).toContain(n);
    expect(names.filter((n) => !(n in TOOL_MANIFEST))).toEqual([]);
    expect(Object.keys(TOOL_MANIFEST).filter((n) => !names.includes(n))).toEqual([]);
  });

  it("gives every entry a command template, or null with a one-line reason", () => {
    for (const [name, e] of Object.entries(TOOL_MANIFEST)) {
      if (e.cli === null) { expect(e.reason, `${name} has no command and no reason`).toMatch(/\S/); expect(e.reason).not.toMatch(/\n/); }
      else expect(e.cli, name).toMatch(/^gc [a-z]/);
    }
  });

  it("names only operationIds that exist in internal/api/openapi.json", () => {
    for (const [name, e] of Object.entries(TOOL_MANIFEST)) for (const op of e.api) expect(operationIds.has(op), `${name}: ${op}`).toBe(true);
  });

  it("names an API operation for every tool except the ones that never call the city API", () => {
    const none = Object.entries(TOOL_MANIFEST).filter(([, e]) => e.api.length === 0).map(([n]) => n).sort();
    expect(none).toEqual(["gc_api_list_operations", "gc_api_read", "list_external_sessions", "lock_now", "peek_external_session", "run_command", "send_to_external_session", "task_status", "unlock", "unlock_status", "whos_next"]);
  });

  it("uses only gc verbs the CLI has", () => {
    const verbs = new Set(["agent", "bd", "events", "mail", "ready", "session", "skill", "sling", "status"]);
    for (const [name, e] of Object.entries(TOOL_MANIFEST)) if (e.cli) expect(verbs.has(e.cli.split(" ")[1]), `${name}: ${e.cli}`).toBe(true);
  });
});

describe("renderCli", () => {
  const T = "gc mail send {to} -s <subject> [--rig {rig}]";
  it("fills arguments, keeps literal placeholders, and drops an optional group whose argument is missing", () => {
    expect(renderCli(T, { to: "gas-city-wbern/architect", subject: "do not render me" })).toBe("gc mail send gas-city-wbern/architect -s <subject>");
    expect(renderCli(T, { to: "a", rig: "r1" })).toBe("gc mail send a -s <subject> --rig r1");
  });
  it("shows <name> for a required argument that was not given", () => {
    expect(renderCli("gc session peek {session}", {})).toBe("gc session peek <session>");
  });
  it("single-quotes anything that is not plainly safe", () => {
    expect(renderCli("gc bd create {title}", { title: "it's $(rm -rf /); `x` & y" })).toBe(`gc bd create 'it'\\''s $(rm -rf /); \`x\` & y'`);
    expect(renderCli("gc session peek {session}", { session: "a b" })).toBe("gc session peek 'a b'");
  });
  it("redacts secrets in rendered values", () => {
    expect(renderCli("gc bd create {title}", { title: "token=hunter2abcdef" })).not.toContain("hunter2abcdef");
  });
  it("renders a placeholder, not a value, for control characters and over-long values", () => {
    expect(renderCli("gc session peek {session}", { session: "a\nb" })).toBe("gc session peek <session>");
    expect(renderCli("gc session peek {session}", { session: "x".repeat(300) })).toBe("gc session peek <session>");
  });
  it("never renders mail subjects, bodies or message text", () => {
    for (const t of [TOOL_MANIFEST.mail_send.cli, TOOL_MANIFEST.mail_reply.cli, TOOL_MANIFEST.send_to_session.cli]) expect(t).not.toMatch(/\{(subject|body|text)\}/);
    expect(renderCli(TOOL_MANIFEST.mail_send.cli!, { to: "x", subject: "SUBJ", body: "BODY" })).not.toMatch(/SUBJ|BODY/);
    expect(renderCli(TOOL_MANIFEST.send_to_session.cli!, { session: "x", text: "MSGTEXT" })).not.toMatch(/MSGTEXT/);
  });
});

describe("answers carry the command", () => {
  const tool = (name: string, text = "Done.", structured: Record<string, unknown> = { ok: true }): ToolDef =>
    ({ name, title: name, description: "", inputShape: {}, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, handler: async () => ({ text, structured }) });

  it("appends one short clause and returns structured.cli_equivalent", async () => {
    const r = await withCliEquivalent([tool("mail_send")])[0].handler({ to: "gas-city-wbern/architect", subject: "S" });
    expect(r.text).toBe("Done. Same as: gc mail send gas-city-wbern/architect -s <subject>");
    expect(r.structured.cli_equivalent).toBe("gc mail send gas-city-wbern/architect -s <subject>");
  });

  it("adds --notify (and --dedup) to mail_send only when asked for, never the values", async () => {
    const run = (a: Record<string, unknown>) => withCliEquivalent([tool("mail_send")])[0].handler({ to: "w", subject: "S", ...a });
    expect((await run({ notify: true })).structured.cli_equivalent).toBe("gc mail send w -s <subject> --notify");
    expect((await run({ notify: true, dedup: "disk-warn:hq" })).structured.cli_equivalent).toBe("gc mail send w -s <subject> --notify --dedup <key>");
    for (const a of [{}, { notify: false }]) expect((await run(a)).structured.cli_equivalent).toBe("gc mail send w -s <subject>");
    const reply = (a: Record<string, unknown>) => withCliEquivalent([tool("mail_reply")])[0].handler({ id: "gc-1", body: "b", ...a });
    expect((await reply({ notify: true })).structured.cli_equivalent).toBe("gc mail reply gc-1 -m <body> --notify");
    expect((await reply({})).structured.cli_equivalent).toBe("gc mail reply gc-1 -m <body>");
  });

  it("keeps consecutive spaces inside a quoted value and single-spaces the template", async () => {
    const r = await withCliEquivalent([tool("bead_create")])[0].handler({ title: "Draft  plan", rig: "r" });
    expect(r.structured.cli_equivalent).toBe("gc bd create 'Draft  plan' --rig r");
    expect(renderCli("gc  a   {x}   [--f  {y}]   z", { x: "p  q" })).toBe("gc a 'p  q' z");
  });

  it("quotes a hostile alias and never renders the subject or body", async () => {
    const r = await withCliEquivalent([tool("mail_send")])[0].handler({ to: "a; rm -rf /", subject: "secret subject", body: "secret body" });
    expect(r.structured.cli_equivalent).toBe("gc mail send 'a; rm -rf /' -s <subject>");
    expect(r.text).not.toMatch(/secret (subject|body)/);
  });

  it("keeps a spoken answer within the cap but still returns the command in structured output", async () => {
    const full = "x".repeat(SPOKEN_MAX - 4);
    const r = await withCliEquivalent([tool("session_state", full)])[0].handler({ session: "steve" });
    expect(r.text).toBe(full);
    expect(r.structured.cli_equivalent).toBe("gc session list");
  });

  it("adds the clause to a spoken answer that has room", async () => {
    const r = await withCliEquivalent([tool("session_state", "steve is idle.")])[0].handler({ session: "steve" });
    expect(r.text).toBe("steve is idle. Same as: gc session list");
    expect(r.text.length).toBeLessThanOrEqual(SPOKEN_MAX);
  });

  it("leaves the answer of a tool with no gc equivalent exactly as it is", async () => {
    const r = await withCliEquivalent([tool("run_command")])[0].handler({ command: "ls" });
    expect(r).toEqual({ text: "Done.", structured: { ok: true } });
  });

  it("leaves a refusal alone", async () => {
    const r = await withCliEquivalent([tool("mail_send", "Refused.", { sent: false, reason: "not_unlocked" })])[0].handler({ to: "x", subject: "y" });
    expect(r).toEqual({ text: "Refused.", structured: { sent: false, reason: "not_unlocked" } });
  });

  it("leaves a stopped wait (agent error, not running, unlogged) alone", async () => {
    const structured = { found: true, complete: false, completion: "not_proven", reply_available: false, wait_stopped: true, reason: "agent_reported_error" };
    const r = await withCliEquivalent([tool("wait_for_reply", "It is reporting an error.", structured)])[0].handler({ session: "s" });
    expect(r).toEqual({ text: "It is reporting an error.", structured });
  });

  it("does not repeat a command the answer already carries (spawn_session)", async () => {
    const r = await withCliEquivalent([tool("spawn_session", "Started. Same as: gc session new a --no-attach", { sent: true, cli_equivalent: "gc session new a --no-attach" })])[0].handler({ template: "a" });
    expect(r.text).toBe("Started. Same as: gc session new a --no-attach");
  });

  it("passes a tool that is not in the manifest through unchanged", () => {
    const x = tool("not_a_tool");
    expect(withCliEquivalent([x])[0]).toBe(x);
  });

  it("is applied by buildTools to the real tools", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ name: "gc2", agents: { running: 1, total: 2 }, work: {}, mail: {} }))) as typeof fetch;
    const deps: Deps = { gc: new GcClient({ baseUrl: "http://127.0.0.1:1", city: "c", fetchImpl }), mailAgent: "human", now: () => new Date() };
    const r = await buildTools(deps, { client: "c", principal: "p", scopes: ["gc:read"] }).find((t) => t.name === "city_status")!.handler({});
    expect(r.structured.cli_equivalent).toBe("gc status");
    expect(r.text).toMatch(/ Same as: gc status$/);
  });
});
