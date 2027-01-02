// Recap S4 at process level: GC_MCP_RECAP_BEFORE_REPLY parses like the other switches, says when it has no effect, and main.ts hands it to the app. Built once into dist-test-s4/ (gitignored).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hashPassphraseForTest } from "./fixtures/stepup-startup.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, "dist-test-s4");
const dirs: string[] = [];
beforeAll(() => { execFileSync(process.execPath, [path.join(ROOT, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json", "--outDir", OUT], { cwd: ROOT }); }, 120_000);
afterAll(() => { dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })); fs.rmSync(OUT, { recursive: true, force: true }); });

function startMain(env: Record<string, string>) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-s4-")); dirs.push(state);
  const r = spawnSync(process.execPath, [path.join(OUT, "main.js")], { env: { PATH: process.env.PATH ?? "", HOME: state, GC_MCP_OWNER_HASH: hashPassphraseForTest(), GC_MCP_STATE_DIR: state, GC_MCP_API_URL: "http://127.0.0.1:1", GC_MCP_PORT: "47898", ...env }, encoding: "utf8", timeout: 20_000 });
  return { code: r.status, err: r.stderr };
}

describe("GC_MCP_RECAP_BEFORE_REPLY at start-up", () => {
  it("unset: off, and no note about it", () => {
    const r = startMain({});
    expect(r.err).toContain("gc-mcp: recap before the reply off");
    expect(r.err).not.toContain("GC_MCP_RECAP_BEFORE_REPLY has no effect");
  });
  it("a value other than 0 or 1 refuses to start, naming the variable", () => {
    const r = startMain({ GC_MCP_RECAP_BEFORE_REPLY: "yes" });
    expect(r.code).toBe(2);
    expect(r.err).toContain("GC_MCP_RECAP_BEFORE_REPLY must be 0 or 1");
  });
  it("on below recap level 2: ON, and it says it has no effect", () => {
    for (const level of ["0", "1"]) {
      const r = startMain({ GC_MCP_RECAP_BEFORE_REPLY: "1", GC_MCP_RECAP_LEVEL: level });
      expect(r.err).toContain("gc-mcp: recap before the reply ON");
      expect(r.err).toContain("GC_MCP_RECAP_BEFORE_REPLY has no effect below recap level 2");
    }
  });
  it("on at level 2 with catch-up off: the heard mark alone; with catch-up on: no note", () => {
    expect(startMain({ GC_MCP_RECAP_BEFORE_REPLY: "1", GC_MCP_RECAP_LEVEL: "2" }).err).toContain("recap before the reply uses the heard mark only");
    const on = startMain({ GC_MCP_RECAP_BEFORE_REPLY: "1", GC_MCP_RECAP_LEVEL: "2", GC_MCP_CATCH_UP: "1" });
    expect(on.err).toContain("gc-mcp: recap before the reply ON");
    expect(on.err).not.toMatch(/heard mark only|has no effect below/);
  });
  it("main.ts hands the switch to the app next to the recap level", () => {
    expect(fs.readFileSync(path.join(ROOT, "src/main.ts"), "utf8")).toMatch(/recapLevel,\s*recapBeforeReply,/);
  });
});
