import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { OwnerApprovalProvider } from "../src/oauth.js";
import { loadPrivateJson, PrivateStateError, savePrivateJson } from "../src/private-json.js";
import { fakeDeps } from "./fixtures.js";
import { boot, CID, HASH } from "./oauth-helpers.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-state-"));
const RESOURCE = new URL("http://127.0.0.1:47811/mcp");
const provider = (stateFile: string) =>
  new OwnerApprovalProvider({ resource: RESOURCE, ownerHash: HASH, clientId: CID, stateFile });

describe("OAuth state at rest", () => {
  it("is written 0600 and holds token hashes only", async () => {
    const s = await boot();
    const tok = await s.login();
    const refreshed = (await (await s.refresh(tok.refresh_token)).json()) as {
      access_token: string;
      refresh_token: string;
    };
    const f = path.join(s.dir, "state.json");
    expect((fs.statSync(f).mode & 0o777).toString(8)).toBe("600");
    const raw = fs.readFileSync(f, "utf8");
    for (const t of [tok.access_token, tok.refresh_token, refreshed.refresh_token]) {
      expect(raw).not.toContain(t);
    }
    const parsed = JSON.parse(raw) as { version: number; refresh: object; used: object };
    expect(parsed.version).toBe(1);
    expect(Object.keys(parsed.refresh)).toHaveLength(1);
    expect(Object.keys(parsed.used)).toHaveLength(1);
  });

  it("survives a restart: a refresh token issued before works after", async () => {
    const dir = tmp();
    const stateFile = path.join(dir, "state.json");
    const before = provider(stateFile);
    const client = (await before.clientsStore.getClient(CID))!;
    // Plant a code the way consent() records one (by hash), then exchange it.
    const internals = before as unknown as { codes: Map<string, unknown> };
    const code = "test-code";
    internals.codes.set(crypto.createHash("sha256").update(code).digest("hex"), {
      clientId: CID,
      challenge: "c",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      scopes: ["gc:read"],
      exp: Date.now() + 60_000,
    });
    const tokens = await before.exchangeAuthorizationCode(
      client,
      code,
      undefined,
      undefined,
      RESOURCE,
    );
    const after = provider(stateFile);
    const rotated = await after.exchangeRefreshToken(
      client,
      tokens.refresh_token!,
      undefined,
      RESOURCE,
    );
    expect(rotated.access_token).toBeTruthy();
    await expect(after.verifyAccessToken(rotated.access_token)).resolves.toMatchObject({
      clientId: CID,
    });
    // Access tokens live in memory only: the old one is gone after the restart.
    await expect(after.verifyAccessToken(tokens.access_token)).rejects.toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const broken: [string, (file: string) => void][] = [
    ["corrupt JSON", (f) => fs.writeFileSync(f, "{not json", { mode: 0o600 })],
    [
      "a wrong shape",
      (f) => fs.writeFileSync(f, JSON.stringify({ clients: {}, refresh: [] }), { mode: 0o600 }),
    ],
    [
      "mode 0644",
      (f) => {
        fs.writeFileSync(f, JSON.stringify({ version: 1, refresh: {}, used: {} }));
        fs.chmodSync(f, 0o644);
      },
    ],
    [
      "a symlink",
      (f) => {
        const target = `${f}.real`;
        fs.writeFileSync(target, JSON.stringify({ version: 1, refresh: {}, used: {} }), {
          mode: 0o600,
        });
        fs.symlinkSync(target, f);
      },
    ],
  ];
  for (const [what, make] of broken) {
    it(`fails loudly on ${what} instead of starting clean`, () => {
      const dir = tmp();
      const f = path.join(dir, "state.json");
      make(f);
      expect(() => provider(f)).toThrow(PrivateStateError);
      expect(() =>
        createApp({
          deps: fakeDeps().deps,
          publicUrl: new URL("http://127.0.0.1:1"),
          ownerHash: HASH,
          clientId: CID,
          stateFile: f,
        }),
      ).toThrow(PrivateStateError);
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }

  it("starts empty when there is no state file yet", () => {
    const dir = tmp();
    expect(() => provider(path.join(dir, "state.json"))).not.toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("private JSON files", () => {
  it("save atomically at 0600 and leave no temp files", () => {
    const dir = tmp();
    const f = path.join(dir, "nested", "x.json");
    savePrivateJson(f, { a: 1 });
    savePrivateJson(f, { a: 2 });
    expect(fs.readdirSync(path.dirname(f))).toEqual(["x.json"]);
    expect((fs.statSync(f).mode & 0o777).toString(8)).toBe("600");
    expect(loadPrivateJson(f)).toEqual({ a: 2 });
    expect(loadPrivateJson(path.join(dir, "missing.json"))).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("report a failed save as PrivateStateError and clean up", () => {
    const dir = tmp();
    const blocker = path.join(dir, "file");
    fs.writeFileSync(blocker, "");
    expect(() => savePrivateJson(path.join(blocker, "x.json"), {})).toThrow(PrivateStateError);
    expect(fs.readdirSync(dir)).toEqual(["file"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
