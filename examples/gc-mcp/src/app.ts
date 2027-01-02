import fs from "node:fs";
import path from "node:path";
import express from "express";
import type http from "node:http";
// OAuth (authorization server and the bearer layer) is the v1 code that SDK v2 froze in server-legacy/auth (one default differs: see
// asMeta); the MCP protocol itself is served by SDK v2 (both handshakes, see the MCP route below).
import {
  authorizationHandler, clientRegistrationHandler, createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, metadataHandler,
  requireBearerAuth, revocationHandler, tokenHandler, type AuthInfo,
} from "@modelcontextprotocol/server-legacy/auth";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpServer } from "./server.js";
import { buildTools } from "./tools.js";
import { GcTaskStore, grantOf, outcomeOf, taskRuntime, type ReplyTask } from "./tasks.js";
import { OwnerApprovalProvider, RateLimiter, SCOPE, type ChatgptClientSpec } from "./oauth.js";
import { SendMarkers, WriteGate, type WriteConfig } from "./writes.js";
import { StepUp, type StepUpSettings } from "./stepup.js";
import { ShellRunner, type ShellSettings } from "./shell.js";
import { ShellGate } from "./shell-tools.js";
import { ExternalGate, ExternalTmux, type ExternalSettings } from "./external.js";
import { buildUnified, realTurnIO } from "./external-unified.js";
import { AuditLog, clientTag } from "./audit.js";
import { parseCidr, inAnyCidr } from "./cidr.js";
import type { Deps } from "./tools.js";
import { ownerScope, SharedTurnCache } from "./anything-back.js";
import { NoticeStore } from "./notice-state.js";
import { listPages, type SessionRef } from "./sessions.js";
import { realClock } from "./voice.js";
import { CatchUpStore } from "./catch-up-state.js";
import { settleReplies } from "./catch-up-replies.js";
import { RecapMarks } from "./recap-marks.js";
import { NoticeRefresher } from "./notices.js";
import { AmbientNotices, deniedAgents } from "./notice-ambient.js";
import { MentionLedger } from "./notice-pacing.js";

// requireBearerAuth sets req.auth; SDK v1 declared that on Express's Request, server-legacy does not.
declare module "express-serve-static-core" {
  interface Request { auth?: AuthInfo }
}

export interface AppOpts {
  deps: Deps;
  publicUrl: URL;              // externally visible ISSUER URL; may carry a path (https://host/gc3). OAuth endpoints live under it
  ownerHash: string;
  staticClientId?: string;     // the owner's own OAuth client id (recommended)
  allowDcr?: boolean;          // dynamic client registration: OFF unless explicitly enabled
  dcr?: { extraRedirects?: string[]; openRedirects?: boolean; maxClients?: number; perHour?: number; ttlDays?: number };   // registration policy (see src/dcr.ts)
  readDeny?: string[];         // sessions that may NOT be read (default: the write deny list, so nothing changes); [] opens reads of colleagues' sessions while writes stay blocked
  writes?: WriteConfig;        // Phase 4 write tools (send_to_session, respond_to_session): absent or enabled:false = read-only server, gc:write not advertised
  stepup?: StepUpSettings;     // GC_MCP_STEPUP_TOTP=1: every write needs a spoken-TOTP unlock of the caller's (client, token family). Needs writes.
  shell?: ShellSettings;       // GC_MCP_SHELL=1: the run_command tool. Needs step-up.
  external?: ExternalSettings; // GC_MCP_EXTERNAL_TMUX_SOCKETS: the owner's tagged tmux sessions outside Gas City. Needs step-up.
  chatgpt?: ChatgptClientSpec; // optional second STATIC client for ChatGPT (exact https://chatgpt.com/ redirects; empty = cannot authorize)
  stateFile?: string;
  sendJournalFile?: string;    // durable session submit/respond guard
  noticeStateFile?: string;    // notice-state.json (GC_MCP_ATTENTION_NOTICES): read and written only while that flag is on and anything-back is not off
  recapMarksFile?: string;     // recap-marks.json (GC_MCP_RECAP_LEVEL 2 or more): read and written only at that level
  catchUpStateFile?: string;   // catch-up-state.json (GC_MCP_CATCH_UP): read and written only while that flag is on
  replyStateFile?: string;     // private handle/candidate metadata only; omit for memory-only embedding/tests
  tasksFile?: string;          // private MCP task records (gcw-1j6ex); omit for memory-only embedding/tests
  controlDir?: string;         // holds the DISABLED and REVOKE_ALL flag files
  auditFile?: string | null;
  callsPerMinute?: number;     // per OAuth client
  trustProxy?: number;         // trusted reverse-proxy hops; 0 = none (default). Needed to know real client IPs.
  allowCidrs?: string[];       // restrict /mcp and /token to these sources (requires trustProxy >= 1)
  extraHosts?: string[];       // extra accepted Host names (publicUrl host + loopback are always accepted)
  peerAllow?: string[];        // exact TCP peer addresses allowed to connect at all (the reverse proxy); others are dropped
  mcpPath?: string;            // public path of the MCP endpoint (default: the issuer's path, or /mcp when the issuer is the host root)
  now?: () => number;
}

/** The catch-up bookmark store. At recap level 3 a commit settles the replies a recap said whole (src/catch-up-replies.ts): confirmed marks them seen, a timer commit marks nothing. */
export function makeCatchUpStore(o: { file: string; ownerIds: (string | undefined)[]; now: () => number; recapLevel: number; notices: () => NoticeStore | undefined }): CatchUpStore {
  const store: CatchUpStore = new CatchUpStore({ file: o.file, ownerIds: o.ownerIds, now: o.now, ...(o.recapLevel >= 3 ? { onCommit: (scope: string, confirmed: boolean) => { settleReplies(store, scope, confirmed, o.notices()); } } : {}) });
  return store;
}

export function createApp(o: AppOpts): { app: express.Express; provider: OwnerApprovalProvider; audit: AuditLog; deps: Deps } {
  const now = o.now ?? Date.now;
  const trust = o.trustProxy ?? 0;
  if (o.allowCidrs?.length && trust < 1) throw new Error("allowCidrs requires trustProxy >= 1: without it every caller looks like the proxy");
  const cidrs = (o.allowCidrs ?? []).map(parseCidr);
  const origin = o.publicUrl.origin;
  const issuerPath = o.publicUrl.pathname.replace(/\/$/, "");           // "" when the issuer is the host root
  const issuerStr = issuerPath ? `${origin}${issuerPath}` : `${origin}/`;  // exactly what clients derive metadata URLs from
  const mcpPath = o.mcpPath ?? (issuerPath || "/mcp");
  const resource = new URL(mcpPath === "/" ? `${origin}/` : `${origin}${mcpPath}`);
  const oauthPath = (name: string) => `${issuerPath}/${name}`;
  const isMcp = (p: string) => p === mcpPath;
  const securityPaths = new Set([mcpPath, ...["authorize", "token", "revoke", "register", "consent"].map(oauthPath)]);
  const audit = new AuditLog(o.auditFile ?? null);
  const writesOn = !!o.writes?.enabled;
  const readDeny = o.readDeny ?? o.writes?.deny ?? o.deps.readDeny;   // unset everywhere = the built-in deny list (access.ts)
  const markers = o.deps.markers ?? new SendMarkers({ file: o.replyStateFile, now });
  const briefings = o.deps.briefings ?? new Map<string, number>();
  // With the flag or the state file missing nothing is constructed and the state file is never touched.
  const noticesOn = o.deps.attentionNotices === true && !!o.noticeStateFile;
  const notices = noticesOn ? (() => {
    const noticeStore = new NoticeStore({ file: o.noticeStateFile!, now }), sharedTurns = new SharedTurnCache();
    // Pacing `one` keeps what each client was told in memory; its items are never superseded while any client of the scope was told about them. Absent means `inline`: nothing is built.
    const noticeLedger = o.deps.noticePacing === "one" ? new MentionLedger({ now }) : undefined;
    return { noticeStore, sharedTurns, noticeRefresher: new NoticeRefresher({ store: noticeStore, shared: sharedTurns, now, ...(noticeLedger ? { mentioned: (scope: readonly string[]) => noticeLedger.mentioned(scope) } : {}) }), noticesMidWait: o.deps.noticesMidWait === true,
      noticePacing: o.deps.noticePacing === "one" ? "one" as const : "inline" as const, ...(noticeLedger ? { noticeLedger } : {}) };
  })() : {};
  // Ambient notices ride the attention notices, only for the owner's static clients, and only for agents the read deny list allows; with no agent listed nothing is built.
  const ambientAgents = o.deps.ambientAgents ?? [];
  const ambient = noticesOn && o.deps.ambientNotices === true && ambientAgents.length ? (() => {
    const denied = deniedAgents({ ...o.deps, readDeny } as Deps, ambientAgents);
    for (const n of denied) console.error(`gc-mcp: ambient agent ${n} is on the read deny list: dropped`);
    const agents = ambientAgents.filter((n) => !denied.includes(n));
    return agents.length ? { ambient: new AmbientNotices({ ownerIds: [o.staticClientId, o.chatgpt?.clientId].filter((x): x is string => !!x), agents, now, keepAcrossGaps: o.deps.noticePacing === "one" }) } : {};
  })() : {};
  // The catch-up bookmark: with the flag off, nothing is constructed and the state file is never touched.
  const catchUp = o.deps.catchUpOn === true && o.catchUpStateFile ? { catchUp: makeCatchUpStore({ file: o.catchUpStateFile, ownerIds: [o.staticClientId, o.chatgpt?.clientId], now, recapLevel: o.deps.recapLevel ?? 0, notices: () => (notices as { noticeStore?: NoticeStore }).noticeStore }) } : {};
  // Recap marks (recap level 2): when the person was last here and which agents they heard, one record per owner scope. Below level 2 nothing is constructed and the file is never touched.
  const recapMarks = (o.deps.recapLevel ?? 0) >= 2 && o.recapMarksFile ? { recapMarks: new RecapMarks({ file: o.recapMarksFile, ownerIds: [o.staticClientId, o.chatgpt?.clientId], now }) } : {};
  // "You" for anything-back: the owner's own static apps (Claude, ChatGPT) see each other's sends; a dynamically registered client sees only its own.
  const scopeOf = ownerScope([o.staticClientId, o.chatgpt?.clientId]);
  if (o.stepup && !writesOn) throw new Error("step-up needs writes enabled: it guards the write tools");
  // Only an injected test clock is passed on: in production StepUp keeps Date.now for the TOTP step and a monotonic clock for its timers.
  const stepup = o.stepup ? new StepUp({ ...o.stepup, ...(o.now ? { now: o.now } : {}), audit: (e) => audit.write(e), controlDir: o.writes?.controlDir ?? o.controlDir }) : undefined;
  if (o.shell && !stepup) throw new Error("run_command needs step-up (GC_MCP_STEPUP_TOTP=1)");
  if (o.external && !stepup) throw new Error("external sessions need step-up (GC_MCP_STEPUP_TOTP=1)");
  let writeGate: WriteGate | undefined;
  const shell = o.shell && stepup ? new ShellGate(new ShellRunner(o.shell), stepup, () => !!writeGate?.active, (e) => audit.write(e), o.stepup!.secret, () => audit.lastReason) : undefined;
  const extTmux = o.external && stepup ? new ExternalTmux(o.external) : undefined;
  const external = extTmux && stepup ? new ExternalGate(extTmux, stepup, () => !!writeGate?.active, (e) => audit.write(e), now) : undefined;
  // GC_MCP_EXTERNAL_UNIFIED: send_to_session and wait_for_reply also serve external agents. Off, nothing is built and no code path changes.
  const clock = o.deps.clock ?? realClock;
  const unified = external && extTmux && stepup && o.external?.unified ? buildUnified({ gate: external, tmux: extTmux, stepup, markers, clock, sockets: o.external.sockets, settings: o.external.unified, ...(o.external.unified.procs ? { io: realTurnIO(extTmux, () => clock.now(), o.external.unified.procs) } : {}),
    cityList: async () => { const r = await listPages<SessionRef>(o.deps.gc, "/sessions", {}, 5, 200); return { items: r.items, complete: !(r.partial || r.truncated) }; },
    scopeOf, voiceReplyBudget: () => o.deps.voiceReplyBudget !== false, noticeStore: () => (notices as { noticeStore?: NoticeStore }).noticeStore }) : undefined;
  const deps = writesOn
    ? { ...o.deps, readDeny, markers, briefings, scopeOf, ...notices, ...ambient, ...catchUp, ...recapMarks, ...(stepup ? { stepup } : {}), ...(shell ? { shell } : {}), ...(external ? { external } : {}), ...(unified ? { unified } : {}), writes: writeGate = new WriteGate(o.deps.gc, { ...o.writes!, controlDir: o.writes!.controlDir ?? o.controlDir, journalFile: o.writes!.journalFile ?? o.sendJournalFile, defaultSession: o.writes!.defaultSession ?? o.deps.defaultSession, ...(stepup ? { confirm: stepup.confirm } : {}) }, (e) => audit.write(e), now, markers) }
    : { ...o.deps, readDeny, markers, briefings, scopeOf, ...notices, ...ambient, ...catchUp, ...recapMarks };
  // MCP tasks follow a reply through wait_for_reply's own logic, one short look per tasks/get, as the client that sent it.
  const replyTool = (t: ReplyTask) => buildTools(deps, { client: t.client, principal: t.principal, scopes: [SCOPE] }).find((x) => x.name === "wait_for_reply")!;
  const tasks = new GcTaskStore({ file: o.tasksFile, now,
    probe: async (t) => outcomeOf(await replyTool(t).handler({ handle: t.handle, max_seconds: 1 })),
    onCancel: async (t) => { await replyTool(t).handler({ handle: t.handle, cancel_wait: true }); } });
  const toolDeps = { ...deps, tasks };
  const provider = new OwnerApprovalProvider({
    writesEnabled: writesOn,
    domainWrites: writesOn && o.writes?.domainWrites !== false,
    resource, ownerHash: o.ownerHash, staticClientId: o.staticClientId, chatgpt: o.chatgpt, allowDcr: o.allowDcr, stateFile: o.stateFile, now,
    dcrExtraRedirects: o.dcr?.extraRedirects, dcrOpenRedirects: o.dcr?.openRedirects, maxClients: o.dcr?.maxClients, dcrPerHour: o.dcr?.perHour,
    clientTtlMs: o.dcr?.ttlDays ? o.dcr.ttlDays * 86_400_000 : undefined,
    consentPath: oauthPath("consent"),
    onEvent: (note, ok, app) => audit.write({ kind: "auth", ok, note, app }),
  });
  const callLimiter = new RateLimiter(o.callsPerMinute ?? 30, 60_000, now);
  // A per-IP limiter is only meaningful when the REAL client IP is known. Behind a tunnel with
  // trustProxy=0 every caller is 127.0.0.1, so a shared bucket would be a denial-of-service lever.
  const ipLimiter = trust > 0 ? new RateLimiter(300, 60_000, now) : null;
  const hosts = new Set(["localhost", "127.0.0.1", "[::1]", o.publicUrl.hostname, ...(o.extraHosts ?? [])]);
  const flag = (n: string) => (o.controlDir ? path.join(o.controlDir, n) : null);

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", trust);
  // Pin the TCP peer BEFORE anything else (even /healthz): when bound to a LAN address, any
  // neighbour that is not the reverse proxy gets its connection dropped without a response.
  if (o.peerAllow?.length) {
    const allowed = new Set(o.peerAllow);
    const lastNote = new Map<string, number>();
    app.use((req, _res, next) => {
      const peer = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
      if (allowed.has(peer)) { next(); return; }
      const t = now();
      if (t - (lastNote.get(peer) ?? 0) > 60_000) { lastNote.set(peer, t); audit.write({ kind: "auth", ok: false, note: `connection from unpinned peer ${peer} dropped` }); }
      req.socket.destroy();
    });
  }

  app.get("/healthz", (_q, r) => void r.send("ok"));

  // owner kill switch: touch DISABLED to stop serving, touch REVOKE_ALL to drop every token.
  // REVOKE_ALL is an episode keyed on the file's identity (mtime + inode): revoke once, then keep the file until the revocation is durably saved (the throttled
  // provider.revocationSaved() retries it on later requests, never revoking or auditing again, so a token issued after recovery survives). Touching the file again starts a new episode.
  let revokeEpisode: { id: string; done: boolean } | undefined;
  app.use((_req, res, next) => {
    const rv = flag("REVOKE_ALL"), dis = flag("DISABLED");
    provider.revocationSaved();   // any unsaved revocation (REVOKE_ALL, /revoke, reuse detection) is retried on every request: a no-op when clean, throttled to once per 30 s otherwise
    let rvStat: fs.Stats | undefined;
    if (rv) { try { rvStat = fs.statSync(rv); } catch { /* absent */ } }
    if (rv && rvStat) {
      const id = `${rvStat.mtimeMs}:${rvStat.ino}`;
      if (revokeEpisode?.id !== id) { revokeEpisode = { id, done: false }; provider.revokeAll(); }
      if (!revokeEpisode.done && provider.revocationSaved()) {
        revokeEpisode.done = true;   // even if the unlink fails: never revoke again for this file
        try { fs.unlinkSync(rv); } catch (e) { console.error(`gc-mcp: REVOKE_ALL could not be removed after it was applied: ${(e as Error).message}`); }
      }
    }
    if (dis && fs.existsSync(dis)) { res.status(503).type("text/plain").send("disabled by owner"); return; }
    next();
  });

  // DNS-rebinding / wrong-vhost protection.
  app.use((req, res, next) => {
    const h = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    if (!hosts.has(h)) { res.status(421).type("text/plain").send("misdirected request"); return; }
    next();
  });

  // audit every failed request to the security-relevant paths
  app.use((req, res, next) => {
    if (securityPaths.has(req.path)) {
      res.on("finish", () => { if (res.statusCode >= 400) audit.write({ kind: "auth", ok: false, note: `${req.method} ${req.path} -> ${res.statusCode} ip=${req.ip}` }); });
    }
    next();
  });

  app.use((req, res, next) => {
    if (ipLimiter && !ipLimiter.hit(req.ip ?? "?")) { res.status(429).send("rate limited"); return; }
    next();
  });

  // server-to-server endpoints may be pinned to Anthropic's egress ranges; browser-driven
  // /authorize and /consent must NOT be (they come from the owner's phone).
  if (cidrs.length) {
    app.use((req, res, next) => {
      if ((isMcp(req.path) || req.path === oauthPath("token") || req.path === oauthPath("revoke")) && !inAnyCidr(req.ip, cidrs)) { res.status(403).type("text/plain").send("forbidden"); return; }
      next();
    });
  }

  // OAuth 2.1 authorization server, assembled from the SDK's own handlers and mounted UNDER the issuer path.
  // (The SDK's all-in-one router assumes the host root, so it cannot serve https://host/gc3 as an issuer.)
  // Metadata follows RFC 8414 / RFC 9728 path insertion; nothing is served at the host root in path mode.
  const ep = (name: string) => `${origin}${oauthPath(name)}`;
  // server-legacy's builder claims RFC 9207 iss support by default, but the code reaches the client from the consent POST, which
  // carries no iss; a client that trusts the claim would refuse every login. The claim stays off until the consent redirect sends iss.
  const { authorization_response_iss_parameter_supported: _issClaim, ...sdkMeta } =
    createOAuthMetadata({ provider, issuerUrl: new URL(issuerStr), baseUrl: new URL(issuerStr), scopesSupported: provider.supportedScopes() });
  const asMeta = {
    ...sdkMeta,
    issuer: issuerStr,
    authorization_endpoint: ep("authorize"),
    token_endpoint: ep("token"),
    revocation_endpoint: ep("revoke"),
    registration_endpoint: provider.clientsStore.registerClient ? ep("register") : undefined,
  };
  const prm = { resource: resource.href, authorization_servers: [issuerStr], scopes_supported: provider.supportedScopes(), resource_name: writesOn ? "Gas City" : "Gas City (read-only)" };
  app.use(`/.well-known/oauth-protected-resource${mcpPath === "/" ? "" : mcpPath}`, metadataHandler(prm));
  app.use(`/.well-known/oauth-authorization-server${issuerPath}`, metadataHandler(asMeta));
  if (issuerPath === "") {
    // Root-issuer mode: clients that fall back to the host root (Claude has open reports of this, e.g. anthropics/claude-ai-mcp #716)
    // must find the same documents there, and the OIDC discovery path is answered with the same metadata.
    if (mcpPath !== "/") app.use("/.well-known/oauth-protected-resource", metadataHandler(prm));
    app.use("/.well-known/openid-configuration", metadataHandler(asMeta));
  }
  app.use(oauthPath("authorize"), authorizationHandler({ provider, rateLimit: false }));
  // Confidential mode (optional, ChatGPT only): the SDK compares client_secret as plain text, so the secret is checked HERE
  // against an scrypt verifier BEFORE the grant is touched (a rejected attempt does not consume a code or a refresh token).
  // Public clients (Claude, and ChatGPT unless GC_MCP_CHATGPT_SECRET_HASH is set) pass straight through.
  const secretFails = new RateLimiter(5, 5 * 60_000, now);
  const secretGate = [express.urlencoded({ extended: false, limit: "4kb" }), (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const cid = typeof b.client_id === "string" ? b.client_id : "";
    if (!provider.clientNeedsSecret(cid)) { next(); return; }
    const src = req.ip ?? "?";
    res.set("cache-control", "no-store");
    if (secretFails.blocked(src)) { res.status(429).json({ error: "temporarily_unavailable", error_description: "too many failed client authentications" }); return; }
    if (!provider.verifyClientSecret(cid, typeof b.client_secret === "string" ? b.client_secret : undefined)) {
      secretFails.hit(src);
      audit.write({ kind: "auth", ok: false, note: "client secret rejected", app: provider.clientName(cid) });
      res.status(401).json({ error: "invalid_client", error_description: "client authentication failed" });
      return;
    }
    next();
  }];
  app.use(oauthPath("token"), ...secretGate, tokenHandler({ provider, rateLimit: false }));
  app.use(oauthPath("revoke"), ...secretGate, revocationHandler({ provider, rateLimit: false }));
  if (provider.clientsStore.registerClient) {
    // In front of the SDK handler: the global registration limit answers 429 before anything is parsed, and the body is capped at 8 kB.
    app.use(oauthPath("register"),
      (req: express.Request, res: express.Response, next: express.NextFunction) => {
        if (req.method === "POST" && provider.registrationBlocked()) { res.set("retry-after", "3600").status(429).json({ error: "too_many_requests", error_description: "too many client registrations; try again later" }); return; }
        next();
      },
      express.json({ limit: "8kb" }),
      (_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(400).json({ error: "invalid_client_metadata", error_description: "the registration request is too large or not JSON" });
      },
      // Redirect check BEFORE the SDK's schema, so every unsafe shape (javascript:, userinfo, look-alikes, wildcards) answers invalid_redirect_uri (RFC 7591).
      (req: express.Request, res: express.Response, next: express.NextFunction) => {
        if (req.method === "POST" && !provider.redirectsAllowed((req.body as { redirect_uris?: unknown } | undefined)?.redirect_uris)) {
          res.status(400).json({ error: "invalid_redirect_uri", error_description: "every redirect_uri must be an exact Claude or ChatGPT connector callback, a loopback URL with a port, or an operator-allowed URI" });
          return;
        }
        next();
      },
      clientRegistrationHandler({ clientsStore: provider.clientsStore, clientSecretExpirySeconds: 0, rateLimit: false }));
  }

  app.post(oauthPath("consent"), express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
    const b = req.body as Record<string, string>;
    const r = provider.consent(String(b.rid ?? ""), String(b.passphrase ?? ""), String(b.decision ?? ""), req.ip ?? "?");
    res.set({ "cache-control": "no-store", "x-frame-options": "DENY" });
    if (r.redirect) { res.redirect(302, r.redirect); return; }
    res.status(r.status).type("text/plain").send(r.message ?? "error");
  });

  const bearer = requireBearerAuth({
    verifier: provider,
    requiredScopes: [SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
    expectedResource: resource,
  });

  // The bearer layer REQUIRES only gc:read (a read-only token keeps working for reads; the write gate refuses writes). But clients take the scopes
  // they request from the WWW-Authenticate challenge (MCP spec: challenge scope, else scopes_supported) and Claude's connector has no scope field,
  // so when writes are enabled the challenge must ASK for everything the server can grant. The SDK builds the scope text from requiredScopes, so the
  // header is rewritten on the way out instead of raising requiredScopes. Writes off: nothing is rewritten and the challenge stays gc:read.
  const askScopes = (_req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!writesOn) { next(); return; }
    const want = provider.supportedScopes().join(" ");
    const setHeader = res.setHeader.bind(res);
    res.setHeader = ((name: string, value: unknown) => {
      if (typeof value === "string" && name.toLowerCase() === "www-authenticate") value = value.replace(/\bscope="[^"]*"/, `scope="${want}"`);
      return setHeader(name, value as string);
    }) as typeof res.setHeader;
    next();
  };

  // One stateless MCP entry for both protocol eras: 2026-07-28 traffic (server/discover and the per-request _meta envelope) takes
  // the modern path, 2025-era traffic (initialize) the SDK's stateless fallback. Either way a fresh server is built for every POST,
  // for the caller the bearer layer authenticated (toNodeHandler forwards req.auth as authInfo).
  const logMcpError = (e: Error) => console.error("mcp error:", e.message);
  const mcpHandler = toNodeHandler(createMcpHandler(({ era, authInfo }) => {
    const client = authInfo?.clientId ?? "?";
    return createMcpServer(toolDeps, (c) => audit.write({ kind: "tool", client: clientTag(client), app: provider.clientName(client), tool: c.tool, args: c.args, ok: c.ok, ms: c.ms, chars: c.chars, ...c.shape }),
      // fam (the token family) is passed only with step-up on: it binds the unlock, and the write gate's replay and journal keys follow it.
      { client: provider.clientName(client) ?? "unknown client", principal: client, scopes: authInfo?.scopes ?? [], grant: grantOf(authInfo), ...(stepup && typeof authInfo?.extra?.fam === "string" ? { fam: authInfo.extra.fam } : {}) },
      era === "modern" ? taskRuntime(tasks) : undefined);
  }, { onerror: logMcpError }), { onerror: logMcpError });

  app.all(mcpPath, (req, res, next) => {
    if (req.method !== "POST") { res.status(405).set("allow", "POST").send("method not allowed"); return; }
    next();
  }, askScopes, bearer, express.json({ limit: "64kb" }), async (req, res) => {
    if (!callLimiter.hit(req.auth?.clientId ?? "?")) { res.status(429).json({ error: "rate_limited" }); return; }
    await mcpHandler(req, res, req.body);
  });
  return { app, provider, audit, deps: toolDeps };
}

export function listen(app: express.Express, port: number, host = "127.0.0.1"): Promise<http.Server> {
  return new Promise((resolve) => {
    const s = app.listen(port, host, () => resolve(s));
    s.headersTimeout = 10_000;
    s.requestTimeout = 30_000;
    s.keepAliveTimeout = 5_000;
    s.maxConnections = 200;
  });
}
