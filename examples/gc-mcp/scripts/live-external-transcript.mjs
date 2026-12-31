// Live check of GC_MCP_EXTERNAL_REPLY_SOURCE=transcript on a REAL tmux server, with a SYNTHETIC CLAUDE_CONFIG_DIR and a fake agent on the ALTERNATE SCREEN that writes
// sessions/<pid>.json busy -> idle and appends a synthetic JSONL transcript in the real Claude record shapes (prompt, queued_command attachment, assistant text blocks with
// end_turn, tool records, turn_duration). No real transcript is read, and nothing the fake agent writes is real text. Real tmux, real ps, real /proc, real files, the real tool handlers.
//
//   npm run build && node scripts/live-external-transcript.mjs
//
// It only talks to its own tmux server (tmux -L gcmcplive<random>) and kills only that one.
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

const SOCKET = `gcmcplive${crypto.randomBytes(3).toString("hex")}`;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-livetr-")));
const cfg = path.join(root, "cfg"), cwd = path.join(root, "work");
const stateDir = path.join(cfg, "sessions");
fs.mkdirSync(stateDir, { recursive: true }); fs.mkdirSync(cwd, { recursive: true }); fs.mkdirSync(path.join(cfg, "projects"), { recursive: true });
const tmux = (...a) => execFileSync("tmux", ["-L", SOCKET, ...a], { encoding: "utf8" });
const say = (...a) => console.log(...a);
const t0 = Date.now(), rel = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
const SID = crypto.randomUUID();
const slug = (s) => [...s].map((c) => (/[A-Za-z0-9]/.test(c) ? c : "-")).join("");
const projDir = path.join(cfg, "projects", slug(cwd));

// The fake agent: alternate screen, a state file, and a synthetic transcript.
const AGENT = `
import fs from "node:fs";
import crypto from "node:crypto";
const [stateDir, projDir, sid, cwd] = process.argv.slice(2);
const pid = process.pid, file = \`\${stateDir}/\${pid}.json\`, tfile = \`\${projDir}/\${sid}.jsonl\`;
const startedAt = Date.now(), procStart = fs.readFileSync("/proc/self/stat", "utf8").split(") ")[1].split(" ")[19];
const write = (status) => fs.writeFileSync(file, JSON.stringify({ pid, sessionId: sid, cwd, kind: "interactive", startedAt, procStart, status, updatedAt: Date.now(), statusUpdatedAt: Date.now() }));
const rec = (o) => JSON.stringify({ uuid: crypto.randomUUID(), sessionId: sid, timestamp: new Date().toISOString(), cwd, ...o });
const append = (lines) => fs.appendFileSync(tfile, lines.join("\\n") + "\\n");
fs.mkdirSync(projDir, { recursive: true });
process.stdout.write("\\x1b[?1049h\\x1b[2J\\x1b[Hfake agent on the alternate screen\\n> ");
write("idle");
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", async (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    write("busy");
    process.stdout.write("\\x1b[2J\\x1b[Hworking...\\n");
    const out = [];
    out.push(rec({ type: "user", promptSource: "user", message: { role: "user", content: line } }));
    if (line.includes("[tools]")) {
      out.push(rec({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "thinking", thinking: "PRIVATE-THINKING-MARKER" }] } }));
      out.push(rec({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "TOOL-INPUT-MARKER" } }], stop_reason: "tool_use" } }));
      out.push(rec({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "TOOL-OUTPUT-MARKER" }] } }));
    }
    const paragraphs = Array.from({ length: 480 }, (_, n) => \`Paragraph \${String(n).padStart(3, "0")} of the draft: the quick brown fox jumps over the lazy dog the quick brown fox jumps over the lazy dog.\`);
    const parts = line.includes("[tools]") ? [paragraphs.slice(0, 5).join("\\n\\n")] : [paragraphs.slice(0, 160).join("\\n\\n"), paragraphs.slice(160, 320).join("\\n\\n"), paragraphs.slice(320).join("\\n\\n")];
    parts.forEach((t, k) => out.push(rec({ type: "assistant", message: { id: "m2", role: "assistant", content: [{ type: "text", text: t }], stop_reason: k === parts.length - 1 ? "end_turn" : null } })));
    out.push(rec({ type: "system", subtype: "turn_duration", durationMs: 2500 }));
    if (!line.includes("[nofile]")) append(out);
    await new Promise((r) => setTimeout(r, 2500));
    write("idle");
    process.stdout.write("\\x1b[2J\\x1b[Hdone (alternate screen: no scrollback)\\n> ");
  }
});
`;

let cleanup = () => {};
try {
  fs.writeFileSync(path.join(root, "agent.mjs"), AGENT);
  tmux("new-session", "-d", "-s", "livepane", "-x", "120", "-y", "30", "-c", cwd, `node ${path.join(root, "agent.mjs")} ${stateDir} ${projDir} ${SID} ${cwd}`);
  tmux("set-option", "-t", "livepane", "@gc-agent", "steve");
  cleanup = () => { try { tmux("kill-server"); } catch { /* already gone */ } fs.rmSync(root, { recursive: true, force: true }); };
  await new Promise((r) => setTimeout(r, 1000));
  say(`tmux -L ${SOCKET}; synthetic config dir ${stateDir.replace(root, "<tmp>")}; alternate_on=${tmux("display-message", "-p", "-t", "livepane:", "#{alternate_on}").trim()}, history_size=${tmux("display-message", "-p", "-t", "livepane:", "#{history_size}").trim()}`);

  const secret = crypto.randomBytes(20), events = [];
  const audit = (e) => events.push(e);
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: async () => Response.json({ total: 0, items: [] }) });
  const markers = new SendMarkers();
  const stepup = new StepUp({ secret, idleMs: 1_800_000, maxMs: 14_400_000, audit });
  const writes = new WriteGate(gc, { enabled: true, confirm: stepup.confirm }, audit, Date.now, markers);
  const etmux = new ExternalTmux({ sockets: [SOCKET] });
  const gate = new ExternalGate(etmux, stepup, () => true, audit, Date.now);
  const clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
  const unified = buildUnified({ gate, tmux: etmux, stepup, markers, clock, sockets: [SOCKET], settings: { stateDirs: [stateDir], settleMs: 6000, replySource: "transcript" },
    cityList: async () => ({ items: [], complete: true }), scopeOf: (c) => [c], voiceReplyBudget: () => true });
  const who = { client: "live", principal: "live", fam: "f", scopes: ["gc:read", "gc:write"] };
  const tools = Object.fromEntries(buildTools({ gc, mailAgent: "human", now: () => new Date(), markers, writes, stepup, external: gate, unified, voiceReplyBudget: true }, who).map((t) => [t.name, t]));
  const call = (name, args) => tools[name].handler(args);
  stepup.unlock(who, totp(secret, Math.floor(Date.now() / 1000)));

  const pageAll = async (first, name = "steve") => {   // the pages of a snapshot, joined, never printed
    let all = String(first.page ?? ""), offset = first.next_offset, done = first.done, pages = 1;
    while (!done) { const p = await call("peek_external_session", { name, snapshot: first.snapshot, offset }); if (p.structured.ok !== true) throw new Error(`page failed: ${p.structured.reason}`); all += ` ${p.structured.pane}`; offset = p.structured.next_offset; done = p.structured.done; pages++; }
    return { all, pages };
  };
  const coverage = (all, n = 480) => { let miss = 0; for (let i = 0; i < n; i++) if (!all.includes(`Paragraph ${String(i).padStart(3, "0")} of the draft`)) miss++; return miss; };
  const run = async (label, text) => {
    const sent = await call("send_to_session", { session: "steve", text });
    let r;
    for (let i = 0; i < 6; i++) { r = await call("wait_for_reply", { handle: sent.structured.handle, max_seconds: 20 }); if (r.structured.reply_available === true || r.structured.reason) break; }
    const s = r.structured;
    say(`${rel()} [${label}] evidence=${s.turn_end_evidence} reply_source=${s.reply_source} fallback=${s.reply_source_fallback ?? "-"} delta=${s.delta ?? "-"} total_chars=${s.total_chars} turn_complete=${s.turn_complete ?? "-"}`);
    return s;
  };

  // 1. a 40k reply on the alternate screen, from the transcript
  let s = await run("40k reply", "write the full draft");
  let { all, pages } = await pageAll(s);
  say(`        paged ${pages} pages, ${all.length} characters reassembled; paragraphs missing: ${coverage(all)}`);
  // 2. a tool-call turn: only text blocks
  s = await run("tool turn", "check the repo [tools]");
  ({ all } = await pageAll(s));
  say(`        thinking/tool markers present: ${/PRIVATE-THINKING-MARKER|TOOL-INPUT-MARKER|TOOL-OUTPUT-MARKER/.test(all + JSON.stringify(s))}; text blocks only: ${all.includes("Paragraph 000")}`);
  // 3. a fallback: no transcript file for this turn
  s = await run("no transcript", "write it again [nofile]");
  say(`        the visible screen came back: ${String(s.page).includes("alternate screen") || String(s.page).length > 0}`);
  // 4. a plain peek: the last finished reply (the 40k-class turn is the last one with a file; here the tool turn)
  const p = await call("peek_external_session", { name: "steve" });
  say(`${rel()} [plain peek] last_reply=${p.structured.last_reply ? "present" : "absent"} last_reply_unavailable=${p.structured.last_reply_unavailable ?? "-"} last_reply_chars=${p.structured.last_reply_chars ?? "-"}`);
  if (p.structured.last_reply) {
    const a = p.structured.last_reply.arguments;
    const first = await call("peek_external_session", { name: a.name, snapshot: a.snapshot, offset: a.offset });
    const got = await pageAll({ ...first.structured, page: first.structured.pane, snapshot: a.snapshot });
    say(`        snapshot id is a real id (${/^[0-9a-f-]{36}$/.test(a.snapshot)}), ${got.pages} page(s), ${got.all.length} characters read`);
    const again = await call("peek_external_session", { name: "steve" });
    say(`        same slot, same id on a second peek: ${again.structured.last_reply?.arguments.snapshot === a.snapshot}`);
  }
  say(`audit: ${events.filter((e) => e.intent === "external_peek" && e.reply_source).map((e) => `${e.result}(${e.reply_source}${e.reply_source_fallback ? `:${e.reply_source_fallback}` : ""})`).join(" ")}`);
} catch (e) { console.error("LIVE RUN FAILED:", e); process.exitCode = 1; }
finally { cleanup(); }
