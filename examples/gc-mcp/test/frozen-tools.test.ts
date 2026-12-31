// The voice loop's tool definitions are frozen (item 9). A client's "Always allow" on a tool is reported to reset when the tool's description or argument
// descriptions change, so these 16 definitions must never move with a flag, a setting, the protocol era or a redeploy. They are module-level constants that read
// no Deps (the guarantee, by construction); this file is the guard:
//   (a) the unit matrix: no tool, frozen or not, is served in two different forms by any combination of settings, era or token (invariance only);
//   (b) the wire: each frozen tool's exact bytes equal test/fixtures/frozen-tools.json, in two very different configurations, and both eras agree;
//   (c) the re-allow log in docs/runbook.md names every frozen tool's current digest, so a changed definition cannot land without a logged "re-allow".
//
// To change a frozen definition on purpose:
//   1. Edit the code.
//   2. REWRITE_FROZEN_TOOLS=1 npm test -- frozen-tools     (rewrites the fixture; deliberately NOT vitest -u and not in the GC_MCP_ namespace)
//   3. Review the fixture diff.
//   4. Append "- re-allow: <tool>@<digest>, ... (<PR>)" to the runbook's "Tool definition changes (re-allow log)" section and the same line to the PR body.
//   5. Batch description edits, so a release rarely carries more than one re-allow.
// A dependency bump (the MCP SDK or zod) can change inputSchema bytes and will trip the fixture too. That is expected and needs the same review.
import { describe, it, expect, afterEach } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { GcClient } from "../src/gc-client.js";
import { buildTools, type Deps, type ToolDef } from "../src/tools.js";
import { eraDeps } from "../src/server.js";
import { StepUp } from "../src/stepup.js";
import { ShellGate } from "../src/shell-tools.js";
import { ShellRunner } from "../src/shell.js";
import { ExternalGate, ExternalTmux } from "../src/external.js";
import { buildUnified } from "../src/external-unified.js";
import { NoticeStore } from "../src/notice-state.js";
import { NoticeRefresher } from "../src/notices.js";
import { SharedTurnCache } from "../src/anything-back.js";
import { SendMarkers, WRITE_SCOPE, WriteGate } from "../src/writes.js";
import { VOICE_HOLD_MAX_S } from "../src/voice.js";
import { boot, CB, CLAUDE, modernTools, type Booted } from "./fixtures/e2e.js";

/** The frozen set, in the order the fixture lists it. */
export const FROZEN = [
  "briefing", "session_state", "what_is_working_on", "latest_reply", "read_more", "wait_for_reply", "whos_next", "catch_up",
  "send_to_session", "respond_to_session", "stop_turn", "unlock", "lock_now", "unlock_status", "list_external_sessions", "peek_external_session",
] as const;
const FIXTURE = new URL("./fixtures/frozen-tools.json", import.meta.url);
const RUNBOOK = new URL("../docs/runbook.md", import.meta.url);
const LOG_HEADING = "Tool definition changes (re-allow log)";
const REWRITE = process.env.REWRITE_FROZEN_TOOLS === "1";
const SECRET = Buffer.from("0123456789abcdefghij");

const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-frozen-")); dirs.push(d); return d; };
let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// (a) the unit matrix
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** Every setting that has varied, or could vary, what buildTools lists or says. */
interface Settings {
  writes: boolean; domainWrites: boolean;
  stepup: undefined | { idleMs: number; maxMs: number };
  shellTimeoutMs: number | undefined; external: boolean; unified: boolean; transcript: boolean;
  notices: boolean; noticesMidWait: boolean; ambientNotices: boolean;
  catchUpOn: boolean; recapAgent: string | undefined;
  catalog: boolean; whatsNewFull: boolean; voiceQuietFollow: boolean; voiceReplyBudget: boolean;
  voiceHoldS: number | undefined;
}
const ALL_OFF: Settings = {
  writes: false, domainWrites: false, stepup: undefined, shellTimeoutMs: undefined, external: false, unified: false, transcript: false, notices: false, noticesMidWait: false, ambientNotices: false,
  catchUpOn: false, recapAgent: undefined, catalog: false, whatsNewFull: false, voiceQuietFollow: false, voiceReplyBudget: false, voiceHoldS: undefined,
};
const ALL_ON: Settings = {
  writes: true, domainWrites: true, stepup: { idleMs: 1_800_000, maxMs: 14_400_000 }, shellTimeoutMs: 45_000, external: true, unified: true, transcript: true, notices: true, noticesMidWait: true, ambientNotices: true,
  catchUpOn: true, recapAgent: "recap", catalog: true, whatsNewFull: true, voiceQuietFollow: true, voiceReplyBudget: true, voiceHoldS: 90,
};
const READ = { client: "app", principal: "p", fam: "f", scopes: ["gc:read"] };
const WRITER = { client: "app", principal: "p", fam: "f", scopes: ["gc:read", WRITE_SCOPE] };

const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch });
const noticeDir = tmp();
function depsFor(o: Settings): Deps {
  const audit = () => {};
  const markers = new SendMarkers();
  const stepup = o.stepup ? new StepUp({ secret: SECRET, idleMs: o.stepup.idleMs, maxMs: o.stepup.maxMs, audit }) : undefined;
  const store = new NoticeStore({ file: path.join(noticeDir, "notice-state.json") });
  const d: Deps = {
    gc, mailAgent: "human", now: () => new Date(0), markers, catalog: o.catalog, whatsNewFull: o.whatsNewFull, voiceQuietFollow: o.voiceQuietFollow,
    voiceReplyBudget: o.voiceReplyBudget, voiceHoldS: o.voiceHoldS, catchUpOn: o.catchUpOn, recapAgent: o.recapAgent,
    ...(o.writes ? { writes: new WriteGate(gc, { enabled: true, domainWrites: o.domainWrites }, audit) } : {}),
    ...(o.notices ? { attentionNotices: true, noticesMidWait: o.noticesMidWait, ambientNotices: o.ambientNotices, noticeStore: store, noticeRefresher: new NoticeRefresher({ store, shared: new SharedTurnCache() }) } : {}),
    ...(stepup ? { stepup } : {}),
    ...(stepup && o.shellTimeoutMs !== undefined ? { shell: new ShellGate(new ShellRunner({ cwd: noticeDir, timeoutMs: o.shellTimeoutMs }), stepup, () => true, audit, SECRET) } : {}),
    ...(stepup && o.external ? (() => {
      const tmux = new ExternalTmux({ sockets: ["ken"] }), external = new ExternalGate(tmux, stepup, () => true, audit);
      // GC_MCP_EXTERNAL_UNIFIED: the switch changes what send_to_session and wait_for_reply DO, never what they SAY.
      const unified = o.unified ? buildUnified({ gate: external, tmux, stepup, markers, clock: { now: () => 0, sleep: async () => {} }, sockets: ["ken"], settings: { stateDirs: o.transcript ? ["/x/sessions"] : [], settleMs: 6000, ...(o.transcript ? { replySource: "transcript" as const } : {}) },
        cityList: async () => ({ items: [], complete: true }), scopeOf: (c) => [c], voiceReplyBudget: () => true }) : undefined;
      return { external, ...(unified ? { unified } : {}) };
    })() : {}),
  };
  return d;
}

/** run_command says when it stops. The stop time is SHELL_TIMEOUT_MS in production (no environment setting reads it), so it is a compile-time constant there and only tests
 *  vary it; the matrix varies it to prove nothing ELSE in the tool moves, so that one phrase is compared as a placeholder. run_command is not a frozen tool. */
const SHELL_STOP_TEXT = /stopped after \d+ (?:seconds?|minutes?|hours?)/;

/** A tool as a client would see it, minus the handler: the same serializer on both sides of every comparison. */
function serialize(t: ToolDef): string {
  const description = t.name === "run_command" ? t.description.replace(SHELL_STOP_TEXT, "stopped after <SHELL_TIMEOUT_MS>") : t.description;
  return JSON.stringify({ name: t.name, title: t.title, description, annotations: t.annotations, inputSchema: z.toJSONSchema(z.object(t.inputShape)) });
}
/** name -> every distinct serialization seen so far, with one combination that produced it, so a failure says which setting moved a tool. */
class Seen {
  readonly forms = new Map<string, Map<string, string>>();
  calls = 0;
  add(label: string, d: Deps, who: typeof READ | typeof WRITER, modern: boolean) {
    this.calls++;
    for (const t of buildTools(eraDeps(d, modern), who)) {
      const forms = this.forms.get(t.name) ?? this.forms.set(t.name, new Map()).get(t.name)!;
      const form = serialize(t);
      if (!forms.has(form)) forms.set(form, `${label} modern=${modern} ${who === WRITER ? "write" : "read"}`);
    }
  }
  /** Tools that are served in more than one form, each with the combinations that differ. */
  get varying(): Record<string, string[]> {
    return Object.fromEntries([...this.forms].filter(([, f]) => f.size > 1).map(([name, f]) => [name, [...f.values()]]));
  }
}
const flips = (base: Settings, over: Partial<Settings>[]): [string, Settings][] => over.map((o) => [JSON.stringify(o), { ...base, ...o }]);
/** Each setting moved alone, to a value other than the baseline's. */
const FLIPS_FROM_OFF: Partial<Settings>[] = [
  { writes: true }, { writes: true, domainWrites: true }, { writes: true, stepup: { idleMs: 60_000, maxMs: 120_000 } },
  { writes: true, stepup: { idleMs: 60_000, maxMs: 120_000 }, shellTimeoutMs: 30_000 }, { writes: true, stepup: { idleMs: 60_000, maxMs: 120_000 }, external: true }, { writes: true, stepup: { idleMs: 60_000, maxMs: 120_000 }, external: true, unified: true }, { writes: true, stepup: { idleMs: 60_000, maxMs: 120_000 }, external: true, unified: true, transcript: true },
  { notices: true }, { notices: true, noticesMidWait: true }, { notices: true, ambientNotices: true }, { catchUpOn: true }, { catchUpOn: true, writes: true, recapAgent: "recap" },
  { catalog: true }, { whatsNewFull: true }, { voiceQuietFollow: true }, { voiceReplyBudget: true }, { voiceHoldS: 21 }, { voiceHoldS: 120 },
];
const FLIPS_FROM_ON: Partial<Settings>[] = [
  { writes: false }, { domainWrites: false }, { stepup: undefined }, { stepup: { idleMs: 60_000, maxMs: 120_000 } }, { shellTimeoutMs: 120_000 }, { shellTimeoutMs: undefined },
  { external: false }, { unified: false }, { transcript: false }, { notices: false }, { noticesMidWait: false }, { ambientNotices: false }, { catchUpOn: false }, { recapAgent: undefined }, { catalog: false },
  { whatsNewFull: false }, { voiceQuietFollow: false }, { voiceReplyBudget: false }, { voiceHoldS: undefined }, { voiceHoldS: 21 }, { voiceHoldS: 120 },
];

describe("unit matrix: no tool is served in two forms", () => {
  it("two baselines, each setting flipped alone from both, times era and token", () => {
    const seen = new Seen();
    const cases: [string, Settings][] = [["all off", ALL_OFF], ["all on", ALL_ON], ...flips(ALL_OFF, FLIPS_FROM_OFF).map(([l, c]): [string, Settings] => [`off+${l}`, c]),
      ...flips(ALL_ON, FLIPS_FROM_ON).map(([l, c]): [string, Settings] => [`on+${l}`, c])];
    for (const [label, settings] of cases) {
      const d = depsFor(settings);
      for (const modern of [false, true]) for (const who of [READ, WRITER]) seen.add(label, d, who, modern);
    }
    expect(seen.varying).toEqual({});
    expect(seen.calls).toBeGreaterThan(140);
    for (const name of FROZEN) expect(seen.forms.get(name)?.size, `${name} is listed in some combination`).toBe(1);
  });

  it("the settings that have actually varied a definition, in full: hold x era x step-up durations x catch-up x token", () => {
    const seen = new Seen();
    const stepups = [undefined, { idleMs: 60_000, maxMs: 120_000 }, { idleMs: 1_800_000, maxMs: 14_400_000 }];
    let n = 0;
    for (const voiceHoldS of [undefined, 21, 90, 120]) for (const stepup of stepups) for (const catchUpOn of [false, true]) {
      const d = depsFor({ ...ALL_ON, stepup, shellTimeoutMs: stepup ? ALL_ON.shellTimeoutMs : undefined, external: stepup !== undefined, voiceHoldS, catchUpOn, recapAgent: catchUpOn ? "recap" : undefined });
      for (const modern of [false, true]) for (const who of [READ, WRITER]) { seen.add(`hold=${voiceHoldS} stepup=${JSON.stringify(stepup)} catchUp=${catchUpOn}`, d, who, modern); n++; }
    }
    expect(n).toBe(96);
    expect(seen.varying).toEqual({});
  });

  it("run_command's stop time is the one phrase that follows the shell timeout, and the placeholder really hides it", () => {
    const text = (ms: number) => buildTools(depsFor({ ...ALL_ON, shellTimeoutMs: ms }), WRITER).find((t) => t.name === "run_command")!.description;
    expect(text(45_000)).toMatch(SHELL_STOP_TEXT);
    expect(text(45_000)).not.toBe(text(120_000));
    expect(text(45_000).replace(SHELL_STOP_TEXT, "X")).toBe(text(120_000).replace(SHELL_STOP_TEXT, "X"));
  });

  it("eraDeps drops the hold and quiet follow on a 2026-07-28 request and nothing else", () => {
    const d = depsFor(ALL_ON);
    const modern = eraDeps(d, true);
    expect(modern.voiceHoldS).toBeUndefined();
    expect(modern.voiceQuietFollow).toBeUndefined();
    expect({ ...modern, voiceHoldS: d.voiceHoldS, voiceQuietFollow: d.voiceQuietFollow }).toEqual(d);
    expect(eraDeps(d, false)).toBe(d);
  });

  it("the guard catches a definition that reads a setting (a deliberately broken tool is served in two forms)", () => {
    const seen = new Seen();
    const a = depsFor(ALL_ON), b = depsFor({ ...ALL_ON, voiceHoldS: 60 });
    for (const d of [a, b]) for (const t of buildTools(d, WRITER)) {
      const forms = seen.forms.get(t.name) ?? seen.forms.set(t.name, new Map()).get(t.name)!;
      forms.set(serialize(t.name === "wait_for_reply" ? { ...t, description: `${t.description} max ${d.voiceHoldS}` } : t), String(d.voiceHoldS));
    }
    expect(Object.keys(seen.varying)).toEqual(["wait_for_reply"]);
  });

  it("the schema maximum of wait_for_reply is the one constant on every combination", () => {
    for (const settings of [ALL_OFF, ALL_ON, { ...ALL_ON, voiceHoldS: 21 }]) for (const modern of [false, true]) {
      const t = buildTools(eraDeps(depsFor(settings), modern), READ).find((x) => x.name === "wait_for_reply")!;
      expect((z.toJSONSchema(z.object(t.inputShape)) as any).properties.max_seconds.maximum).toBe(VOICE_HOLD_MAX_S);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// (b) the wire
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** Sorted keys, as the conformance check compares the eras: the SDK client parses what the raw POST does not, so key order is not a fair comparison. */
const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as object).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, canonical(x)])) : v;

async function bootAllOn() {
  const dir = tmp();
  return boot({ writes: { enabled: true }, stepup: { secret: SECRET }, shell: { cwd: dir, timeoutMs: 45_000 }, external: { sockets: ["ken"], exec: (async () => ({ stdout: "", stderr: "", code: 0 })) as any, debounceMs: 0 },
    callsPerMinute: 100_000, replyStateFile: path.join(dir, "reply-state.json"), sendJournalFile: path.join(dir, "send-journal.json"), tasksFile: path.join(dir, "tasks.json"),
    noticeStateFile: path.join(dir, "notice-state.json"), catchUpStateFile: path.join(dir, "catch-up-state.json"),
    deps: { attentionNotices: true, noticesMidWait: true, catchUpOn: true, recapAgent: "recap", whatsNewFull: true, voiceHoldS: 90, voiceQuietFollow: true, now: () => new Date(0) } } as any, dir);
}
async function bootGc3Like() {
  const dir = tmp();
  return boot({ writes: { enabled: true }, callsPerMinute: 100_000, replyStateFile: path.join(dir, "reply-state.json"), sendJournalFile: path.join(dir, "send-journal.json"), tasksFile: path.join(dir, "tasks.json"),
    noticeStateFile: path.join(dir, "notice-state.json"), deps: { attentionNotices: true, now: () => new Date(0) } } as any, dir);
}

/** The fixture: one entry per frozen tool, the exact tools/list entry as the legacy era serves it. */
interface Fixture { era: string; tools: Record<string, unknown> }
const readFixture = (): Fixture => JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
/** The short digest the re-allow log carries for a definition: the first 8 hex of the sha256 of its exact served bytes. */
export const digestOf = (definition: unknown): string => crypto.createHash("sha256").update(JSON.stringify(definition)).digest("hex").slice(0, 8);

describe("wire: exact bytes of the frozen definitions", () => {
  it("every frozen tool is served in the all-on configuration; REWRITE_FROZEN_TOOLS=1 rewrites the fixture from it", async () => {
    s = await bootAllOn();
    const tools = await s.tools((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token);
    const by = new Map(tools.map((t) => [t.name, t]));
    for (const name of FROZEN) expect(by.has(name), `${name} is listed with everything on`).toBe(true);
    if (REWRITE) {
      const fixture: Fixture = { era: "2025-11-25", tools: Object.fromEntries(FROZEN.map((n) => [n, by.get(n)])) };
      fs.writeFileSync(FIXTURE, JSON.stringify(fixture, null, 2) + "\n");
    }
    const fixture = readFixture();
    expect(Object.keys(fixture.tools)).toEqual([...FROZEN]);
    for (const name of FROZEN) expect(JSON.stringify(by.get(name)), name).toBe(JSON.stringify(fixture.tools[name]));
  });

  it("the GC3-like configuration (writes and notices only: no step-up, no hold, no catch-up) serves each frozen tool it lists with the same bytes", async () => {
    s = await bootGc3Like();
    const tools = await s.tools((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token);
    const fixture = readFixture();
    const listed = tools.filter((t) => (FROZEN as readonly string[]).includes(t.name));
    expect(listed.map((t) => t.name).sort()).toEqual(["briefing", "latest_reply", "read_more", "respond_to_session", "send_to_session", "session_state", "stop_turn", "wait_for_reply", "what_is_working_on", "whos_next"]);
    for (const t of listed) expect(JSON.stringify(t), t.name).toBe(JSON.stringify(fixture.tools[t.name]));
  });

  it("the 2026-07-28 era serves the same definitions as the legacy era, with the hold set (compared canonically: the SDK client parses the list)", async () => {
    s = await bootAllOn();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const legacy = await s.tools(tok), modern = await modernTools(s, tok);
    expect(JSON.stringify(canonical(modern))).toBe(JSON.stringify(canonical(legacy)));
    const fixture = readFixture();
    for (const t of modern.filter((x) => (FROZEN as readonly string[]).includes(x.name))) expect(JSON.stringify(canonical(t)), t.name).toBe(JSON.stringify(canonical(fixture.tools[t.name])));
  });

  it("the tool order is the same across calls", async () => {
    s = await bootAllOn();
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const first = (await s.tools(tok)).map((t) => t.name);
    expect((await s.tools(tok)).map((t) => t.name)).toEqual(first);
  });

  it("no frozen definition names a duration, a maximum or a lock hint that a setting could change", () => {
    const fixture = readFixture();
    for (const [name, def] of Object.entries(fixture.tools) as [string, { description: string }][]) {
      expect(def.description, name).not.toMatch(/\bmax \d+|\(max |Locked\? Ask for the unlock code first|\d+ (minutes?|hours?) idle/);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// (c) the re-allow log
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

describe("re-allow log", () => {
  const section = (): string => {
    const text = fs.readFileSync(RUNBOOK, "utf8");
    const at = text.search(new RegExp(`^#{2,4} .*${LOG_HEADING.replace(/[()]/g, "\\$&")}`, "m"));
    expect(at, `docs/runbook.md has a "${LOG_HEADING}" section`).toBeGreaterThanOrEqual(0);
    const rest = text.slice(at), body = rest.slice(rest.indexOf("\n") + 1);
    const next = body.search(/^#{1,4} /m);
    return next < 0 ? body : body.slice(0, next);
  };

  it("names the current digest of every frozen tool, so a changed definition cannot land without a logged re-allow", () => {
    const log = section();
    const fixture = readFixture();
    const lines = log.split("\n").filter((l) => /^- re-allow: /.test(l));
    expect(lines.length).toBeGreaterThan(0);
    for (const name of FROZEN) expect(log, `${name}@${digestOf(fixture.tools[name])}`).toContain(`${name}@${digestOf(fixture.tools[name])}`);
  });

  it("every log line has the documented shape: tool@digest, ... and the change that made it", () => {
    const lines = section().split("\n").filter((x) => /^- /.test(x));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toMatch(/^- (?:re-allow|unchanged): (?:[a-z_]+@[0-9a-f]{8})(?:, [a-z_]+@[0-9a-f]{8})* \([^)]+\)$/);
  });

  it("is written by configuration, never by host", () => {
    expect(section()).not.toMatch(/\bGC[23]\b|\bclodcod\b|\bmacos\b/i);
  });
});
