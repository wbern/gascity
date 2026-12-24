// A closed session leaves GET /sessions but stays readable by ID at GET /session/{id}: reads follow it, writes never do (gcw-brink).
import { describe, it, expect } from "vitest";
import { GcClient } from "../src/gc-client.js";
import { SendMarkers } from "../src/reply-state.js";
import { WriteGate } from "../src/writes.js";
import { buildVoiceTools } from "../src/voice.js";

const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const CLOSED_ID = "gc2-wisp-mkr9bn";
const REPLY = "Rebased onto develop and pushed.";

interface Opts { closed?: Record<string, unknown> | "404"; replies?: boolean; deny?: string[] }

/** A city whose session list shows only live sessions, as the supervisor's default does, with one closed session readable by ID. */
function fixture(o: Opts = {}) {
  const clock = { t: T0 + 10_000, now() { return clock.t; }, async sleep(ms: number) { clock.t += ms; } };
  const record = { id: CLOSED_ID, alias: "upstream-6903-rebase", state: "closed", running: false, ...(typeof o.closed === "object" ? o.closed : {}) };
  const calls: string[] = [];
  const posts: string[] = [];
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string, init?: RequestInit) => {
    const p = new URL(url).pathname;
    if (init?.method === "POST") { posts.push(p); return new Response("{}"); }
    calls.push(p);
    if (p.endsWith("/sessions")) return new Response(JSON.stringify({ total: 1, items: [{ id: "live1", alias: "steve", state: "active", running: true }] }));
    if (p.endsWith(`/session/${CLOSED_ID}/transcript`)) return new Response(JSON.stringify({ format: "conversation", turns: o.replies ? [{ role: "assistant", text: REPLY, timestamp: iso(T0 + 5_000) }] : [] }));
    if (p.endsWith(`/session/${CLOSED_ID}/pending`)) return new Response("{}", { status: 404 });
    if (p.endsWith(`/session/${CLOSED_ID}`)) return o.closed === "404" ? new Response(JSON.stringify({ title: "not found" }), { status: 404 }) : new Response(JSON.stringify(record));
    if (/\/session\/[^/]+$/.test(p)) return new Response(JSON.stringify({ title: "not found" }), { status: 404 });
    return new Response("{}");
  }) as unknown as typeof fetch });
  const markers = new SendMarkers({ now: () => clock.t });
  const handle = markers.create("client-a", CLOSED_ID, T0);
  const d = { gc, markers, mailAgent: "human", now: () => new Date(clock.t), clock, ...(o.deny ? { readDeny: o.deny } : {}) };
  const who = { client: "c", principal: "client-a", scopes: ["gc:read"] };
  const tool = (name: string) => buildVoiceTools(d as any, who).find((t) => t.name === name)!;
  return { gc, handle, tool, calls, posts, clock };
}
const directReads = (calls: string[]) => calls.filter((p) => p.endsWith(`/session/${CLOSED_ID}`));

describe("a session closed after it answered or before it did (gcw-brink)", () => {
  it("(1) a tracked handle whose target closed after replying still delivers the reply", async () => {
    const f = fixture({ replies: true });
    const r = await f.tool("wait_for_reply").handler({ handle: f.handle, max_seconds: 5 });
    expect(r.structured).toMatchObject({ found: true, reply_available: true, page: REPLY });
    expect(r.text).not.toMatch(/No session matches/);
  });

  it("(2) a tracked handle whose target closed with no reply says agent_not_running at once", async () => {
    const f = fixture();
    const r = await f.tool("wait_for_reply").handler({ handle: f.handle, max_seconds: 5 });
    expect(r.structured).toMatchObject({ found: true, reason: "agent_not_running", reply_available: false, agent_observation: { terminal: true, lifecycle_state: "closed" } });
    expect(r.text).toMatch(/not running/i);
    expect(r.text).not.toMatch(/No session matches/);
    expect(f.clock.t).toBeLessThan(T0 + 10_000 + 5_000);   // answered on the first poll, not after the wait window
  });

  it("(3) session_state by the exact closed ID reports closed and the terminal observation", async () => {
    const f = fixture();
    const r = await f.tool("session_state").handler({ session: CLOSED_ID });
    expect(r.structured).toMatchObject({ found: true, id: CLOSED_ID, state: "not running", lifecycle: { state: "closed", running: false } });
    expect(r.text).not.toMatch(/No session matches/);
  });

  it("(4) a closed session addressed by alias or name is still not found, and no direct read is attempted", async () => {
    const f = fixture();
    for (const q of ["upstream-6903-rebase", "gc2 wisp mkr9bn"]) {
      const r = await f.tool("session_state").handler({ session: q });
      expect(r.text).toMatch(/No session matches/);
      expect(r.structured).toMatchObject({ found: false });
    }
    expect(directReads(f.calls)).toEqual([]);
  });

  it("(5) a direct read that returns 404 keeps No session matches", async () => {
    const f = fixture({ closed: "404" });
    const r = await f.tool("session_state").handler({ session: CLOSED_ID });
    expect(r.text).toMatch(/No session matches/);
    expect(r.structured).toMatchObject({ found: false });
    expect(directReads(f.calls).length).toBe(1);
  });

  it("(5b) a direct read that answers with a different session id is not trusted", async () => {
    const f = fixture({ closed: { id: "someone-else" } });
    const r = await f.tool("session_state").handler({ session: CLOSED_ID });
    expect(r.structured).toMatchObject({ found: false });
  });

  it("(6) a protected closed session is refused exactly as a listed one is", async () => {
    const f = fixture({ replies: true, deny: ["upstream-6903-rebase"] });
    for (const [name, args] of [["session_state", { session: CLOSED_ID }], ["latest_reply", { session: CLOSED_ID }], ["wait_for_reply", { handle: f.handle, max_seconds: 2 }]] as const) {
      const r = await f.tool(name).handler(args as any);
      expect(r.structured, name).toMatchObject({ found: true, allowed: false, reason: "denied_session" });
    }
    expect(f.calls.some((p) => p.endsWith("/transcript"))).toBe(false);
  });

  it("(7) a send to a closed ID is still refused and nothing is posted", async () => {
    const f = fixture();
    const gate = new WriteGate(f.gc, { enabled: true }, () => {});
    const r = await gate.submit({ client: "owner", scopes: ["gc:write"] }, CLOSED_ID, "hello");
    expect(r.structured).toMatchObject({ sent: false, reason: "no_such_session" });
    expect(f.posts).toEqual([]);
    expect(directReads(f.calls)).toEqual([]);
  });

  it("an ID that a live session lists is resolved by the list, with no extra read", async () => {
    const f = fixture();
    const r = await f.tool("session_state").handler({ session: "live1" });
    expect(r.structured).toMatchObject({ found: true, id: "live1" });
    expect(directReads(f.calls)).toEqual([]);
  });
});
