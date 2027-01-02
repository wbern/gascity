// Recap S3 (gcw-who65): catch_up results at level 2 are byte-identical to develop before S3 (recorded from origin/develop at 5363417546). Levels 0 and 1 have
// their own goldens. Set RECORD_GOLDEN=1 on a checkout of that commit to re-record.
import { afterEach, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NOW } from "./fixtures/catch-up-city.js";
import { RecapMarks } from "../src/recap-marks.js";
import { cleanup, harness, OWNER_CLIENT } from "./fixtures/catch-up-harness.js";

afterEach(cleanup);
const MIN = 60_000, H = 3_600_000;
const GOLDEN = new URL("./fixtures/level2-golden.json", import.meta.url);
const notice = (kind: string) => ({ id: `${kind}:h1`, kind, agent: "ops/worker-3", session: "s-w3", handle: "h1", since: NOW.getTime() - 5 * MIN, ref: "req-1", summary: "SECRET PREVIEW" });
const store = (items: unknown[], retired: unknown[] = []) => ({ enabled: true, unseen: () => items, markSeen: () => true, retireSession: () => undefined, peekRetired: () => retired, clearRetired: () => undefined });
const pending = { pending: [{ session_id: "s-w2", request_id: "req-1", kind: "approval" }], detail: { "s-w2": { state: "active" } }, sessionPending: { "s-w2": { request_id: "req-1", kind: "approval", prompt: "Run it?" } } };
const mail = { total: 2, items: [{ id: "m1", from: "rig-a/worker-2", to: "human", subject: "Please review the rollout plan today", created_at: new Date(NOW.getTime() - 20 * MIN).toISOString() }] };

it("level 2 results are byte-identical to the recorded develop results (before S3)", async () => {
  const out: Record<string, unknown> = {};
  for (const [name, opts] of Object.entries({
    plain: {},
    withPendingAndMail: { ...pending, mail },
    withRetired: { ...pending, mail, deps: { noticeStore: store([notice("needs_you")], [notice("answered")]) as never, markers: { resolve: () => ({}) } as never } },
    withNotices: { ...pending, mail, deps: { noticeStore: store([notice("answered"), notice("needs_you")]) as never, markers: { resolve: () => ({}) } as never } },
  })) {
    const deps: Record<string, unknown> = { ...((opts as { deps?: object }).deps ?? {}), recapLevel: 2 };
    const h = harness({ ...(opts as object), deps: deps as never } as never);
    const marks = new RecapMarks({ file: path.join(h.dir, "recap-marks.json"), ownerIds: [OWNER_CLIENT], now: () => h.clock.t });
    deps.recapMarks = marks;
    // present for a while, then away for 3 hours: the window starts at the absence
    for (let t = NOW.getTime() - 4 * H; t <= NOW.getTime() - 3 * H; t += 25 * MIN) { h.clock.t = t; await h.named("mail_inbox")!.handler({}); }
    h.clock.t = NOW.getTime();
    out[`${name}:text`] = await h.bare({ format: "text" });
    out[`${name}:voice`] = await h.bare({ format: "voice" });
    out[`${name}:since`] = await h.bare({ since: "2h", format: "text" });
  }
  const json = JSON.stringify(out, null, 1) + "\n";
  if (process.env.RECORD_GOLDEN === "1") { fs.writeFileSync(GOLDEN, json); return; }
  expect(json).toBe(fs.readFileSync(GOLDEN, "utf8"));
});
