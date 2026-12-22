import { describe, expect, it, vi } from "vitest";
import { LateReplies } from "../src/late-replies.js";
import { GcClient } from "../src/gc-client.js";
import { SendMarkers } from "../src/reply-state.js";

const now = Date.parse("2026-12-22T18:00:00Z");
const who = { client: "owner", grant: "grant-a", scopes: ["gc:read", "gc:write"] };

function setup(push?: (text: string) => Promise<void>) {
  const markers = new SendMarkers({ now: () => now });
  const session = "gc2-devops";
  const handle = markers.create(who.client, session, now);
  let arrived = false;
  const gc = new GcClient({
    baseUrl: "http://127.0.0.1:1",
    city: "gc2",
    fetchImpl: async (url) => new Response(JSON.stringify(String(url).includes("/transcript") ? {
      format: "conversation",
      turns: [{ role: "assistant", text: "Private transcript text", timestamp: new Date(now + 1000).toISOString() }],
    } : { activity: arrived ? "idle" : "working", alias: "DevOps", last_active: new Date(now + 1000).toISOString() })),
  });
  const tracker = new LateReplies({ gc, markers, now: () => new Date(now), mailAgent: "human" }, push, () => now + 2000);
  const sent = { text: "Message sent. No reply yet.", structured: {
    sent: true, handle, send: { session, name: "DevOps" }, next: { tool: "wait_for_reply", handle, max_seconds: 10 },
  } };
  const read = { text: "City status", structured: {} };
  return { tracker, sent, read, handle, arrive: () => { arrived = true; } };
}

describe("late replies", () => {
  it("reports once, on the next call for the sending grant only", async () => {
    const { tracker, sent, read, handle, arrive } = setup();
    expect(await tracker.after(who, "send_to_session", sent)).toEqual(sent);
    await tracker.poll();
    arrive();
    expect(await tracker.after({ ...who, grant: "other" }, "city_status", read)).toEqual(read);
    const result = await tracker.after(who, "city_status", read);
    expect(result.text).toBe("DevOps replied to your 6:00 PM UTC message.\nCity status");
    expect(result.structured.pending_replies).toMatchObject([{ handle, name: "DevOps" }]);
    expect(await tracker.after(who, "list_sessions", read)).toEqual(read);
  });

  it("pushes only once after the wait ends and includes no reply content", async () => {
    const push = vi.fn(async (_text: string) => {});
    const { tracker, sent, read, arrive } = setup(push);
    await tracker.after(who, "send_to_session", sent);
    await tracker.poll();
    expect(push).not.toHaveBeenCalled();
    const endWait = tracker.begin(who, "wait_for_reply");
    arrive();
    await tracker.poll();
    expect(push).not.toHaveBeenCalled();
    endWait();
    await tracker.poll();
    await tracker.poll();
    expect(push.mock.calls).toEqual([["DevOps replied to your message. Ask: anything back?"]]);
    expect((await tracker.after(who, "city_status", read)).structured.pending_replies).toBeDefined();
  });

  it("does not announce an answer already returned by a wait", async () => {
    const push = vi.fn(async (_text: string) => {});
    const { tracker, sent, read, handle, arrive } = setup(push);
    await tracker.after(who, "send_to_session", sent);
    arrive();
    await tracker.after(who, "wait_for_reply", { text: "Answered", structured: { handle, turn_complete: true } });
    await tracker.poll();
    expect(push).not.toHaveBeenCalled();
    expect(await tracker.after(who, "city_status", read)).toEqual(read);
  });
});
