// Settings for the remote (OAuth) server, resolved and validated in one place
// so the process refuses to start in an unsafe shape. Binding beyond loopback
// requires a pinned peer (the reverse proxy) and a trusted-proxy hop count, so
// a LAN neighbour can neither reach the app nor spoof a client address.

const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function v4(ip: string): number[] | null {
  const m = V4.exec(ip);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? o : null;
}

/** Loopback, RFC 1918 or CGNAT/tailnet (100.64/10). */
export function isPrivateOrLoopback(ip: string): boolean {
  if (ip === "::1") return true;
  const o = v4(ip);
  if (!o) return false;
  const [a, b] = o;
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** Where to listen and whom to trust. */
export interface NetworkConfig {
  bindHost: string;
  peerAllow: string[] | undefined;
  trustProxy: number;
}

/** GC_MCP_BIND_HOST, GC_MCP_TRUST_PROXY and GC_MCP_PEER_ALLOW. */
export function resolveNetwork(env: Record<string, string | undefined>): NetworkConfig {
  const bindHost = (env.GC_MCP_BIND_HOST ?? "127.0.0.1").trim();
  if (!isPrivateOrLoopback(bindHost)) {
    throw new Error(
      `GC_MCP_BIND_HOST must be a loopback or private IP address (never 0.0.0.0, :: or a public/DNS name), got "${bindHost}"`,
    );
  }
  const hops = (env.GC_MCP_TRUST_PROXY ?? "0").trim();
  if (!/^[0-3]$/.test(hops)) {
    throw new Error(`GC_MCP_TRUST_PROXY must be an integer from 0 to 3, got "${hops}"`);
  }
  const trustProxy = Number(hops);
  const raw = (env.GC_MCP_PEER_ALLOW ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const p of raw) {
    if (!isPrivateOrLoopback(p)) {
      throw new Error(`GC_MCP_PEER_ALLOW entries must be exact private IP addresses, got "${p}"`);
    }
  }
  const peerAllow = raw.length ? raw : undefined;
  if (bindHost !== "127.0.0.1" && bindHost !== "::1") {
    if (!peerAllow) {
      throw new Error(
        "binding beyond loopback requires GC_MCP_PEER_ALLOW (the reverse proxy's exact address)",
      );
    }
    if (trustProxy < 1) {
      throw new Error(
        "binding beyond loopback requires GC_MCP_TRUST_PROXY >= 1 (otherwise every caller looks like the proxy)",
      );
    }
  }
  return { bindHost, peerAllow, trustProxy };
}

/** GC_MCP_PORT: an integer from 1 to 65535. */
export function parsePort(raw: string | undefined, fallback = 47811): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const port = Number(raw.trim());
  if (!/^\d+$/.test(raw.trim()) || port < 1 || port > 65535) {
    throw new Error(`GC_MCP_PORT must be an integer from 1 to 65535, got ${JSON.stringify(raw)}`);
  }
  return port;
}

const B64URL = /^[A-Za-z0-9_-]+$/;

/**
 * GC_MCP_OWNER_HASH: exactly scrypt1$<salt>$<hash>, base64url, 16-byte salt and
 * 32-byte hash, as scripts/hash-passphrase.mjs prints it. In a shell, quote it
 * with single quotes: `$` inside double quotes is expanded and corrupts it.
 */
export function validateOwnerHash(raw: string | undefined): string {
  const help =
    "GC_MCP_OWNER_HASH must be the scrypt1$<salt>$<hash> line printed by scripts/hash-passphrase.mjs " +
    "(set it in single quotes: a shell expands $ inside double quotes)";
  const parts = (raw ?? "").trim().split("$");
  if (
    parts.length !== 3 ||
    parts[0] !== "scrypt1" ||
    !B64URL.test(parts[1]) ||
    !B64URL.test(parts[2])
  ) {
    throw new Error(help);
  }
  if (
    Buffer.from(parts[1], "base64url").length !== 16 ||
    Buffer.from(parts[2], "base64url").length !== 32
  ) {
    throw new Error(help);
  }
  return parts.join("$");
}

// ---- public paths -----------------------------------------------------------
// The MCP endpoint may live under a path prefix so one public host can front
// several servers; the issuer (GC_MCP_PUBLIC_URL) may carry a path too.
const RESERVED_ROOTS = new Set([
  "authorize",
  "token",
  "revoke",
  "consent",
  "healthz",
  ".well-known",
]);
const SEGMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/;

function checkPath(p: string, label: string): void {
  const segments = p.split("/");
  const bad =
    !p.startsWith("/") ||
    p.endsWith("/") ||
    segments.length < 2 ||
    segments.slice(1).some((s) => !SEGMENT.test(s) || s === "..");
  if (bad) {
    throw new Error(
      `${label} must be a plain absolute path like /city or /mcp/city (no trailing slash, query, dots-only or empty segments), got ${JSON.stringify(p)}`,
    );
  }
  if (RESERVED_ROOTS.has(segments[1].toLowerCase())) {
    throw new Error(
      `${label} must not start with a reserved OAuth/health path (${segments[1]}), got ${JSON.stringify(p)}`,
    );
  }
}

/** GC_MCP_PATH, the MCP endpoint path. Defaults to `dflt` (the issuer's path, or /mcp). */
export function resolveMcpPath(env: Record<string, string | undefined>, dflt = "/mcp"): string {
  const p = env.GC_MCP_PATH ?? dflt;
  if (p === "/") return "/";
  checkPath(p, "GC_MCP_PATH");
  return p;
}

/** The issuer path from GC_MCP_PUBLIC_URL: "" for the host root, "/city" for https://host/city. */
export function resolveIssuerPath(raw: string): string {
  // The URL parser silently normalises dot segments: reject them in the raw text.
  if (/\/\.{1,2}(\/|$|[?#])/.test(raw)) {
    throw new Error(`GC_MCP_PUBLIC_URL must not contain dot segments, got ${JSON.stringify(raw)}`);
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`GC_MCP_PUBLIC_URL is not a URL: ${JSON.stringify(raw)}`);
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new Error(
      `GC_MCP_PUBLIC_URL must be https (http only for loopback), got ${JSON.stringify(raw)}`,
    );
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new Error(
      `GC_MCP_PUBLIC_URL must not carry credentials, a query or a fragment, got ${JSON.stringify(raw)}`,
    );
  }
  if (u.pathname === "/" || u.pathname === "") return "";
  try {
    checkPath(u.pathname, "GC_MCP_PUBLIC_URL path");
  } catch (e) {
    throw new Error(`GC_MCP_PUBLIC_URL invalid: ${(e as Error).message}`);
  }
  if (/%/.test(u.pathname)) {
    throw new Error(
      `GC_MCP_PUBLIC_URL path must not be percent-encoded, got ${JSON.stringify(raw)}`,
    );
  }
  return u.pathname;
}

/** Claude's OAuth callbacks: always allowed for the owner's client. */
export const CLAUDE_CALLBACKS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

/**
 * GC_MCP_EXTRA_REDIRECTS: more exact redirect URIs for the owner's client, such
 * as the per-connector callback ChatGPT shows when a connector is created. Each
 * must be a canonical https URL with a path and no userinfo, port, query,
 * fragment, wildcard or whitespace.
 */
export function validateExtraRedirects(uris: string[]): string[] {
  for (const raw of uris) {
    let u: URL | undefined;
    try {
      u = new URL(raw);
    } catch {
      u = undefined;
    }
    const ok =
      u !== undefined &&
      u.protocol === "https:" &&
      u.href === raw &&
      u.port === "" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      u.pathname.length > 1 &&
      !/[\s*\\]/.test(raw);
    if (!ok) {
      throw new Error(
        `GC_MCP_EXTRA_REDIRECTS entries must be exact https URLs with a path (no port, query, fragment or wildcard), got ${JSON.stringify(raw).slice(0, 100)}`,
      );
    }
  }
  return uris;
}
