// OAuth 2.1 authorization server for the MCP endpoint: authorization code with
// PKCE (S256) and audience-bound tokens (RFC 8707). The owner approves each
// connection by typing a passphrase into a page this process serves, so the
// model never sees it.
//
// There is exactly one client, the owner's own: its id is generated once and
// pasted into the assistant's connector settings. There is no registration
// endpoint. Redirects are limited to Claude's callbacks plus exact URIs the
// operator lists (GC_MCP_EXTRA_REDIRECTS).
import crypto from "node:crypto";
import type { Response } from "express";
import {
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { z } from "zod";
import { CLAUDE_CALLBACKS } from "./netconfig.js";
import { loadPrivateJson, PrivateStateError, savePrivateJson } from "./private-json.js";

/** The only scope: read the city. */
export const SCOPE = "gc:read";
/** How the owner's client is named on the consent page and in the audit log. */
export const OWNER_CLIENT_NAME = "Owner client";

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 24 * 3600;
const CODE_TTL_MS = 5 * 60_000;
const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 50;
const MAX_FAILS_PER_REQUEST = 5;
const SCRYPT = { N: 16384, r: 8, p: 1 };

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const rand = (n = 32) => crypto.randomBytes(n).toString("base64url");
const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]);

/** An scrypt1$<salt>$<hash> verifier for a passphrase. */
export function hashPassphrase(pass: string): string {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pass, salt, 32, SCRYPT);
  return `scrypt1$${salt.toString("base64url")}$${h.toString("base64url")}`;
}

/** Constant-time check of a passphrase against an scrypt1 verifier. */
export function verifyPassphrase(pass: string, stored: string): boolean {
  const [tag, s, h, ...rest] = stored.split("$");
  if (tag !== "scrypt1" || !s || !h || rest.length) return false;
  const want = Buffer.from(h, "base64url");
  if (want.length !== 32) return false;
  const got = crypto.scryptSync(pass, Buffer.from(s, "base64url"), want.length, SCRYPT);
  return crypto.timingSafeEqual(got, want);
}

/** A small sliding-window limiter. */
export class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Count one hit; false when the key is over its limit. */
  hit(key: string): boolean {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits)
        if (!v.some((x) => t - x < this.windowMs)) this.hits.delete(k);
    }
    return true;
  }

  /** True while the key is over its limit, without counting a hit. */
  blocked(key: string): boolean {
    const t = this.now();
    return (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs).length >= this.max;
  }
}

// Persisted: refresh-token hashes only, never a token.
const refreshRecord = z
  .object({
    clientId: z.string().min(1),
    scopes: z.array(z.string()),
    exp: z.number().int(),
    fam: z.string().min(1),
  })
  .strict();
const usedRecord = z.object({ fam: z.string().min(1), exp: z.number().int() }).strict();
const persistedState = z
  .object({
    version: z.literal(1),
    refresh: z.record(z.string(), refreshRecord),
    // Rotated-out refresh hashes, kept until expiry for reuse detection.
    used: z.record(z.string(), usedRecord),
  })
  .strict();
type Persisted = z.infer<typeof persistedState>;

interface PendingAuth {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  exp: number;
  fails: number;
}
interface CodeRecord {
  clientId: string;
  challenge: string;
  redirectUri: string;
  scopes: string[];
  exp: number;
}
interface AccessRecord {
  clientId: string;
  scopes: string[];
  exp: number;
  fam: string;
}

/** Settings for the authorization server. */
export interface ProviderOpts {
  /** Canonical audience of this MCP server. */
  resource: URL;
  /** scrypt1$... verifier of the owner passphrase. */
  ownerHash: string;
  /** The owner's client id. */
  clientId: string;
  /** Redirect URIs allowed besides Claude's callbacks. */
  extraRedirects?: string[];
  /** Where the consent form posts (follows the issuer path). */
  consentPath?: string;
  /** Omit for memory-only state (tests). */
  stateFile?: string;
  now?: () => number;
  onEvent?: (note: string, ok: boolean) => void;
}

/** The owner-approval authorization server. */
export class OwnerApprovalProvider implements OAuthServerProvider {
  private st: Persisted = { version: 1, refresh: {}, used: {} };
  private readonly pending = new Map<string, PendingAuth>();
  private readonly codes = new Map<string, CodeRecord>();
  private readonly access = new Map<string, AccessRecord>();
  private readonly now: () => number;
  private readonly redirects: string[];
  readonly failedBySource: RateLimiter;
  readonly failedGlobal: RateLimiter;

  constructor(private readonly o: ProviderOpts) {
    this.now = o.now ?? Date.now;
    this.redirects = [...CLAUDE_CALLBACKS, ...(o.extraRedirects ?? [])];
    this.failedBySource = new RateLimiter(5, 5 * 60_000, this.now);
    this.failedGlobal = new RateLimiter(30, 15 * 60_000, this.now);
    if (o.stateFile) {
      const raw = loadPrivateJson(o.stateFile);
      if (raw !== undefined) {
        const parsed = persistedState.safeParse(raw);
        if (!parsed.success) {
          throw new PrivateStateError(
            `${o.stateFile}: not a gc-mcp OAuth state file; move it aside to start over (every connection must then be approved again)`,
          );
        }
        this.st = parsed.data;
      }
    }
  }

  private emit(note: string, ok = true) {
    this.o.onEvent?.(note, ok);
  }

  /** Display name of a client id, or undefined when unknown. */
  clientName(clientId: string): string | undefined {
    return clientId === this.o.clientId ? OWNER_CLIENT_NAME : undefined;
  }

  /** Scopes this server can grant. */
  supportedScopes(): string[] {
    return [SCOPE];
  }

  private client(): OAuthClientInformationFull {
    return {
      client_id: this.o.clientId,
      redirect_uris: this.redirects,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_name: OWNER_CLIENT_NAME,
      scope: SCOPE,
    } as OAuthClientInformationFull;
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return { getClient: (id) => (id === this.o.clientId ? this.client() : undefined) };
  }

  private save() {
    if (this.o.stateFile) savePrivateJson(this.o.stateFile, this.st);
  }

  private prune() {
    const t = this.now();
    for (const [k, v] of this.pending) if (v.exp < t) this.pending.delete(k);
    for (const [k, v] of this.codes) if (v.exp < t) this.codes.delete(k);
    for (const [k, v] of this.access) if (v.exp < t) this.access.delete(k);
    for (const [k, v] of Object.entries(this.st.refresh)) if (v.exp < t) delete this.st.refresh[k];
    for (const [k, v] of Object.entries(this.st.used)) if (v.exp < t) delete this.st.used[k];
  }

  private checkResource(r?: URL) {
    if (r && r.href !== this.o.resource.href) throw new InvalidTargetError("unknown resource");
  }

  /** Step 1: render the owner-consent page. Nothing is granted yet. */
  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    try {
      this.checkResource(params.resource);
    } catch {
      res.status(400).type("text/plain").send("invalid_target");
      return;
    }
    this.prune();
    if (this.pending.size >= MAX_PENDING) {
      res.status(503).type("text/plain").send("busy");
      return;
    }
    const rid = rand(24);
    this.pending.set(rid, { client, params, exp: this.now() + PENDING_TTL_MS, fails: 0 });
    this.emit("authorize page served");
    // form-action must include the callback origins: Chrome applies it to the post-submit redirect too.
    const origins = [...new Set(client.redirect_uris.map((u) => new URL(String(u)).origin))];
    const host = new URL(params.redirectUri).host;
    res.status(200).set({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${origins.join(" ")}; frame-ancestors 'none'`,
    })
      .send(`<!doctype html><meta name=viewport content="width=device-width"><title>Approve Gas City access</title>
<body style="font:16px system-ui;max-width:28em;margin:2em auto;padding:0 1em">
<h2>Approve Gas City access?</h2>
<p>An application using your client id wants <b>read-only</b> access to Gas City status, sessions, mail subjects and beads; it cannot send anything.</p>
<p>Scope granted: <code>${esc(SCOPE)}</code></p>
<p>The approval goes to <b>${esc(host)}</b>:<br><code>${esc(params.redirectUri)}</code><br>Only approve if you just started this connection from that service.</p>
<form method=post action="${esc(this.o.consentPath ?? "/consent")}">
<input type=hidden name=rid value="${esc(rid)}">
<p><label>Owner passphrase<br><input type=password name=passphrase autocomplete=current-password autofocus style="width:100%;font-size:1em"></label></p>
<button name=decision value=approve>Approve</button> <button name=decision value=deny>Deny</button>
</form></body>`);
  }

  /** Step 2: the owner submits the passphrase. Returns where to send the browser. */
  consent(
    rid: string,
    passphrase: string,
    decision: string,
    source: string,
  ): { status: number; redirect?: string; message?: string } {
    if (this.failedGlobal.blocked("all") || this.failedBySource.blocked(source)) {
      return { status: 429, message: "Too many failed attempts. Try again later." };
    }
    const p = this.pending.get(rid);
    if (!p || p.exp < this.now()) {
      return { status: 400, message: "This approval request expired. Start again from the app." };
    }
    const back = (q: Record<string, string>) => {
      const u = new URL(p.params.redirectUri);
      for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
      if (p.params.state) u.searchParams.set("state", p.params.state);
      return u.toString();
    };
    if (decision !== "approve") {
      this.pending.delete(rid);
      this.emit("consent denied");
      return { status: 302, redirect: back({ error: "access_denied" }) };
    }
    if (!verifyPassphrase(passphrase, this.o.ownerHash)) {
      this.failedBySource.hit(source);
      this.failedGlobal.hit("all");
      p.fails += 1;
      if (p.fails >= MAX_FAILS_PER_REQUEST) {
        this.pending.delete(rid);
        this.emit("consent request burned after repeated wrong passphrase", false);
      } else {
        this.emit("consent wrong passphrase", false);
      }
      return { status: 401, message: "Wrong passphrase." };
    }
    this.pending.delete(rid); // single use
    const code = rand(32);
    this.codes.set(sha(code), {
      clientId: p.client.client_id,
      challenge: p.params.codeChallenge,
      redirectUri: p.params.redirectUri,
      scopes: [SCOPE],
      exp: this.now() + CODE_TTL_MS,
    });
    this.emit("consent approved, code issued");
    return { status: 302, redirect: back({ code }) };
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
  ): Promise<string> {
    const rec = this.codes.get(sha(code));
    if (!rec || rec.clientId !== client.client_id || rec.exp < this.now()) {
      throw new InvalidGrantError("invalid or expired grant");
    }
    return rec.challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const key = sha(code);
    const rec = this.codes.get(key);
    this.codes.delete(key); // single use, even on failure
    if (!rec || rec.clientId !== client.client_id || rec.exp < this.now()) {
      throw new InvalidGrantError("invalid or expired grant");
    }
    if (redirectUri && redirectUri !== rec.redirectUri)
      throw new InvalidGrantError("redirect_uri mismatch");
    this.checkResource(resource);
    this.emit("token issued from code");
    return this.issue(client.client_id, rec.scopes, rand(12));
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const key = sha(refreshToken);
    const reused = this.st.used[key];
    if (reused) {
      // A rotated-out token came back: assume theft and revoke the whole family.
      this.revokeFamily(reused.fam);
      this.emit("refresh token reuse detected, family revoked", false);
      throw new InvalidGrantError("invalid or expired grant");
    }
    const rec = this.st.refresh[key];
    if (!rec || rec.clientId !== client.client_id || rec.exp < this.now()) {
      throw new InvalidGrantError("invalid or expired grant");
    }
    // Checked before rotating: a wrong audience leaves the token usable.
    this.checkResource(resource);
    delete this.st.refresh[key];
    this.st.used[key] = { fam: rec.fam, exp: rec.exp };
    this.emit("token issued from refresh");
    return this.issue(client.client_id, rec.scopes, rec.fam);
  }

  private revokeFamily(fam: string) {
    for (const [k, v] of Object.entries(this.st.refresh))
      if (v.fam === fam) delete this.st.refresh[k];
    for (const [k, v] of this.access) if (v.fam === fam) this.access.delete(k);
    this.save();
  }

  private issue(clientId: string, scopes: string[], fam: string): OAuthTokens {
    this.prune();
    const at = rand(32);
    const rt = rand(32);
    this.access.set(sha(at), { clientId, scopes, exp: this.now() + ACCESS_TTL_S * 1000, fam });
    this.st.refresh[sha(rt)] = { clientId, scopes, exp: this.now() + REFRESH_TTL_S * 1000, fam };
    this.save();
    return {
      access_token: at,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_S,
      refresh_token: rt,
      scope: scopes.join(" "),
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const rec = this.access.get(sha(token));
    if (!rec || rec.exp < this.now()) throw new InvalidTokenError("invalid or expired token");
    return {
      token,
      clientId: rec.clientId,
      scopes: rec.scopes,
      expiresAt: Math.floor(rec.exp / 1000),
      resource: this.o.resource,
    };
  }

  async revokeToken(client: OAuthClientInformationFull, req: { token: string }): Promise<void> {
    const key = sha(req.token);
    const rec = this.access.get(key) ?? this.st.refresh[key];
    if (!rec || rec.clientId !== client.client_id) return; // not yours: silently ignored (RFC 7009)
    this.revokeFamily(rec.fam); // revoking either token ends the whole family
    this.emit("token family revoked by client");
  }

  /** Owner kill switch: forget every token, code and pending approval. */
  revokeAll(): void {
    this.st = { version: 1, refresh: {}, used: {} };
    this.access.clear();
    this.codes.clear();
    this.pending.clear();
    this.save();
    this.emit("all tokens revoked");
  }
}
