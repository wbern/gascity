// Recap S2: catch_up results at level 1 are byte-identical to develop with S1 (recorded from origin/develop at 0052d2d383 BEFORE S2 changed anything, where
// GC_MCP_RECAP_AGENT was unset, so no dig_deeper). Set RECORD_GOLDEN=1 on a checkout of that commit to re-record.
import { afterEach, expect, it } from "vitest";
import fs from "node:fs";
import { NOW } from "./fixtures/catch-up-city.js";
import { cleanup, harness } from "./fixtures/catch-up-harness.js";

afterEach(cleanup);
const MIN = 60_000;
const GOLDEN = new URL("./fixtures/level1-golden.json", import.meta.url);
const notice = (kind: string) => ({ id: `${kind}:h1`, kind, agent: "ops/worker-3", session: "s-w3", handle: "h1", since: NOW.getTime() - 5 * MIN, ref: "req-1", summary: "SECRET PREVIEW" });
const store = (items: unknown[], retired: unknown[] = []) => ({ enabled: true, unseen: () => items, markSeen: () => true, retireSession: () => undefined, peekRetired: () => retired, clearRetired: () => undefined });
const pending = { pending: [{ session_id: "s-w2", request_id: "req-1", kind: "approval" }], detail: { "s-w2": { state: "active" } }, sessionPending: { "s-w2": { request_id: "req-1", kind: "approval", prompt: "Run it?" } } };
const mail = { total: 2, items: [{ id: "m1", from: "rig-a/worker-2", to: "human", subject: "Please review the rollout plan today", created_at: new Date(NOW.getTime() - 20 * MIN).toISOString() }] };

it("level 1 results are byte-identical to the recorded develop results (S1, before S2)", async () => {
  const out: Record<string, unknown> = {};
  for (const [name, opts] of Object.entries({
    plain: {},
    withPendingAndMail: { ...pending, mail },
    withRetired: { ...pending, mail, deps: { noticeStore: store([notice("needs_you")], [notice("answered")]) as never, markers: { resolve: () => ({}) } as never } },
    withNotices: { ...pending, mail, deps: { noticeStore: store([notice("answered"), notice("needs_you")]) as never, markers: { resolve: () => ({}) } as never } },
  })) {
    const h = harness({ ...(opts as object), deps: { ...((opts as { deps?: object }).deps ?? {}), recapLevel: 1 } } as never);
    out[`${name}:text`] = await h.bare({ format: "text" });
    out[`${name}:voice`] = await h.bare({ format: "voice" });
    out[`${name}:since`] = await h.bare({ since: "2h", format: "text" });
  }
  const json = JSON.stringify(out, null, 1) + "\n";
  if (process.env.RECORD_GOLDEN === "1") { fs.writeFileSync(GOLDEN, json); return; }
  expect(json).toBe(fs.readFileSync(GOLDEN, "utf8"));
});
