import fs from "node:fs";
import { ensurePrivateDir } from "./private-json.js";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { resolveGuideProfile } from "./role-contracts.js";
import { GcClient } from "./gc-client.js";
import { createApp, listen } from "./app.js";
import { validateChatgptRedirects, type ChatgptClientSpec } from "./oauth.js";
import { parseAmbientAgents } from "./notice-ambient.js";
import { parseNoticePacing, type NoticePacing } from "./notice-pacing.js";
import { DEFAULT_WRITE_DENY, globMatch, validatePatterns, type WriteConfig } from "./writes.js";
import { validateExtraRedirects } from "./dcr.js";
import { resolveCity } from "./city.js";
import { resolveNetwork, resolveMcpPath, resolveIssuerPath, resolvePort } from "./netconfig.js";
import { stepUpFromEnv, LOCK_FILE } from "./stepup.js";
import { shellFromEnv } from "./shell.js";
import { externalFromEnv } from "./external.js";
import { VOICE_HOLD_MAX_S, VOICE_HOLD_MIN_S } from "./voice.js";
import { checkRetiredFlags } from "./retired-flags.js";
import { parseRecapLevel, recapLevelNotes } from "./recap-level.js";
import { parseLandedKeys } from "./landed-keys.js";

// Retired switches are checked first and all at once: one refused start names every offender, so a restart loop never has to find them one by one.
{
  const retired = checkRetiredFlags(process.env);
  for (const n of retired.notes) console.error(`gc-mcp: ${n}`);
  if (retired.refusals.length) { for (const r of retired.refusals) console.error(`gc-mcp: ${r}`); process.exit(2); }
}

let port: number;
try { port = resolvePort(process.env); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
const ownerHash = process.env.GC_MCP_OWNER_HASH;
if (!ownerHash?.startsWith("scrypt1$")) {
  console.error("GC_MCP_OWNER_HASH is required (create one with: node scripts/hash-passphrase.mjs)");
  process.exit(2);
}
const publicUrlRaw = process.env.GC_MCP_PUBLIC_URL ?? `http://127.0.0.1:${port}`;
let net, mcpPath;
try { net = resolveNetwork(process.env); const issuerPath = resolveIssuerPath(publicUrlRaw); mcpPath = resolveMcpPath(process.env, issuerPath || "/mcp"); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
const stateDir = process.env.GC_MCP_STATE_DIR ?? path.join(os.homedir(), ".local/state/gc-mcp");
ensurePrivateDir(stateDir);

// The owner's own OAuth client id: pasted into Claude's "Use your own OAuth client" field.
// Generated once, kept 0600; dynamic registration is OFF unless GC_MCP_ALLOW_DCR=1.
const idFile = path.join(stateDir, "client-id");
let staticClientId = process.env.GC_MCP_CLIENT_ID;
if (!staticClientId) {
  if (!fs.existsSync(idFile)) {
    fs.writeFileSync(idFile, crypto.randomBytes(18).toString("base64url") + "\n", { mode: 0o600 });
    console.error(`gc-mcp: created OAuth client id (also readable at ${idFile})`);
  }
  staticClientId = fs.readFileSync(idFile, "utf8").trim();
}

// Optional second static client for ChatGPT: OFF unless GC_MCP_CHATGPT_ENABLED=1. Its own persisted client id; redirect URIs are
// configuration (they are per connection and only known after the connector is created), exact https://chatgpt.com/... only;
// an empty list leaves the client unable to authorize. GC_MCP_CHATGPT_SECRET_HASH (scrypt1$, like the owner hash) makes it confidential.
let chatgpt: ChatgptClientSpec | undefined;
if (process.env.GC_MCP_CHATGPT_ENABLED === "1") {
  const gptIdFile = path.join(stateDir, "chatgpt-client-id");
  if (!fs.existsSync(gptIdFile)) {
    fs.writeFileSync(gptIdFile, crypto.randomBytes(18).toString("base64url") + "\n", { mode: 0o600 });
    console.error(`gc-mcp: created ChatGPT OAuth client id (also readable at ${gptIdFile})`);
  }
  const secretHash = process.env.GC_MCP_CHATGPT_SECRET_HASH || undefined;
  const redirectUris = (process.env.GC_MCP_CHATGPT_REDIRECTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  try {
    if (secretHash && !secretHash.startsWith("scrypt1$")) throw new Error("GC_MCP_CHATGPT_SECRET_HASH must be an scrypt1$ verifier");
    chatgpt = { clientId: fs.readFileSync(gptIdFile, "utf8").trim(), redirectUris: validateChatgptRedirects(redirectUris), secretHash };
    if (chatgpt.clientId === staticClientId) throw new Error("the ChatGPT client id must differ from the Claude client id");
  } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
  console.error(`gc-mcp: ChatGPT client enabled (${chatgpt.redirectUris.length} redirect URI(s), ${secretHash ? "confidential" : "public"})` + (chatgpt.redirectUris.length ? "" : ": it cannot authorize until GC_MCP_CHATGPT_REDIRECTS is set"));
}

/** A 0/1 switch: unset = the default; anything other than 0 or 1 refuses to start (a typo must not silently flip a write rail). */
function flag(name: string, dflt: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return dflt;
  if (v === "0" || v === "1") return v === "1";
  throw new Error(`${name} must be 0 or 1, got ${JSON.stringify(v).slice(0, 20)}`);
}
/** The legacy-era voice hold in whole seconds (VOICE_HOLD_MIN_S..VOICE_HOLD_MAX_S); unset = off. Anything else refuses to start. */
function holdSeconds(name: string): number | undefined {
  const v = process.env[name];
  if (v === undefined || v === "") return undefined;
  if (!/^\d{1,3}$/.test(v) || Number(v) < VOICE_HOLD_MIN_S || Number(v) > VOICE_HOLD_MAX_S) throw new Error(`${name} must be a whole number from ${VOICE_HOLD_MIN_S} to ${VOICE_HOLD_MAX_S}, got ${JSON.stringify(v).slice(0, 20)}`);
  return Number(v);
}
/** A positive whole number of writes a minute (1..1000); unset = the built-in default. */
function count(name: string): number | undefined {
  const v = process.env[name];
  if (v === undefined || v === "") return undefined;
  if (!/^\d{1,4}$/.test(v) || Number(v) < 1 || Number(v) > 1000) throw new Error(`${name} must be a whole number from 1 to 1000, got ${JSON.stringify(v).slice(0, 20)}`);
  return Number(v);
}
// Phase 4 write control: OFF unless GC_MCP_WRITES_ENABLED=1. gc3 is the owner's machine: NO session is denied by default and every session is treated the same
// (gc:write sends to any session). The lists below are OPTIONAL operator settings, empty by default: GC_MCP_WRITE_DENY_SESSIONS, GC_MCP_WRITE_ALLOW_SESSIONS,
// GC_MCP_WRITE_ALLOW_ATTACHED=0 (refuse a session a person is attached to). The WRITES_DISABLED file in the state dir switches writes off for the next request.
let writes: WriteConfig | undefined;
if (process.env.GC_MCP_WRITES_ENABLED === "1") {
  const csv = (v?: string) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
  try {
    const deny = csv(process.env.GC_MCP_WRITE_DENY_SESSIONS), allow = csv(process.env.GC_MCP_WRITE_ALLOW_SESSIONS);
    if (deny) validatePatterns(deny, "GC_MCP_WRITE_DENY_SESSIONS");
    if (allow) validatePatterns(allow, "GC_MCP_WRITE_ALLOW_SESSIONS");
    const domainWrites = flag("GC_MCP_DOMAIN_WRITES", true);
    const perMinute = count("GC_MCP_WRITE_PER_MINUTE"), globalPerMinute = count("GC_MCP_WRITE_GLOBAL_PER_MINUTE");
    if (perMinute && globalPerMinute && globalPerMinute < perMinute) throw new Error("GC_MCP_WRITE_GLOBAL_PER_MINUTE must be at least GC_MCP_WRITE_PER_MINUTE");
    // spawn_session (gcw-lfhh4): starts what gc session new accepts, minus the read policy and these optional template patterns.
    // Spawns spend the same write buckets as send_to_session.
    const spawnDeny = validatePatterns(csv(process.env.GC_MCP_SPAWN_DENY) ?? [], "GC_MCP_SPAWN_DENY");
    writes = { enabled: true, deny, allow, allowAttached: process.env.GC_MCP_WRITE_ALLOW_ATTACHED !== "0", controlDir: stateDir, domainWrites, perMinute, globalPerMinute, provenance: flag("GC_MCP_PROVENANCE", false), spawnDeny };
  } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
  console.error(`gc-mcp: WRITES ENABLED (send_to_session, respond_to_session${writes.domainWrites ? ", mail_send, mail_reply, mail_mark_read, bead_create, bead_sling" : "; mail and bead writes OFF (GC_MCP_DOMAIN_WRITES=0)"}; scope gc:write; provenance label ${writes.provenance ? "ON" : "off"}). Kill switch: ${path.join(stateDir, "WRITES_DISABLED")}`);
  console.error(`gc-mcp: spawn_session ON (what gc session new accepts, minus the read policy${writes.spawnDeny?.length ? ` and GC_MCP_SPAWN_DENY ${writes.spawnDeny.join(",")}` : ""}), on the write rate limit`);
}

// Spoken-TOTP step-up: OFF unless GC_MCP_STEPUP_TOTP=1 (needs writes on and GC_MCP_TOTP_SECRET_FILE, a 0600 base32 file). With it on, every
// write tool needs an unlock of the caller's (client, token family): GC_MCP_STEPUP_IDLE_SECONDS (default 1800) without a change, at most
// GC_MCP_STEPUP_MAX_SECONDS (default 14400) after the unlock. The elevation is memory only; touching STEPUP_LOCK in the state dir locks all.
let stepup: ReturnType<typeof stepUpFromEnv>;
try { stepup = stepUpFromEnv(process.env); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
// run_command: OFF unless GC_MCP_SHELL=1, which needs GC_MCP_STEPUP_TOTP=1. Runs as this process's user in GC_MCP_SHELL_CWD (default: home).
let shell: ReturnType<typeof shellFromEnv>;
try { shell = shellFromEnv(process.env); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
if (shell) console.error(`gc-mcp: SHELL ON (run_command as ${os.userInfo().username} in ${shell.cwd}; needs an unlock)`);
// External sessions: OFF unless GC_MCP_EXTERNAL_TMUX_SOCKETS names tmux servers (tmux -L), which needs GC_MCP_STEPUP_TOTP=1. Only sessions tagged @gc-agent are seen.
let external: ReturnType<typeof externalFromEnv>;
try { external = externalFromEnv(process.env); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
if (external) console.error(`gc-mcp: EXTERNAL SESSIONS ON (tmux servers ${external.sockets.join(", ")}; @gc-agent-tagged sessions only; needs an unlock)`);
if (external?.unified) console.error(`gc-mcp: EXTERNAL UNIFIED ON (send_to_session and wait_for_reply also serve external agents, only while unlocked; provider state ${external.unified.stateDirs.length ? external.unified.stateDirs.join(", ") : "not configured (terminal-quiet fallback only)"}; settle ${external.unified.settleMs} ms${external.unified.replySource ? "; reply source: transcript (a provider turn end reads the agent's own transcript, else the terminal)" : ""})`);
if (stepup) console.error(`gc-mcp: STEP-UP ON (spoken TOTP; idle ${stepup.idleMs / 1000}s, hard ${stepup.maxMs / 1000}s). Lock all: ${path.join(stateDir, LOCK_FILE)}`);

// What an omitted `session` means (voice: nobody says session ids). Empty = no default: tools then ask "which session?".
const defaultSession = (process.env.GC_MCP_DEFAULT_SESSION ?? "").trim() || undefined;
if (defaultSession && !/^[A-Za-z0-9][A-Za-z0-9._:/ -]{0,127}$/.test(defaultSession)) { console.error("gc-mcp: GC_MCP_DEFAULT_SESSION must be a plain session name"); process.exit(2); }
console.error(`gc-mcp: default session: ${defaultSession ?? "(none)"}`);   // ctl status reads this line; the env file (it holds a hash) is never read

// Dynamic client registration (GC_MCP_ALLOW_DCR=1): paste the URL, click Connect, type the passphrase. Redirects must be in the safe set
// (Claude, ChatGPT connector, loopback) plus exact GC_MCP_DCR_EXTRA_REDIRECTS. GC_MCP_DCR_OPEN_REDIRECTS=1 lets ANY https redirect register: UNSAFE, off by default.
let dcr: { extraRedirects: string[]; openRedirects: boolean } | undefined;
if (process.env.GC_MCP_ALLOW_DCR === "1") {
  try {
    const extra = (process.env.GC_MCP_DCR_EXTRA_REDIRECTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    dcr = { extraRedirects: validateExtraRedirects(extra), openRedirects: process.env.GC_MCP_DCR_OPEN_REDIRECTS === "1" };
  } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
  console.error(`gc-mcp: dynamic client registration ON (${dcr.extraRedirects.length} extra redirect(s))`);
  if (dcr.openRedirects) console.error("gc-mcp: WARNING GC_MCP_DCR_OPEN_REDIRECTS=1: ANY https redirect URI may register. This is UNSAFE; registered clients are read-only while it is on.");
}

// Who may NOT be read. Unset = the same list as the write deny list (so nothing changes); an explicit value, even an empty one, replaces it FOR READS ONLY:
// GC_MCP_READ_DENY_SESSIONS= (empty) opens reads of colleagues' sessions while writes stay blocked by GC_MCP_WRITE_DENY_SESSIONS.
let readDeny: string[] | undefined;
if (process.env.GC_MCP_READ_DENY_SESSIONS !== undefined) {
  try { readDeny = validatePatterns((process.env.GC_MCP_READ_DENY_SESSIONS).split(",").map((s) => s.trim()).filter(Boolean), "GC_MCP_READ_DENY_SESSIONS"); }
  catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
}
{
  const writeList = writes?.deny ?? DEFAULT_WRITE_DENY;
  const show = (l: string[]) => (l.length ? l.join(",") : "(none)");
  console.error(`gc-mcp: write deny list: ${show(writeList)}`);   // ctl status reads these two lines (patterns only, nothing secret)
  console.error(`gc-mcp: read deny list: ${show(readDeny ?? writeList)}${readDeny === undefined ? " (same as write)" : ""}`);
}

// Attention notices, OFF unless set to 1: agents' answers and questions surface in later tool results. The state lives in notice-state.json; a notice rides the next
// tool result once (src/notices.ts).
let attentionNotices: boolean;
try { attentionNotices = flag("GC_MCP_ATTENTION_NOTICES", false); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
console.error(`gc-mcp: attention notices ${attentionNotices ? "ON" : "off"}`);
// Mid-wait delivery, OFF unless set to 1 (needs GC_MCP_ATTENTION_NOTICES): a notice may ride a wait_for_reply result that keeps following, and the wait goes on.
// Enable it only once a phone test shows the chain continues after the spoken notice; off, news rides the chain's final result.
let noticesMidWait: boolean;
try { noticesMidWait = flag("GC_MCP_NOTICES_MID_WAIT", false); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
if (noticesMidWait && !attentionNotices) console.error("gc-mcp: GC_MCP_NOTICES_MID_WAIT=1 has no effect while attention notices are off");
console.error(`gc-mcp: notices mid-wait ${noticesMidWait && attentionNotices ? "ON" : "off"}`);
// GC_MCP_NOTICE_PACING: how other agents' updates reach a voice client. `one` (the default once notices are on) mentions them by name at a closing point and gives one at a time on request;
// `inline` is the behaviour before pacing (an Attention block first). `all` is designed and not built: it refuses to start, like any other value.
let noticePacing: NoticePacing;
try { noticePacing = parseNoticePacing(process.env.GC_MCP_NOTICE_PACING); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
if (process.env.GC_MCP_NOTICE_PACING && !attentionNotices) console.error("gc-mcp: GC_MCP_NOTICE_PACING has no effect while attention notices are off");
console.error(`gc-mcp: notice pacing ${attentionNotices ? noticePacing : "off"}`);
// Ambient notices, OFF unless set to 1 (needs GC_MCP_ATTENTION_NOTICES): one short "Also: <agent> ..." line about a listed agent the person has not messaged, at most one per 3 minutes.
// GC_MCP_AMBIENT_AGENTS lists the exact qualified names (at most 8); with none listed nothing is announced.
let ambientNotices: boolean, ambientAgents: string[];
try { ambientNotices = flag("GC_MCP_AMBIENT_NOTICES", false); ambientAgents = ambientNotices ? parseAmbientAgents(process.env.GC_MCP_AMBIENT_AGENTS, validatePatterns) : []; }
catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
const ambientActive = ambientNotices && attentionNotices;
if (ambientNotices && !attentionNotices) console.error("gc-mcp: GC_MCP_AMBIENT_NOTICES=1 has no effect while attention notices are off");
else if (ambientNotices && !ambientAgents.length) console.error("gc-mcp: ambient notices on, no agents listed: nothing is announced");
console.error(`gc-mcp: ambient notices ${ambientActive ? "ON" : "off"}`);
console.error(`gc-mcp: ambient agents: ${ambientAgents.length ? ambientAgents.join(", ") : "none"}`);
// gcw-ijh0a, ON unless set to 0 (0 = wait_for_reply returns a reply_words send's reply as the spoken page, not whole). It changes no tool definition.
let voiceReplyBudget: boolean;
try { voiceReplyBudget = flag("GC_MCP_VOICE_REPLY_BUDGET", true); }
catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
console.error(`gc-mcp: voice reply budget ${voiceReplyBudget ? "ON" : "off"}`);
// A legacy-era client (no Tasks) chains short waits itself, and each return is a chance for the app to speak a filler. GC_MCP_VOICE_HOLD_S (unset = off) lets one
// wait_for_reply be held that many seconds instead of 20; GC_MCP_VOICE_QUIET_FOLLOW=1 (default 0) gives a result that keeps following a directive to wait again silently.
// Both leave a Tasks-era request exactly as it was.
let voiceHoldS: number | undefined, voiceQuietFollow: boolean;
try { voiceHoldS = holdSeconds("GC_MCP_VOICE_HOLD_S"); voiceQuietFollow = flag("GC_MCP_VOICE_QUIET_FOLLOW", false); }
catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
console.error(`gc-mcp: voice hold ${voiceHoldS === undefined ? "off" : `${voiceHoldS} s`}, quiet follow ${voiceQuietFollow ? "ON" : "off"}`);
// gcw-62llz, ON unless set to 0 (0 = tools/list exactly as before): list_skills, read_skill and agent_info.
let catalog: boolean;
try { catalog = flag("GC_MCP_CATALOG", true); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
console.error(`gc-mcp: catalog ${catalog ? "ON" : "off"}`);

// whats_new, OFF unless set to 1 (off = whats_new exactly as before): it walks the whole window (at most 10,000 events or 5 s), never speaks the API's total,
// folds routine order and wisp events into one count, and names failing orders with their count and reason.
let whatsNewFullOn: boolean;
try { whatsNewFullOn = flag("GC_MCP_WHATS_NEW_FULL", false); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
console.error(`gc-mcp: whats_new full window ${whatsNewFullOn ? "ON" : "off"}`);
// Catch-up bookmark, OFF unless set to 1: remembers per owner where the person last caught up with the city (src/catch-up-state.ts). It changes no tool result by itself; the state lives in catch-up-state.json.
let catchUpOn: boolean;
try { catchUpOn = flag("GC_MCP_CATCH_UP", false); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
console.error(`gc-mcp: catch up ${catchUpOn ? "ON (state catch-up-state.json)" : "off"}`);
// GC_MCP_RECAP_AGENT (the agent ask_for_recap and catch_up's "dig deeper" offer asked) is removed. A host that still sets it (the infra renders it until its own follow-up lands) starts normally.
if ((process.env.GC_MCP_RECAP_AGENT ?? "").trim()) console.error("gc-mcp: GC_MCP_RECAP_AGENT is removed and ignored; remove it");
// Recap level, 0 (default) to 3: 0 leaves catch_up's results as they were; 1 adds the tightened needs-you and closed-session notice rules (recap S1); 2 adds the window from when the person was
// last here, kept in recap-marks.json (recap S2); 3 is the facts-by-category shape (recap S3). Anything else refuses to start.
let recapLevel = 0;
{
  const parsed = parseRecapLevel(process.env.GC_MCP_RECAP_LEVEL);
  if ("error" in parsed) { console.error(`gc-mcp: ${parsed.error}`); process.exit(2); }
  recapLevel = parsed.level;
}
console.error(`gc-mcp: recap level ${recapLevel}`);
// GC_MCP_RECAP_LANDED_KEYS (recap S3, level 3): metadata keys of a closed bead shown verbatim in landed.extra. Unset by default; a bad list refuses to start.
let recapLandedKeys: string[] = [];
{
  const parsed = parseLandedKeys(process.env.GC_MCP_RECAP_LANDED_KEYS);
  if ("error" in parsed) { console.error(`gc-mcp: ${parsed.error}`); process.exit(2); }
  recapLandedKeys = parsed.keys;
}
// GC_MCP_RECAP_BEFORE_REPLY (recap S4), OFF unless set to 1: a reply after 2 hours or more carries `earlier_unheard`, the agent's own words the person never heard. Needs recap level 2 or more.
let recapBeforeReply: boolean;
try { recapBeforeReply = flag("GC_MCP_RECAP_BEFORE_REPLY", false); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
console.error(`gc-mcp: recap before the reply ${recapBeforeReply ? "ON" : "off"}`);
for (const line of recapLevelNotes(recapLevel, { catchUp: catchUpOn, notices: attentionNotices, landedKeys: recapLandedKeys.length, beforeReply: recapBeforeReply })) console.error(`gc-mcp: ${line}`);

const apiUrl = process.env.GC_MCP_API_URL ?? "http://127.0.0.1:8372";
let city: string;
try { city = await resolveCity(apiUrl, process.env.GC_MCP_CITY); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }
console.error(`gc-mcp: city: ${city}`);
let guideProfile: string | undefined;
try { guideProfile = resolveGuideProfile(process.env.GC_MCP_GUIDE_PROFILE, city, os.hostname().split(".")[0]); } catch (e) { console.error(`gc-mcp: ${(e as Error).message}`); process.exit(2); }

const list = (v?: string) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
const { app } = createApp({
  deps: {
    gc: new GcClient({ baseUrl: apiUrl, city }),
    guideProfile,
    ownerName: (process.env.GC_MCP_OWNER_NAME ?? "").trim() || undefined,
    mailAgent: process.env.GC_MCP_MAIL_AGENT ?? "human",
    now: () => new Date(),
    peekAllow: list(process.env.GC_MCP_PEEK_ALLOW),
    defaultSession,
    attentionNotices,
    noticesMidWait,
    noticePacing: attentionNotices ? noticePacing : undefined,
    ambientNotices,
    ambientAgents,
    voiceReplyBudget,
    voiceHoldS,
    voiceQuietFollow,
    catalog,
    whatsNewFull: whatsNewFullOn,
    catchUpOn,
    recapLevel,
    recapBeforeReply,
    recapLandedKeys,
  },
  publicUrl: new URL(publicUrlRaw),
  ownerHash,
  staticClientId,
  chatgpt,
  readDeny,
  writes,
  stepup,
  shell,
  external,
  allowDcr: process.env.GC_MCP_ALLOW_DCR === "1",
  dcr,
  stateFile: path.join(stateDir, "oauth-state.json"),
  replyStateFile: path.join(stateDir, "reply-state.json"),
  noticeStateFile: path.join(stateDir, "notice-state.json"),
  recapMarksFile: path.join(stateDir, "recap-marks.json"),
  catchUpStateFile: path.join(stateDir, "catch-up-state.json"),
  tasksFile: path.join(stateDir, "tasks.json"),
  sendJournalFile: path.join(stateDir, "send-journal.json"),
  controlDir: stateDir,
  auditFile: path.join(stateDir, "audit.jsonl"),
  trustProxy: net.trustProxy,
  peerAllow: net.peerAllow,
  mcpPath,
  allowCidrs: list(process.env.GC_MCP_ALLOW_CIDRS),
  extraHosts: list(process.env.GC_MCP_EXTRA_HOSTS),
});
// Loopback unless GC_MCP_BIND_HOST names ONE private address (validated, peer-pinned, fail-closed).
const srv = await listen(app, port, net.bindHost);
console.error(`gc-mcp listening on ${net.bindHost}:${port}`);
process.on("SIGTERM", () => srv.close());
