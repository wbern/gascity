// The external turn tracker (GC_MCP_EXTERNAL_UNIFIED): provider state files and a quiet-terminal fallback, all through fakes (pane probe, ps, fs, clock).
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TurnTracker, defaultStateReader, type TurnIO, type TurnTarget } from "../src/external-turns.js";
import { claudeSource } from "../src/provider-reply-claude.js";
import { realTurnIO } from "../src/external-unified.js";
import type { ExternalTmux } from "../src/external.js";

const DIR = "/state/sessions";
const TARGET: TurnTarget = { socket: "ken", sessionId: "$3", name: "steve", paneId: "%7", panePid: 100 };

/** A world the fakes read: a clock, the pane (hash, pid, existence), a process table, state files by path, and call counters. */
function world() {
  const w = {
    t: 1_000_000,
    pane: { gone: false, pid: 100, hash: "H0" },
    procs: new Map<number, number>([[100, 1], [101, 100], [102, 101]]),   // pid -> ppid
    lstart: new Map<number, string>(),
    stat: new Map<number, string>(),   // pid -> starttime ticks
    files: new Map<string, string>(),
    calls: { probe: 0, ps: 0, read: 0, lstart: 0 },
    delayProbe: 0,
  };
  const io: TurnIO = {
    now: () => w.t,
    probe: async () => { w.calls.probe++; if (w.delayProbe) await new Promise((r) => setTimeout(r, w.delayProbe)); return w.pane.gone ? { gone: true } : { gone: false, pid: w.pane.pid, hash: w.pane.hash }; },
    procs: async () => { w.calls.ps++; return w.procs; },
    lstart: async (pid) => { w.calls.lstart++; return w.lstart.get(pid); },
    starttime: async (pid) => w.stat.get(pid),
    readState: async (p) => { w.calls.read++; return w.files.get(p); },
  };
  return { w, io };
}
const state = (o: Record<string, unknown>) => JSON.stringify(o);
const file = (pid: number, extra: Record<string, unknown> = {}) => state({ pid, startedAt: 900_000, status: "busy", statusUpdatedAt: 1_000_100, ...extra });
const mk = (io: TurnIO, extra: Partial<ConstructorParameters<typeof TurnTracker>[1]> = {}) =>
  new TurnTracker(io, { stateDirs: [DIR], settleMs: 6000, idleConfirmMs: 1500, noReactionMs: 20_000, pollMs: 0, ...extra });
const reg = (tr: TurnTracker, o: Partial<{ enterAt: number; mark: string }> = {}) =>
  tr.register("h1", { target: TARGET, sentAt: 1_000_000, enterAt: o.enterAt ?? 1_000_050, mark: o.mark ?? "H0" });
/** Advance the clock and observe. */
async function at(w: ReturnType<typeof world>["w"], tr: TurnTracker, ms: number) { w.t += ms; return tr.observe("h1"); }

describe("provider signal", () => {
  it("busy then idle (confirmed on a second observation 1500 ms later) is provider_idle; busy vetoes the quiet fallback", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr);
    w.pane.hash = "H1";
    w.files.set(`${DIR}/101.json`, file(101, { status: "busy", statusUpdatedAt: 1_000_100 }));
    expect((await at(w, tr, 100)).kind).toBe("none");
    w.t += 30_000;                                   // the pane has been still far longer than the settle window, but busy vetoes
    expect((await tr.observe("h1")).kind).toBe("none");
    w.files.set(`${DIR}/101.json`, file(101, { status: "idle", statusUpdatedAt: 1_031_000 }));
    expect((await at(w, tr, 1600)).kind).toBe("none");        // first idle observation: not yet confirmed
    expect(await at(w, tr, 1500)).toMatchObject({ kind: "provider_idle" });
  });
  it("an idle confirmation needs two observations at least 1500 ms apart", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr);
    w.pane.hash = "H1";
    w.files.set(`${DIR}/101.json`, file(101, { status: "idle", statusUpdatedAt: 1_000_200 }));
    expect((await at(w, tr, 100)).kind).toBe("none");
    expect((await at(w, tr, 1499)).kind).toBe("none");
    expect((await at(w, tr, 1)).kind).not.toBe("none");
  });
  it("a stale idle file (statusUpdatedAt before Enter, no busy seen) never completes a turn", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr, { enterAt: 1_000_050 });
    w.files.set(`${DIR}/101.json`, file(101, { status: "idle", statusUpdatedAt: 999_000 }));
    for (let i = 0; i < 8; i++) expect((await at(w, tr, 1500)).kind).not.toBe("provider_idle");
  });
  it("an idle file older than Enter completes only after this tracker saw busy after Enter", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr, { enterAt: 1_000_050 });
    w.pane.hash = "H1";
    w.files.set(`${DIR}/101.json`, file(101, { status: "busy", statusUpdatedAt: 999_000 }));   // busy at send, a queued message
    expect((await at(w, tr, 100)).kind).toBe("none");
    w.files.set(`${DIR}/101.json`, file(101, { status: "idle", statusUpdatedAt: 999_500 }));
    await at(w, tr, 100);
    expect((await at(w, tr, 1600)).kind).toBe("provider_idle");
  });
  it("busy at the time of sending (a queued message) does not end the turn when the file only says idle later than the send", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr, { enterAt: 1_000_050 });
    w.files.set(`${DIR}/101.json`, file(101, { status: "busy", statusUpdatedAt: 990_000 }));
    expect((await at(w, tr, 10)).kind).toBe("none");
    w.files.set(`${DIR}/101.json`, file(101, { status: "idle", statusUpdatedAt: 1_005_000 }));
    await at(w, tr, 1000);
    expect((await at(w, tr, 1600)).kind).toBe("provider_idle");
  });
  it("busy seen again resets the idle confirmation", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr);
    w.pane.hash = "H1";
    w.files.set(`${DIR}/101.json`, file(101, { status: "idle", statusUpdatedAt: 1_000_200 }));
    await at(w, tr, 200);
    w.files.set(`${DIR}/101.json`, file(101, { status: "busy", statusUpdatedAt: 1_001_000 }));
    await at(w, tr, 800);
    w.files.set(`${DIR}/101.json`, file(101, { status: "idle", statusUpdatedAt: 1_002_000 }));
    expect((await at(w, tr, 800)).kind).toBe("none");
    expect((await at(w, tr, 1600)).kind).toBe("provider_idle");
  });
});

describe("which file", () => {
  it("looks at the pane pid and its descendants (ps -A), not at the environment, and the shallowest wins", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr);
    w.pane.hash = "H1";
    w.files.set(`${DIR}/102.json`, file(102, { status: "busy" }));
    w.files.set(`${DIR}/101.json`, file(101, { status: "idle", statusUpdatedAt: 1_000_200 }));
    await at(w, tr, 100);
    expect((await at(w, tr, 1600)).kind).toBe("provider_idle");                 // 101 is shallower than 102
    expect(w.calls.ps).toBeGreaterThan(0);
  });
  it("two files at the same depth mean no signal", async () => {
    const { w, io } = world(); w.procs.set(103, 100); const tr = mk(io); reg(tr);
    w.pane.hash = "H1";
    w.files.set(`${DIR}/101.json`, file(101, { status: "idle", statusUpdatedAt: 1_000_200 }));
    w.files.set(`${DIR}/103.json`, file(103, { status: "idle", statusUpdatedAt: 1_000_200 }));
    await at(w, tr, 100);
    expect((await at(w, tr, 1600)).kind).not.toBe("provider_idle");
  });
  it("is capped at depth 4 and 64 pids", async () => {
    const { w, io } = world(); w.procs = new Map([[100, 1], [101, 100], [102, 101], [103, 102], [104, 103], [105, 104]]);
    const tr = mk(io); reg(tr); w.pane.hash = "H1";
    w.files.set(`${DIR}/105.json`, file(105, { status: "idle", statusUpdatedAt: 1_000_200 }));   // depth 5: out of reach
    await at(w, tr, 100);
    expect((await at(w, tr, 1600)).kind).not.toBe("provider_idle");
    const many = world(); for (let i = 0; i < 100; i++) many.w.procs.set(200 + i, 100);
    many.w.procs.set(999, 100);
    const t2 = mk(many.io); reg(t2); many.w.files.set(`${DIR}/999.json`, file(999, { status: "idle", statusUpdatedAt: 1_000_200 }));
    await at(many.w, t2, 100);
    expect((await at(many.w, t2, 1600)).kind).not.toBe("provider_idle");
  });
  it("the file's pid must equal its name, startedAt must not be after Enter, and procStart must match when present", async () => {
    const run = async (name: number, content: string, setup?: (w: ReturnType<typeof world>["w"]) => void) => {
      const { w, io } = world(); setup?.(w); const tr = mk(io); reg(tr); w.pane.hash = "H1";
      w.files.set(`${DIR}/${name}.json`, content);
      await at(w, tr, 100);
      return (await at(w, tr, 1600)).kind;
    };
    const ok = { status: "idle", statusUpdatedAt: 1_000_200 };
    expect(await run(101, file(101, ok))).toBe("provider_idle");
    expect(await run(101, file(555, ok))).not.toBe("provider_idle");                              // pid differs from the file name
    expect(await run(101, file(101, { ...ok, startedAt: 1_000_100 }))).not.toBe("provider_idle");  // started after Enter: not this pane's turn
    expect(await run(101, file(101, { ...ok, procStart: "123" }), (w) => w.stat.set(101, "123"))).toBe("provider_idle");   // Linux: /proc stat field 22
    expect(await run(101, file(101, { ...ok, procStart: "123" }), (w) => w.stat.set(101, "124"))).not.toBe("provider_idle");
    expect(await run(101, file(101, { ...ok, procStart: "Tue Dec 29 23:21:39 2026" }), (w) => w.lstart.set(101, "Tue Dec 29 23:21:39 2026"))).toBe("provider_idle");   // ps -o lstart=
    expect(await run(101, file(101, { ...ok, procStart: "Tue Dec 29 23:21:39 2026" }), (w) => w.lstart.set(101, "Wed Dec 30 00:00:00 2026"))).not.toBe("provider_idle");
  });
  it("only status and statusUpdatedAt carry the signal: the tmux field is ignored, statusUpdatedAt is integer ms only (no ISO)", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr, { enterAt: 1_000_050 }); w.pane.hash = "H1";
    w.files.set(`${DIR}/101.json`, file(101, { status: "idle", statusUpdatedAt: "2026-12-30T00:00:00Z", tmux: "other:@1.%7" }));
    await at(w, tr, 100);
    expect((await at(w, tr, 1600)).kind).not.toBe("provider_idle");
  });
  it("an unreadable, malformed, non-object or other-valued file means no signal and falls back", async () => {
    for (const content of [undefined, "{not json", "[]", "null", state({ pid: 101, startedAt: 1, status: "sleeping", statusUpdatedAt: 1_000_200 })]) {
      const { w, io } = world(); const tr = mk(io); reg(tr); w.pane.hash = "H1";
      if (content !== undefined) w.files.set(`${DIR}/101.json`, content);
      await at(w, tr, 100);
      expect((await at(w, tr, 6000)).kind).toBe("terminal_quiet");
    }
  });
  it("with no state dir configured there is no provider tier and no file is read", async () => {
    const { w, io } = world(); const tr = mk(io, { stateDirs: [] }); reg(tr); w.pane.hash = "H1";
    await at(w, tr, 100);
    expect((await at(w, tr, 6000)).kind).toBe("terminal_quiet");
    expect(w.calls.read).toBe(0);
    expect(w.calls.ps).toBe(0);
  });
});

describe("the real file reader", () => {
  it("reads a regular file; refuses a symlink, an oversized file, a directory and a missing file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-mcp-state-"));
    try {
      fs.writeFileSync(path.join(dir, "1.json"), '{"a":1}');
      fs.symlinkSync(path.join(dir, "1.json"), path.join(dir, "2.json"));
      fs.writeFileSync(path.join(dir, "3.json"), JSON.stringify({ pad: "x".repeat(70_000) }));
      fs.mkdirSync(path.join(dir, "4.json"));
      expect(await defaultStateReader(path.join(dir, "1.json"))).toBe('{"a":1}');
      expect(await defaultStateReader(path.join(dir, "2.json"))).toBeUndefined();
      expect(await defaultStateReader(path.join(dir, "3.json"))).toBeUndefined();
      expect(await defaultStateReader(path.join(dir, "4.json"))).toBeUndefined();
      expect(await defaultStateReader(path.join(dir, "5.json"))).toBeUndefined();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("terminal fallback", () => {
  it("a pane that differs from the mark and has not changed for the settle window is terminal_quiet, with quiet_ms", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr);
    w.pane.hash = "H1"; await at(w, tr, 100);
    expect((await at(w, tr, 5000)).kind).toBe("none");
    const o = await at(w, tr, 1000);
    expect(o).toMatchObject({ kind: "terminal_quiet", hash: "H1" });
    expect((o as { quietMs: number }).quietMs).toBeGreaterThanOrEqual(6000);
  });
  it("a changing pane restarts the quiet window", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr);
    w.pane.hash = "H1"; await at(w, tr, 100);
    await at(w, tr, 5000); w.pane.hash = "H2";
    expect((await at(w, tr, 3000)).kind).toBe("none");
    expect((await at(w, tr, 6100)).kind).toBe("terminal_quiet");
  });
  it("a pane that never changes after Enter is no_reaction after 20 s, never terminal_quiet", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr);
    expect((await at(w, tr, 15_000)).kind).toBe("none");
    expect((await at(w, tr, 6000)).kind).toBe("no_reaction");
  });
  it("busy seen means the pane did react: no no_reaction", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr);
    w.files.set(`${DIR}/101.json`, file(101, { status: "busy", statusUpdatedAt: 1_000_100 }));
    await at(w, tr, 100);
    expect((await at(w, tr, 30_000)).kind).toBe("none");
  });
  it("after a reply (afterHash), the pane must change from that hash before the rules apply again", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr);
    w.pane.hash = "H1"; await at(w, tr, 100);
    expect((await at(w, tr, 6000)).kind).toBe("terminal_quiet");
    const waiting = async (ms: number) => { w.t += ms; return tr.observe("h1", { afterHash: "H1" }); };
    expect((await waiting(10_000)).kind).toBe("none");
    w.pane.hash = "H2"; await waiting(100);
    expect((await waiting(6100)).kind).toBe("terminal_quiet");
  });
});

describe("the pane", () => {
  it("is gone when it vanished or its pid changed", async () => {
    const { w, io } = world(); const tr = mk(io); reg(tr);
    w.pane.pid = 4242;
    expect((await at(w, tr, 100)).kind).toBe("gone");
    const b = world(); const t2 = mk(b.io); reg(t2); b.w.pane.gone = true;
    expect((await at(b.w, t2, 100)).kind).toBe("gone");
  });
  it("an unknown handle (a restart lost the tracker) is unknown", async () => {
    const { io } = world(); const tr = mk(io);
    expect((await tr.observe("nope")).kind).toBe("unknown");
    expect(tr.has("nope")).toBe(false);
  });
});

describe("single flight and the poll cache", () => {
  it("concurrent observations share one look, and a second within the poll window answers from cache", async () => {
    const { w, io } = world(); w.delayProbe = 10; const tr = mk(io, { pollMs: 1500 }); reg(tr);
    const [a, b] = await Promise.all([tr.observe("h1"), tr.observe("h1")]);
    expect(a).toEqual(b);
    expect(w.calls.probe).toBe(1);
    await tr.observe("h1");
    expect(w.calls.probe).toBe(1);        // the clock has not moved: cached
    w.t += 1500; await tr.observe("h1");
    expect(w.calls.probe).toBe(2);
  });
  it("forgets handles beyond its bound, oldest first", () => {
    const { io } = world(); const tr = mk(io, { maxRecords: 3 });
    for (let i = 0; i < 5; i++) tr.register(`h${i}`, { target: TARGET, sentAt: 1, enterAt: 2, mark: "m" });
    expect([0, 1, 2, 3, 4].map((i) => tr.has(`h${i}`))).toEqual([false, false, true, true, true]);
  });
});

describe("provider references (transcript reply source)", () => {
  const SID1 = "11111111-2222-4333-8444-555555555555", SID2 = "66666666-7777-4888-8999-000000000000";
  const withProviders = (io: TurnIO) => mk(io, { stateDirs: ["/home/me/.claude/sessions"], providers: [claudeSource] });
  const claudeFile = (pid: number, o: Record<string, unknown> = {}) => state({ pid, startedAt: 900_000, status: "idle", statusUpdatedAt: 1_000_200, sessionId: SID1, cwd: "/work/project", kind: "interactive", ...o });
  it("provider_idle carries the ref of the state file that passed every check, and the file is re-read each look so a new sessionId is followed", async () => {
    const { w, io } = world(); const tr = withProviders(io); reg(tr); w.pane.hash = "H1";
    const f = "/home/me/.claude/sessions/101.json";
    w.files.set(f, claudeFile(101));
    await at(w, tr, 100);
    const first = await at(w, tr, 1600);
    expect(first).toMatchObject({ kind: "provider_idle", provider: { family: "claude", stateDir: "/home/me/.claude/sessions", pid: 101, sessionId: SID1, cwd: "/work/project" } });
    w.files.set(f, claudeFile(101, { sessionId: SID2 }));
    expect(await at(w, tr, 1600)).toMatchObject({ kind: "provider_idle", provider: { sessionId: SID2 } });
  });
  it("a state file that fails an identity check yields no ref (and no signal)", async () => {
    const { w, io } = world(); const tr = withProviders(io); reg(tr); w.pane.hash = "H1";
    w.files.set("/home/me/.claude/sessions/101.json", claudeFile(555));
    await at(w, tr, 100);
    expect((await at(w, tr, 1600)).kind).not.toBe("provider_idle");
    expect(await tr.providerRefFor(100)).toBeUndefined();
  });
  it("providerRefFor accepts any string status (a shell included), where a turn signal needs busy or idle", async () => {
    const { w, io } = world(); const tr = withProviders(io);
    w.files.set("/home/me/.claude/sessions/101.json", claudeFile(101, { status: "shell" }));
    expect(await tr.providerRefFor(100)).toMatchObject({ family: "claude", pid: 101 });
    w.files.set("/home/me/.claude/sessions/101.json", claudeFile(101, { status: 5 }));
    expect(await tr.providerRefFor(100)).toBeUndefined();
  });
  it("without a configured provider there is no ref and no read", async () => {
    const { w, io } = world(); const tr = mk(io, { stateDirs: ["/home/me/.claude/sessions"] });
    w.files.set("/home/me/.claude/sessions/101.json", claudeFile(101));
    expect(await tr.providerRefFor(100)).toBeUndefined();
    expect(w.calls.read).toBe(0);
  });
});

describe("procStart on macOS: ps lstart is read in UTC", () => {
  const UTC = "Tue Dec 22 15:27:03 2026", LOCAL = "Tue Dec 22 16:27:03 2026";   // Claude Code writes UTC; a CET host's ps prints local time
  /** A ps that honours TZ the way the real one does, and records the environment it was given. */
  const fakePs = () => {
    const envs: (Record<string, string> | undefined)[] = [];
    const ps = async (args: string[], env?: Record<string, string>) => {
      envs.push(env);
      if (args.includes("lstart=")) return `${env?.TZ === "UTC" ? UTC : LOCAL}\n`;
      return "  100 1\n  101 100\n";
    };
    return { ps, envs };
  };
  const tmuxStub = {} as ExternalTmux;
  it("the lstart call gets TZ=UTC, and the process-table call does not need it", async () => {
    const f = fakePs();
    const io = realTurnIO(tmuxStub, () => 0, { ps: f.ps });
    expect(await io.lstart(101)).toBe(UTC);
    expect(f.envs).toEqual([{ TZ: "UTC" }]);
    await io.procs();
    expect(f.envs[1]).toBeUndefined();
  });
  it("a state file whose procStart is the UTC text is accepted on a host whose local time differs; a local-time run would have mismatched", async () => {
    const f = fakePs();
    const file = JSON.stringify({ pid: 101, startedAt: 900_000, status: "idle", statusUpdatedAt: 1_000_200, procStart: UTC });
    const base = world();
    const run = async (ps: typeof f.ps) => {
      const io: TurnIO = { ...base.io, ...realTurnIO(tmuxStub, () => base.w.t, { ps, readState: async (p) => (p === `${DIR}/101.json` ? file : undefined) }), probe: base.io.probe, now: base.io.now };
      const tr = mk(io); reg(tr); base.w.pane.hash = "H1";
      await at(base.w, tr, 100);
      return (await at(base.w, tr, 1600)).kind;
    };
    expect(await run(f.ps)).toBe("provider_idle");
    // the same host asked WITHOUT TZ=UTC prints local time and the file would be rejected
    const local = async (args: string[]) => (args.includes("lstart=") ? `${LOCAL}\n` : "  100 1\n  101 100\n");
    expect(await run(local)).not.toBe("provider_idle");
  });
});
