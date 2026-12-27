import { describe, it, expect } from "vitest";
import { buildTools } from "../src/tools.js";
import { fakeCity } from "./fixtures/fake-city.js";
import { replay } from "./fixtures/catch-up-replay.js";
import type { WindowEvent } from "../src/order-failures.js";

const NOW = new Date("2026-12-27T14:02:00Z");
const run = async (gc: ReturnType<typeof fakeCity>, extra: Record<string, unknown>, since = "4h") => {
  const t = buildTools({ gc, mailAgent: "human", now: () => NOW, ...extra } as never);
  return t.find((x) => x.name === "whats_new")!.handler({ since });
};
const ev = (n: number): WindowEvent[] => Array.from({ length: n }, (_, i) => ({ seq: n - i, ts: new Date(NOW.getTime() - i * 1000).toISOString(), type: "mail.sent" }));

describe("whats_new with the full window on", () => {
  it("counts all 5,000 events over 5 pages and never speaks a total", async () => {
    const pageCalls: number[] = [];
    const r = await run(fakeCity(ev(5000), {}, { pageCalls }), { whatsNewFull: true });
    expect(pageCalls).toHaveLength(5);
    expect(r.structured).toMatchObject({ counted: 5000, truncated: false });
    expect(r.text).toContain("5000 mail.sent");
    expect(r.text).not.toMatch(/\bof \d+/);
  });
  it("stops at 10,000 of 12,000 and says how far back it counted", async () => {
    const r = await run(fakeCity(ev(12_000), {}), { whatsNewFull: true });
    expect(r.structured).toMatchObject({ counted: 10_000, truncated: true });
    expect(r.text).toMatch(/counted the newest 10000 events, back to 3 hours ago/);
  });
  it("names failing orders with count and reason, drops the recovered one and folds routine events into one count", async () => {
    const { events, history } = replay();
    const r = await run(fakeCity(events, history), { whatsNewFull: true });
    for (const s of ["deps-check failed 57 times: order timeout of 5 minutes exceeded", "audit-job failed 8 times: STALLED", "backup-job failed 1 time: b: not a git repository", "env-job failed 1 time"]) expect(r.text).toContain(s);
    expect(r.text).not.toContain("sweep-job");
    expect(r.text).toMatch(/3600 routine order and wisp/);
    expect(r.text).not.toMatch(/order\.fired|order\.completed|\bof \d+ events/);
    expect(r.structured).toMatchObject({ recovered_orders: ["sweep-job"] });
  });
  it("says nothing is new for an empty window", async () => {
    const r = await run(fakeCity([]), { whatsNewFull: true }, "30m");
    expect(r.text).toMatch(/^Nothing new in the last 30m\./);
  });
  it("with the flag unset, reads three pages of 100 and speaks the API total as before", async () => {
    const pageCalls: number[] = [];
    const r = await run(fakeCity(ev(5000), {}, { pageCalls }), {});
    expect(pageCalls).toHaveLength(3);
    expect(r.structured).toMatchObject({ counted: 300, truncated: true });
  });
});
