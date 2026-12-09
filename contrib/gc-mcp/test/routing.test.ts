// Express routing is case-insensitive and ignores a trailing slash unless told
// otherwise. A variant spelling of a protected path ("/MCP", "/token/") must not
// slip past the exact-path source gate and failure audit into a handler.
import { describe, expect, it } from "vitest";
import { boot } from "./oauth-helpers.js";

const ALLOWED = "203.0.113.9";
const BLOCKED = "198.51.100.7";
const JSON_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};
const CALL = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "city_status", arguments: {} },
});

const nonCanonicalNotes = (log: string): number =>
  log.split("\n").filter((l) => l.includes("(non-canonical path)")).length;

async function gated(issuerPath = "") {
  const s = await boot({
    issuerPath,
    trustProxy: 1,
    allowCidrs: ["203.0.113.0/24"],
    xff: ALLOWED,
  });
  const tok = await s.login();
  return { s, tok };
}

describe("variant spellings of protected paths", () => {
  for (const issuerPath of ["", "/city"]) {
    const label = issuerPath || "the host root";

    it(`refuse a valid bearer token at MCP-path variants under ${label}, from any source`, async () => {
      const { s, tok } = await gated(issuerPath);
      const mcp = s.mcpPath;
      const variants = [mcp.toUpperCase(), mcp[0] + mcp[1].toUpperCase() + mcp.slice(2), `${mcp}/`];
      const before = s.fake.calls.length;
      let attempts = 0;
      for (const source of [BLOCKED, ALLOWED]) {
        for (const v of variants) {
          const r = await fetch(`${s.base}${v}`, {
            method: "POST",
            headers: {
              ...JSON_HEADERS,
              authorization: `Bearer ${tok.access_token}`,
              "x-forwarded-for": source,
            },
            body: CALL,
          });
          attempts++;
          expect(r.status, `${v} from ${source}`).toBe(404);
        }
      }
      expect(s.fake.calls.length, "no supervisor call was made").toBe(before);
      const log = s.auditLog();
      expect(log).not.toContain('"kind":"tool"');
      expect(nonCanonicalNotes(log)).toBe(attempts);
    });

    it(`refuse a valid code at token-path variants under ${label}, leaving the code unused`, async () => {
      const { s } = await gated(issuerPath);
      const { verifier, c } = await s.flow();
      const code = s.codeOf(c);
      const variants = ["/TOKEN", "/Token", "/token/"];
      for (const v of variants) {
        const r = await s.token(code, verifier, {}, v, BLOCKED);
        expect(r.status, v).toBe(404);
        expect(r.headers.get("content-type") ?? "").not.toContain("json");
      }
      expect(nonCanonicalNotes(s.auditLog())).toBe(variants.length);
      // The code was never consumed: the exact path from an allowed source still accepts it.
      const ok = await s.token(code, verifier);
      expect(ok.status).toBe(200);
      expect(s.auditLog()).toContain("token issued from code");
    });

    it(`refuse revoke and authorize variants under ${label}`, async () => {
      const { s, tok } = await gated(issuerPath);
      for (const v of ["/REVOKE", "/revoke/", "/authorize/", "/Authorize", "/consent/"]) {
        const r = await fetch(`${s.base}${issuerPath}${v}`, {
          method: v.toLowerCase().includes("revoke") ? "POST" : "GET",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-forwarded-for": BLOCKED,
          },
          body: v.toLowerCase().includes("revoke")
            ? new URLSearchParams({ token: tok.access_token, client_id: "x" })
            : undefined,
          redirect: "manual",
        });
        expect(r.status, v).toBe(404);
      }
      // The access token was not revoked through a variant path.
      expect((await s.mcpCall(tok.access_token)).status).toBe(200);
    });

    it(`still serve the exact paths under ${label}: allowed source in, other sources 403`, async () => {
      const { s, tok } = await gated(issuerPath);
      expect((await s.mcpCall(tok.access_token, ALLOWED)).status).toBe(200);
      expect((await s.mcpCall(tok.access_token, BLOCKED)).status).toBe(403);
      expect(s.auditLog()).toContain(`${s.mcpPath} -> 403`);
    });
  }
});
