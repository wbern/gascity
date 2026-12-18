// Protocol conformance harness for gc-mcp: both handshakes (2025-11-25 initialize, 2026-07-28 server/discover) and the OAuth edge.
//
//   node scripts/conformance.mjs --target https://<host>/mcp [--json]
//       A DEPLOYED server, no credentials: protected-resource and authorization-server metadata, and the 401 challenge that both a
//       2025-11-25 initialize and a 2026-07-28 server/discover receive before signing in, plus 405 on GET. Run after every deploy.
//
//   npm run build && node scripts/conformance.mjs --self [--dist <dist dir>] [--json]
//       The built server (dist/, or a deployed release's dist such as /opt/gc-mcp/current/dist) booted in this process on a loopback port, with a fake supervisor, a throwaway owner passphrase and a
//       read-only test token minted through its own OAuth flow: the edge checks plus the full protocol checks in both eras
//       (tools/list, a read tool, write tools refused without gc:write).
//
// A deployed server's access tokens exist only in its memory and only the owner's consent mints them, so the protocol tier never
// runs against a live process: no owner token is ever used or stored. Output: PASS/FAIL per step, then a one-line JSON summary
// (or only the JSON with --json). Exit code 1 when any step fails.
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { edgeChecks, protocolChecks, summarize } from "./conformance-checks.mjs";

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const value = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const usage = "usage: node scripts/conformance.mjs (--target https://<host>/mcp | --self [--dist <dist dir>]) [--json]";

async function selfTarget(distDir) {
  const load = (file) => import(pathToFileURL(path.join(distDir, file)).href);
  const { createApp, listen } = await load("app.js");
  const { GcClient } = await load("gc-client.js");
  const { hashPassphrase } = await load("oauth.js");
  const port = await new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
  const base = `http://127.0.0.1:${port}`, mcpUrl = `${base}/mcp`;
  const pass = "conformance-" + crypto.randomBytes(9).toString("hex"), clientId = crypto.randomBytes(18).toString("base64url");
  const callback = "https://claude.ai/api/mcp/auth_callback";
  const supervisor = async (url, init) => {
    if (init?.method === "POST") throw new Error("conformance: the harness must never reach a supervisor write");
    const p = new URL(url).pathname;
    const body = p.endsWith("/status") ? { name: "conformance", agents: { total: 2, running: 1, quarantined: 0 }, work: { in_progress: 0, ready: 0 }, mail: { unread: 0 } } : { items: [], total: 0 };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const { app } = createApp({
    deps: { gc: new GcClient({ baseUrl: "http://127.0.0.1:1", city: "conformance", fetchImpl: supervisor }), mailAgent: "human", now: () => new Date() },
    publicUrl: new URL(base), ownerHash: hashPassphrase(pass), staticClientId: clientId, writes: { enabled: true }, auditFile: null,
  });
  const srv = await listen(app, port);
  // the server's own OAuth flow: authorize -> owner consent (throwaway passphrase) -> code -> read-only token
  const verifier = crypto.randomBytes(32).toString("base64url");
  const a = new URL(`${base}/authorize`);
  Object.entries({ response_type: "code", client_id: clientId, redirect_uri: callback, code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256", state: "s", scope: "gc:read", resource: mcpUrl }).forEach(([k, v]) => a.searchParams.set(k, v));
  const rid = /name=rid value="([^"]+)"/.exec(await (await fetch(a)).text())?.[1];
  if (!rid) throw new Error("self: the consent page did not render");
  const form = (b) => ({ method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(b) });
  const code = new URL((await fetch(`${base}/consent`, form({ rid, passphrase: pass, decision: "approve" }))).headers.get("location") ?? "http://none/").searchParams.get("code");
  if (!code) throw new Error("self: consent issued no code");
  const tok = await (await fetch(`${base}/token`, form({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: callback, resource: mcpUrl }))).json();
  if (!tok.access_token) throw new Error(`self: token exchange failed: ${JSON.stringify(tok).slice(0, 120)}`);
  return { mcpUrl, token: tok.access_token, close: () => srv.close() };
}

async function main() {
  const target = value("target");
  if (!!target === flag("self")) { console.error(usage); return 2; }
  let report;
  if (target) {
    let url;
    try { url = new URL(target).href; } catch { console.error(`--target is not a URL: ${target}\n${usage}`); return 2; }
    report = summarize(url, "target", await edgeChecks(url));
  } else {
    const self = await selfTarget(path.resolve(value("dist") ?? new URL("../dist/", import.meta.url).pathname));
    try { report = summarize(self.mcpUrl, "self", [...await edgeChecks(self.mcpUrl), ...await protocolChecks(self.mcpUrl, self.token)]); }
    finally { self.close(); }
  }
  if (!flag("json")) for (const s of report.steps) console.log(`${s.ok ? "PASS" : "FAIL"}  ${s.step.padEnd(22)} ${s.detail}`);
  console.log(flag("json") ? JSON.stringify(report, null, 1) : `CONFORMANCE ${JSON.stringify({ target: report.target, mode: report.mode, passed: report.passed, failed: report.failed, ok: report.ok })}`);
  return report.ok ? 0 : 1;
}

main().then((code) => process.exit(code), (e) => { console.error(`conformance: ${e instanceof Error ? e.message : String(e)}`); process.exit(1); });
