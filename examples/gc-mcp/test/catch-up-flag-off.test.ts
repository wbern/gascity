// GC_MCP_CATCH_UP: off, nothing changes (the tool list, the instructions, every result, the state file); on, only catch_up is added and the two descriptions and the
// instructions that route to it change; and over the wire the touch confirms the pending window for both of the owner's apps.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CatchUpStore } from "../src/catch-up-state.js";
import { ATTENTION_LINE, CATCH_UP_LINE, INSTRUCTIONS, instructionsFor, NO_CATCH_UP_LINE } from "../src/instructions.js";
import { CATCH_UP_DESCRIPTION } from "../src/catch-up.js";
import { CATCH_UP_STATUS_DESCRIPTION } from "../src/catch-up-status.js";
import { BOOKMARK, catchUpCity, NOW } from "./fixtures/catch-up-city.js";
import { boot, CB, CLAUDE, GPT, GPT_CB, type Booted } from "./fixtures/e2e.js";

const SECRET = Buffer.from("0123456789abcdefghij");
const dirs: string[] = [];
let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-off-")); dirs.push(d); return d; };
const steady = (v: unknown) => JSON.parse(JSON.stringify(v).replace(/(waited_ms\\?":)\d+/g, "$10"));

async function bootAll(deps: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const cwd = tmp();
  s = await boot({ writes: { enabled: true }, stepup: { secret: SECRET }, shell: { cwd }, external: { sockets: ["ken"], exec: (async () => ({ stdout: "", stderr: "", code: 0 })) as any, debounceMs: 0 },
    callsPerMinute: 100_000, deps: { now: () => NOW, ...deps }, ...extra } as any);
  return (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
}
async function everyTool(tok: string) {
  const list = await s!.tools(tok), out: Record<string, unknown> = {};
  for (const t of list) out[t.name] = await s!.rpc(tok, "tools/call", { name: t.name, arguments: {} }).then((r) => steady({ result: r.result, error: r.error }));
  return { list, out };
}
const instructions = async (tok: string): Promise<string> => (await s!.rpc(tok, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw", version: "1" } })).result.instructions;

describe("catch-up flag off", () => {
  it("unset and explicitly off are byte-identical: tools/list, the instructions and every tool called with no arguments; no catch_up", async () => {
    const unset = await everyTool(await bootAll({}));
    const unsetInstructions = await instructions((await s!.login(CLAUDE, CB, "gc:read")).token.access_token);
    s!.close();
    const off = await everyTool(await bootAll({ catchUpOn: false }, { catchUpStateFile: path.join(tmp(), "catch-up-state.json") }));
    expect(JSON.stringify(off.list)).toBe(JSON.stringify(unset.list));
    expect(JSON.stringify(off.out)).toBe(JSON.stringify(unset.out));
    expect(off.list.map((t) => t.name)).not.toContain("catch_up");
    expect(off.list.map((t) => t.name)).not.toContain("catch_up_status");
    expect(unsetInstructions).toBe(`${INSTRUCTIONS}\n${NO_CATCH_UP_LINE}`);
  });

  it("never reads or writes catch-up-state.json, even a corrupt one", async () => {
    const dir = tmp(), file = path.join(dir, "catch-up-state.json");
    fs.writeFileSync(file, "garbage that would turn the bookmark off if it were read", { mode: 0o600 });
    const before = fs.readFileSync(file, "utf8");
    await everyTool(await bootAll({}, { catchUpStateFile: file }));
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(fs.readdirSync(dir)).toEqual(["catch-up-state.json"]);
  });

  it("instructionsFor adds the routing line for the flag state: catch-up's with it, the briefing and whats_new one without", () => {
    expect(instructionsFor({ catchUp: false })).toBe(`${INSTRUCTIONS}\n${NO_CATCH_UP_LINE}`);
    expect(instructionsFor()).toBe(`${INSTRUCTIONS}\n${NO_CATCH_UP_LINE}`);
    expect(instructionsFor({ catchUp: true })).toBe(`${INSTRUCTIONS}\n${CATCH_UP_LINE}`);
    expect(instructionsFor({ notices: true, catchUp: true })).toBe(`${instructionsFor({ notices: true })}`.replace(`\n${NO_CATCH_UP_LINE}`, `\n${CATCH_UP_LINE}`));
    expect(instructionsFor({ notices: true, catchUp: true })).toContain(ATTENTION_LINE);
    expect(NO_CATCH_UP_LINE).toBe("For how are things, is anything going on or what's new use briefing.");
  });
});

describe("catch-up flag on", () => {
  it("adds catch_up and changes no other definition: briefing and whats_new read the same with the flag on and off; no other tool or result differs", async () => {
    const off = await everyTool(await bootAll({}));
    s!.close();
    const on = await everyTool(await bootAll({ catchUpOn: true }, { catchUpStateFile: path.join(tmp(), "catch-up-state.json") }));
    const rest = on.list.filter((t) => t.name !== "catch_up" && t.name !== "catch_up_status");   // catch_up_status (gcw-hd28c) is added with it
    expect(rest.map((t) => t.name)).toEqual(off.list.map((t) => t.name));
    expect(JSON.stringify(rest)).toBe(JSON.stringify(off.list));
    const text = (l: any[], n: string) => l.find((t) => t.name === n).description as string;
    for (const n of ["briefing", "whats_new"]) expect(text(on.list, n), n).toBe(text(off.list, n));
    // briefing never names a tool that may be absent; whats_new's description is flag-independent and names catch_up (with briefing as the fallback), because its routing must hold on every host.
    expect(text(off.list, "briefing")).not.toMatch(/catch_up/);
    expect(text(off.list, "whats_new")).toMatch(/Not a recap: for what happened, what's new or what did I miss, use catch_up, or briefing when catch_up is not listed\./);
    expect(on.list.find((t) => t.name === "catch_up").description).toBe(CATCH_UP_DESCRIPTION);
    expect(on.list.find((t) => t.name === "catch_up_status").description).toBe(CATCH_UP_STATUS_DESCRIPTION);
    const { catch_up, catch_up_status, ...others } = on.out;
    expect(catch_up).toBeDefined();
    expect(catch_up_status).toBeDefined();
    expect(JSON.stringify(others)).toBe(JSON.stringify(off.out));
  });

  it("serves the extra instruction line over the wire, and INSTRUCTIONS itself is unchanged", async () => {
    const tok = await bootAll({ catchUpOn: true }, { catchUpStateFile: path.join(tmp(), "catch-up-state.json") });
    expect(await instructions(tok)).toBe(instructionsFor({ catchUp: true, stepUp: true }));   // this token holds gc:write on a step-up host
    expect(INSTRUCTIONS.length).toBeLessThan(1900);
  });

  it("over the wire: an answer is confirmed by the owner's next call from either app, and the file keeps the window", async () => {
    const dir = tmp(), file = path.join(dir, "catch-up-state.json"), city = catchUpCity({ variant: "A" });
    const clock = { t: Date.now() };   // the OAuth provider shares this clock, so it must be real time for its tokens to be live
    const seed = new CatchUpStore({ file, ownerIds: [CLAUDE, GPT], now: () => clock.t });
    seed.begin("owner", { from: { seq: 0, at: BOOKMARK.at - 3_600_000 }, through: BOOKMARK, answered_at: clock.t });
    seed.touch("owner", { tool: "city_status", page: false });
    s = await boot({ catchUpStateFile: file, now: () => clock.t, callsPerMinute: 100_000, deps: { gc: city.gc, catchUpOn: true, now: () => new Date(clock.t) } } as any);
    const claude = (await s.login(CLAUDE, CB, "gc:read")).token.access_token, gpt = (await s.login(GPT, GPT_CB, "gc:read")).token.access_token;
    const state = () => new CatchUpStore({ file, ownerIds: [CLAUDE, GPT], now: () => clock.t, onError: () => {} }).get("owner");

    const first = await s.call(claude, "catch_up", { format: "voice" });
    expect(first.structuredContent.bookmark).toMatchObject({ state: "committed", pending_set: true });
    expect(first.content[0].text.length).toBeLessThanOrEqual(400);
    expect(state()).toMatchObject({ committed: BOOKMARK, pending: { through: { seq: city.head() } } });

    await s.call(claude, "catch_up", { format: "voice" });   // a default answer again confirms nothing
    expect(state().pending).not.toBeNull();

    await s.call(gpt, "city_status", {});   // the other app's next successful call does
    expect(state()).toMatchObject({ pending: null, committed: { seq: city.head() }, last_recap: { confirmed: true } });

    const audit = s.audit().filter((l) => l.tool === "catch_up");
    expect(audit).toHaveLength(2);
    expect(audit.every((l) => l.ok === true)).toBe(true);
  });
});
