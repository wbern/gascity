// peek_session and city_guide capabilities follow a closed session by its exact ID, as every other read does (gcw-uzq30, finishing gcw-brink).
import { describe, it, expect } from "vitest";
import { GcClient } from "../src/gc-client.js";
import { buildTools } from "../src/tools.js";

const T0 = 1_800_000_000_000;
const CLOSED_ID = "gc2-wisp-mkr9bn";
const ALIAS = "upstream-6903-rebase";
const REPLY = "Rebased onto develop and pushed.";

/** A city whose session list shows only live sessions, with one closed session readable by exact ID only. */
function fixture(o: { closed?: "404"; deny?: string[] } = {}) {
  const record = { id: CLOSED_ID, alias: ALIAS, state: "closed", running: false };
  const calls: string[] = [];
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string) => {
    const u = new URL(url), p = u.pathname;
    calls.push(p);
    if (p.endsWith("/sessions")) return new Response(JSON.stringify({ total: 1, items: [{ id: "live1", alias: "steve", state: "active", running: true }] }));
    if (p.endsWith(`/session/${CLOSED_ID}/transcript`)) return new Response(JSON.stringify({ format: "conversation", turns: [{ role: "assistant", text: REPLY, timestamp: new Date(T0).toISOString() }] }));
    if (p.endsWith(`/session/${CLOSED_ID}/turn`)) return new Response(JSON.stringify({ title: "not found" }), { status: 404 });
    if (/\/session\/[^/]+$/.test(p)) {
      const asked = decodeURIComponent(p.split("/").at(-1)!);
      const exact = u.searchParams.get("exact_id") === "true";
      const hit = o.closed !== "404" && (asked === CLOSED_ID || (!exact && asked === ALIAS));
      return hit ? new Response(JSON.stringify(record)) : new Response(JSON.stringify({ title: "not found" }), { status: 404 });
    }
    return new Response("{}");
  }) as unknown as typeof fetch });
  const d = { gc, mailAgent: "human", now: () => new Date(T0 + 10_000), ...(o.deny ? { readDeny: o.deny } : {}) };
  const who = { client: "c", principal: "client-a", scopes: ["gc:read"] };
  const tool = (name: string) => buildTools(d as never, who).find((t) => t.name === name)!;
  return { tool, calls };
}

describe("peek_session on a closed session", () => {
  it("(1) a closed exact ID returns the turns of that session", async () => {
    const f = fixture();
    const r = await f.tool("peek_session").handler({ session: CLOSED_ID });
    expect(r.structured).toMatchObject({ found: true, id: CLOSED_ID, state: "closed", turns: [{ role: "assistant", text: REPLY }] });
    expect(r.text).not.toMatch(/No session matches/);
  });

  it("(2) the closed session's alias is still not found", async () => {
    const f = fixture();
    const r = await f.tool("peek_session").handler({ session: ALIAS });
    expect(r.text).toMatch(/No session matches/);
    expect(r.structured).toMatchObject({ found: false });
    expect(f.calls.some((p) => p.endsWith("/transcript"))).toBe(false);
  });

  it("(3) a protected closed session is refused and no transcript is read", async () => {
    const f = fixture({ deny: [ALIAS] });
    const r = await f.tool("peek_session").handler({ session: CLOSED_ID });
    expect(r.structured).toMatchObject({ found: true, allowed: false, reason: "denied_session" });
    expect(f.calls.some((p) => p.endsWith("/transcript"))).toBe(false);
  });

  it("(4) a direct read answering 404 keeps No session matches", async () => {
    const f = fixture({ closed: "404" });
    const r = await f.tool("peek_session").handler({ session: CLOSED_ID });
    expect(r.text).toMatch(/No session matches/);
    expect(r.structured).toMatchObject({ found: false });
  });
});

describe("city_guide capabilities on a closed session", () => {
  it("(5) a closed exact ID is checked", async () => {
    const f = fixture();
    const r = await f.tool("city_guide").handler({ topic: "capabilities", agent: CLOSED_ID });
    expect(r.structured).toMatchObject({ observation: { checked: true, target: ALIAS } });
  });

  it("(5b) the alias is not checked", async () => {
    const f = fixture();
    const r = await f.tool("city_guide").handler({ topic: "capabilities", agent: ALIAS });
    expect(r.structured).toMatchObject({ observation: { checked: false } });
  });

  it("(5c) a protected closed session is not checked", async () => {
    const f = fixture({ deny: [ALIAS] });
    const r = await f.tool("city_guide").handler({ topic: "capabilities", agent: CLOSED_ID });
    expect(r.structured).toMatchObject({ observation: { checked: false, reason: "denied_session" } });
  });
});
