// Pacing A, second review B1-B12: each test fails on 9792145dcf and has its timeline in its name.
import { afterEach, describe, expect, it } from "vitest";
import { cleanWorlds, noticeWorld, CLAUDE, GPT, DEVOPS, ARCH } from "./fixtures/notice-world.js";
import { cleanup, harness, OWNER, OWNER_CLIENT } from "./fixtures/catch-up-harness.js";
import { NOW } from "./fixtures/catch-up-city.js";
import { answeredId, needsYouId, NoticeStore, NOTICE_RANK } from "../src/notice-state.js";
import { saidIds, withSaid } from "../src/catch-up-said.js";
import { MentionLedger, NOTE_GAP_MS, NOTE_MAX, entriesOf, noLongerSentence } from "../src/notice-pacing.js";
import { attachPaced, withLedgerFeed } from "../src/notice-paced-hook.js";
import { SendMarkers } from "../src/reply-state.js";
import { SPOKEN_MAX } from "../src/target.js";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";

afterEach(() => { cleanWorlds(); cleanup(); });
const TTL = 11_000, QUIET = 11 * 60_000;
const mk = (o: { ambient?: string[]; deps?: Record<string, unknown> } = {}) => noticeWorld({ ...o, deps: { noticePacing: "one", ...o.deps } });
type W = ReturnType<typeof mk>;
const uw = (att: any) => att?.structured.updates_waiting;
const names = (att: any): string[] => (uw(att)?.agents ?? []).map((a: any) => a.agent);
const asking = (w: W, session: string, name: string, n: number, summary = "SECRET-Q?") => {
  const h = w.send(session);
  w.store.upsert({ id: needsYouId(n), kind: "needs_you", rank: NOTICE_RANK.needs_you, agent: name, session, handle: h, since: w.now() + n, ref: `req-${n}`, summary, options: ["a"], untrusted: true }, w.now() + 86_400_000);
  return h;
};
const answered = (w: W, session: string, agent: string, since = 5) => { const h = w.send(session); w.store.upsert({ id: answeredId(h), kind: "answered", rank: 1, agent, session, handle: h, since: w.now() + since, ref: "abcdef012345", summary: "s", untrusted: true }, w.now() + 86_400_000); return h; };
const refreshArgs = [{ client: "app", principal: CLAUDE, scopes: [] }, [CLAUDE, GPT]] as const;

describe("B1 ambient news survives a call gap under one", () => {
  it("devops asks, the note says blocked, eleven quiet minutes: the next result says it again and whos_next delivers it", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000);
    w.pending(DEVOPS, "sess-d");
    expect((await w.call()).att!.note).toContain("devops is blocked");
    w.advance(QUIET);
    const again = await w.call();
    expect(again.att!.note).toContain("devops is blocked");
    expect((await w.real("whos_next", {})).text).toBe("devops has a question.");
  });
  it("mail and closed work from before the gap are still delivered after it", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000);
    w.mail(ARCH); w.closeBead(DEVOPS);
    expect((await w.call()).att).toBeDefined();   // the look turned them into items
    w.advance(QUIET);
    const next = await w.real("whos_next", {});
    expect(next.text).toMatch(/^architect mailed you\./);
    expect((await w.real("whos_next", {})).text).toMatch(/devops closed/);
  });
  it("a question answered during the gap is never called blocked, in the note or by whos_next", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000);
    w.pending(DEVOPS, "sess-d");
    expect((await w.call()).att!.note).toContain("devops is blocked");
    w.advance(QUIET); w.cleared(DEVOPS, "sess-d"); w.advance(1_000);
    const { att } = await w.call();
    expect(JSON.stringify(att ?? {})).not.toMatch(/blocked/);
    const next = await w.real("whos_next", {});
    expect(next.text).not.toMatch(/question|blocked/);
  });
  it("the read that would confirm a kept question fails: it is not mentioned, and whos_next says it cannot confirm", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000);
    w.pending(DEVOPS, "sess-d");
    expect((await w.call()).att).toBeDefined();
    w.advance(QUIET); w.flags.failEvents = true;
    expect(JSON.stringify((await w.call()).att ?? {})).not.toMatch(/devops/);
    const next = await w.real("whos_next", {});
    expect(next.text).toBe("I cannot confirm whether devops still has a question.");
    expect((next.structured as any).cannot_confirm).toEqual(["devops"]);
  });
  it("events from before the new call that were never items stay out (a question asked and cleared before the call)", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    w.pending(DEVOPS, "sess-old"); w.closeBead(DEVOPS);
    w.advance(QUIET);
    await w.call(); w.advance(1_000);
    expect((await w.real("whos_next", {})).text).toBe("Nothing is waiting.");
  });
  it("inline still clears ambient items at a call gap", async () => {
    const w = noticeWorld({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000);
    w.mail(ARCH); w.advance(QUIET);
    expect((await w.real("whos_next", {})).text).toBe("Nothing is waiting.");
  });
});

describe("B2 an undelivered update survives a ledger reset", () => {
  it("three sends to luna, the first two answers mentioned and unheard, eleven quiet minutes: the first answer is still there, and mentioned again", async () => {
    const w = mk();
    const h1 = w.send("s1"); w.reply("s1", "R1."); expect((await w.call()).att).toBeDefined();
    w.advance(TTL); w.send("s1"); w.reply("s1", "R2."); w.advance(TTL); await w.call();
    w.advance(QUIET); w.send("s1"); w.advance(TTL);
    const { att } = await w.call();
    expect(w.store.get(answeredId(h1))).toBeDefined();
    expect(names(att)).toEqual(["luna"]);
    expect(uw(att).agents[0].new).toBe(true);   // protected, not told
  });
  it("a clock that steps back an hour keeps them protected too", async () => {
    const w = mk();
    const h1 = w.send("s1"); w.reply("s1", "R1."); expect((await w.call()).att).toBeDefined();
    w.advance(TTL); w.send("s1"); w.reply("s1", "R2."); w.advance(TTL); await w.call();
    w.advance(-3_600_000); w.send("s1"); w.advance(TTL); await w.call();
    expect(w.store.get(answeredId(h1))).toBeDefined();
  });
});

describe("B3 catch_up feed: the real catch_up at every level, voice and text", () => {
  const PENDING = { pending: [{ session_id: "s-w3", request_id: "req-2", kind: "question" }], detail: { "s-w3": { state: "active" } }, sessionPending: { "s-w3": { request_id: "req-2", kind: "question", prompt: "Which branch?", options: ["main", "dev"] } } };
  function setup(level: number, items: [string, string, "needs_you" | "answered"][] = [["s-w3", "ops/worker-3", "needs_you"]]) {
    const now = NOW.getTime(); const markers = new SendMarkers({ now: () => now });
    const store = new NoticeStore({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "b3-")), "n.json"), now: () => now });
    const ledger = new MentionLedger({ now: () => now });
    items.forEach(([s, a, k], n) => { const h = markers.create(OWNER_CLIENT, s, now - 60_000); store.upsert({ id: k === "needs_you" ? needsYouId(n + 1) : answeredId(h), kind: k, rank: k === "needs_you" ? 0 : 1, agent: a.replace("/", " slash "), session: s, handle: h, since: now - 5000 + n, ref: k === "needs_you" ? `req-${n + 2}` : "abcdef012345", summary: "S", untrusted: true }, now + 86_400_000); });
    const h = harness({ ...PENDING, deps: { recapLevel: level, noticeStore: store, markers, noticeLedger: ledger, noticePacing: "one", noticeRefresher: { refresh: async () => {}, invalidate: () => {} } as any, scopeOf: (c: string) => [c] } });
    return { h, next: () => attachPaced(h.deps(), OWNER, { name: "city_status" }, {}, { text: "ok", structured: { ok: true } }) };
  }
  for (const level of [0, 1, 2]) for (const format of ["voice", "text"] as const) {
    it(`level ${level}, ${format}: catch_up says worker-3 has a question, and the next result does not say worker-3 is blocked`, async () => {
      const x = setup(level);
      const r = await x.h.bare({ format });
      expect(r.text.toLowerCase()).toMatch(/worker.?3/);
      expect(await x.next()).toBeUndefined();
    });
  }
  it("an ambient question of the session catch_up listed is told too", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000); w.pending(DEVOPS, "sess-d"); w.advance(TTL);
    await w.call({ structured: { ok: true, error: true } });   // the ambient look, no note
    await withLedgerFeed([{ name: "catch_up", handler: async () => withSaid({ text: "devops is waiting for input", structured: {} }, ["pending:sess-d"]) } as any], w.d, { client: "app", principal: CLAUDE, scopes: ["gc:read"] })[0].handler({});
    expect(JSON.stringify((await w.call()).att ?? {})).not.toMatch(/blocked/);
  });
});

describe("B4 catch_up feed: only what was really said", () => {
  it("a voice answer that dropped two of three long-named agents: the dropped ones are still new to the next result", async () => {
    const now = NOW.getTime(); const markers = new SendMarkers({ now: () => now });
    const store = new NoticeStore({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "b4-")), "n.json"), now: () => now });
    const ledger = new MentionLedger({ now: () => now });
    const agents: [string, string][] = [["s-w3", "operations-platform-engineering/worker-number-three"], ["s-w2", "operations-platform-engineering/worker-number-two"], ["s-w4", "operations-platform-engineering/worker-number-four"], ["s-w5", "operations-platform-engineering/worker-number-five"]];
    agents.forEach(([s, a], n) => { const h = markers.create(OWNER_CLIENT, s, now - 60_000); store.upsert({ id: answeredId(h), kind: "answered", rank: 1, agent: a.replace(/\//g, " slash "), session: s, handle: h, since: now - 5000 + n, ref: "abcdef012345", summary: "S", untrusted: true }, now + 86_400_000); });
    const h = harness({ deps: { recapLevel: 0, noticeStore: store, markers, noticeLedger: ledger, noticePacing: "one", noticeRefresher: { refresh: async () => {}, invalidate: () => {} } as any, scopeOf: (c: string) => [c] } });
    const r = await h.bare({ format: "voice" });
    const said = (saidIds(r) ?? []).filter((x) => x.startsWith("notice:"));   // what the voice answer really spoke
    const note = await attachPaced(h.deps(), OWNER, { name: "city_status" }, {}, { text: "ok", structured: { ok: true } });
    const newNames = (uw(note)?.agents ?? []).filter((a: any) => a.new).length;
    expect(said.length).toBeLessThan(agents.length);   // the voice answer really dropped some
    expect(newNames).toBe(agents.length - said.length);   // and exactly those are still news
  });
});

describe("B5 a closed session's question has no answer to read", () => {
  it("iris's question mentioned, her session closes: no_longer_waiting says iris and session_closed does not; whos_next does not say an answer can be read", async () => {
    const w = mk();
    asking(w, "s4", "iris", 1);
    expect((await w.call()).att).toBeDefined();
    w.store.retireSession("s4");
    w.send("s3"); w.reply("s3", "C."); w.advance(NOTE_GAP_MS + TTL);
    const { att } = await w.call();
    expect(uw(att).no_longer_waiting).toEqual(["iris"]);
    expect(uw(att).session_closed).toBeUndefined();
    const w2 = mk();
    asking(w2, "s4", "iris", 1); await w2.call(); w2.store.retireSession("s4");
    expect((await w2.real("whos_next", {})).text).toBe("Nothing is waiting. iris is no longer waiting.");
  });
});

describe("B6 the agent this result is about is waiting", () => {
  it("iris's question replaced and the next result is about iris while luna is new: iris is not no longer waiting", async () => {
    const w = mk();
    const h = asking(w, "s4", "iris", 1);
    expect((await w.call()).att).toBeDefined();
    w.store.drop(needsYouId(1));
    w.store.upsert({ id: needsYouId(2), kind: "needs_you", rank: 0, agent: "iris", session: "s4", handle: h, since: w.now() + 9, ref: "req-2", summary: "Second?", untrusted: true }, w.now() + 86_400_000);
    w.send("s1"); w.reply("s1", "A."); w.advance(NOTE_GAP_MS + TTL);
    const { att } = await w.call({ structured: { ok: true, id: "s4" } });
    expect(names(att)).toEqual(["luna"]);
    expect(uw(att).no_longer_waiting).toBeUndefined();
  });
});

describe("B7 one agent is one entry", () => {
  it("a question and mail from devops: one entry, one name", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000); w.pending(DEVOPS, "sess-d"); w.mail(DEVOPS);
    const { att } = await w.call();
    expect(uw(att).agents_total).toBe(1);
    expect(att!.note).toBe("Updates waiting, not part of this answer: devops is blocked waiting on the user. Mention devops after this answer; one at a time on request (whos_next).");
    expect(uw(att).agents[0].kinds).toEqual(["question", "mail"]);
  });
});

describe("B8 names stay different and the last segment stays whole", () => {
  it("two polecats in two long rigs are named differently, each ending in polecat", () => {
    const e = entriesOf([
      { id: "a", kind: "answered", agent: "operations-platform-engineering-alpha slash polecat", session: "s1", since: 1 },
      { id: "b", kind: "answered", agent: "operations-platform-engineering-bravo slash polecat", session: "s2", since: 2 },
    ]);
    expect(new Set(e.map((x) => x.short)).size).toBe(2);
    for (const x of e) { expect(x.short.endsWith("polecat")).toBe(true); expect(x.short.length).toBeLessThanOrEqual(56); }
  });
});

describe("B9 repeats and misleading names", () => {
  it("whos_next names steve nine minutes and 48 seconds in, twelve seconds before his reminder: no reminder follows", async () => {
    const w = mk();
    w.send("s1"); w.send("s2"); w.reply("s1", "A."); w.reply("s2", "B.");
    expect((await w.call()).att).toBeDefined();
    for (let i = 0; i < 9; i++) { w.advance(60_000); await w.call(); }
    w.advance(48_000);
    await w.real("whos_next", {});   // luna is read out; steve is named in its tail
    w.advance(12_000);
    expect((await w.call()).att).toBeUndefined();
  });
  it("an ambient question is mentioned, the person messages that agent, and the same pending arrives as its needs_you item: it is not announced again", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000);
    const ev = w.pending(DEVOPS, "sess-d");
    expect((await w.call()).att!.note).toContain("devops is blocked");
    w.advance(TTL);
    const h = w.send("sess-d");
    w.store.upsert({ id: needsYouId(ev.seq), kind: "needs_you", rank: 0, agent: "devops", session: "sess-d", handle: h, since: w.now(), ref: "r1", summary: "SECRET-PROMPT?", untrusted: true }, w.now() + 86_400_000);
    expect((await w.call({ structured: { ok: true, id: "s9" } })).att).toBeUndefined();
  });
  it("web/polecat goes away while crm/polecat still waits: the agent that went is named by its qualified name", async () => {
    const w = mk();
    const hw = answered(w, "a1", "web slash polecat", 1);
    expect((await w.call()).att).toBeDefined();
    w.store.drop(answeredId(hw));
    answered(w, "a2", "crm slash polecat", 2);
    w.advance(NOTE_GAP_MS + TTL);
    const { att } = await w.call();
    expect(uw(att).no_longer_waiting).toEqual(["web slash polecat"]);
    expect(uw(att).no_longer_waiting).not.toContain("polecat");
  });
});

describe("B10 bounds", () => {
  it("four blocked agents with long clashing names: the note stays within its limit and leads with blocked names", async () => {
    const w = mk();
    ["operations-platform-engineering-alpha", "operations-platform-engineering-bravo", "operations-platform-engineering-charlie", "operations-platform-engineering-delta"].forEach((rig, i) => asking(w, `p${i}`, `${rig} slash polecat`, i + 1));
    const { att } = await w.call();
    expect(att!.note.length).toBeLessThanOrEqual(NOTE_MAX);
    expect(att!.note).toMatch(/blocked/);
    expect(att!.note).toMatch(/polecat/);
  });
  it("sixteen agents that went away: whos_next names at most three, counts the rest, and stays within the spoken limit", async () => {
    const w = mk();
    const key = MentionLedger.key([CLAUDE, GPT], CLAUDE);
    w.ledger!.touch(key);
    const ws = Array.from({ length: 16 }, (_, i) => ({ id: `answered:gone${i}`, kind: "answered" as const, agent: `agent-number-${i}`, session: `g${i}`, since: i }));
    w.ledger!.record(key, entriesOf(ws));
    const out = await w.real("whos_next", {});
    expect(out.text.length).toBeLessThanOrEqual(SPOKEN_MAX);
    expect(out.text).toMatch(/and 13 more are no longer waiting\./);
    expect(noLongerSentence(ws.map((x) => x.agent), []).length).toBeLessThan(140);
  });
  it("eight older entries and an earlier reply about this result's agent: what the note names is listed, with its read call", async () => {
    const w = mk();
    for (let i = 0; i < 8; i++) answered(w, `o${i}`, `agent${i}`, 1 + i);
    w.send("s1"); w.reply("s1", "SECRET-OLD."); w.advance(5_000); w.send("s1");
    const { att } = await w.call({ name: "send_to_session", isWrite: true, structured: { id: "s1", sent: true } });
    expect(att!.note).toMatch(/luna/);
    const e = uw(att).agents.find((a: any) => a.agent === "luna");
    expect(e).toMatchObject({ earlier: true, read: { tool: "read_more" } });
    expect(uw(att).agents.length).toBeLessThanOrEqual(8);
  });
});

describe("B11 an external agent's earlier answer, through the hook", () => {
  it("howToRead says nothing: the entry carries the plain peek_external_session instruction, never read_more", async () => {
    const sess = "ext:ken-sock:12:ken";
    const unified = { unlocked: () => true, howToRead: () => "", noticeLook: async () => undefined };
    const w = mk({ deps: { unified } });
    const h1 = w.send(sess);
    w.store.upsert({ id: answeredId(h1), kind: "answered", rank: 1, agent: "ken", session: sess, handle: h1, since: w.now() + 1, ref: "abcdef012345", summary: "", untrusted: true, source: "external" }, w.now() + 86_400_000);
    w.store.advanceCursor(h1, "abcdef012345", w.now() + 1, w.now() + 86_400_000);
    w.advance(5_000); w.send(sess);
    const { att } = await w.call({ name: "send_to_external_session", isWrite: true, structured: { id: sess, sent: true }, deps: { unified } });
    expect(att).toBeDefined();
    const e = uw(att).agents.find((a: any) => a.agent === "ken");
    expect(e.read).toEqual({ how: "Look at it with peek_external_session, name ken." });
    expect(JSON.stringify(att)).not.toContain("read_more");
  });
});
