import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { b64u, boot, CID, getJson, HASH, mcpClient, PASS } from "./oauth-helpers.js";
import { fakeDeps } from "./fixtures.js";

const TOOL_COUNT = 13;
const JSON_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};
const LIST = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

describe("discovery and the owner's client", () => {
  it("serves RFC 9728 / 8414 metadata and has no registration endpoint", async () => {
    const s = await boot();
    const pr = await getJson(`${s.base}/.well-known/oauth-protected-resource/mcp`);
    expect(pr.resource).toBe(`${s.base}/mcp`);
    expect(pr.scopes_supported).toEqual(["gc:read"]);
    const as = await getJson(`${s.base}/.well-known/oauth-authorization-server`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.registration_endpoint).toBeUndefined();
    const reg = await fetch(`${s.base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(reg.status).toBe(404);
  });

  it("answers 401 without a token and points at the resource metadata", async () => {
    const s = await boot();
    const r = await s.mcpCall(null);
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("refuses an unknown client id and a redirect that is not allowed", async () => {
    const s = await boot();
    expect((await s.authorize({ cid: "someone-else" })).status).toBe(400);
    expect((await s.authorize({ redirect: "https://evil.example/cb" })).status).toBe(400);
    expect((await s.authorize({ redirect: "https://chatgpt.com/connector/oauth/x1" })).status).toBe(
      400,
    );
  });

  it("allows an operator-listed extra redirect and names its origin in the consent CSP", async () => {
    const extra = "https://chatgpt.com/connector/oauth/abc123";
    const s = await boot({ extraRedirects: [extra] });
    const a = await s.authorize({ redirect: extra });
    expect(a.status).toBe(200);
    const csp = a.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("https://chatgpt.com");
    expect(csp).toContain("https://claude.ai");
    expect(await a.text()).toContain("chatgpt.com");
    const { verifier, c } = await s.flow(PASS, extra);
    expect(c.headers.get("location")).toMatch(
      /^https:\/\/chatgpt\.com\/connector\/oauth\/abc123\?/,
    );
    const tok = await s.token(s.codeOf(c), verifier, { redirect_uri: extra });
    expect(tok.status).toBe(200);
  });

  it("serves a consent page that frames nothing and allows the Claude callback in form-action", async () => {
    const s = await boot();
    const a = await s.authorize();
    expect(a.headers.get("content-security-policy")).toContain(
      "form-action 'self' https://claude.ai",
    );
    expect(a.headers.get("x-frame-options")).toBe("DENY");
    expect(a.headers.get("cache-control")).toBe("no-store");
  });
});

describe("authorization code with PKCE", () => {
  it("goes owner passphrase -> code -> token -> tool call with a real MCP client", async () => {
    const s = await boot();
    const { verifier, c } = await s.flow();
    expect(c.status).toBe(302);
    expect(new URL(c.headers.get("location")!).searchParams.get("state")).toBe("st8");
    const tok = (await (await s.token(s.codeOf(c), verifier)).json()) as { access_token: string };
    const client = await mcpClient(s.res, tok.access_token);
    try {
      const tools = (await client.listTools()).tools;
      expect(tools).toHaveLength(TOOL_COUNT);
      expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
      const r = await client.callTool({ name: "city_status", arguments: {} });
      expect((r.content as { text: string }[])[0].text).toMatch(/23 of 40 agents running/);
    } finally {
      await client.close();
    }
    expect(new Set(s.fake.calls.map((x) => x.method))).toEqual(new Set(["GET"]));
  });

  it("issues no code for a wrong passphrase, and access_denied for deny", async () => {
    const s = await boot();
    const { c } = await s.flow("nope nope nope nope");
    expect(c.status).toBe(401);
    expect(c.headers.get("location")).toBeNull();
    const a = await s.authorize();
    const d = await s.consent(s.ridOf(await a.text()), PASS, "deny");
    expect(new URL(d.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  });

  it("uses a code once, checks the PKCE verifier and refuses a foreign resource", async () => {
    const s = await boot();
    const a = await s.flow();
    const code = s.codeOf(a.c);
    expect((await s.token(code, a.verifier)).status).toBe(200);
    expect((await s.token(code, a.verifier)).status).toBe(400);
    const b = await s.flow();
    expect((await s.token(s.codeOf(b.c), b64u(crypto.randomBytes(32)))).status).toBe(400);
    expect((await s.authorize({ resource: "https://evil.example/mcp" })).status).toBe(400);
    const c = await s.flow();
    const foreign = await s.token(s.codeOf(c.c), c.verifier, {
      resource: "https://evil.example/mcp",
    });
    expect(foreign.status).toBe(400);
  });

  it("refuses expired and garbage access tokens", async () => {
    const s = await boot();
    const { access_token } = await s.login();
    expect((await s.mcpCall(access_token)).status).toBe(200);
    s.t.clock += 2 * 3600 * 1000;
    expect((await s.mcpCall(access_token)).status).toBe(401);
    expect((await s.mcpCall("not-a-real-token")).status).toBe(401);
  });

  it("prunes expired access tokens, codes and pending approvals", async () => {
    const s = await boot();
    const internals = s.provider as unknown as {
      access: Map<string, unknown>;
      codes: Map<string, unknown>;
      pending: Map<string, unknown>;
    };
    await s.login();
    const unexchanged = await s.flow(); // a code that is never exchanged
    expect(unexchanged.c.status).toBe(302);
    await s.authorize(); // a pending approval that is never answered
    expect(internals.access.size).toBe(1);
    expect(internals.codes.size).toBe(1);
    expect(internals.pending.size).toBe(1);
    s.t.clock += 2 * 3600 * 1000;
    await s.authorize(); // any new authorization prunes
    expect(internals.access.size).toBe(0);
    expect(internals.codes.size).toBe(0);
    expect(internals.pending.size).toBe(1); // only the fresh one
  });
});

describe("refresh tokens", () => {
  it("rotate, and a replayed old refresh token revokes the whole family", async () => {
    const s = await boot();
    const t1 = await s.login();
    const r1 = await s.refresh(t1.refresh_token);
    expect(r1.status).toBe(200);
    const t2 = (await r1.json()) as { access_token: string; refresh_token: string };
    expect((await s.mcpCall(t2.access_token)).status).toBe(200);
    expect((await s.refresh(t1.refresh_token)).status).toBe(400); // replay
    expect((await s.refresh(t2.refresh_token)).status).toBe(400); // family revoked
    expect((await s.mcpCall(t2.access_token)).status).toBe(401);
  });

  it("refuse a wrong resource without rotating, so the token still works afterwards", async () => {
    const s = await boot();
    const t1 = await s.login();
    const wrong = await s.refresh(t1.refresh_token, "https://evil.example/mcp");
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as { error: string }).error).toBe("invalid_target");
    const right = await s.refresh(t1.refresh_token);
    expect(right.status).toBe(200);
  });
});

describe("issuer and endpoint paths", () => {
  it("root issuer: the protected-resource document is at the path-inserted URL and the root", async () => {
    const s = await boot();
    const a = await getJson(`${s.base}/.well-known/oauth-protected-resource/mcp`);
    const b = await getJson(`${s.base}/.well-known/oauth-protected-resource`);
    expect(a.resource).toBe(`${s.base}/mcp`);
    expect(b).toEqual(a);
    expect(a.authorization_servers).toEqual([`${s.base}/`]);
  });

  it("root issuer: RFC 8414 and OIDC discovery answer identically", async () => {
    const s = await boot();
    const a = await getJson(`${s.base}/.well-known/oauth-authorization-server`);
    const b = await getJson(`${s.base}/.well-known/openid-configuration`);
    expect(b).toEqual(a);
    expect(a.issuer).toBe(`${s.base}/`);
    expect(a.authorization_endpoint).toBe(`${s.base}/authorize`);
    expect(a.token_endpoint).toBe(`${s.base}/token`);
    expect(a.revocation_endpoint).toBe(`${s.base}/revoke`);
  });

  it("root issuer: the audience is exactly the /mcp URL", async () => {
    const s = await boot();
    for (const r of [`${s.base}/`, s.base, `${s.base}/mcp/`, `${s.base}/mcp2`]) {
      expect((await s.authorize({ resource: r })).status, r).toBe(400);
    }
  });

  it("MCP endpoint under a prefix: metadata, 401 pointer and full flow", async () => {
    const s = await boot({ mcpPath: "/mcp/gc" });
    const pr = await getJson(`${s.base}/.well-known/oauth-protected-resource/mcp/gc`);
    expect(pr.resource).toBe(`${s.base}/mcp/gc`);
    expect(pr.authorization_servers).toEqual([`${s.base}/`]);
    const r = await s.mcpCall(null);
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(
      `resource_metadata="${s.base}/.well-known/oauth-protected-resource/mcp/gc"`,
    );
    expect((await fetch(`${s.base}/.well-known/oauth-protected-resource/mcp`)).status).toBe(404);
    expect((await s.authorize({ resource: `${s.base}/mcp` })).status).toBe(400);
    const tok = await s.login();
    const client = await mcpClient(s.res, tok.access_token);
    expect((await client.listTools()).tools).toHaveLength(TOOL_COUNT);
    await client.close();
    const old = await fetch(`${s.base}/mcp`, {
      method: "POST",
      headers: { ...JSON_HEADERS, authorization: `Bearer ${tok.access_token}` },
      body: LIST,
    });
    expect(old.status).toBe(404);
  });

  it("MCP endpoint at the host root keeps the OAuth routes reachable", async () => {
    const s = await boot({ mcpPath: "/" });
    const pr = await getJson(`${s.base}/.well-known/oauth-protected-resource`);
    expect(pr.resource).toBe(`${s.base}/`);
    const tok = await s.login();
    const r = await fetch(`${s.base}/`, {
      method: "POST",
      headers: { ...JSON_HEADERS, authorization: `Bearer ${tok.access_token}` },
      body: LIST,
    });
    expect(r.status).toBe(200);
    expect((await fetch(`${s.base}/authorize`, { redirect: "manual" })).status).toBe(400);
  });

  it("issuer and resource under /city: everything lives under the prefix, nothing at the root", async () => {
    const s = await boot({ issuerPath: "/city" });
    const prm = await getJson(`${s.base}/.well-known/oauth-protected-resource/city`);
    expect(prm.resource).toBe(`${s.base}/city`);
    expect(prm.authorization_servers).toEqual([`${s.base}/city`]);
    const as = await getJson(`${s.base}/.well-known/oauth-authorization-server/city`);
    expect(as.issuer).toBe(`${s.base}/city`);
    expect(as.authorization_endpoint).toBe(`${s.base}/city/authorize`);
    expect(as.token_endpoint).toBe(`${s.base}/city/token`);
    expect(as.revocation_endpoint).toBe(`${s.base}/city/revoke`);
    expect(as.registration_endpoint).toBeUndefined();
    const rootPaths = [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
      "/authorize",
      "/token",
      "/revoke",
      "/consent",
      "/register",
      "/mcp",
      "/city/register",
    ];
    for (const p of rootPaths) {
      const post = ["/token", "/consent", "/mcp"].includes(p);
      const r = await fetch(`${s.base}${p}`, { method: post ? "POST" : "GET", redirect: "manual" });
      expect(r.status, p).toBe(404);
    }
    const a = await s.authorize();
    expect(await a.text()).toContain('action="/city/consent"');
    const tok = await s.login();
    const client = await mcpClient(s.res, tok.access_token);
    expect((await client.listTools()).tools).toHaveLength(TOOL_COUNT);
    await client.close();
    expect((await fetch(s.res)).status).toBe(405);
  });

  it("issuer under /city: failed requests to the prefixed security paths are audited", async () => {
    const s = await boot({ issuerPath: "/city" });
    await s.mcpCall("garbage");
    await s.consent("nope", "wrong-passphrase-value");
    const log = s.auditLog();
    expect(log).toContain("/city -> 401");
    expect(log).toContain("/city/consent -> 400");
  });
});

describe("consent abuse limits", () => {
  it("burns a consent request after 5 wrong passphrases, even from different sources", async () => {
    const s = await boot({ trustProxy: 1 });
    const a = await s.authorize({ xff: "198.51.100.1" });
    const rid = s.ridOf(await a.text());
    for (let i = 0; i < 5; i++) {
      const r = await s.consent(rid, "wrong wrong wrong", "approve", `198.51.100.${10 + i}`);
      expect(r.status).toBe(401);
    }
    expect((await s.consent(rid, PASS, "approve", "198.51.100.99")).status).toBe(400);
  });

  it("locks one source out without affecting another", async () => {
    const s = await boot({ trustProxy: 1 });
    const newRid = async () => s.ridOf(await (await s.authorize()).text());
    const rid1 = await newRid();
    for (let i = 0; i < 4; i++)
      await s.consent(rid1, "wrong wrong wrong", "approve", "198.51.100.7");
    const rid2 = await newRid();
    for (let i = 0; i < 5; i++)
      await s.consent(rid2, "wrong wrong wrong", "approve", "198.51.100.7");
    expect((await s.consent(await newRid(), PASS, "approve", "198.51.100.7")).status).toBe(429);
    expect((await s.consent(await newRid(), PASS, "approve", "203.0.113.5")).status).toBe(302);
  });
});

describe("shared-IP denial of service", () => {
  it("with no trusted proxy, flooding public endpoints never blocks the owner's MCP calls", async () => {
    const s = await boot();
    const tok = await s.login();
    for (let b = 0; b < 8; b++) {
      await Promise.all(
        Array.from({ length: 50 }, () => fetch(`${s.base}/.well-known/oauth-authorization-server`)),
      );
    }
    expect((await s.mcpCall(tok.access_token)).status).toBe(200);
  });

  it("with a trusted proxy, limits apply per real client IP", async () => {
    const s = await boot({ trustProxy: 1 });
    const tok = await s.login();
    const hot = { "x-forwarded-for": "198.51.100.50" };
    for (let i = 0; i < 305; i++) {
      await fetch(`${s.base}/.well-known/oauth-authorization-server`, { headers: hot });
    }
    expect((await fetch(`${s.base}/healthz`, { headers: hot })).status).toBe(200);
    expect((await s.mcpCall(tok.access_token, "198.51.100.50")).status).toBe(429);
    expect((await s.mcpCall(tok.access_token, "203.0.113.77")).status).toBe(200);
  });
});

describe("owner controls and perimeter", () => {
  it("DISABLED stops serving at once and /healthz says so; removing it resumes", async () => {
    const s = await boot();
    const tok = await s.login();
    fs.writeFileSync(path.join(s.dir, "DISABLED"), "");
    expect((await s.mcpCall(tok.access_token)).status).toBe(503);
    expect((await s.authorize()).status).toBe(503);
    expect((await s.refresh(tok.refresh_token)).status).toBe(503);
    const health = await fetch(`${s.base}/healthz`);
    expect(health.status).toBe(503);
    expect(await health.text()).toBe("disabled");
    fs.unlinkSync(path.join(s.dir, "DISABLED"));
    expect((await s.mcpCall(tok.access_token)).status).toBe(200);
    expect(await (await fetch(`${s.base}/healthz`)).text()).toBe("ok");
  });

  it("REVOKE_ALL drops every token and is consumed", async () => {
    const s = await boot();
    const tok = await s.login();
    fs.writeFileSync(path.join(s.dir, "REVOKE_ALL"), "");
    expect((await s.mcpCall(tok.access_token)).status).toBe(401);
    expect(fs.existsSync(path.join(s.dir, "REVOKE_ALL"))).toBe(false);
    expect((await s.refresh(tok.refresh_token)).status).toBe(400);
  });

  it("answers 421 to an unexpected Host header", async () => {
    const s = await boot();
    const status = await new Promise<number>((resolve) => {
      const rq = http.request(
        {
          host: "127.0.0.1",
          port: new URL(s.base).port,
          path: "/.well-known/oauth-authorization-server",
          headers: { host: "evil.example" },
        },
        (r) => {
          r.resume();
          resolve(r.statusCode ?? 0);
        },
      );
      rq.end();
    });
    expect(status).toBe(421);
  });

  it("pins the MCP endpoint and /token to allowed sources but never /authorize", async () => {
    const s = await boot({ trustProxy: 1, allowCidrs: ["203.0.113.0/24"] });
    expect((await s.mcpCall(null, "198.51.100.7")).status).toBe(403);
    expect((await s.mcpCall(null, "203.0.113.9")).status).toBe(401);
    const t = await fetch(`${s.base}/token`, {
      method: "POST",
      headers: {
        "x-forwarded-for": "198.51.100.7",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=authorization_code",
    });
    expect(t.status).toBe(403);
    expect((await s.authorize({ xff: "198.51.100.7" })).status).toBe(200);
  });

  it("refuses a CIDR allowlist without a trusted proxy", () => {
    expect(() =>
      createApp({
        deps: fakeDeps().deps,
        publicUrl: new URL("http://127.0.0.1:1"),
        ownerHash: HASH,
        clientId: CID,
        allowCidrs: ["203.0.113.0/24"],
      }),
    ).toThrow(/trustProxy/);
  });

  it("rate-limits tool calls per client", async () => {
    const s = await boot({ callsPerMinute: 5 });
    const tok = await s.login();
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await s.mcpCall(tok.access_token)).status);
    expect(codes.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(codes.slice(5)).toEqual([429, 429]);
  });
});

describe("peer pinning", () => {
  it("drops connections from any other peer without answering", async () => {
    const s = await boot({ peerAllow: ["10.9.9.9"] });
    await expect(fetch(`${s.base}/healthz`)).rejects.toThrow();
    await expect(fetch(`${s.base}/.well-known/oauth-authorization-server`)).rejects.toThrow();
  });

  it("serves the pinned peer normally, and is off by default", async () => {
    expect((await fetch(`${(await boot({ peerAllow: ["127.0.0.1"] })).base}/healthz`)).status).toBe(
      200,
    );
    expect((await fetch(`${(await boot()).base}/healthz`)).status).toBe(200);
  });
});

describe("audit log", () => {
  it("records failures, token events and tool calls, never a token, passphrase or client id", async () => {
    const s = await boot();
    const tok = await s.login();
    await s.mcpCall("garbage-token");
    await s.consent("nope", "wrong-passphrase-value");
    const client = await mcpClient(s.res, tok.access_token);
    await client.callTool({ name: "city_status", arguments: {} });
    await client.close();
    const log = s.auditLog();
    expect(log).toContain("/mcp -> 401");
    expect(log).toContain("consent approved");
    expect(log).toContain("token issued from code");
    expect(log).toContain('"tool":"city_status"');
    for (const secret of [
      tok.access_token,
      tok.refresh_token,
      PASS,
      "wrong-passphrase-value",
      "garbage-token",
      CID,
    ]) {
      expect(log).not.toContain(secret);
    }
    expect((fs.statSync(path.join(s.dir, "audit.jsonl")).mode & 0o777).toString(8)).toBe("600");
  });
});
