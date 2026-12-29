// End-to-end harness: a real app on a free loopback port, a fake supervisor that records every call, and an OAuth login helper.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createApp, listen, type AppOpts } from "../../src/app.js";
import { GcClient } from "../../src/gc-client.js";
import { hashPassphrase } from "../../src/oauth.js";
import * as F from "./index.js";
import { acceptedBody, submitOutcomeResponse } from "./request-outcome.js";

export const PASS = "correct horse battery staple";
export const CLAUDE = "claude-client-id-0123456789ab";
export const GPT = "chatgpt-client-id-0123456789";
export const CB = "https://claude.ai/api/mcp/auth_callback";
export const GPT_CB = "https://chatgpt.com/connector/oauth/cb123abc";
export const HASH = hashPassphrase(PASS);

export const SESSIONS = {
  total: 2,
  items: [
    { id: "gc2-wisp-ccc", state: "active", alias: "mayor", template: "mayor", running: true },
    { id: "gc2-wisp-ddd", state: "asleep", alias: "devops", template: "gas-city-infra/devops", running: false },
  ],
};

export interface Call { method: string; path: string; body?: unknown }
export function supervisor() {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const p = new URL(url).pathname;
    calls.push({ method: String(init?.method), path: p, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (init?.method === "POST") return new Response(JSON.stringify(acceptedBody("req-1", { id: "gc-1" })), { status: 202 });
    { const o = submitOutcomeResponse(p); if (o) return o; }
    const body = p.endsWith("/sessions") ? SESSIONS : p.endsWith("/usage") ? F.usage : F.status;
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, posts: () => calls.filter((c) => c.method === "POST"), fetchImpl };
}

const b64u = (b: Buffer) => b.toString("base64url");
const freePort = () => new Promise<number>((res) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });

export interface Booted extends Awaited<ReturnType<typeof boot>> {}
/** Boots an app; `close()` stops it and removes its directory. */
export async function boot(over: Omit<Partial<AppOpts>, "deps"> & { deps?: Partial<AppOpts["deps"]> } = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-e2e-"))) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const res = `${base}/mcp`;
  const sup = supervisor();
  const { deps: depsOver, ...rest } = over;   // deps overrides merge into the supervisor-backed defaults
  const { app, provider } = createApp({
    deps: { gc: new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: sup.fetchImpl }), mailAgent: "human", now: () => new Date(), ...depsOver },
    publicUrl: new URL(base), ownerHash: HASH, staticClientId: CLAUDE, chatgpt: { clientId: GPT, redirectUris: [GPT_CB] },
    stateFile: path.join(dir, "state.json"), auditFile: path.join(dir, "audit.jsonl"), controlDir: dir, ...rest,
  });
  const srv = await listen(app, port);
  const form = (b: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(b) });
  const login = async (cid: string, redirect: string, scope?: string) => {
    const verifier = b64u(crypto.randomBytes(32));
    const u = new URL(`${base}/authorize`);
    const q: Record<string, string> = { response_type: "code", client_id: cid, redirect_uri: redirect, code_challenge: b64u(crypto.createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", state: "s", resource: res };
    if (scope) q.scope = scope;
    Object.entries(q).forEach(([k, v]) => u.searchParams.set(k, v));
    const html = await (await fetch(u, { redirect: "manual" })).text();
    const rid = /name=rid value="([^"]+)"/.exec(html)![1];
    const c = await fetch(`${base}/consent`, { ...form({ rid, passphrase: PASS, decision: "approve" }), redirect: "manual" });
    const code = new URL(c.headers.get("location")!).searchParams.get("code")!;
    const t = await fetch(`${base}/token`, form({ grant_type: "authorization_code", client_id: cid, code, code_verifier: verifier, redirect_uri: redirect, resource: res }));
    return { html, token: (await t.json()) as { access_token: string; refresh_token: string; scope: string } };
  };
  const refresh = async (cid: string, refreshToken: string) =>
    (await (await fetch(`${base}/token`, form({ grant_type: "refresh_token", client_id: cid, refresh_token: refreshToken, resource: res }))).json()) as { access_token: string; refresh_token: string; scope: string };
  const rpc = async (tok: string, method: string, params?: unknown) => {
    const r = await fetch(res, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tok}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const text = await r.text();
    const data = text.startsWith("event") || text.includes("\ndata:") ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).pop()! : text;
    return JSON.parse(data) as any;
  };
  const tools = async (tok: string) => (await rpc(tok, "tools/list")).result.tools as any[];
  const call = async (tok: string, name: string, args: unknown) => (await rpc(tok, "tools/call", { name, arguments: args })).result as { content: { text: string }[]; structuredContent: any; isError?: boolean };
  const audit = (): any[] => { try { return fs.readFileSync(path.join(dir, "audit.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const stop = () => { srv.close(); };   // stop serving, keep the directory (a restart test boots again on it)
  const close = () => { stop(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { base, dir, sup, login, refresh, tools, call, rpc, audit, provider, res, stop, close };
}

/** The 2026-07-28 era's protocol version, as a client pins it. */
export const MODERN = "2026-07-28";

/** tools/list on the 2026-07-28 era, through the SDK client (so it is the parsed list a real modern client gets, not raw JSON). */
export async function modernTools(b: { res: string }, token: string): Promise<any[]> {
  const client = new Client({ name: "claude-like", version: "1" }, { versionNegotiation: { mode: { pin: MODERN } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(b.res), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  try { return (await client.listTools()).tools; } finally { await client.close(); }
}

/** Stable digest of a tools/list answer: every name, title, description, schema and annotation, in order. */
export const digestTools = (tools: unknown[]) => crypto.createHash("sha256").update(JSON.stringify(tools)).digest("hex");
