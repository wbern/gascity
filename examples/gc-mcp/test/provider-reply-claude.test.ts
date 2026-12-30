// The Claude Code reply source over SYNTHETIC records: where a transcript lives, which prompt a send anchors to, where its turn ends, and which blocks are text.
import { describe, it, expect } from "vitest";
import { claudeSource, claudeSlug } from "../src/provider-reply-claude.js";
import { readProviderReply, sentHashOf, type FileStat, type ProviderRef, type ReplyIO } from "../src/provider-reply.js";
import { fakeTranscripts } from "./fixtures/external-world.js";
import { SID, assistant, compactSummary, interrupt, noise, prompt, queued, text, thinking, toolResult, toolUse, turn, turnEnd, type Ctx } from "./fixtures/claude-transcript.js";

const T = 1_800_000_000_000;
const q = (line: string, sentAt = T, sessionId = SID) => ({ sentHash: sentHashOf(line), prefix: line.replace(/\s+/g, " ").trim().slice(0, 32), sentAt, sessionId });
const START = { reachedStart: true };
const read = (lines: string[], line: string, sentAt = T, sid = SID) => claudeSource.reply(lines, q(line, sentAt, sid), START);

describe("slug", () => {
  it("every UTF-16 unit outside [A-Za-z0-9] becomes a hyphen", () => {
    expect(claudeSlug("/home/me/my_proj.v2")).toBe("-home-me-my-proj-v2");
    expect(claudeSlug("/tmp/ünï/漢字")).toBe("-tmp--n----");     // ü and ï are one unit each, 漢字 two
    expect(claudeSlug("/a/😀")).toBe("-a---");                   // an emoji is two UTF-16 units
    expect(claudeSlug("/Abc9")).toBe("-Abc9");
  });
});

describe("detect", () => {
  const ok = { sessionId: SID, cwd: "/work/project", kind: "interactive" };
  it("needs a UUID session id, an absolute cwd up to 4096 characters, and a state dir called sessions", () => {
    expect(claudeSource.detect(ok, "/home/me/.claude/sessions", 7)).toEqual({ family: "claude", stateDir: "/home/me/.claude/sessions", pid: 7, sessionId: SID, cwd: "/work/project" });
    expect(claudeSource.detect({ ...ok, sessionId: "not-a-uuid" }, "/x/sessions", 7)).toBeUndefined();
    expect(claudeSource.detect({ ...ok, cwd: "relative/dir" }, "/x/sessions", 7)).toBeUndefined();
    expect(claudeSource.detect({ ...ok, cwd: `/${"a".repeat(4096)}` }, "/x/sessions", 7)).toBeUndefined();
    expect(claudeSource.detect(ok, "/x/state", 7)).toBeUndefined();
    expect(claudeSource.detect({ ...ok, sessionId: 5 }, "/x/sessions", 7)).toBeUndefined();
  });
});

/** An in-memory filesystem: paths to entries; every call is recorded. */
function fakeFs(entries: Record<string, Partial<FileStat> & { link?: string }>, o: { uid?: number; dirs?: Record<string, string[]>; real?: Record<string, string> } = {}) {
  const calls: string[] = [];
  const io: ReplyIO = {
    uid: o.uid ?? 1000,
    realpath: async (p) => { calls.push(`realpath ${p}`); const r = o.real?.[p] ?? p; if (!(p in entries) && !o.real?.[p] && !p.startsWith("/home")) throw new Error("ENOENT"); return r; },
    lstat: async (p) => { calls.push(`lstat ${p}`); const e = entries[p]; return e ? { file: false, dir: false, symlink: false, uid: o.uid ?? 1000, ...e } : undefined; },
    readdir: async (p) => { calls.push(`readdir ${p}`); return o.dirs?.[p] ?? []; },
    open: async (p) => { calls.push(`open ${p}`); return undefined; },
  };
  return { io, calls };
}
const REF: ProviderRef = { family: "claude", stateDir: "/home/me/.claude/sessions", pid: 7, sessionId: SID, cwd: "/work/project" };
const ROOT = "/home/me/.claude/projects";
const FILE = (slug: string) => `${ROOT}/${slug}/${SID}.jsonl`;

describe("locate", () => {
  it("finds <config>/projects/<slug(cwd)>/<sessionId>.jsonl", async () => {
    const f = fakeFs({ [ROOT]: { dir: true }, [`${ROOT}/-work-project`]: { dir: true }, [FILE("-work-project")]: { file: true } });
    expect(await claudeSource.locate(REF, f.io)).toEqual({ path: FILE("-work-project"), root: ROOT });
  });
  it("tries the real path of a cwd that is a symlink, then the macOS /tmp and /var aliases", async () => {
    const real = fakeFs({ [ROOT]: { dir: true }, [`${ROOT}/-real-place`]: { dir: true }, [FILE("-real-place")]: { file: true } }, { real: { "/work/project": "/real/place" } });
    expect(await claudeSource.locate(REF, real.io)).toMatchObject({ path: FILE("-real-place") });
    const mac = fakeFs({ [ROOT]: { dir: true }, [`${ROOT}/-private-tmp-p`]: { dir: true }, [FILE("-private-tmp-p")]: { file: true } });
    expect(await claudeSource.locate({ ...REF, cwd: "/tmp/p" }, mac.io)).toMatchObject({ path: FILE("-private-tmp-p") });
  });
  it("with no candidate, ONE readdir of the projects root finds exactly one <entry>/<sessionId>.jsonl (a long path Claude shortened)", async () => {
    const f = fakeFs({ [ROOT]: { dir: true }, [`${ROOT}/short-name`]: { dir: true }, [FILE("short-name")]: { file: true }, [`${ROOT}/other`]: { dir: true } }, { dirs: { [ROOT]: ["other", "short-name"] } });
    expect(await claudeSource.locate(REF, f.io)).toMatchObject({ path: FILE("short-name") });
    expect(f.calls.filter((c) => c.startsWith("readdir"))).toHaveLength(1);
  });
  it("zero or two scan hits is not_found; a scan hit that is a symlinked directory or file does not count", async () => {
    const two = fakeFs({ [ROOT]: { dir: true }, [`${ROOT}/a`]: { dir: true }, [`${ROOT}/b`]: { dir: true }, [FILE("a")]: { file: true }, [FILE("b")]: { file: true } }, { dirs: { [ROOT]: ["a", "b"] } });
    expect(await claudeSource.locate(REF, two.io)).toEqual({ reason: "not_found" });
    const none = fakeFs({ [ROOT]: { dir: true } }, { dirs: { [ROOT]: [] } });
    expect(await claudeSource.locate(REF, none.io)).toEqual({ reason: "not_found" });
    const links = fakeFs({ [ROOT]: { dir: true }, [`${ROOT}/a`]: { symlink: true }, [`${ROOT}/b`]: { dir: true }, [FILE("b")]: { symlink: true } }, { dirs: { [ROOT]: ["a", "b"] } });
    expect(await claudeSource.locate(REF, links.io)).toEqual({ reason: "not_found" });
  });
  it("a symlinked slug directory or transcript file is refused with its reason", async () => {
    const dirLink = fakeFs({ [ROOT]: { dir: true }, [`${ROOT}/-work-project`]: { symlink: true } });
    expect(await claudeSource.locate(REF, dirLink.io)).toEqual({ reason: "symlink" });
    const fileLink = fakeFs({ [ROOT]: { dir: true }, [`${ROOT}/-work-project`]: { dir: true }, [FILE("-work-project")]: { symlink: true } });
    expect(await claudeSource.locate(REF, fileLink.io)).toEqual({ reason: "symlink" });
  });
  it("the projects root must be a directory owned by this user", async () => {
    const foreign = fakeFs({ [ROOT]: { dir: true, uid: 0 }, [`${ROOT}/-work-project`]: { dir: true }, [FILE("-work-project")]: { file: true } });
    expect(await claudeSource.locate(REF, foreign.io)).toEqual({ reason: "foreign_owner" });
    const missing = fakeFs({});
    expect(await claudeSource.locate(REF, missing.io)).toEqual({ reason: "not_found" });
  });
  it("a path whose real path leaves the root is refused", async () => {
    const f = fakeFs({ [ROOT]: { dir: true }, [`${ROOT}/-work-project`]: { dir: true }, [FILE("-work-project")]: { file: true } }, { real: { [FILE("-work-project")]: "/elsewhere/x.jsonl" } });
    expect(await claudeSource.locate(REF, f.io)).toEqual({ reason: "outside_root" });
  });
  it("never looks in another config dir: every path stays under the state dir's own projects", async () => {
    const f = fakeFs({ [ROOT]: { dir: true } }, { dirs: { [ROOT]: [] } });
    await claudeSource.locate(REF, f.io);
    expect(f.calls.every((c) => c.includes("/home/me/.claude/projects") || c.includes("/work/project") || c.includes("/real"))).toBe(true);
  });
});

describe("reply: the anchor", () => {
  it("the first prompt at or after sentAt - 2 s whose collapsed text hashes to what was sent; the window runs to turn_duration", () => {
    const c: Ctx = { at: T - 100_000 };
    const lines = [...turn(c, "an older question", "an older answer"), ...(() => { c.at = T; return turn(c, "please   write\nthe report", "THE REPORT"); })()];
    expect(read(lines, "please write the report")).toEqual({ ok: true, text: "THE REPORT", closed: true });
  });
  it("identical text sent twice: each send reads its own turn (the first prompt at or after ITS sentAt)", () => {
    const c: Ctx = { at: T };
    const first = turn(c, "go on", "FIRST ANSWER");
    c.at = T + 60_000;
    const second = turn(c, "go on", "SECOND ANSWER");
    const lines = [...first, ...second];
    expect(read(lines, "go on", T)).toMatchObject({ ok: true, text: "FIRST ANSWER" });
    expect(read(lines, "go on", T + 60_000)).toMatchObject({ ok: true, text: "SECOND ANSWER" });
  });
  it("a prompt whose content is a list of text blocks is read (blocks joined by a space)", () => {
    const c: Ctx = { at: T };
    const lines = [prompt(c, [{ type: "text", text: "tell me" }, { type: "text", text: "a story" }]), assistant({ at: T + 1000 }, text("ONCE"), { stop: "end_turn" }), turnEnd({ at: T + 2000 })];
    expect(read(lines, "tell me a story")).toMatchObject({ ok: true, text: "ONCE" });
  });
  it("else the first prompt that contains the sent line's first words", () => {
    const c: Ctx = { at: T };
    const lines = turn(c, "write the quarterly report about the build farm (with a trailing note the sender did not type)", "REPORT");
    const r = claudeSource.reply(lines, { sentHash: "0".repeat(64), prefix: "write the quarterly report about", sentAt: T, sessionId: SID }, START);
    expect(r).toMatchObject({ ok: true, text: "REPORT" });
  });
  it("no matching prompt, or only older ones, is anchor_not_found", () => {
    const c: Ctx = { at: T - 600_000 };
    expect(read(turn(c, "something else", "x"), "write it")).toEqual({ ok: false, reason: "anchor_not_found" });
    expect(read(turn(c, "write it", "x"), "write it", T)).toEqual({ ok: false, reason: "anchor_not_found" });   // before sentAt - 2 s
  });
  it("a queued_command attachment is an anchor too, under the same rule, and its window runs to the same end", () => {
    const c: Ctx = { at: T - 5000 };
    const lines = [prompt(c, "long running job"), assistant({ at: T - 4000 }, text("working on the job"), { id: "a" }), queued({ at: T + 100 }, "also do this"), assistant({ at: T + 1000 }, text("DONE WITH BOTH"), { id: "b", stop: "end_turn" }), turnEnd({ at: T + 2000 })];
    expect(read(lines, "also do this")).toMatchObject({ ok: true, text: "DONE WITH BOTH", closed: true });
    const notPrompt = [queued({ at: T + 100 }, "x", { attachment: { type: "queued_command", commandMode: "bash", prompt: "x" } })];
    expect(read(notPrompt, "x")).toEqual({ ok: false, reason: "anchor_not_found" });
  });
  it("records of another sessionId and sidechain records are ignored, and so is a compact summary", () => {
    const c: Ctx = { at: T };
    const lines = [prompt({ at: T, sessionId: "99999999-9999-4999-8999-999999999999" }, "same words"), assistant({ at: T + 1, sessionId: "99999999-9999-4999-8999-999999999999" }, text("OTHER SESSION"), { stop: "end_turn" }),
      prompt(c, "same words"), assistant({ at: T + 500 }, text("SIDECHAIN"), { over: { isSidechain: true } }), compactSummary({ at: T + 600 }, "summary text"), assistant({ at: T + 1000 }, text("MINE"), { stop: "end_turn" }), turnEnd({ at: T + 2000 })];
    expect(read(lines, "same words")).toMatchObject({ ok: true, text: "MINE" });
  });
});

describe("reply: where the turn ends", () => {
  it("an interrupt marker ends the window, and so does the next prompt record", () => {
    const c: Ctx = { at: T };
    const interrupted = [prompt(c, "do a thing"), assistant({ at: T + 500 }, text("PARTIAL"), { id: "a" }), interrupt({ at: T + 900 })];
    expect(read(interrupted, "do a thing")).toMatchObject({ ok: true, text: "PARTIAL", closed: true });
    const next = [prompt(c, "do a thing"), assistant({ at: T + 500 }, text("HALF"), { id: "a" }), prompt({ at: T + 5000 }, "never mind")];
    expect(read(next, "do a thing")).toMatchObject({ ok: true, text: "HALF", closed: true });
  });
  it("no turn end by the end of the data: accepted only when the last assistant record says end_turn (not closed)", () => {
    const c: Ctx = { at: T };
    expect(read(turn(c, "hello", "FINE", { withEnd: false }), "hello")).toEqual({ ok: true, text: "FINE", closed: false });
    const c2: Ctx = { at: T };
    expect(read(turn(c2, "hello", "UNFINISHED", { withEnd: false, endTurn: false }), "hello")).toEqual({ ok: false, reason: "turn_end_not_written" });
  });
  it("an assistant record with stop_reason tool_use is not an end", () => {
    const c: Ctx = { at: T };
    const lines = [prompt(c, "hello"), assistant({ at: T + 1 }, toolUse("Read", { file_path: "x" }), { stop: "tool_use" })];
    expect(read(lines, "hello")).toEqual({ ok: false, reason: "turn_end_not_written" });
  });
});

describe("reply: which text", () => {
  it("only text blocks, in order: no thinking, no tool input, no tool output", () => {
    const c: Ctx = { at: T };
    const r = read(turn(c, "check the repo", "ALL GOOD", { tools: true }), "check the repo");
    expect(r).toEqual({ ok: true, text: "Let me look.\n\nALL GOOD", closed: true });
    expect(JSON.stringify(r)).not.toMatch(/PRIVATE THINKING|SECRET-TOOL/);
  });
  it("string content counts as text; API error records and non-assistant roles are skipped; duplicate uuids are read once", () => {
    const c: Ctx = { at: T };
    const dup = assistant({ at: T + 100 }, text("ONCE ONLY"), { id: "d" });
    const lines = [prompt(c, "say it"), assistant({ at: T + 50 }, "PLAIN STRING", { id: "s" }), assistant({ at: T + 60 }, text("API FAILURE TEXT"), { over: { isApiErrorMessage: true } }),
      assistant({ at: T + 70 }, text("WRONG ROLE"), { over: { message: { id: "r", role: "user", content: [text("WRONG ROLE")] } } }), dup, dup, turnEnd({ at: T + 500 })];
    expect(read(lines, "say it")).toEqual({ ok: true, text: "PLAIN STRING\n\nONCE ONLY", closed: true });
  });
  it("a window with no text is no_text", () => {
    const c: Ctx = { at: T };
    const lines = [prompt(c, "think"), assistant({ at: T + 1 }, thinking("hmm")), assistant({ at: T + 2 }, toolUse("Bash", { command: "ls" }), { stop: "tool_use" }), toolResult({ at: T + 3 }, "out"), turnEnd({ at: T + 4 })];
    expect(read(lines, "think")).toEqual({ ok: false, reason: "no_text" });
  });
  it("lines that are not JSON, or hold no record, are skipped; noise attachments never anchor", () => {
    const c: Ctx = { at: T };
    const lines = ["{not json \"user\"", noise({ at: T }), ...turn(c, "work", "OK")];
    expect(read(lines, "work")).toMatchObject({ ok: true, text: "OK" });
  });
});

describe("peek mode: the last finished reply", () => {
  it("the last closed turn, back to its prompt; turnInProgress when a prompt, queued_command or assistant record follows", () => {
    const c: Ctx = { at: T };
    const lines = [...turn(c, "one", "FIRST"), ...turn(c, "two", "SECOND")];
    expect(claudeSource.reply(lines, { sessionId: SID }, START)).toEqual({ ok: true, text: "SECOND", closed: true });
    for (const tail of [prompt({ at: T + 99_000 }, "three"), queued({ at: T + 99_000 }, "three"), assistant({ at: T + 99_000 }, text("streaming..."), { id: "z" })]) {
      expect(claudeSource.reply([...lines, tail], { sessionId: SID }, START)).toEqual({ ok: true, text: "SECOND", closed: true, turnInProgress: true });
    }
  });
  it("no finished turn in the data is anchor_not_found (the reader goes further back)", () => {
    const c: Ctx = { at: T };
    expect(claudeSource.reply([prompt(c, "just started")], { sessionId: SID }, START)).toEqual({ ok: false, reason: "anchor_not_found" });
  });
  it("tool-call turns read only text blocks in peek mode too", () => {
    const c: Ctx = { at: T };
    expect(claudeSource.reply(turn(c, "check", "DONE", { tools: true }), { sessionId: SID }, START)).toEqual({ ok: true, text: "Let me look.\n\nDONE", closed: true });
  });
});

describe("T2: an anchor in a partial window is not trusted until nothing earlier can match", () => {
  it("a first match with no earlier record in the window and the file's start not reached is anchor_not_found", () => {
    const c: Ctx = { at: T };
    const lines = turn(c, "go on", "ANSWER");
    expect(claudeSource.reply(lines, q("go on"), { reachedStart: false })).toEqual({ ok: false, reason: "anchor_not_found" });
    expect(claudeSource.reply(lines, q("go on"), { reachedStart: true })).toMatchObject({ ok: true, text: "ANSWER" });
    const withEarlier = [...turn({ at: T - 60_000 }, "before", "OLDER"), ...lines];   // a record dated before sentAt - 2 s proves nothing earlier can match
    expect(claudeSource.reply(withEarlier, q("go on"), { reachedStart: false })).toMatchObject({ ok: true, text: "ANSWER" });
  });
  it("the same text sent twice, the two prompts in different 1 MiB chunks: each send reads its OWN turn", async () => {
    const clk = { t: T }; const tr = fakeTranscripts(clk);
    const a: Ctx = { at: T };
    const first = turn(a, "go on", "FIRST ANSWER");
    const filler = Array.from({ length: 1300 }, () => JSON.stringify({ type: "attachment", sessionId: SID, attachment: { type: "hook", pad: "x".repeat(1000) } }));   // about 1.3 MiB, no record
    a.at = T + 60_000;
    const second = turn(a, "go on", "SECOND ANSWER");
    tr.append([...first, ...filler, ...second]);
    const deps = { io: tr.io, now: () => clk.t, sleep: async () => {}, sources: [claudeSource] };
    const ref: ProviderRef = { family: "claude", stateDir: "/state/sessions", pid: 7, sessionId: SID, cwd: "/work/project" };
    const one = await readProviderReply(ref, q("go on", T), deps);
    const two = await readProviderReply(ref, q("go on", T + 60_000), deps);
    expect(one).toMatchObject({ ok: true, text: "FIRST ANSWER" });
    expect(two).toMatchObject({ ok: true, text: "SECOND ANSWER" });
  });
});

describe("the last full reply never includes an interrupted turn", () => {
  it("prompt, text, interrupt, prompt, text, end: the reply is the second prompt's text only", () => {
    const c: Ctx = { at: T };
    const lines = [prompt(c, "first try"), assistant({ at: T + 100 }, text("INTERRUPTED PART"), { id: "a" }), interrupt({ at: T + 200 }), prompt({ at: T + 300 }, "second try"), assistant({ at: T + 400 }, text("REAL ANSWER"), { id: "b", stop: "end_turn" }), turnEnd({ at: T + 500 })];
    expect(claudeSource.reply(lines, { sessionId: SID }, START)).toEqual({ ok: true, text: "REAL ANSWER", closed: true });
  });
  it("with no prompt record in the turn, the first queued_command starts it", () => {
    const lines = [queued({ at: T }, "queued one"), assistant({ at: T + 100 }, text("FROM QUEUE"), { id: "a", stop: "end_turn" }), turnEnd({ at: T + 200 })];
    expect(claudeSource.reply(lines, { sessionId: SID }, START)).toMatchObject({ ok: true, text: "FROM QUEUE" });
  });
});

describe("locate and open: caps and swaps", () => {
  it("more than 5000 names in the projects directory is not_found, never a silent truncation", async () => {
    const names = Array.from({ length: 5001 }, (_, i) => `d${i}`);
    const f = fakeFs({ [ROOT]: { dir: true } }, { dirs: { [ROOT]: names } });
    expect(await claudeSource.locate(REF, f.io)).toEqual({ reason: "not_found" });
    expect(f.calls.filter((c) => c.startsWith("lstat")).length).toBeLessThan(10);   // nothing was scanned
  });
  it("a path that resolves outside the root after the open is refused", async () => {
    const clk = { t: T }; const tr = fakeTranscripts(clk);
    tr.append(turn({ at: T }, "hello", "HI"));
    let n = 0;
    const io: ReplyIO = { ...tr.io, realpath: async (p) => (p.endsWith(".jsonl") && ++n > 1 ? "/elsewhere/x.jsonl" : tr.io.realpath(p)) };
    const ref: ProviderRef = { family: "claude", stateDir: "/state/sessions", pid: 7, sessionId: SID, cwd: "/work/project" };
    expect(await readProviderReply(ref, q("hello", T), { io, now: () => 0, sleep: async () => {}, sources: [claudeSource] })).toEqual({ ok: false, reason: "outside_root" });
  });
});
