// GC_MCP_CATCH_UP: off, nothing changes (the tool list, the instructions, every result, the state file); on, only catch_up is added and the two descriptions and the
// instructions that route to it change; and over the wire the touch confirms the pending window for both of the owner's apps.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CatchUpStore } from "../src/catch-up-state.js";
import { ATTENTION_LINE, CATCH_UP_LINE, INSTRUCTIONS, instructionsFor, NO_CATCH_UP_LINE } from "../src/instructions.js";
import { CATCH_UP_DESCRIPTION } from "../src/catch-up.js";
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
    expect(NO_CATCH_UP_LINE).toBe("For how are things or is anything going on use briefing; for what is new in a window use whats_new.");
    expect(CATCH_UP_LINE).toBe("For what did I miss, how's it going, how are things or anything new use catch_up; for who is working or waiting right now use briefing. Speak its headline and items, then offer more.");
  });
});

describe("catch-up flag on", () => {
  it("adds catch_up and changes only the descriptions of briefing and whats_new; no other tool or result differs", async () => {
    const off = await everyTool(await bootAll({}));
    s!.close();
    const on = await everyTool(await bootAll({ catchUpOn: true }, { catchUpStateFile: path.join(tmp(), "catch-up-state.json") }));
    const rest = on.list.filter((t) => t.name !== "catch_up");
    expect(rest.map((t) => t.name)).toEqual(off.list.map((t) => t.name));
    const changed = rest.filter((t, i) => JSON.stringify(t) !== JSON.stringify(off.list[i])).map((t) => t.name);
    expect(changed).toEqual(["briefing", "whats_new"]);
    for (const t of rest) { const o = off.list.find((x) => x.name === t.name); expect({ ...t, description: "" }).toEqual({ ...o, description: "" }); }
    expect(on.list.find((t) => t.name === "whats_new").description).toBe("Raw event counts for a window. For what did I miss or how's it going, use catch_up.");
    expect(on.list.find((t) => t.name === "briefing").description).toMatch(/^Use when the person asks how their agents are doing right now, who is working, or who is waiting\..*For what changed while they were away, use catch_up\./);
    expect(on.list.find((t) => t.name === "catch_up").description).toBe(CATCH_UP_DESCRIPTION);
    const { catch_up, ...others } = on.out;
    expect(catch_up).toBeDefined();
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
