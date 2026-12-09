// Drive the full OAuth 2.1 flow against a running remote gc-mcp, then call tools.
// Prints steps and statuses only; never a token, a code or the passphrase.
//
//   DEMO_PASSPHRASE=... DEMO_CLIENT_ID=... node scripts/oauth-demo.mjs http://127.0.0.1:47811
import crypto from "node:crypto";

const base = process.argv[2];
const pass = process.env.DEMO_PASSPHRASE;
const clientId = process.env.DEMO_CLIENT_ID;
if (!base || !pass || !clientId) {
  console.error("usage: DEMO_PASSPHRASE=... DEMO_CLIENT_ID=... node scripts/oauth-demo.mjs <url>");
  process.exit(2);
}
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const b64u = (b) => b.toString("base64url");
const step = (s, v = "") => console.log(`- ${s}${v ? `: ${v}` : ""}`);
const form = (fields) => ({
  method: "POST",
  redirect: "manual",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields),
});
const authorizeUrl = (fields) => {
  const u = new URL(`${base}/authorize`);
  for (const [k, v] of Object.entries(fields)) u.searchParams.set(k, v);
  return u;
};
const mcp = (path, token, body) =>
  fetch(base + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
const rpcResult = async (res) => {
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:")) ?? text;
  return JSON.parse(line.replace(/^data:\s*/, "")).result;
};
const call = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });

const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
step("protected-resource metadata (RFC 9728)", `resource=${pr.resource}`);
const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
const registration = as.registration_endpoint ? "yes" : "none";
step(
  "authorization-server metadata (RFC 8414)",
  `pkce=${as.code_challenge_methods_supported}, registration=${registration}`,
);

const unauth = await mcp("/mcp", undefined, {});
const pointer = /resource_metadata=/.test(unauth.headers.get("www-authenticate") ?? "");
step("no token", `HTTP ${unauth.status}, WWW-Authenticate points at metadata=${pointer}`);
const register = await fetch(`${base}/register`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: "{}",
});
step("dynamic registration", `HTTP ${register.status} (404: none; the owner's client id is used)`);

const common = { response_type: "code", code_challenge_method: "S256", resource: pr.resource };
const fake = "x".repeat(43);
const evil = authorizeUrl({
  ...common,
  client_id: clientId,
  redirect_uri: "https://evil.example/cb",
  code_challenge: fake,
});
const evilStatus = (await fetch(evil, { redirect: "manual" })).status;
step("authorize with an attacker redirect_uri", `HTTP ${evilStatus} (400 = refused)`);
const unknown = authorizeUrl({
  ...common,
  client_id: "not-the-owner-client",
  redirect_uri: CALLBACK,
  code_challenge: fake,
});
const unknownStatus = (await fetch(unknown, { redirect: "manual" })).status;
step("authorize with an unknown client id", `HTTP ${unknownStatus} (400 = refused)`);

const verifier = b64u(crypto.randomBytes(32));
const challenge = b64u(crypto.createHash("sha256").update(verifier).digest());
const consentPage = authorizeUrl({
  ...common,
  client_id: clientId,
  redirect_uri: CALLBACK,
  code_challenge: challenge,
  state: "demo",
  scope: "gc:read",
});
const page = await (await fetch(consentPage)).text();
const rid = /name=rid value="([^"]+)"/.exec(page)?.[1];
step("consent page served", rid ? "asks for the owner passphrase" : "MISSING");
const bad = await fetch(
  `${base}/consent`,
  form({ rid, passphrase: "definitely wrong", decision: "approve" }),
);
const leaked = bad.headers.get("location") ? "yes (BAD)" : "none";
step("wrong passphrase", `HTTP ${bad.status}, redirect=${leaked}`);
const ok = await fetch(`${base}/consent`, form({ rid, passphrase: pass, decision: "approve" }));
const code = new URL(ok.headers.get("location")).searchParams.get("code");
step("owner approves", `HTTP ${ok.status}, code issued=${!!code}`);

const exchange = {
  grant_type: "authorization_code",
  client_id: clientId,
  code,
  code_verifier: verifier,
  redirect_uri: CALLBACK,
  resource: pr.resource,
};
const tok = await (await fetch(`${base}/token`, form(exchange))).json();
step(
  "token exchange (PKCE S256, audience-bound)",
  `token_type=${tok.token_type}, expires_in=${tok.expires_in}, scope=${tok.scope}`,
);
step("replay of the same code", `HTTP ${(await fetch(`${base}/token`, form(exchange))).status}`);

for (const variant of ["/MCP", "/mcp/", "/Mcp"]) {
  const r = await mcp(variant, tok.access_token, call(1, "tools/list"));
  step(`variant path ${variant} with a valid token`, `HTTP ${r.status} (404 = refused)`);
}
const tools = await rpcResult(await mcp("/mcp", tok.access_token, call(2, "tools/list")));
const readOnly = tools.tools.every((t) => t.annotations?.readOnlyHint);
step("tools/list", `${tools.tools.length} tools, all readOnlyHint=${readOnly}`);
for (const name of ["city_status", "list_sessions", "ready_work"]) {
  const params = { name, arguments: {} };
  const r = await rpcResult(await mcp("/mcp", tok.access_token, call(3, "tools/call", params)));
  step(`tools/call ${name}`, r.content[0].text);
}
const refresh = {
  grant_type: "refresh_token",
  client_id: clientId,
  refresh_token: tok.refresh_token,
  resource: pr.resource,
};
step(
  "refresh (rotates the refresh token)",
  `HTTP ${(await fetch(`${base}/token`, form(refresh))).status}`,
);
const reuse = await fetch(`${base}/token`, form(refresh));
step(
  "reuse of the rotated-out refresh token",
  `HTTP ${reuse.status} (400 = refused, family revoked)`,
);
