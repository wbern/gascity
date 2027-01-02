// Recap S4 (gcw-48dp7): `earlier_unheard` on latest_reply, read_more and wait_for_reply, behind GC_MCP_RECAP_BEFORE_REPLY. Every test names its timeline (the clock is T0, ago = before T0).
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RecapMarks } from "../src/recap-marks.js";
import { replyId } from "../src/voice.js";
import { clean } from "../src/text.js";
import { a, cleanWorld, H, iso, MIN, OWNER, SESSION, T0, u, world, type T, type WorldOpts } from "./fixtures/recap-s4-world.js";

afterEach(cleanWorld);
const own = (): T[] => [u("status?", T0 - 10 * MIN), a("Let me check.", T0 - 9 * MIN), a("All green now.", T0 - 5 * MIN)];
/** Worked 5 h and 4 h ago, never heard; then the person sent 10 min ago, the agent said "Let me check." and answered. */
const flow = (): T[] => [a("Old news.", T0 - 7 * H), a("Started the migration.", T0 - 5 * H), a("Migration paused on a lock.", T0 - 4 * H), ...own()];
const opts = (o: WorldOpts = {}): WorldOpts => ({ turns: flow(), on: true, markAgo: 6 * H, ...o });
const TOOLS = ["latest_reply", "read_more", "wait_for_reply"] as const;
type Tool = (typeof TOOLS)[number];
async function call(w: ReturnType<typeof world>, tool: Tool, extra: Record<string, unknown> = {}, client = OWNER) {
  if (tool === "wait_for_reply") return w.tool(tool, client).handler({ handle: w.send(10 * MIN), max_seconds: 1, ...extra });
  return w.tool(tool, client).handler({ session: "devops", ...(tool === "read_more" ? { offset: 0 } : {}), ...extra });
}
const field = (r: { structured: unknown }) => (r.structured as Record<string, any>).earlier_unheard;
const texts = (r: { structured: unknown }) => (field(r)?.words ?? []).map((x: { text: string }) => x.text);

describe.each(TOOLS)("%s", (tool) => {
  it("mark 6 h old, worked 5 h and 4 h ago, sent 10 min ago, 'Let me check', answered: both earlier turns, newest first; the reply and its text unchanged", async () => {
    const on = await call(world(opts()), tool);
    const off = await call(world(opts({ on: false })), tool);
    expect(texts(on)).toEqual(["Migration paused on a lock.", "Started the migration."]);
    expect(field(on)).toMatchObject({ since: iso(T0 - 6 * H), turns: 2, untrusted: true });
    expect(field(on).turns_at_least).toBeUndefined();
    expect(on.text).toBe(off.text);
    const { earlier_unheard: _e, ...rest } = on.structured as Record<string, unknown>;
    expect(rest).toEqual(off.structured);
    expect(field(off)).toBeUndefined();
  });
  it("send, 'Let me check', answer, and nothing before the send since the mark: no field (the reply's own turn is not earlier work)", async () => {
    expect(field(await call(world(opts({ turns: own() })), tool))).toBeUndefined();
  });
  it("worked 1 h ago, then send, 'Let me check', answer: only the work from before the send", async () => {
    const r = await call(world(opts({ turns: [a("Rebased the branch.", T0 - H), ...own()] })), tool);
    expect(texts(r)).toEqual(["Rebased the branch."]);
    expect(field(r)).toMatchObject({ turns: 1 });
  });
  it("mark 90 min old, the agent worked 80 min ago (after the mark): absent, under 2 hours", async () => {
    expect(field(await call(world(opts({ turns: [a("Worked after the mark.", T0 - 80 * MIN), ...own()], markAgo: 90 * MIN })), tool))).toBeUndefined();
  });
  it("mark 3 h old but the agent said nothing since: absent", async () => {
    expect(field(await call(world(opts({ markAgo: 3 * H })), tool))).toBeUndefined();
  });
  it("no mark, away since 6 h ago: from the start of the absence", async () => {
    const r = await call(world(opts({ markAgo: undefined, absenceAgo: 6 * H })), tool);
    expect(texts(r)).toEqual(["Migration paused on a lock.", "Started the migration."]);
  });
  it("no mark and no absence on record: absent", async () => {
    expect(field(await call(world(opts({ markAgo: undefined })), tool))).toBeUndefined();
  });
  it("switch on at recap level 1 or 0 (no marks): absent", async () => {
    for (const level of [0, 1]) expect(field(await call(world(opts({ level })), tool))).toBeUndefined();
  });
  it("a confirmed catch_up 1 h ago with a 3 h old mark: only the turns after the bookmark", async () => {
    const turns = [a("Old news.", T0 - 4 * H), a("Migration paused on a lock.", T0 - 2.5 * H), a("Lock released, retrying.", T0 - 30 * MIN), ...own()];
    const r = await call(world(opts({ turns, markAgo: 3 * H, bookmark: true, bookmarkAgo: H })), tool);
    expect(texts(r)).toEqual(["Lock released, retrying."]);
    expect(field(r).since).toBe(iso(T0 - H));
  });
  it("a recap given but not confirmed does not count as the bookmark", async () => {
    const r = await call(world(opts({ markAgo: 6 * H, bookmark: true, bookmarkAgo: H, bookmarkUnconfirmed: true })), tool);
    expect(texts(r)).toEqual(["Migration paused on a lock.", "Started the migration."]);
  });
  it("read twice in a row: the second read, a minute later, has no field (the mark moved to the reply)", async () => {
    const w = world(opts());
    expect(field(await call(w, tool))).toBeDefined();
    w.clock.t += MIN;
    expect(field(await call(w, tool))).toBeUndefined();
    expect(w.heardAt()).toBe(T0 - 5 * MIN);
  });
  it("two apps of one owner: read in the first, not repeated in the second", async () => {
    const w = world(opts({ alsoOwner: ["app-2"] }));
    expect(field(await call(w, tool, {}, OWNER))).toBeDefined();
    expect(field(await call(w, tool, {}, "app-2"))).toBeUndefined();
  });
  it("after a restart (new marks over the same file) it is not repeated", async () => {
    const w = world(opts());
    w.clock.t += 2 * MIN;   // marks coalesce writes within a minute: the restart case is the one after the next save
    expect(field(await call(w, tool))).toBeDefined();
    const again = new RecapMarks({ file: path.join(w.dir, "recap-marks.json"), ownerIds: [OWNER], now: () => w.clock.t });
    const r = await w.tool(tool, OWNER, { ...w.deps(), recapMarks: again }).handler(tool === "wait_for_reply" ? { handle: w.send(10 * MIN, 2), max_seconds: 1 } : { session: "devops", ...(tool === "read_more" ? { offset: 0 } : {}) });
    expect(field(r)).toBeUndefined();
  });
  it("two reads overlapping before either mark moved: both carry it (a lost result must not lose the fact)", async () => {
    const w = world(opts());
    const [x, y] = await Promise.all([call(w, tool), call(w, tool)]);
    expect(texts(x)).toHaveLength(2);
    expect(texts(y)).toHaveLength(2);
  });
  it("the transcript segment starts 4.5 h ago, after a 6 h old mark: turns_at_least, never a count, with more", async () => {
    const r = await call(world(opts({ segmentStart: T0 - 4.5 * H })), tool);
    expect(texts(r)).toEqual(["Migration paused on a lock."]);
    expect(field(r)).toMatchObject({ turns: 1, turns_at_least: true, more: { tool: "read_session", arguments: { session: SESSION } } });
  });
  it("one transcript request, as without the switch", async () => {
    const on = world(opts()), off = world(opts({ on: false }));
    await call(on, tool); await call(off, tool);
    expect(on.transcriptGets()).toBe(off.transcriptGets());
    if (tool !== "wait_for_reply") expect(on.transcriptGets()).toBe(1);
  });
  it("the server clock is a minute either side of the 2 h gate: 1 min short is absent, 1 min over is present; the words use transcript times", async () => {
    const turns = [a("Worked earlier.", T0 - 2 * H - 30 * MIN), ...own()];
    expect(field(await call(world(opts({ turns: [a("Worked after.", T0 - 100 * MIN), ...own()], markAgo: 2 * H - MIN })), tool))).toBeUndefined();
    const r = await call(world(opts({ turns, markAgo: 2 * H + MIN })), tool);
    expect(texts(r)).toEqual([]);   // the turn is older than the mark: nothing unheard
    const r2 = await call(world(opts({ turns: [a("Worked just after the mark.", T0 - 2 * H), ...own()], markAgo: 2 * H + MIN })), tool);
    expect(texts(r2)).toEqual(["Worked just after the mark."]);
  });
  it("the agent's words are redacted, paths shortened, untrusted", async () => {
    const turns = [a("Edited /home/alice/secret-project/src/main.ts with token sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefgh.", T0 - 4 * H), ...own()];
    const r = await call(world(opts({ turns })), tool);
    expect(texts(r)[0]).toContain("main.ts");
    expect(texts(r)[0]).not.toContain("/home/alice");
    expect(texts(r)[0]).not.toContain("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
    expect(field(r).untrusted).toBe(true);
  });
  it("a read-denied agent: the reply is refused, with no field and no count", async () => {
    const r = await call(world(opts({ deps: { readDeny: ["devops"] } })), tool);
    expect(JSON.stringify(r)).not.toContain("earlier_unheard");
    expect(JSON.stringify(r)).not.toContain("Migration paused");
  });
  it("a failed transcript read gives no field", async () => {
    const w = world(opts({ failTranscript: true }));
    const r = await call(w, tool).catch((e) => ({ structured: { error: String(e) } }));
    expect(field(r)).toBeUndefined();
  });
  it("a conversation the supervisor could not read (terminal preview) gives no field", async () => {
    expect(field(await call(world(opts({ unavailable: true })), tool))).toBeUndefined();
  });
  it("a long unheard backlog: whole turns up to 3,000 characters, oldest left out, more says so", async () => {
    const big = (n: number, ago: number): T => a(`Step ${n}: ` + "x".repeat(1200), T0 - ago);
    const r = await call(world(opts({ turns: [big(1, 5 * H), big(2, 4 * H), big(3, 3 * H), ...own()] })), tool);
    expect(texts(r).map((t: string) => t.slice(0, 7))).toEqual(["Step 3:", "Step 2:"]);
    expect(field(r)).toMatchObject({ turns: 3, more: { tool: "read_session" } });
  });
  it("above 24 KB of structured the reply stays whole and the field gives way to {since, turns, words: [], more}", async () => {
    if (tool === "wait_for_reply") return;   // a wait speaks a short page: its structured result cannot reach 24 KB
    const w = world(opts({ turns: [a("Unheard work.", T0 - 4 * H), ...own().slice(0, 2), a("世".repeat(9000), T0 - 5 * MIN)] }));
    const r = await call(w, tool, { mode: "chat", max_chars: 8000 });
    const s = r.structured as Record<string, any>;
    expect(s.page.length).toBeGreaterThan(7000);
    expect(field(r)).toMatchObject({ since: iso(T0 - 6 * H), turns: 1, words: [], more: { tool: "read_session" } });
    expect(Object.keys(field(r)).length).toBeLessThanOrEqual(6);
  });
});

describe.each(TOOLS)("%s: the field's own 6,144-byte limit", (tool) => {
  it("three unheard turns of 2,700 bytes each (900 three-byte characters): the oldest give way first, turns still says 3, more points at read_session", async () => {
    const big = (n: number, ago: number): T => a(`${n}`.repeat(1) + "世".repeat(900), T0 - ago);
    const r = await call(world(opts({ turns: [big(1, 5 * H), big(2, 4 * H), big(3, 3 * H), ...own()] })), tool);
    expect(texts(r).map((t: string) => t[0])).toEqual(["3", "2"]);
    expect(field(r)).toMatchObject({ turns: 3, more: { tool: "read_session" } });
    expect(Buffer.byteLength(JSON.stringify(field(r)))).toBeLessThanOrEqual(6144);
  });
});

describe("the reply flow of wait_for_reply", () => {
  it("a wait that polls: what the agent wrote before the wait's first read is seen, and the field lands on the answer", async () => {
    const w = world(opts({ turnState: "running" }));
    const h = w.send(10 * MIN);
    const r0 = await w.tool("wait_for_reply").handler({ handle: h, max_seconds: 1 });
    expect(field(r0)).toBeUndefined();   // progress, not the answer
    w.state.turnState = "ended";
    const r1 = await w.tool("wait_for_reply").handler({ handle: h, max_seconds: 1 });
    expect(texts(r1)).toEqual(["Migration paused on a lock.", "Started the migration."]);
  });
  it("a finished wait as the Tasks path carries it holds the field once", async () => {
    const w = world(opts());
    const r = await w.tool("wait_for_reply").handler({ handle: w.send(10 * MIN), max_seconds: 1 });
    const t = w.asTask(r);
    expect(t.blocks.filter((b) => b.text.includes("earlier_unheard"))).toHaveLength(1);
    expect(t.outcome.state).toBe("completed");
  });
});

describe("read_more on a reply read in parts", () => {
  it("only the first page carries the field", async () => {
    const long = a("word ".repeat(1500), T0 - 5 * MIN);
    const w = world(opts({ turns: [a("Unheard.", T0 - 4 * H), u("status?", T0 - 10 * MIN), long] }));
    const first = await w.tool("latest_reply").handler({ session: "devops" });
    expect(field(first)).toBeDefined();
    const next = await w.tool("read_more").handler({ session: "devops", offset: (first.structured as any).next_offset, reply_id: (first.structured as any).reply_id });
    expect(field(next)).toBeUndefined();
  });
});

describe("pacing one: an earlier answer that is among the words", () => {
  it("the matching word carries earlier_answer: true; nothing is marked seen", async () => {
    const turns = flow();
    const id = replyId(iso(T0 - 4 * H), clean("Migration paused on a lock."));
    const seen: string[] = [];
    const item = { id: `answered:h0`, kind: "answered", agent: "devops", session: SESSION, handle: "h0", since: T0 - 4 * H, ref: id };
    const store = { enabled: true, unseen: () => [item], markSeen: (i: string) => { seen.push(i); return true; }, retireSession: () => undefined, peekRetired: () => [], clearRetired: () => undefined };
    const w = world(opts({ turns, deps: { noticeStore: store as never } }));
    const r = await call(w, "latest_reply");
    expect(field(r).words.map((x: any) => [x.text, x.earlier_answer])).toEqual([["Migration paused on a lock.", true], ["Started the migration.", undefined]]);
    expect(seen).toEqual([]);
  });
});

describe("a boundary the transcript does not show", () => {
  it.each(TOOLS)("%s: the send is known but the person's message is not in the transcript: the send bounds the words", async (tool) => {
    const turns = [a("Old news.", T0 - 7 * H), a("Started the migration.", T0 - 5 * H), a("Let me check.", T0 - 9 * MIN), a("All green now.", T0 - 5 * MIN)];
    const w = world(opts({ turns }));
    if (tool !== "wait_for_reply") w.send(10 * MIN);
    const r = await (tool === "wait_for_reply" ? call(w, tool) : w.tool(tool).handler({ session: "devops", ...(tool === "read_more" ? { offset: 0 } : {}) }));
    expect(texts(r)).toEqual(["Started the migration."]);
  });
  it.each(["latest_reply", "read_more"] as const)("%s: no send on record and no message of the person's before the reply: the reply's own turn cannot be told apart, so no field", async (tool) => {
    const turns = [a("Old news.", T0 - 7 * H), a("Started the migration.", T0 - 5 * H), a("All green now.", T0 - 5 * MIN)];
    const w = world(opts({ turns }));
    const r = await w.tool(tool).handler({ session: "devops", ...(tool === "read_more" ? { offset: 0 } : {}) });
    expect(field(r)).toBeUndefined();
  });
  it("a wait that reads twice (the turn ends on its second poll): the first read, not the anchored one, gives the words", async () => {
    const w = world(opts({ turnState: "running", endTurnAfterSleeps: 1 }));
    const r = await w.tool("wait_for_reply").handler({ handle: w.send(10 * MIN), max_seconds: 10 });
    expect(w.structured(r).polls).toBeGreaterThan(1);
    expect(texts(r)).toEqual(["Migration paused on a lock.", "Started the migration."]);
  });
});

describe("the mark and the wait's progress text", () => {
  it("switch on: progress text of a running wait does not move the mark (the unheard work before the send is still to come)", async () => {
    const w = world(opts({ turnState: "running" }));
    await w.tool("wait_for_reply").handler({ handle: w.send(10 * MIN), max_seconds: 1 });
    expect(w.heardAt()).toBe(T0 - 6 * H);
  });
  it("switch off: the same progress text moves the mark as it always did", async () => {
    const w = world(opts({ turnState: "running", on: false }));
    await w.tool("wait_for_reply").handler({ handle: w.send(10 * MIN), max_seconds: 1 });
    expect(w.heardAt()).toBe(T0 - 5 * MIN);
  });
  it("a send dated after the wait's first read (clock skew), its message not in the log yet: the send is the boundary, turns_at_least, never a full count", async () => {
    const turns = [a("Old news.", T0 - 7 * H), a("Unheard work.", T0 - 5 * H), a("All green now.", T0 + 6 * MIN)];
    const w = world(opts({ turns }));
    const h = w.markers.restore(OWNER, SESSION, T0 + 5 * MIN, "h00000000-0000-4000-8000-000000000009");
    const r = await w.tool("wait_for_reply").handler({ handle: h, max_seconds: 1 });
    expect(field(r)).toMatchObject({ turns: 1, turns_at_least: true, more: { tool: "read_session" } });
  });
});
