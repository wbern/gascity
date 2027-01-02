// catch_up_status through the server wrapper, end to end over HTTP (gcw-hd28c): the server's touch must skip it, so a pending recap stays pending and the answer stays true. A stub with catch_up's
// name starts a pending window the way that tool does; the tool under test is the real one.
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

vi.mock("../src/tools.js", async (orig) => {
  const actual = await orig<typeof import("../src/tools.js")>();
  return {
    ...actual,
    buildTools: (d: import("../src/tools.js").Deps, who?: import("../src/writes.js").WriteCtx) => [
      ...actual.buildTools(d, who).filter((t) => t.name !== "catch_up"),
      { name: "catch_up", title: "stub", description: "stub", inputShape: { page: z.string().optional(), begin: z.number().optional() },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const,
        handler: async (a: { begin?: number }) => {
          if (a.begin !== undefined) d.catchUp?.begin("owner", { from: { seq: 1, at: 1 }, through: { seq: a.begin, at: 1 }, answered_at: d.now().getTime() });
          return { text: "stub", structured: {} };
        } },
    ],
  };
});
const { boot, CB, CLAUDE } = await import("./fixtures/e2e.js");
const { CatchUpStore } = await import("../src/catch-up-state.js");

const T0 = 1_800_000_000_000;
let s: Awaited<ReturnType<typeof boot>> | undefined;
const dirs: string[] = [];
afterEach(() => { s?.close(); s = undefined; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

describe("catch_up_status and the server's touch", () => {
  it("L0: a recap is pending; the tool is asked; the recap is still pending; the next city_status confirms it (the tool is not a later call)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cu-status-touch-")); dirs.push(dir);
    const file = path.join(dir, "catch-up-state.json");
    const clock = { t: T0 };
    s = await boot({ catchUpStateFile: file, now: () => clock.t, callsPerMinute: 100_000, deps: { catchUpOn: true, now: () => new Date(clock.t) } });
    const token = (await s.login(CLAUDE, CB, "gc:read")).token.access_token;
    const state = () => new CatchUpStore({ file, ownerIds: [CLAUDE], now: () => clock.t, onError: () => {} }).get("owner");
    await s.call(token, "catch_up", { begin: 50 });
    expect(state().pending?.through.seq).toBe(50);
    await s.call(token, "catch_up_status", { format: "voice" });
    expect(state().pending?.through.seq).toBe(50);
    expect(state().committed).toBeNull();
    await s.call(token, "city_status");
    expect(state()).toMatchObject({ committed: { seq: 50 }, pending: null });
  });
});
