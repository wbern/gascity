import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { listen } from "../src/listen.js";
import { HASH } from "./oauth-helpers.js";

// Built by `npm test`'s pretest step, and by //contrib/gc-mcp:build under Bazel.
const REMOTE = new URL("../dist/remote.js", import.meta.url).pathname;
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-remote-"));
afterAll(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const ok = (_req: http.IncomingMessage, res: http.ServerResponse) => res.end("ok");

async function occupied(): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(ok);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

async function freePort(): Promise<number> {
  const { server, port } = await occupied();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const env = (over: Record<string, string>): NodeJS.ProcessEnv => ({
  ...process.env,
  GC_MCP_CITY: "demo",
  GC_MCP_OWNER_HASH: HASH,
  GC_MCP_STATE_DIR: stateDir,
  ...over,
});

const runRemote = (over: Record<string, string>) =>
  spawnSync(process.execPath, [REMOTE], { env: env(over), encoding: "utf8", timeout: 15_000 });

describe("listen", () => {
  it("resolves once listening", async () => {
    const server = await listen(ok, 0);
    const port = (server.address() as AddressInfo).port;
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("ok");
    server.close();
  });

  it("rejects with EADDRINUSE when the port is taken", async () => {
    const busy = await occupied();
    await expect(listen(ok, busy.port)).rejects.toMatchObject({ code: "EADDRINUSE" });
    busy.server.close();
  });
});

describe("remote entry point (dist/remote.js)", () => {
  it("is built", () => {
    expect(fs.existsSync(REMOTE), "run npm run build first").toBe(true);
  });

  it("exits non-zero with a message when the port is busy", async () => {
    const busy = await occupied();
    try {
      const r = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [REMOTE], {
          env: env({ GC_MCP_PORT: String(busy.port) }),
        });
        let stderr = "";
        child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
        child.on("close", (status) => resolve({ status, stderr }));
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/gc-mcp: .*EADDRINUSE/);
    } finally {
      busy.server.close();
    }
  });

  it("exits 2 on a port that is not a number", () => {
    const r = runRemote({ GC_MCP_PORT: "abc" });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/GC_MCP_PORT must be an integer/);
  });

  it("exits 2 on a malformed owner hash and says to use single quotes", () => {
    const r = runRemote({ GC_MCP_OWNER_HASH: "scrypt1" });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/single quotes/);
  });

  it("exits 2 on a supervisor URL that is not loopback", () => {
    const r = runRemote({ GC_MCP_API_URL: "http://10.0.0.5:8372" });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/loopback/);
  });

  it("starts, prints the URL to paste and answers /healthz", async () => {
    const port = await freePort();
    const child = spawn(process.execPath, [REMOTE], { env: env({ GC_MCP_PORT: String(port) }) });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    try {
      let status = 0;
      for (let i = 0; i < 100 && status !== 200; i++) {
        status = await fetch(`http://127.0.0.1:${port}/healthz`).then(
          (r) => r.status,
          () => 0,
        );
        if (status !== 200) await new Promise((r) => setTimeout(r, 50));
      }
      expect(status, stderr).toBe(200);
      expect(stderr).toContain(`MCP URL to paste: http://127.0.0.1:${port}/mcp`);
      expect(fs.existsSync(path.join(stateDir, "client-id"))).toBe(true);
      expect((fs.statSync(path.join(stateDir, "client-id")).mode & 0o777).toString(8)).toBe("600");
    } finally {
      child.kill("SIGTERM");
    }
  });
});
