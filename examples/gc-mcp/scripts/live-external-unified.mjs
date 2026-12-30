// Live check of GC_MCP_EXTERNAL_UNIFIED against a REAL tmux server, REAL ps and REAL state files (no fakes), through the real tool handlers
// (send_to_session, wait_for_reply, peek_external_session). Not part of npm test: it needs tmux and, for --agent claude, a Claude Code login.
//
//   npm run build && node scripts/live-external-unified.mjs --agent fake --state-dirs on     # provider_idle
//   npm run build && node scripts/live-external-unified.mjs --agent fake --state-dirs off    # terminal_quiet
//   npm run build && node scripts/live-external-unified.mjs --agent claude                   # a real Claude Code pane
//
// It only ever talks to its own tmux server (tmux -L gcmcplive<random>) and kills only that one.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ExternalGate, ExternalTmux } from "../dist/external.js";
import { buildUnified } from "../dist/external-unified.js";
import { GcClient } from "../dist/gc-client.js";
import { SendMarkers } from "../dist/reply-state.js";
import { StepUp, totp } from "../dist/stepup.js";
import { buildTools } from "../dist/tools.js";
import { WriteGate } from "../dist/writes.js";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const AGENT = arg("agent", "fake"), STATE_DIRS = arg("state-dirs", AGENT === "claude" ? "on" : "on") === "on";
const SOCKET = `gcmcplive${crypto.randomBytes(3).toString("hex")}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-live-"));
const tmux = (...a) => { const i = a.indexOf("-f"); const pre = i === 0 ? a.splice(0, 2) : []; return execFileSync("tmux", ["-L", SOCKET, ...pre, ...a], { encoding: "utf8" }); };
const say = (...a) => console.log(...a);
const t0 = Date.now();
const rel = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;

const FAKE = `
import fs from "node:fs";
const dir = process.argv[2], pid = process.pid, file = \`\${dir}/\${pid}.json\`;
const startedAt = Date.now();
const procStart = fs.readFileSync("/proc/self/stat", "utf8").split(") ")[1].split(" ")[19];   // field 22
const write = (status) => fs.writeFileSync(file, JSON.stringify({ pid, sessionId: "fake", startedAt, procStart, status, updatedAt: Date.now(), statusUpdatedAt: Date.now(), tmux: "ignored" }));
write("idle"); process.stdout.write("fake agent ready\\n> ");
process.stdin.setEncoding("utf8");
process.stdin.on("data", async (d) => {
  if (!d.trim()) return;
  write("busy");
  for (let i = 0; i < 420; i++) { process.stdout.write(\`paragraph \${String(i).padStart(3, "0")}: lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod.\\n\`); if (i % 40 === 0) await new Promise((r) => setTimeout(r, 400)); }
  await new Promise((r) => setTimeout(r, 1500));
  write("idle"); process.stdout.write("> ");
});
`;

let cleanup = () => {};
const limit = arg("history-limit");
try {
  const stateDir = path.join(dir, "sessions"); fs.mkdirSync(stateDir);
  let stateDirs = STATE_DIRS ? [stateDir] : [];
  let command, cwd = dir;
  if (AGENT === "fake") { fs.writeFileSync(path.join(dir, "agent.mjs"), FAKE); command = `node ${path.join(dir, "agent.mjs")} ${stateDir}`; }
  else {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-live-cwd-"));
    const cfg = arg("claude-config-dir", path.join(os.homedir(), ".claude"));
    command = `env CLAUDE_CONFIG_DIR=${cfg} claude --model haiku --permission-mode plan`;
    stateDirs = STATE_DIRS ? [path.join(cfg, "sessions")].filter((d) => fs.existsSync(d)) : [];   // for Claude Code: <CLAUDE_CONFIG_DIR>/sessions
  }
  // a small scrollback, to saturate it with the fake agent's output
  if (limit) fs.writeFileSync(path.join(dir, "tmux.conf"), `set -g history-limit ${Number(limit)}\n`);
  tmux(...(limit ? ["-f", path.join(dir, "tmux.conf")] : []), "new-session", "-d", "-s", "livepane", "-x", "140", "-y", "45", "-c", cwd, command);
  tmux("set-option", "-t", "livepane", "@gc-agent", "steve");
  cleanup = () => { try { tmux("kill-server"); } catch { /* already gone */ } fs.rmSync(dir, { recursive: true, force: true }); };
  say(`tmux -L ${SOCKET}: agent=${AGENT}, provider state dirs: ${stateDirs.length ? stateDirs.join(", ") : "none (terminal fallback only)"}`);
  const screen = () => tmux("capture-pane", "-p", "-t", "livepane:");
  if (AGENT === "claude") {   // get past the startup dialogs of a new folder
    for (let i = 0; i < 60; i++) {
      const s = screen();
      if (/Yes, I trust this folder/i.test(s) && /No, exit/i.test(s)) { tmux("send-keys", "-t", "livepane:", "Down"); await new Promise((r) => setTimeout(r, 300)); tmux("send-keys", "-t", "livepane:", "Enter"); }   // the default is "No, exit"
      else if (/Do you trust|Yes, proceed|1\. Yes/i.test(s)) tmux("send-keys", "-t", "livepane:", "Enter");
      else if (/\? for shortcuts|bypass permissions|plan mode|accept edits/i.test(s)) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    say("claude pane ready:\n" + screen().split("\n").filter(Boolean).slice(-6).join("\n"));
  } else await new Promise((r) => setTimeout(r, 800));

  // The app's own pieces, wired as src/app.ts wires them, with the real clock and real tmux/ps/fs.
  const secret = crypto.randomBytes(20), events = [];
  const audit = (e) => events.push(e);
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: async () => Response.json({ total: 0, items: [] }) });
  const markers = new SendMarkers();
  const stepup = new StepUp({ secret, idleMs: 1_800_000, maxMs: 14_400_000, audit });
  const writes = new WriteGate(gc, { enabled: true, confirm: stepup.confirm }, audit, Date.now, markers);
  const etmux = new ExternalTmux({ sockets: [SOCKET] });
  const gate = new ExternalGate(etmux, stepup, () => true, audit, Date.now);
  const clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
  const unified = buildUnified({ gate, tmux: etmux, stepup, markers, clock, sockets: [SOCKET], settings: { stateDirs, settleMs: 6000 },
    cityList: async () => ({ items: [], complete: true }), scopeOf: (c) => [c], voiceReplyBudget: () => true });
  const who = { client: "live", principal: "live", fam: "f", scopes: ["gc:read", "gc:write"] };
  const tools = Object.fromEntries(buildTools({ gc, mailAgent: "human", now: () => new Date(), markers, writes, stepup, external: gate, unified, voiceReplyBudget: true }, who).map((t) => [t.name, t]));
  const call = async (name, args) => tools[name].handler(args);
  stepup.unlock(who, totp(secret, Math.floor(Date.now() / 1000)));
  say("unlocked");

  const prompt = AGENT === "claude" ? "Print the integers from 1 to 2400 separated by single spaces and nothing else." : "write the report";
  const sent = await call("send_to_session", { session: "steve", text: prompt });
  say(`${rel()} send: ${JSON.stringify({ ...sent.structured, handle: "<h>" })}`);
  const handle = sent.structured.handle;
  if (!handle) throw new Error(`no handle: ${sent.text}`);

  let r, after;
  for (let i = 0; i < 40; i++) {
    r = await call("wait_for_reply", { handle, max_seconds: 20, ...(after ? { after_reply_id: after } : {}) });
    const s = r.structured;
    say(`${rel()} wait -> reply_available=${s.reply_available} turn_complete=${s.turn_complete ?? "-"} evidence=${s.turn_end_evidence ?? "-"} reason=${s.reason ?? "-"} quiet_ms=${s.quiet_ms ?? "-"} total_chars=${s.total_chars ?? "-"} keep_following=${!!s.keep_following}`);
    if (s.reply_available === true || s.reason) break;
  }
  const s = r.structured;
  if (s.reply_available !== true) throw new Error(`no reply: ${JSON.stringify(s)}`);
  say(`delta=${s.delta ?? "exact"} capped=${s.capped ?? false}`);
  say(`first page (${s.page.length} chars, done=${s.done}): ${JSON.stringify(s.page.slice(0, 160))}…`);
  say(`text: ${r.text.slice(0, 280)}`);
  let text = s.page, offset = s.next_offset, done = s.done, pages = 1;
  while (!done) {
    const p = await call("peek_external_session", { name: "steve", snapshot: s.snapshot, offset });
    if (p.structured.ok !== true) throw new Error(`page failed: ${JSON.stringify(p.structured)}`);
    text += ` ${p.structured.pane}`; offset = p.structured.next_offset; done = p.structured.done; pages++;
  }
  say(`${rel()} paged ${pages} pages; total_chars=${s.total_chars}; reassembled=${text.length}; final offset=${offset}`);
  let missing = 0;
  if (AGENT === "fake") { for (let i = 0; i < 420; i++) if (!text.includes(`paragraph ${String(i).padStart(3, "0")}:`)) missing++; }
  if (AGENT === "claude") { const nums = new Set(text.match(/\b\d{1,4}\b/g)); for (let i = 1; i <= 2400; i++) if (!nums.has(String(i))) missing++; }
  if (AGENT === "claude") say(`reassembled text:\n${text.slice(0, 2500)}`);
  say(`coverage: ${missing === 0 ? "every paragraph/number is present" : `${missing} MISSING`}${limit && s.delta === "approximate" ? " (expected: tmux itself dropped the oldest lines of a saturated scrollback; the answer says delta approximate)" : ""}`);
  say(`audit: ${events.filter((e) => String(e.intent ?? "").startsWith("external_")).map((e) => `${e.intent}:${e.result}`).join(" ")}`);
  say(`snapshot is one per handle: ${s.snapshot} (turn_complete=${s.turn_complete ?? false}, evidence=${s.turn_end_evidence})`);
  if (missing && !(limit && s.delta === "approximate")) process.exitCode = 1;
} catch (e) { console.error("LIVE RUN FAILED:", e); process.exitCode = 1; }
finally { cleanup(); }
