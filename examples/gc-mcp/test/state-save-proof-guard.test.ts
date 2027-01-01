// The production-path guard of scripts/state-save-proof.mjs (gcw-e2p74, A4): symlinks cannot get around it, and it acts before anything is created.
import { afterEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-expect-error plain .mjs script module
import { canonical, forbiddenRootOf, forbiddenRoots } from "../scripts/state-save-guard.mjs";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-guard-"))); dirs.push(d); return d; };

it("a symlinked $HOME does not hide ~/.local/state/gc-mcp", () => {
  const base = tmp(), real = path.join(base, "realhome"), link = path.join(base, "home");
  fs.mkdirSync(path.join(real, ".local", "state", "gc-mcp"), { recursive: true });
  fs.symlinkSync(real, link);
  const roots = forbiddenRoots(link);              // HOME is the symlink
  expect(forbiddenRootOf(path.join(real, ".local", "state", "gc-mcp", "scratch"), roots)).toBeDefined();   // reached through the real path
  expect(forbiddenRootOf(path.join(link, ".local", "state", "gc-mcp"), roots)).toBeDefined();               // reached through the link
  expect(forbiddenRootOf(path.join(base, "elsewhere"), roots)).toBeUndefined();
});

it("a forbidden root that does not exist yet is still matched through its deepest existing ancestor (/var -> /private/var style)", () => {
  const base = tmp(), real = path.join(base, "private");
  fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(base, "var"));
  expect(canonical(path.join(base, "var", "lib", "gc-mcp"))).toBe(path.join(real, "lib", "gc-mcp"));
  const roots = [canonical(path.join(base, "var", "lib", "gc-mcp"))];
  expect(forbiddenRootOf(path.join(base, "var", "lib", "gc-mcp", "x"), roots)).toBeDefined();
  expect(forbiddenRootOf(path.join(real, "lib", "gc-mcp", "x"), roots)).toBeDefined();
  expect(forbiddenRootOf(path.join(real, "lib", "gc-mcp-other"), roots)).toBeUndefined();   // a sibling with the same prefix is not under it
});

it("the script refuses a production TMPDIR, exits 2, and creates nothing there", () => {
  const base = tmp(), real = path.join(base, "realhome"), link = path.join(base, "home");
  const prod = path.join(real, ".local", "state", "gc-mcp");
  fs.mkdirSync(prod, { recursive: true });
  fs.symlinkSync(real, link);
  const r = spawnSync(process.execPath, [new URL("../scripts/state-save-proof.mjs", import.meta.url).pathname], { env: { ...process.env, HOME: link, TMPDIR: prod }, encoding: "utf8" });
  if (process.getuid?.() === 0) return;   // the script refuses root first; nothing more to prove
  expect(r.status).toBe(2);
  expect(r.stderr).toContain("refusing to use");
  expect(fs.readdirSync(prod)).toEqual([]);   // no mkdtemp, no mkdir
});
