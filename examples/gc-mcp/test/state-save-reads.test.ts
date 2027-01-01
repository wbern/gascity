// State-save resilience, reads (gcw-e2p74 C5): reply state must never fail a read, even when a store's read throws.
import { afterEach, expect, it } from "vitest";
import { cleanup, harness } from "./fixtures/catch-up-harness.js";
import { NOW } from "./fixtures/catch-up-city.js";
import { waitForReply } from "../src/voice.js";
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
  }
  const again = await h.bare({ format: "voice" });
  expect(again.structured.error).toBeUndefined();
});

it("AC5: whos_next degrades to no ownership instead of failing", async () => {
  const deps = { noticeStore: { ...store, unannounced: () => [], markSeenWhere: () => 0 }, noticeRefresher: { refresh: async () => {} }, markers: THROWING, gc: {}, ambient: undefined } as never;
  const [t] = buildWhosNextTool(deps, { client: "c", principal: "c", scopes: ["gc:read"] } as never);
  const r = await t.handler({});
  expect(r.structured.kind).not.toBe("reply_state_unavailable");
  expect(r.structured.error).toBeUndefined();
});

it("AC5/A2: wait_for_reply with a handle reply state cannot read says it is no longer tracked, never that the send happened", async () => {
  const r = await waitForReply({ markers: THROWING, gc: {} } as never, { client: "c", principal: "c", scopes: ["gc:read"] } as never, { handle: "h11111111-1111-4111-8111-111111111111" } as never);
  expect(r.structured).toMatchObject({ found: false, reason: "unknown_handle" });
  expect(r.text).toBe("That send is no longer tracked. Don't resend; check with wait_for_reply(session, since=<marker>) using the marker from the send result.");
  expect(r.text).not.toMatch(/was sent|has been sent|delivered/i);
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
