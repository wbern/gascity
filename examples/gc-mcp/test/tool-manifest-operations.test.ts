// The manifest names the API operations each tool calls (gcw-uut2h.1); this test makes the real handlers run against a recording fixture and fails when
// a tool calls an operation its entry does not list, so the table cannot drift from the code (gcw-1m4jg).
import fs from "node:fs";
import { describe, it, expect } from "vitest";
import { GcClient } from "../src/gc-client.js";
import { SendMarkers } from "../src/reply-state.js";
import { buildTools } from "../src/tools.js";
import { TOOL_MANIFEST } from "../src/tool-manifest.js";

const spec = JSON.parse(fs.readFileSync(new URL("../../../internal/api/openapi.json", import.meta.url), "utf8"));
/** Each OpenAPI path as a matcher for the concrete path a call made, with the operation it names for that method. */
const routes = Object.entries<any>(spec.paths).flatMap(([template, item]) =>
  Object.entries<any>(item).filter(([, op]) => op?.operationId).map(([method, op]) => ({
    method: method.toUpperCase(), operationId: op.operationId as string,
    re: new RegExp(`^${template.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{[^}]+\}/g, "[^/]+")}$`),
  })));

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** A live session with a conversation and a send marker, and every API call the tools make, as operationIds. */
function fixture() {
  const observed: string[] = [];
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string, init?: RequestInit) => {
    const u = new URL(url), method = (init?.method ?? "GET").toUpperCase();
    const route = routes.find((r) => r.method === method && r.re.test(u.pathname));
    observed.push(route?.operationId ?? `UNKNOWN ${method} ${u.pathname}`);
    const p = u.pathname;
    if (p.endsWith("/sessions")) return new Response(JSON.stringify({ total: 1, items: [{ id: "s1", alias: "helper", state: "active", running: true }] }));
    if (p.endsWith("/transcript")) return new Response(JSON.stringify({ id: "s1", format: "conversation", turns: [{ role: "assistant", text: "An answer.", timestamp: iso(T0 + 2_000) }], transcript_last_entry_at: iso(T0 + 2_000) }));
    if (p.endsWith("/pending")) return new Response("{}", { status: 404 });
    if (/\/session\/s1$/.test(p)) return new Response(JSON.stringify({ id: "s1", running: true, state: "active", activity: "idle", last_active: iso(T0 + 2_000) }));
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch });
  const markers = new SendMarkers({ now: () => T0 });
  markers.set("client-a", "s1", T0);   // session_state reads the conversation only for a session this client sent to
  const d = { gc, markers, mailAgent: "human", now: () => new Date(T0 + 10_000) };
  const tool = (name: string) => buildTools(d as never, { client: "c", principal: "client-a", scopes: ["gc:read"] }).find((t) => t.name === name)!;
  return { tool, observed };
}

describe("the API operations a tool calls are the ones its manifest entry lists", () => {
  for (const name of ["session_state", "latest_reply", "peek_session", "read_session"]) {
    it(name, async () => {
      const f = fixture();
      const r = await f.tool(name).handler({ session: "s1" });
      expect(r.structured.found, `${name} found nothing in the fixture`).toBe(true);
      const listed = new Set(TOOL_MANIFEST[name].api);
      const unlisted = [...new Set(f.observed)].filter((op) => !listed.has(op));
      expect(unlisted, `${name} calls operations its manifest entry does not list`).toEqual([]);
    });
  }

  it("session_state lists the transcript it reads for a session this client sent to", async () => {
    const f = fixture();
    await f.tool("session_state").handler({ session: "s1" });
    expect(f.observed).toContain("get-v0-city-by-city-name-session-by-id-transcript");
    expect(TOOL_MANIFEST.session_state.api).toContain("get-v0-city-by-city-name-session-by-id-transcript");
  });
});
