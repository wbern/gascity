// State-save resilience, reads (gcw-e2p74 C5): reply state must never fail a read, even when a store's read throws.
import { afterEach, expect, it } from "vitest";
import { cleanup, harness } from "./fixtures/catch-up-harness.js";
import { NOW } from "./fixtures/catch-up-city.js";
import { waitForReply } from "../src/voice.js";
import { outcomeOf } from "../src/tasks.js";
import { SendMarkers } from "../src/reply-state.js";
import { GcClient } from "../src/gc-client.js";
import { buildWhosNextTool } from "../src/whos-next.js";

afterEach(cleanup);
const boom = () => { throw new Error("reply state exploded"); };
const THROWING = { resolve: boom, openFor: boom, get: boom, set: boom, requestOf: () => undefined } as never;
const store = { enabled: true, unseen: () => [{ id: "answered:h1", kind: "answered", agent: "ops/worker-3", session: "s-w3", handle: "h1", since: NOW.getTime() - 300_000, summary: "x" }], markSeen: () => true };

it("AC5: catch_up (default, voice, repeat) answers with attention notices marked unavailable when reply state cannot be read", async () => {
  const h = harness({ deps: { noticeStore: store as never, markers: THROWING } });
  for (const format of ["text", "voice"] as const) {
    const r = await h.bare({ format });
    expect(r.structured.kind).not.toBe("reply_state_unavailable");
    expect(r.structured.error).toBeUndefined();
    expect(JSON.stringify(r.structured)).toContain("attention notices");
    // round 8: the headline must not say nothing needs you, and the answer is not left pending
    expect(r.text).not.toMatch(/nothing (new )?needs you/i);
    expect(r.text + JSON.stringify(r.structured)).toContain("couldn't read attention notices");   // its own wording: decisions and mail were read
    expect(r.text).not.toContain("decisions and mail");
    expect(r.structured.bookmark).toMatchObject({ pending_set: false });
  }
  const again = await h.bare({ format: "voice" });
  expect(again.structured.error).toBeUndefined();
});

it("AC5 (round 8): whos_next says it cannot tell when ownership is unreadable, instead of 'nothing is waiting'", async () => {
  const deps = { noticeStore: { ...store, unannounced: () => [], markSeenWhere: () => 0 }, noticeRefresher: { refresh: async () => {} }, markers: THROWING, gc: {}, ambient: undefined } as never;
  const [t] = buildWhosNextTool(deps, { client: "c", principal: "c", scopes: ["gc:read"] } as never);
  const r = await t.handler({});
  expect(r.text).toBe("I cannot tell what is waiting: the notice state is unavailable.");
  expect(r.structured).toMatchObject({ notices: [], unavailable: true });
});

it("AC5 (round 8): a handle wait with unreadable reply state is 'can't check', never unknown_handle and never a claim about the send", async () => {
  const r = await waitForReply({ markers: THROWING, gc: {} } as never, { client: "c", principal: "c", scopes: ["gc:read"] } as never, { handle: "h11111111-1111-4111-8111-111111111111" } as never);
  expect(r.structured).toMatchObject({ found: false, reason: "reply_state_unavailable" });
  expect(r.structured.reason).not.toBe("unknown_handle");
  expect(r.text).toBe("I can't check that send right now. Don't resend; try again shortly.");
  expect(outcomeOf(r).state).toBe("working");   // an MCP task keeps following: this is not one of the LOST reasons
});

it("H6: a handle this connection cannot follow says so without revealing anything about it", async () => {
  const r = await waitForReply({ markers: new SendMarkers(), gc: {} } as never, { client: "c", principal: "c", scopes: ["gc:read"] } as never, { handle: "h11111111-1111-4111-8111-111111111111" } as never);
  expect(r.structured).toMatchObject({ found: false, reason: "unknown_handle" });
  expect(r.text).toBe("I can't follow that send from this connection. Don't resend; check the agent's latest output.");
});

it("AC5 (round 8): a session wait whose last-send marker is unreadable does not start silently from now", async () => {
  const r = await waitForReply({ markers: THROWING, gc: new GcClient({ baseUrl: "http://127.0.0.1:1", city: "t", fetchImpl: (async () => Response.json({ total: 1, items: [{ id: "s1", alias: "agent", state: "active", running: true }] })) as unknown as typeof fetch }), now: () => new Date(), clock: { now: () => 0, sleep: async () => {} } } as never, { client: "c", principal: "c", scopes: ["gc:read"] } as never, { session: "agent", max_seconds: 1 } as never);
  expect(r.text).toBe("I can't check that send right now. Don't resend; try again shortly.");
  expect(r.structured).toMatchObject({ reason: "reply_state_unavailable" });
});

it("AC5: catch_up since and repeat also answer when reply state cannot be read", async () => {
  const h = harness({ deps: { noticeStore: store as never, markers: THROWING } });
  const first = await h.bare({ format: "voice" });
  expect(first.structured.error).toBeUndefined();
  const since = await h.bare({ since: "2h", format: "text" });
  expect(since.structured.error).toBeUndefined();
  expect(since.structured.kind).not.toBe("reply_state_unavailable");
  expect(JSON.stringify(since.structured)).toContain("attention notices");
  const repeat = await h.bare({ repeat: true, format: "voice" });
  expect(repeat.structured.error).toBeUndefined();
  expect(repeat.structured.kind).not.toBe("reply_state_unavailable");
});
