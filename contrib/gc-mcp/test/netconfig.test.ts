import { describe, expect, it } from "vitest";
import {
  isPrivateOrLoopback,
  parsePort,
  resolveIssuerPath,
  resolveMcpPath,
  resolveNetwork,
  validateExtraRedirects,
  validateOwnerHash,
} from "../src/netconfig.js";
import { hashPassphrase } from "../src/oauth.js";

describe("isPrivateOrLoopback", () => {
  it("accepts loopback, RFC 1918 and tailnet/CGNAT addresses", () => {
    const ok = [
      "127.0.0.1",
      "::1",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.23.69",
      "100.64.0.1",
      "100.127.255.1",
    ];
    for (const ip of ok) expect(isPrivateOrLoopback(ip), ip).toBe(true);
  });

  it("rejects public, wildcard, link-local and malformed values", () => {
    const bad = [
      "0.0.0.0",
      "::",
      "8.8.8.8",
      "79.136.99.79",
      "172.32.0.1",
      "100.128.0.1",
      "192.169.0.1",
      "169.254.1.1",
      "gc.example.se",
      "",
      "999.1.1.1",
      "192.168.1",
      "1.2.3.4.5",
    ];
    for (const ip of bad) expect(isPrivateOrLoopback(ip), ip).toBe(false);
  });
});

describe("resolveNetwork", () => {
  it("defaults to loopback with no peer restriction and no trusted proxy", () => {
    expect(resolveNetwork({})).toEqual({
      bindHost: "127.0.0.1",
      peerAllow: undefined,
      trustProxy: 0,
    });
  });

  it("refuses a public or wildcard bind address", () => {
    for (const h of ["0.0.0.0", "::", "79.136.99.79", "example.se"]) {
      const env = {
        GC_MCP_BIND_HOST: h,
        GC_MCP_PEER_ALLOW: "192.168.23.5",
        GC_MCP_TRUST_PROXY: "1",
      };
      expect(() => resolveNetwork(env), h).toThrow(/private|loopback/i);
    }
  });

  it("refuses a non-loopback bind unless the peer is pinned and a proxy is trusted", () => {
    expect(() => resolveNetwork({ GC_MCP_BIND_HOST: "192.168.23.69" })).toThrow(
      /GC_MCP_PEER_ALLOW/,
    );
    expect(() =>
      resolveNetwork({ GC_MCP_BIND_HOST: "192.168.23.69", GC_MCP_PEER_ALLOW: "192.168.23.5" }),
    ).toThrow(/GC_MCP_TRUST_PROXY/);
  });

  it("accepts a pinned LAN bind and normalises the peer list", () => {
    const env = {
      GC_MCP_BIND_HOST: "192.168.23.69",
      GC_MCP_PEER_ALLOW: " 192.168.23.5 , 192.168.23.6",
      GC_MCP_TRUST_PROXY: "1",
    };
    expect(resolveNetwork(env)).toEqual({
      bindHost: "192.168.23.69",
      peerAllow: ["192.168.23.5", "192.168.23.6"],
      trustProxy: 1,
    });
  });

  it("refuses a peer entry that is not an exact private address", () => {
    for (const bad of ["8.8.8.8", "192.168.23.0/24", "*", "nginx.lan"]) {
      expect(() => resolveNetwork({ GC_MCP_PEER_ALLOW: bad }), bad).toThrow(/GC_MCP_PEER_ALLOW/);
    }
  });

  it("rejects a malformed trust-proxy hop count", () => {
    for (const bad of ["-1", "abc", "1.5", "9"]) {
      expect(() => resolveNetwork({ GC_MCP_TRUST_PROXY: bad }), bad).toThrow(/GC_MCP_TRUST_PROXY/);
    }
  });
});

describe("parsePort", () => {
  it("defaults when unset or empty and accepts 1..65535", () => {
    expect(parsePort(undefined)).toBe(47811);
    expect(parsePort("")).toBe(47811);
    expect(parsePort(" 8080 ")).toBe(8080);
    expect(parsePort("1")).toBe(1);
    expect(parsePort("65535")).toBe(65535);
  });

  it("refuses anything else with an error naming the variable", () => {
    for (const bad of ["abc", "1.5", "0", "70000", "-1", "8080x", "0x50"]) {
      expect(() => parsePort(bad), bad).toThrow(/GC_MCP_PORT/);
    }
  });
});

describe("validateOwnerHash", () => {
  const good = hashPassphrase("correct horse battery staple");

  it("accepts what hashPassphrase prints, trimmed", () => {
    expect(validateOwnerHash(good)).toBe(good);
    expect(validateOwnerHash(` ${good}\n`)).toBe(good);
  });

  it("refuses malformed values and says to use single quotes", () => {
    const [, salt, hash] = good.split("$");
    const bad = [
      undefined,
      "",
      `scrypt2$${salt}$${hash}`,
      `scrypt1$${salt}`,
      `scrypt1$${salt}$${hash}$extra`,
      `scrypt1$${salt}$${hash.slice(0, -2)}!!`,
      `scrypt1$${salt.slice(0, 8)}$${hash}`,
      `scrypt1$${salt}$${hash.slice(0, 20)}`,
      // What a double-quoted shell leaves after expanding $salt and $hash.
      "scrypt1",
      "scrypt1$$",
    ];
    for (const v of bad) {
      expect(() => validateOwnerHash(v), String(v)).toThrow(/single quotes/);
    }
  });
});

describe("validateExtraRedirects", () => {
  it("accepts exact https URLs with a path", () => {
    const ok = ["https://chatgpt.com/connector/oauth/abc123", "https://example.com/callback/x"];
    expect(validateExtraRedirects(ok)).toEqual(ok);
    expect(validateExtraRedirects([])).toEqual([]);
  });

  it("refuses anything that is not an exact https callback", () => {
    const bad = [
      "http://chatgpt.com/connector/oauth/a",
      "https://chatgpt.com/",
      "https://chatgpt.com",
      "https://chatgpt.com:8443/a",
      "https://user@chatgpt.com/a",
      "https://chatgpt.com/a?x=1",
      "https://chatgpt.com/a#frag",
      "https://*.chatgpt.com/a",
      "https://chatgpt.com/a b",
      "https://CHATGPT.com/a",
      "javascript:alert(1)",
      "not a url",
      "",
    ];
    for (const v of bad) {
      expect(() => validateExtraRedirects([v]), v).toThrow(/GC_MCP_EXTRA_REDIRECTS/);
    }
  });
});

describe("resolveMcpPath", () => {
  it("defaults to /mcp and accepts a prefix, a nested prefix or the root", () => {
    expect(resolveMcpPath({})).toBe("/mcp");
    expect(resolveMcpPath({ GC_MCP_PATH: "/mcp/gc" })).toBe("/mcp/gc");
    expect(resolveMcpPath({ GC_MCP_PATH: "/" })).toBe("/");
  });

  it("refuses anything that could shadow an OAuth endpoint, add a query or break routing", () => {
    const bad = [
      "mcp",
      "/mcp/",
      "//x",
      "/a b",
      "/a?x=1",
      "/a#b",
      "/..",
      "/a/../b",
      "/authorize",
      "/token",
      "/TOKEN",
      "/revoke",
      "/consent",
      "/healthz",
      "/.well-known",
      "/.well-known/x",
      "/mcp\n",
    ];
    for (const p of bad) {
      expect(() => resolveMcpPath({ GC_MCP_PATH: p }), JSON.stringify(p)).toThrow(/GC_MCP_PATH/);
    }
  });

  it("defaults to the issuer path", () => {
    expect(resolveMcpPath({}, "/city")).toBe("/city");
    expect(resolveMcpPath({ GC_MCP_PATH: "/" }, "/city")).toBe("/");
  });
});

describe("resolveIssuerPath", () => {
  it("accepts the host root and a plain path prefix", () => {
    expect(resolveIssuerPath("https://mcp.example.com")).toBe("");
    expect(resolveIssuerPath("https://mcp.example.com/")).toBe("");
    expect(resolveIssuerPath("https://mcp.example.com/city")).toBe("/city");
    expect(resolveIssuerPath("https://h.example.com/mcp/city")).toBe("/mcp/city");
    expect(resolveIssuerPath("http://127.0.0.1:47811")).toBe("");
    expect(resolveIssuerPath("http://localhost:8/city")).toBe("/city");
  });

  it("refuses anything that would make the issuer ambiguous or unsafe", () => {
    const bad = [
      "http://example.com/city",
      "ftp://example.com/city",
      "https://example.com/city/",
      "https://example.com/city?x=1",
      "https://example.com/city#f",
      "https://u:p@example.com/city",
      "https://example.com/authorize",
      "https://example.com/token/x",
      "https://example.com/.well-known/x",
      "https://example.com/healthz",
      "https://example.com/a%20b",
      "https://example.com/a/../b",
      "not a url",
      "",
    ];
    for (const v of bad) {
      expect(() => resolveIssuerPath(v), JSON.stringify(v)).toThrow(/GC_MCP_PUBLIC_URL/);
    }
  });
});
