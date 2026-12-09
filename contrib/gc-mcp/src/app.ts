// The remote server: OAuth 2.1 endpoints, the owner-consent form and the MCP
// endpoint (Streamable HTTP, stateless), behind host, peer, source, rate and
// owner kill-switch checks.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { AuditLog } from "./audit.js";
import { inAnyCidr, parseCidr } from "./cidr.js";
import { OwnerApprovalProvider, RateLimiter, SCOPE } from "./oauth.js";
import { createMcpServer } from "./server.js";
import type { Deps } from "./tools.js";

/** Settings for the remote server. */
export interface AppOpts {
  deps: Deps;
  /** Externally visible issuer URL; may carry a path (https://host/city). */
  publicUrl: URL;
  ownerHash: string;
  /** The owner's OAuth client id. */
  clientId: string;
  /** Redirect URIs allowed besides Claude's callbacks (GC_MCP_EXTRA_REDIRECTS). */
  extraRedirects?: string[];
  /** Private OAuth state (refresh-token hashes); omit for memory-only. */
  stateFile?: string;
  /** Holds the DISABLED and REVOKE_ALL flag files. */
  controlDir?: string;
  auditFile?: string | null;
  /** Tool calls per minute per OAuth client. */
  callsPerMinute?: number;
  /** Trusted reverse-proxy hops; 0 = none. Needed to know real client IPs. */
  trustProxy?: number;
  /** Restrict the MCP endpoint, /token and /revoke to these sources (requires trustProxy >= 1). */
  allowCidrs?: string[];
  /** Extra accepted Host names (the public host and loopback are always accepted). */
  extraHosts?: string[];
  /** Exact TCP peers allowed to connect at all (the reverse proxy); others are dropped. */
  peerAllow?: string[];
  /** Public path of the MCP endpoint (default: the issuer path, or /mcp at the host root). */
  mcpPath?: string;
  now?: () => number;
}

/** The express app, its authorization server and its audit log. */
export function createApp(o: AppOpts): {
  app: express.Express;
  provider: OwnerApprovalProvider;
  audit: AuditLog;
} {
  const now = o.now ?? Date.now;
  const trust = o.trustProxy ?? 0;
  if (o.allowCidrs?.length && trust < 1) {
    throw new Error(
      "allowCidrs requires trustProxy >= 1: without it every caller looks like the proxy",
    );
  }
  const cidrs = (o.allowCidrs ?? []).map(parseCidr);
  const origin = o.publicUrl.origin;
  const issuerPath = o.publicUrl.pathname.replace(/\/$/, ""); // "" when the issuer is the host root
  const issuer = issuerPath ? `${origin}${issuerPath}` : `${origin}/`;
  const mcpPath = o.mcpPath ?? (issuerPath || "/mcp");
  const resource = new URL(mcpPath === "/" ? `${origin}/` : `${origin}${mcpPath}`);
  const oauthPath = (name: string) => `${issuerPath}/${name}`;
  const sourceGated = new Set([mcpPath, oauthPath("token"), oauthPath("revoke")]);
  const securityPaths = new Set([...sourceGated, oauthPath("authorize"), oauthPath("consent")]);
  const audit = new AuditLog(o.auditFile ?? null);
  const flag = (name: string) => (o.controlDir ? path.join(o.controlDir, name) : null);
  const disabled = () => {
    const f = flag("DISABLED");
    return !!f && fs.existsSync(f);
  };
  const provider = new OwnerApprovalProvider({
    resource,
    ownerHash: o.ownerHash,
    clientId: o.clientId,
    extraRedirects: o.extraRedirects,
    stateFile: o.stateFile,
    consentPath: oauthPath("consent"),
    now,
    onEvent: (note, ok) => audit.write({ kind: "auth", ok, note }),
  });
  const callLimiter = new RateLimiter(o.callsPerMinute ?? 30, 60_000, now);
  // A per-IP limiter means something only when the real client IP is known.
  // Behind a tunnel with trustProxy=0 every caller is 127.0.0.1, so a shared
  // bucket would let anyone lock the owner out.
  const ipLimiter = trust > 0 ? new RateLimiter(300, 60_000, now) : null;
  const hosts = new Set([
    "localhost",
    "127.0.0.1",
    "[::1]",
    o.publicUrl.hostname,
    ...(o.extraHosts ?? []),
  ]);

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", trust);
  // "/MCP" and "/mcp/" are not "/mcp": the exact-path checks below must see
  // every request that reaches a protected handler.
  app.set("case sensitive routing", true);
  app.set("strict routing", true);

  // Pin the TCP peer before anything else, /healthz included.
  if (o.peerAllow?.length) {
    const allowed = new Set(o.peerAllow);
    const lastNote = new Map<string, number>();
    app.use((req, _res, next) => {
      const peer = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
      if (allowed.has(peer)) return next();
      const t = now();
      if (t - (lastNote.get(peer) ?? 0) > 60_000) {
        lastNote.set(peer, t);
        audit.write({
          kind: "auth",
          ok: false,
          note: `connection from unpinned peer ${peer} dropped`,
        });
      }
      req.socket.destroy();
    });
  }

  app.get("/healthz", (_req, res) => {
    if (disabled()) res.status(503).type("text/plain").send("disabled");
    else res.type("text/plain").send("ok");
  });

  // Owner kill switches: touch DISABLED to stop serving, touch REVOKE_ALL to drop every token.
  app.use((_req, res, next) => {
    const revoke = flag("REVOKE_ALL");
    if (revoke && fs.existsSync(revoke)) {
      try {
        fs.unlinkSync(revoke);
      } catch {
        // Consumed by a concurrent request.
      }
      provider.revokeAll();
    }
    if (disabled()) {
      res.status(503).type("text/plain").send("disabled by owner");
      return;
    }
    next();
  });

  // DNS-rebinding / wrong-vhost protection.
  app.use((req, res, next) => {
    const h = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    if (!hosts.has(h)) {
      res.status(421).type("text/plain").send("misdirected request");
      return;
    }
    next();
  });

  // A variant spelling of a protected path (other case, trailing slash) is
  // refused and audited here; only the exact path reaches the handlers.
  const canonical = (p: string) => p.toLowerCase().replace(/\/+$/, "") || "/";
  const canonicalSecurity = new Map([...securityPaths].map((p) => [canonical(p), p]));
  app.use((req, res, next) => {
    const exact = canonicalSecurity.get(canonical(req.path));
    if (exact !== undefined && req.path !== exact) {
      audit.write({
        kind: "auth",
        ok: false,
        note: `${req.method} ${req.path} -> 404 (non-canonical path) ip=${req.ip}`,
      });
      res.status(404).type("text/plain").send("not found");
      return;
    }
    next();
  });

  // Audit every failed request to a security-relevant path.
  app.use((req, res, next) => {
    if (securityPaths.has(req.path)) {
      res.on("finish", () => {
        if (res.statusCode >= 400) {
          audit.write({
            kind: "auth",
            ok: false,
            note: `${req.method} ${req.path} -> ${res.statusCode} ip=${req.ip}`,
          });
        }
      });
    }
    next();
  });

  app.use((req, res, next) => {
    if (ipLimiter && !ipLimiter.hit(req.ip ?? "?")) {
      res.status(429).send("rate limited");
      return;
    }
    next();
  });

  // Server-to-server endpoints may be pinned to the assistant's egress ranges;
  // browser-driven /authorize and /consent must not be (they come from the owner's phone).
  if (cidrs.length) {
    app.use((req, res, next) => {
      if (sourceGated.has(req.path) && !inAnyCidr(req.ip, cidrs)) {
        res.status(403).type("text/plain").send("forbidden");
        return;
      }
      next();
    });
  }

  // The OAuth server, assembled from the SDK's handlers and mounted under the
  // issuer path (the SDK's all-in-one router assumes the host root). Metadata
  // follows RFC 8414 / RFC 9728 path insertion.
  const endpoint = (name: string) => `${origin}${oauthPath(name)}`;
  const asMetadata = {
    ...createOAuthMetadata({
      provider,
      issuerUrl: new URL(issuer),
      baseUrl: new URL(issuer),
      scopesSupported: provider.supportedScopes(),
    }),
    issuer,
    authorization_endpoint: endpoint("authorize"),
    token_endpoint: endpoint("token"),
    revocation_endpoint: endpoint("revoke"),
    registration_endpoint: undefined,
  };
  const prMetadata = {
    resource: resource.href,
    authorization_servers: [issuer],
    scopes_supported: provider.supportedScopes(),
    resource_name: "Gas City (read-only)",
  };
  app.use(
    `/.well-known/oauth-protected-resource${mcpPath === "/" ? "" : mcpPath}`,
    metadataHandler(prMetadata),
  );
  app.use(`/.well-known/oauth-authorization-server${issuerPath}`, metadataHandler(asMetadata));
  if (issuerPath === "") {
    // Clients that fall back to the host root find the same documents there,
    // and OIDC discovery answers with the same metadata.
    if (mcpPath !== "/")
      app.use("/.well-known/oauth-protected-resource", metadataHandler(prMetadata));
    app.use("/.well-known/openid-configuration", metadataHandler(asMetadata));
  }
  app.use(oauthPath("authorize"), authorizationHandler({ provider, rateLimit: false }));
  app.use(oauthPath("token"), tokenHandler({ provider, rateLimit: false }));
  app.use(oauthPath("revoke"), revocationHandler({ provider, rateLimit: false }));

  app.post(
    oauthPath("consent"),
    express.urlencoded({ extended: false, limit: "4kb" }),
    (req, res) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const r = provider.consent(
        String(b.rid ?? ""),
        String(b.passphrase ?? ""),
        String(b.decision ?? ""),
        req.ip ?? "?",
      );
      res.set({ "cache-control": "no-store", "x-frame-options": "DENY" });
      if (r.redirect) {
        res.redirect(302, r.redirect);
        return;
      }
      res
        .status(r.status)
        .type("text/plain")
        .send(r.message ?? "error");
    },
  );

  const bearer = requireBearerAuth({
    verifier: provider,
    requiredScopes: [SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
    expectedResource: resource,
  });

  const postOnly = (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "POST") {
      res.status(405).set("allow", "POST").send("method not allowed");
      return;
    }
    next();
  };

  app.all(mcpPath, postOnly, bearer, express.json({ limit: "64kb" }), async (req, res) => {
    // requireBearerAuth sets req.auth; read it without relying on the SDK's
    // express type augmentation, which a pnpm layout does not always apply.
    const client = (req as Request & { auth?: AuthInfo }).auth?.clientId ?? "?";
    if (!callLimiter.hit(client)) {
      res.status(429).json({ error: "rate_limited" });
      return;
    }
    const clientHash = crypto.createHash("sha256").update(client).digest("hex").slice(0, 8);
    const app = provider.clientName(client);
    const mcp = createMcpServer(o.deps, { principal: client, client: app }, (c) =>
      audit.write({
        kind: "tool",
        client: clientHash,
        app,
        tool: c.tool,
        args: c.args,
        ok: c.ok,
        ms: c.ms,
        chars: c.chars,
      }),
    );
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ error: "internal" });
      console.error("gc-mcp: mcp error:", (e as Error).message);
    }
  });
  return { app, provider, audit };
}
