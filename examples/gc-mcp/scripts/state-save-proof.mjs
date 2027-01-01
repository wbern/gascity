// Live proof that the BUILT gc-mcp survives failed state saves with no restart (gcw-e2p74, amendment A4).
//
//   npm run build && node scripts/state-save-proof.mjs [--dist <dist dir>]
//
// The built server runs in this process on a random loopback port, with a fake supervisor, a throwaway owner passphrase, a write-scoped token minted through its own
// OAuth flow, and every state path inside a fresh mkdtemp directory. It never touches a production service or state path: it refuses to run when the scratch directory
// resolves (symlinks included) anywhere under ~/.local/state/gc-mcp, /var/lib/gc-mcp or /opt/gc-mcp, checked before anything is created, and it refuses to
// run as root (chmod would prove nothing).
//
//   (a) the whole state dir unwritable (chmod 500, EACCES): the send is REFUSED with "nothing was sent" and the reason, no POST; reads still answer;
//       after chmod 700 the next send goes through, with no restart, and the log says the journal is saved again.
//   (b) reply state alone failing (a non-empty directory in place of reply-state.json, so only that rename fails): the send is DELIVERED once, the result says
//       process_memory and why; after the obstacle is removed the next send is tracked again, with one recovery line.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { forbiddenRootOf } from "./state-save-guard.mjs";

const args = process.argv.slice(2);
const distDir = path.resolve(args.includes("--dist") ? args[args.indexOf("--dist") + 1] : new URL("../dist/", import.meta.url).pathname);
if (process.getuid?.() === 0) { console.error("state-save-proof: do not run as root (permission checks are skipped for root)"); process.exit(2); }

// Refuse BEFORE creating anything: the temp location itself must not be a production path (symlinks resolved), and neither may the scratch dir made in it.
const refuse = (what, bad) => { console.error(`state-save-proof: refusing to use ${what}: it is under the production path ${bad}`); process.exit(2); };
const tmpBad = forbiddenRootOf(os.tmpdir());
if (tmpBad) refuse(os.tmpdir(), tmpBad);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-proof-")));
const dir = path.join(root, "state");
const dirBad = forbiddenRootOf(root);
if (dirBad) { fs.rmSync(root, { recursive: true, force: true }); refuse(root, dirBad); }
fs.mkdirSync(dir, { mode: 0o700 });

const steps = [];
const check = (name, ok, detail = "") => { steps.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`); };
const logs = [];
const realError = console.error;
console.error = (...a) => { const line = a.map(String).join(" "); logs.push(line); realError(`      [server log] ${line}`); };

const load = (file) => import(pathToFileURL(path.join(distDir, file)).href);
const { createApp, listen } = await load("app.js");
const { GcClient } = await load("gc-client.js");
const { hashPassphrase } = await load("oauth.js");
const port = await new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const base = `http://127.0.0.1:${port}`, mcpUrl = `${base}/mcp`;
const pass = "proof-" + crypto.randomBytes(9).toString("hex"), clientId = crypto.randomBytes(18).toString("base64url");
const callback = "https://claude.ai/api/mcp/auth_callback";
let posts = 0;
const supervisor = async (url, init) => {
  const p = new URL(url).pathname;
  if (init?.method === "POST") { posts++; return new Response(JSON.stringify({ status: "accepted", request_id: `req-${posts}` }), { status: 202 }); }
  if (p.endsWith("/sessions")) return new Response(JSON.stringify({ total: 1, items: [{ id: "s1", alias: "agent", state: "active", running: true }] }), { status: 200 });
  if (p.endsWith("/status")) return new Response(JSON.stringify({ name: "proof", agents: { total: 1, running: 1, quarantined: 0 }, work: { in_progress: 0, ready: 0 }, mail: { unread: 0 } }), { status: 200 });
  return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
};
const { app } = createApp({
  deps: { gc: new GcClient({ baseUrl: "http://127.0.0.1:1", city: "proof", fetchImpl: supervisor }), mailAgent: "human", now: () => new Date() },
  publicUrl: new URL(base), ownerHash: hashPassphrase(pass), staticClientId: clientId, writes: { enabled: true },
  stateFile: path.join(dir, "oauth-state.json"), sendJournalFile: path.join(dir, "send-journal.json"), replyStateFile: path.join(dir, "reply-state.json"),
  auditFile: path.join(dir, "audit.jsonl"), controlDir: dir,
});
const srv = await listen(app, port);
const finish = (code) => { try { fs.chmodSync(dir, 0o700); } catch { /* already gone */ } srv.close(); fs.rmSync(root, { recursive: true, force: true }); process.exit(code); };

try {
  // OAuth first, while the directory is writable.
  const verifier = crypto.randomBytes(32).toString("base64url");
  const a = new URL(`${base}/authorize`);
  Object.entries({ response_type: "code", client_id: clientId, redirect_uri: callback, code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256", state: "s", scope: "gc:read gc:write", resource: mcpUrl }).forEach(([k, v]) => a.searchParams.set(k, v));
  const rid = /name=rid value="([^"]+)"/.exec(await (await fetch(a)).text())?.[1];
  if (!rid) throw new Error("the consent page did not render");
  const form = (b) => ({ method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(b) });
  const code = new URL((await fetch(`${base}/consent`, form({ rid, passphrase: pass, decision: "approve" }))).headers.get("location") ?? "http://none/").searchParams.get("code");
  const tok = await (await fetch(`${base}/token`, form({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: callback, resource: mcpUrl }))).json();
  if (!tok.access_token || !String(tok.scope).includes("gc:write")) throw new Error(`no write token: ${JSON.stringify(tok).slice(0, 120)}`);
  const call = async (name, a) => {
    const r = await fetch(mcpUrl, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tok.access_token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: a } }) });
    const text = await r.text();
    const data = text.includes("\ndata:") || text.startsWith("event") ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).pop() : text;
    const res = JSON.parse(data).result;
    return { text: res.content.map((c) => c.text).join(" "), s: res.structuredContent ?? {} };
  };
  const show = (label, r) => console.log(`      ${label}: ${JSON.stringify({ text: r.text.slice(0, 200), sent: r.s.sent, reason: r.s.reason, handle_persistence: r.s.handle_persistence, reply_tracking: r.s.reply_tracking, journal_unsaved: r.s.journal_unsaved })}`);

  console.log("== baseline");
  let r = await call("send_to_session", { session: "agent", text: "baseline message" });
  show("send", r);
  check("baseline send delivered once and persisted", r.s.sent === true && r.s.handle_persistence === "private_file" && posts === 1);

  console.log("== (a) whole state dir unwritable: chmod 500");
  fs.chmodSync(dir, 0o500);
  r = await call("send_to_session", { session: "agent", text: "message while the directory is read-only" });
  show("send", r);
  check("the send is refused, nothing POSTed", r.s.sent === false && r.s.reason === "state_unsaved" && posts === 1);
  check("the refusal says nothing was sent and why", /^Nothing was sent: .*permission was denied/.test(r.text), r.text);
  const status = await call("city_status", {});
  check("reads still answer while the directory is unwritable", status.s.error !== true && status.text.length > 0);
  fs.chmodSync(dir, 0o700);
  console.log("== (a) chmod 700: no restart");
  r = await call("send_to_session", { session: "agent", text: "message while the directory is read-only" });
  show("send", r);
  check("the same message goes through after chmod 700, once", r.s.sent === true && posts === 2);
  check("the log names the cause once and the recovery once", logs.filter((l) => /send journal is memory-only: permission was denied \(EACCES\) writing send-journal.json/.test(l)).length === 1 && logs.filter((l) => /send journal is saved again/.test(l)).length === 1);

  const mark = logs.length;   // episode (a) also logged reply-state lines; (b) counts its own
  console.log("== (b) reply state alone failing: a non-empty directory where reply-state.json goes");
  const rs = path.join(dir, "reply-state.json");
  fs.rmSync(rs, { force: true });
  fs.mkdirSync(rs); fs.writeFileSync(path.join(rs, "block"), "x");
  r = await call("send_to_session", { session: "agent", text: "message while reply state cannot be saved" });
  show("send", r);
  check("the send is delivered once, in memory", r.s.sent === true && posts === 3 && r.s.handle_persistence === "process_memory" && r.s.reply_tracking?.saved === false);
  check("the text says replies are tracked in memory only and why", /Replies are being tracked in memory only because/.test(r.text), r.text.slice(-140));
  check("one enter line for reply state", logs.slice(mark).filter((l) => /reply state is memory-only/.test(l)).length === 1);
  fs.rmSync(rs, { recursive: true, force: true });
  console.log("== (b) obstacle removed: no restart");
  r = await call("send_to_session", { session: "agent", text: "message after reply state recovered" });
  show("send", r);
  check("the next send is tracked on disk again", r.s.sent === true && posts === 4 && r.s.handle_persistence === "private_file" && r.s.reply_tracking === undefined);
  check("one recovery line for reply state", logs.slice(mark).filter((l) => /reply state is saved again/.test(l)).length === 1);
  check("reply-state.json exists again", fs.statSync(rs).isFile());
} catch (e) {
  check("the proof ran to the end", false, e instanceof Error ? e.stack : String(e));
}
const failed = steps.filter((s) => !s.ok).length;
console.log(`STATE-SAVE-PROOF ${JSON.stringify({ steps: steps.length, failed, ok: failed === 0 })}`);
finish(failed ? 1 : 0);
