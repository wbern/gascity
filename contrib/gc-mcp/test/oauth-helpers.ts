// A remote gc-mcp on an ephemeral loopback port, with helpers that drive the
// OAuth flow the way an assistant and the owner's browser would.
import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, expect } from "vitest";
import { createApp, type AppOpts } from "../src/app.js";
import { listen } from "../src/listen.js";
import { hashPassphrase } from "../src/oauth.js";
import * as F from "./fixtures.js";
import { fakeDeps, type Route } from "./fixtures.js";

export const PASS = "correct horse battery staple";
export const CID = "owner-client-id-0123456789ab";
export const CB = "https://claude.ai/api/mcp/auth_callback";
/** scrypt once for every test file that imports this module. */
export const HASH = hashPassphrase(PASS);
export const b64u = (b: Buffer): string => b.toString("base64url");

const cleanups: (() => void)[] = [];
afterAll(() => {
  for (const f of cleanups.splice(0)) f();
});

/** Tokens the token endpoint returns. */
export interface Tokens {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
}

/** Options for one test server. */
export interface BootOpts extends Partial<Omit<AppOpts, "deps">> {
  /** Path of the issuer below the host, e.g. "/city". */
  issuerPath?: string;
  /** Supervisor routes for the fake city. */
  routes?: Record<string, Route>;
  /** X-Forwarded-For sent by every helper request unless a call overrides it. */
  xff?: string;
}

/** Start a remote gc-mcp on a free loopback port. */
export async function boot(opts: BootOpts = {}) {
  const { issuerPath: ip = "", routes, xff: defaultXff, ...over } = opts;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-oauth-"));
  const fake = fakeDeps(routes ?? { "/status": F.status, "/usage": F.usage });
  const t = { clock: Date.now() };
  // The public URL carries the real port, so bind first and build the app after.
  let handler: http.RequestListener = (_req, res) => res.end();
  const srv = await listen((req, res) => handler(req, res), 0);
  const port = (srv.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const mcpPath = over.mcpPath ?? (ip || "/mcp");
  const res = mcpPath === "/" ? `${base}/` : `${base}${mcpPath}`;
  const built = createApp({
    deps: fake.deps,
    publicUrl: new URL(base + ip),
    ownerHash: HASH,
    clientId: CID,
    stateFile: path.join(dir, "state.json"),
    auditFile: path.join(dir, "audit.jsonl"),
    controlDir: dir,
    callsPerMinute: 30,
    now: () => t.clock,
    ...over,
  });
  handler = built.app;
  cleanups.push(() => {
    srv.closeAllConnections();
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const H = (xff = defaultXff): Record<string, string> => (xff ? { "x-forwarded-for": xff } : {});
  const form = (fields: Record<string, string>, xff?: string): RequestInit => ({
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", ...H(xff) },
    body: new URLSearchParams(fields),
  });
  const authorize = (
    o: {
      cid?: string;
      challenge?: string;
      resource?: string;
      redirect?: string;
      xff?: string;
    } = {},
  ) => {
    const u = new URL(`${base}${ip}/authorize`);
    const q = {
      response_type: "code",
      client_id: o.cid ?? CID,
      redirect_uri: o.redirect ?? CB,
      code_challenge: o.challenge ?? "x".repeat(43),
      code_challenge_method: "S256",
      state: "st8",
      scope: "gc:read",
      resource: o.resource ?? res,
    };
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    return fetch(u, { redirect: "manual", headers: H(o.xff) });
  };
  const ridOf = (html: string): string => {
    const m = /name=rid value="([^"]+)"/.exec(html);
    expect(m, "consent page carries a request id").not.toBeNull();
    return m![1];
  };
  const consent = (rid: string, passphrase: string, decision = "approve", xff?: string) =>
    fetch(`${base}${ip}/consent`, form({ rid, passphrase, decision }, xff));
  const flow = async (passphrase = PASS, redirect = CB) => {
    const verifier = b64u(crypto.randomBytes(32));
    const challenge = b64u(crypto.createHash("sha256").update(verifier).digest());
    const a = await authorize({ challenge, redirect });
    expect(a.status).toBe(200);
    const c = await consent(ridOf(await a.text()), passphrase);
    return { verifier, c };
  };
  const codeOf = (c: Response): string =>
    new URL(c.headers.get("location")!).searchParams.get("code")!;
  const tokenFields = (code: string, verifier: string, extra: Record<string, string> = {}) => ({
    grant_type: "authorization_code",
    client_id: CID,
    code,
    code_verifier: verifier,
    redirect_uri: CB,
    resource: res,
    ...extra,
  });
  const token = (
    code: string,
    verifier: string,
    extra: Record<string, string> = {},
    tokenPath = "/token",
    xff?: string,
  ) => fetch(`${base}${ip}${tokenPath}`, form(tokenFields(code, verifier, extra), xff));
  const refresh = (rt: string, resource = res) =>
    fetch(
      `${base}${ip}/token`,
      form({ grant_type: "refresh_token", client_id: CID, refresh_token: rt, resource }),
    );
  const mcpCall = (tok: string | null, xff?: string, url = res) =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(tok ? { authorization: `Bearer ${tok}` } : {}),
        ...H(xff),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  const login = async (): Promise<Tokens> => {
    const { verifier, c } = await flow();
    const r = await token(codeOf(c), verifier);
    expect(r.status).toBe(200);
    return (await r.json()) as Tokens;
  };
  const auditLog = (): string => {
    const f = path.join(dir, "audit.jsonl");
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
  };
  return {
    ...built,
    base,
    ip,
    res,
    mcpPath,
    dir,
    t,
    fake,
    authorize,
    consent,
    ridOf,
    flow,
    codeOf,
    token,
    refresh,
    mcpCall,
    login,
    auditLog,
  };
}

/** A connected MCP client that sends the bearer token on every request. */
export async function mcpClient(url: string, accessToken: string): Promise<Client> {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
    }),
  );
  return client;
}

/** GET a JSON document. */
export async function getJson(url: string): Promise<Record<string, unknown>> {
  return (await (await fetch(url)).json()) as Record<string, unknown>;
}
