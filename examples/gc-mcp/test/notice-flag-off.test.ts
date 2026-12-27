// Attention notices, slices 0 and 2: no user-visible change: flag off nothing differs, flag on adds only whos_next. With every option on (writes, step-up, shell, external tmux, tasks, catalog), the tools/list and the result of
// every tool are byte-identical to what they were before this work (the snapshot was recorded from the commit this feature branches from), and with
// GC_MCP_ATTENTION_NOTICES on, byte-identical except for the whos_next tool. Flag off, notice-state.json is neither read nor written; anything-back off means notices off.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boot, CB, CLAUDE, digestTools, type Booted } from "./fixtures/e2e.js";

const SECRET = Buffer.from("0123456789abcdefghij");
const FIXED = new Date("2026-12-25T12:00:00.000Z");
const dirs: string[] = [];
let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-notice-")); dirs.push(d); return d; };

async function bootAll(deps: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const cwd = tmp();
  s = await boot({ writes: { enabled: true }, stepup: { secret: SECRET }, shell: { cwd }, external: { sockets: ["ken"], exec: (async () => ({ stdout: "", stderr: "", code: 0 })) as any, debounceMs: 0 },
    callsPerMinute: 100_000, deps: { now: () => FIXED, ...deps }, ...extra } as any);
  return (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
}
/** waited_ms comes from the real clock, so it differs by a millisecond between identical runs; nothing else here does. */
const steady = (v: unknown) => JSON.parse(JSON.stringify(v).replace(/(waited_ms\\?":)\d+/g, "$10"));
/** Every listed tool, called with no arguments: its result, or the server's refusal, exactly as the client would receive it. */
async function everyTool(tok: string) {
  const list = await s!.tools(tok), out: Record<string, unknown> = {};
  for (const t of list) out[t.name] = await s!.rpc(tok, "tools/call", { name: t.name, arguments: {} }).then((r) => steady({ result: r.result, error: r.error }));
  return { list, out };
}

describe("attention notices slice 0: no visible change", () => {
  it("flag off: every tool, with every option on, answers byte-identically to before this work", async () => {
    const tok = await bootAll({});
    const { list, out } = await everyTool(tok);
    expect(list.length).toBeGreaterThan(30);
    expect(digestTools(list)).toMatchSnapshot("tools/list digest");
    expect(JSON.stringify(out, null, 1)).toMatchSnapshot("every tool called with no arguments");
  });

  it("flag on: tools/list and every result are byte-identical to flag off, except for the whos_next tool it adds", async () => {
    const off = await everyTool(await bootAll({}));
    s!.close();
    const dir = tmp();
    const on = await everyTool(await bootAll({ attentionNotices: true }, { noticeStateFile: path.join(dir, "notice-state.json") }));
    expect(JSON.stringify(on.list.filter((t) => t.name !== "whos_next"))).toBe(JSON.stringify(off.list));
    expect(on.list.map((t) => t.name)).toContain("whos_next");
    const { whos_next, ...others } = on.out;
    expect(whos_next).toBeDefined();
    expect(JSON.stringify(others)).toBe(JSON.stringify(off.out));
  });

  it("ambient notices on with no agent listed: tools/list and every result are byte-identical to attention notices alone, so nothing is built", async () => {
    const dir = tmp();
    const base = await everyTool(await bootAll({ attentionNotices: true }, { noticeStateFile: path.join(dir, "notice-state.json") }));
    s!.close();
    const on = await everyTool(await bootAll({ attentionNotices: true, ambientNotices: true, ambientAgents: [] }, { noticeStateFile: path.join(tmp(), "notice-state.json") }));
    expect(JSON.stringify(on.list)).toBe(JSON.stringify(base.list));
    expect(JSON.stringify(on.out)).toBe(JSON.stringify(base.out));
  });

  it("flag off: notice-state.json is neither read nor written (an unreadable one does not even matter)", async () => {
    const dir = tmp(), file = path.join(dir, "notice-state.json");
    fs.writeFileSync(file, "garbage that would disable notices if it were read", { mode: 0o600 });
    const before = fs.readFileSync(file, "utf8");
    const tok = await bootAll({}, { noticeStateFile: file });
    await everyTool(tok);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(fs.readdirSync(dir)).toEqual(["notice-state.json"]);
  });

  it("flag on with no notices: the file is not even created", async () => {
    const dir = tmp(), file = path.join(dir, "notice-state.json");
    const tok = await bootAll({ attentionNotices: true }, { noticeStateFile: file });
    await everyTool(tok);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("anything-back off means notices off: the state file is never read", async () => {
    const dir = tmp(), file = path.join(dir, "notice-state.json");
    fs.writeFileSync(file, "garbage", { mode: 0o600 });
    const tok = await bootAll({ attentionNotices: true, anythingBack: false }, { noticeStateFile: file });
    await everyTool(tok);
    expect(fs.readFileSync(file, "utf8")).toBe("garbage");
  });
});
