// Catch-up bookmark: the touch in the server.ts wrapper, end to end over HTTP. A stub with the real tool's name and its page
// argument stands in for it; it can also start a pending window the way that tool will.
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
      ...actual.buildTools(d, who).filter((t) => t.name !== "catch_up"),   // the real tool has its own tests; the stub stands in for it here
      { name: "catch_up", title: "stub", description: "stub", inputShape: { page: z.string().optional(), begin: z.number().optional(), fail: z.boolean().optional() },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const,
        handler: async (a: { begin?: number; fail?: boolean }) => {
          if (a.fail) throw new Error("boom");
          if (a.begin !== undefined) d.catchUp?.begin("owner", { from: { seq: 1, at: 1 }, through: { seq: a.begin, at: 1 }, answered_at: d.now().getTime() });
          return { text: "stub", structured: {} };
        } },
    ],
  };
});
const { boot, CB, CLAUDE, GPT, GPT_CB } = await import("./fixtures/e2e.js");
const { CatchUpStore, PENDING_TTL_MS } = await import("../src/catch-up-state.js");

const T0 = 1_800_000_000_000;
type Booted = Awaited<ReturnType<typeof boot>>;
let s: Booted | undefined;
const dirs: string[] = [];
afterEach(() => { s?.close(); s = undefined; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

async function up(on: boolean) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-touch-")); dirs.push(dir);
  const file = path.join(dir, "catch-up-state.json");
  const clock = { t: T0 };
  s = await boot({ catchUpStateFile: file, now: () => clock.t, callsPerMinute: 100_000, deps: { catchUpOn: on, now: () => new Date(clock.t) } });
  const token = (await s.login(CLAUDE, CB, "gc:read")).token.access_token;
  const state = () => new CatchUpStore({ file, ownerIds: [CLAUDE, GPT], now: () => clock.t, onError: () => {} }).get("owner");
  return { token, file, clock, state, call: (name: string, args: unknown = {}) => s!.call(token, name, args) };
}

describe("catch-up touch through the server wrapper", () => {
  it("flag off: nothing is read or written, and the touch does nothing", async () => {
    const t = await up(false);
    fs.writeFileSync(t.file, "{garbage", { mode: 0o644 });
    await t.call("catch_up", { begin: 50 });
    await t.call("city_status");
    expect(fs.readFileSync(t.file, "utf8")).toBe("{garbage");
  });

  it("flag off: no state file appears", async () => {
    const t = await up(false);
    await t.call("city_status");
    expect(fs.existsSync(t.file)).toBe(false);
  });

  it("a later successful non-catch_up result commits the window, confirmed", async () => {
    const t = await up(true);
    await t.call("catch_up", { begin: 50 });
    expect(t.state().pending?.through.seq).toBe(50);
    await t.call("city_status");
    expect(t.state()).toMatchObject({ committed: { seq: 50 }, pending: null, last_recap: { from: { seq: 1 }, through: { seq: 50 }, confirmed: true } });
  });

  it("a default, repeat or since catch_up call (no page token) commits nothing", async () => {
    const t = await up(true);
    await t.call("catch_up", { begin: 50 });
    await t.call("catch_up", {});
    await t.call("catch_up", { begin: 60 });
    expect(t.state().pending?.through.seq).toBe(60);
    expect(t.state().committed).toBeNull();
  });

  it("a catch_up call with a page token commits it, confirmed", async () => {
    const t = await up(true);
    await t.call("catch_up", { begin: 50 });
    await t.call("catch_up", { page: "tok" });
    expect(t.state()).toMatchObject({ committed: { seq: 50 }, pending: null, last_recap: { confirmed: true } });
  });

  it("a failed call confirms nothing", async () => {
    const t = await up(true);
    await t.call("catch_up", { begin: 50 });
    const r = await s!.rpc(t.token, "tools/call", { name: "catch_up", arguments: { fail: true } });
    expect(r.error ?? r.result?.isError).toBeTruthy();
    expect(t.state().pending).not.toBeNull();
  });

  it("with nothing else, the next call after ten minutes commits it unconfirmed", async () => {
    const t = await up(true);
    await t.call("catch_up", { begin: 50 });
    t.clock.t += PENDING_TTL_MS;
    await t.call("catch_up", {});
    expect(t.state()).toMatchObject({ committed: { seq: 50 }, pending: null, last_recap: { confirmed: false } });
  });

  it("the ChatGPT static client touches the owner's pending too", async () => {
    const t = await up(true);
    await t.call("catch_up", { begin: 50 });
    const gpt = (await s!.login(GPT, GPT_CB, "gc:read")).token.access_token;
    await s!.call(gpt, "city_status", {});
    expect(t.state().committed?.seq).toBe(50);
  });
});
