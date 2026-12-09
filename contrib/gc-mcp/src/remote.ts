// Remote entry point: the MCP endpoint over Streamable HTTP behind OAuth 2.1
// owner consent, for assistants that connect from the internet through a
// tunnel or reverse proxy. Listens on loopback unless GC_MCP_BIND_HOST names a
// private address (then the proxy's address must be pinned).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { createDeps, list, loadCoreConfig } from "./config.js";
import { listen } from "./listen.js";
import {
  parsePort,
  resolveIssuerPath,
  resolveMcpPath,
  resolveNetwork,
  validateExtraRedirects,
  validateOwnerHash,
} from "./netconfig.js";

const CLIENT_ID = /^[A-Za-z0-9_-]{16,128}$/;

/** The owner's OAuth client id: GC_MCP_CLIENT_ID, else one generated once and kept 0600. */
function ownerClientId(env: Record<string, string | undefined>, stateDir: string): string {
  const fromEnv = (env.GC_MCP_CLIENT_ID ?? "").trim();
  if (fromEnv) {
    if (!CLIENT_ID.test(fromEnv))
      throw new Error("GC_MCP_CLIENT_ID must be 16-128 characters of A-Z a-z 0-9 _ -");
    return fromEnv;
  }
  const file = path.join(stateDir, "client-id");
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, crypto.randomBytes(18).toString("base64url") + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    console.error(`gc-mcp: created OAuth client id (readable at ${file})`);
  }
  const id = fs.readFileSync(file, "utf8").trim();
  if (!CLIENT_ID.test(id)) throw new Error(`${file} does not hold a valid client id`);
  return id;
}

async function main(): Promise<void> {
  const env = process.env;
  const port = parsePort(env.GC_MCP_PORT);
  const ownerHash = validateOwnerHash(env.GC_MCP_OWNER_HASH);
  const net = resolveNetwork(env);
  const publicUrl = (env.GC_MCP_PUBLIC_URL ?? `http://127.0.0.1:${port}`).trim();
  const issuerPath = resolveIssuerPath(publicUrl);
  const mcpPath = resolveMcpPath(env, issuerPath || "/mcp");
  const extraRedirects = validateExtraRedirects(list(env.GC_MCP_EXTRA_REDIRECTS) ?? []);
  const core = loadCoreConfig(env);
  const stateDir = env.GC_MCP_STATE_DIR ?? path.join(os.homedir(), ".local/state/gc-mcp");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const clientId = ownerClientId(env, stateDir);

  const deps = await createDeps(core);
  const { app } = createApp({
    deps,
    publicUrl: new URL(publicUrl),
    ownerHash,
    clientId,
    extraRedirects,
    stateFile: path.join(stateDir, "oauth-state.json"),
    controlDir: stateDir,
    auditFile: path.join(stateDir, "audit.jsonl"),
    trustProxy: net.trustProxy,
    peerAllow: net.peerAllow,
    mcpPath,
    allowCidrs: list(env.GC_MCP_ALLOW_CIDRS),
    extraHosts: list(env.GC_MCP_EXTRA_HOSTS),
  });
  const server = await listen(app, port, net.bindHost);
  const origin = new URL(publicUrl).origin;
  console.error(`gc-mcp: city ${deps.gc.city}; listening on ${net.bindHost}:${port}`);
  console.error(
    `gc-mcp: MCP URL to paste: ${mcpPath === "/" ? `${origin}/` : `${origin}${mcpPath}`}`,
  );
  process.on("SIGTERM", () => server.close());
  process.on("SIGINT", () => server.close());
}

main().catch((e: unknown) => {
  console.error(`gc-mcp: ${(e as Error).message}`);
  process.exit(2);
});
