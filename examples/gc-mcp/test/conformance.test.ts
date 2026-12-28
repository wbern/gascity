// The protocol conformance harness (scripts/conformance.mjs) run in CI against the real app: every check passes against a correctly
// configured server, and the edge checks fail loudly, with a reason, against a server that answers wrong.
import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import net from "node:net";
import { edgeChecks, protocolChecks, summarize } from "../scripts/conformance-checks.mjs";
import { boot, CB, CLAUDE, type Booted } from "./fixtures/e2e.js";

let s: Booted | undefined;
const servers: http.Server[] = [];
afterEach(() => { s?.close(); s = undefined; servers.splice(0).forEach((x) => x.close()); });

const EDGE_STEPS = ["prm", "as-metadata", "legacy-401", "modern-401", "get-405"];
const PROTOCOL_STEPS = [
  "legacy-handshake", "legacy-tools", "legacy-read-tool", "legacy-write-refused",
  "modern-handshake", "modern-envelope", "modern-tools", "modern-read-tool", "modern-write-refused",
];

describe("conformance harness against the real app", () => {
  it("passes every edge check without a token", async () => {
    s = await boot({ writes: { enabled: true } });
    const steps = await edgeChecks(s.res);
    expect(steps.map((x) => x.step)).toEqual(EDGE_STEPS);
    expect(steps.filter((x) => !x.ok)).toEqual([]);
  });

  it("passes every protocol check in both eras with a read-only test token", async () => {
    s = await boot({ writes: { enabled: true } });
    const { token } = await s.login(CLAUDE, CB, "gc:read");
    const steps = await protocolChecks(s.res, token.access_token);
    expect(steps.map((x) => x.step)).toEqual(PROTOCOL_STEPS);
    expect(steps.filter((x) => !x.ok)).toEqual([]);
    expect(s.sup.posts()).toEqual([]);   // the refused write never reached the supervisor
  });

  it("passes every protocol check, both eras identical, with the voice hold set: the case the default-deps run could not see", async () => {
    s = await boot({ writes: { enabled: true }, deps: { voiceHoldS: 90 } });
    const { token } = await s.login(CLAUDE, CB, "gc:read");
    const steps = await protocolChecks(s.res, token.access_token);
    expect(steps.map((x) => x.step)).toEqual(PROTOCOL_STEPS);
    expect(steps.filter((x) => !x.ok)).toEqual([]);
  });

  it("flags a token that can write: the write-refusal checks need a read-only token", async () => {
    s = await boot({ writes: { enabled: true } });
    const { token } = await s.login(CLAUDE, CB, "gc:read gc:write");
    const steps = await protocolChecks(s.res, token.access_token);
    const failed = steps.filter((x) => !x.ok).map((x) => x.step);
    expect(failed).toEqual(["legacy-write-refused", "modern-write-refused"]);
    expect(s.sup.posts()).toEqual([]);   // the harness only checks the listing; it never calls a write tool that is listed
  });

  it("summarizes steps into a JSON-ready report", () => {
    const r = summarize("https://h/mcp", "target", [{ step: "a", ok: true, detail: "x" }, { step: "b", ok: false, detail: "y" }]);
    expect(r).toEqual({ target: "https://h/mcp", mode: "target", passed: 1, failed: 1, ok: false, steps: [{ step: "a", ok: true, detail: "x" }, { step: "b", ok: false, detail: "y" }] });
  });
});

describe("conformance harness against a server that answers wrong", () => {
  it("fails every edge check with a reason when the endpoint answers 200 to everything", async () => {
    const srv = http.createServer((_q, r) => { r.writeHead(200, { "content-type": "application/json" }); r.end("{}"); });
    servers.push(srv);
    await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
    const url = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}/mcp`;
    const steps = await edgeChecks(url);
    expect(steps.map((x) => x.step)).toEqual(EDGE_STEPS);
    for (const x of steps) { expect(x.ok, x.step).toBe(false); expect(x.detail, x.step).not.toBe(""); }
  });

  it("reports an unreachable server as failed steps, not a crash", async () => {
    const steps = await edgeChecks("http://127.0.0.1:1/mcp");
    expect(steps.every((x) => !x.ok)).toBe(true);
  });
});
