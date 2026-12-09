import { spawn, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { verifyPassphrase } from "../src/oauth.js";

const SCRIPT = new URL("../scripts/hash-passphrase.mjs", import.meta.url).pathname;
const PASS = "correct horse battery";

const run = (input: string) =>
  spawnSync(process.execPath, [SCRIPT], { input, encoding: "utf8", timeout: 15_000 });

describe("scripts/hash-passphrase.mjs with piped stdin", () => {
  it("prints one verifier for the passphrase, with the trailing newline removed", () => {
    const r = run(`${PASS}\n`);
    expect(r.status).toBe(0);
    const lines = r.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^scrypt1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(verifyPassphrase(PASS, lines[0])).toBe(true);
    expect(verifyPassphrase(`${PASS}\n`, lines[0])).toBe(false);
    expect(r.stdout + r.stderr).not.toContain(PASS);
  });

  it("reads every chunk, and works without a trailing newline", async () => {
    const out = await new Promise<{ status: number | null; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [SCRIPT]);
      let stdout = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
      child.on("close", (status) => resolve({ status, stdout }));
      child.stdin.write("correct horse ");
      setTimeout(() => child.stdin.end("battery"), 50);
    });
    expect(out.status).toBe(0);
    expect(verifyPassphrase(PASS, out.stdout.trim())).toBe(true);
  });

  it("removes only one trailing newline", () => {
    const r = run(`${PASS}\n\n`);
    expect(r.status).toBe(0);
    expect(verifyPassphrase(`${PASS}\n`, r.stdout.trim())).toBe(true);
  });

  it("exits 1 on empty input", () => {
    for (const input of ["", "\n"]) {
      const r = run(input);
      expect(r.status, JSON.stringify(input)).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toMatch(/no passphrase/);
    }
  });

  it("exits 1 on a passphrase shorter than 12 characters", () => {
    const r = run("short\n");
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/at least 12/);
    expect(r.stderr).not.toContain("short");
  });
});
