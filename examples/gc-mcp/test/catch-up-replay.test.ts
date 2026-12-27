// catch_up over the replay of a busy 4 hour window (fully synthetic, neutral names): the spoken answer word for word, and the structured content in full.
import { describe, it, expect, afterEach } from "vitest";
import { UNTRUSTED_MARK } from "../src/voice.js";
import { cleanup, harness } from "./fixtures/catch-up-harness.js";

afterEach(cleanup);

describe("catch_up on the replay window", () => {
  it("speaks the headline, two items and the offer of more within 400 characters", async () => {
    const r = await harness().bare({ format: "voice" });
    expect(r.text).toBe(
      `Since you caught up 3 hours 49 minutes ago: 4 jobs failing, no work closed, 3 agents worked, nothing new needs you (3 older decisions open). `
      + `deps-check failed 57 times: order timeout of 5 minutes exceeded: context deadline. `
      + `rig a worker 1 said ${UNTRUSTED_MARK}: All seven review items are done and every required check is green. Want more? 4 more.`,
    );
    expect(r.text.length).toBeLessThanOrEqual(400);
  });

  it("keeps sweep-job, overseer, rig-b/worker-4, ids and paths out of the spoken answer and the text", async () => {
    const h = harness();
    for (const format of ["voice", "text"] as const) {
      const r = await h.bare({ format });
      const spoken = format === "voice" ? r.text : r.text.split("\n").filter((l) => !/^- /.test(l)).join("\n");
      expect(r.text).not.toMatch(/sweep-job|overseer|worker-4|worker 4/i);
      if (format === "voice") expect(spoken).not.toMatch(/\bs-w\d|gcw-|[a-z]\/[a-z]/);
    }
  });

  it("gives the same structuredContent for text and voice, and the text lists every item with its id and ISO time", async () => {
    const h = harness();
    const voice = await h.bare({ format: "voice" }), text = await h.bare({ format: "text" });
    expect(text.structured).toEqual(voice.structured);
    for (const id of ["order:rig-a/deps-check", "order:audit-job", "order:backup-job", "order:env-job", "session:s-w1", "session:s-w2", "session:s-w3"]) {
      const item = Object.values((text.structured.sections as any)).flatMap((s: any) => s.items).find((i: any) => i.id === id);
      expect(item, id).toBeTruthy();
    }
    for (const needle of ["rig-a/deps-check failed 57 times", "(s-w1)", "(s-w2)", "(s-w3)", "2026-12-27T10:13:00.000Z", "3 older decisions still open", "1 older unread mail"]) expect(text.text).toContain(needle);
    expect(text.text).toMatch(/Expand before answering: bead_show/);
  });

  it("matches the golden structured content", async () => {
    const r = await harness().bare({ format: "voice" });
    expect(r.structured).toMatchSnapshot();
  });

  it("answers variant A with the work closed, PR 42, and never says merged or live", async () => {
    const h = harness({ variant: "A" });
    const text = await h.bare({ format: "text" }), voice = await h.bare({ format: "voice" });
    expect(text.text).toMatch(/Closed gcw-aa1 .*: Add retry to the sync worker, PR 42/);
    expect(voice.text).toContain("Work closed, PR 42");
    expect(`${text.text}\n${voice.text}\n${JSON.stringify(text.structured)}`).not.toMatch(/\bmerged\b|\blive\b/i);
    expect((text.structured as any).sections.landed.items[0]).toMatchObject({ deploy_state: "unknown" });
    expect((text.structured as any).sections.landed.count).toBe(2);
  });

  it("answers variant B with no chore among the landed work", async () => {
    const r = await harness({ variant: "B" }).bare({ format: "text" });
    expect((r.structured as any).sections.landed).toMatchObject({ count: 0, items: [] });
    expect(r.text).toContain("Landed: no work closed.");
    expect(r.text).not.toMatch(/Chore \d+ for the drift check/);
  });
});
