// Pacing A, third review C1-C5: each test fails on faec0aec24 and has its timeline in its name.
import { afterEach, describe, expect, it } from "vitest";
import { cleanWorlds, noticeWorld, DEVOPS, ARCH } from "./fixtures/notice-world.js";
import { cleanup, harness, OWNER, OWNER_CLIENT } from "./fixtures/catch-up-harness.js";
import { NOW } from "./fixtures/catch-up-city.js";
import { answeredId, needsYouId, NoticeStore } from "../src/notice-state.js";
import { MentionLedger, NOTE_GAP_MS } from "../src/notice-pacing.js";
import { attachPaced } from "../src/notice-paced-hook.js";
import { SendMarkers } from "../src/reply-state.js";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";

afterEach(() => { cleanWorlds(); cleanup(); });
const TTL = 11_000, QUIET = 11 * 60_000;
const mk = (o: { ambient?: string[] } = {}) => noticeWorld({ ...o, deps: { noticePacing: "one" } });
const uw = (att: any) => att?.structured.updates_waiting;
const names = (att: any): string[] => (uw(att)?.agents ?? []).map((a: any) => a.agent);

describe("C1 catch_up is the first call and the question has no item yet", () => {
  const PENDING = { pending: [{ session_id: "s-w3", request_id: "req-2", kind: "question" }], detail: { "s-w3": { state: "active" } }, sessionPending: { "s-w3": { request_id: "req-2", kind: "question", prompt: "Which branch?", options: ["main", "dev"] } } };
  for (const level of [0, 1, 2]) it(`level ${level}: worker-3 asks while the person is away and catch_up says so first; the item appears afterwards: no blocked note, and a NEW question from worker-3 is announced at once`, async () => {
    const now = NOW.getTime(); const markers = new SendMarkers({ now: () => now });
    const store = new NoticeStore({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "c1-")), "n.json"), now: () => now });
    const ledger = new MentionLedger({ now: () => now });
    const handle = markers.create(OWNER_CLIENT, "s-w3", now - 60_000);
    const h = harness({ ...PENDING, deps: { recapLevel: level, noticeStore: store, markers, noticeLedger: ledger, noticePacing: "one", noticeRefresher: { refresh: async () => {}, invalidate: () => {} } as any, scopeOf: (c: string) => [c] } });
    const r = await h.bare({ format: "voice" });
    expect(r.text.toLowerCase()).toMatch(/worker.?3/);   // said, and the store had nothing yet
    const hook = () => attachPaced(h.deps(), OWNER, { name: "city_status" }, {}, { text: "ok", structured: { ok: true } });
    store.upsert({ id: needsYouId(1), kind: "needs_you", rank: 0, agent: "ops slash worker-3", session: "s-w3", handle, since: now - 5000, ref: "req-2", summary: "S", untrusted: true }, now + 86_400_000);   // the refresher's item for the question catch_up said
    expect(await hook()).toBeUndefined();
    store.upsert({ id: needsYouId(2), kind: "needs_you", rank: 0, agent: "ops slash worker-3", session: "s-w3", handle, since: now + 1_000, ref: "req-3", summary: "Again?", untrusted: true }, now + 86_400_000);
    store.drop(needsYouId(1));
    expect((await hook())!.note).toContain("worker-3 is blocked");   // a new question is news
  });
});

describe("C2 a clock step back after a reset keeps the protected answers", () => {
  it("eleven quiet minutes reset the ledger, then the clock steps back an hour: luna's first answer is still there", async () => {
    const w = mk();
    const h1 = w.send("s1"); w.reply("s1", "R1."); expect((await w.call()).att).toBeDefined();
    w.advance(TTL); w.send("s1"); w.reply("s1", "R2."); w.advance(TTL); await w.call();
    w.advance(QUIET); w.send("s1"); w.advance(TTL); await w.call({ structured: { ok: false } });   // the reset (a result that carries no note): protected, not told
    w.advance(-3_600_000); w.advance(TTL); w.send("s1"); w.advance(TTL); await w.call();   // the clock steps back: a second reset must keep them
    expect(w.store.get(answeredId(h1))).toBeDefined();
  });
  it("an ambient item kept across a gap survives a step back of the clock too", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000); w.mail(ARCH);
    expect((await w.call()).att).toBeDefined();
    w.advance(QUIET); await w.call();   // kept across the gap
    w.advance(-3_600_000); w.advance(TTL);
    expect((await w.real("whos_next", {})).text).toMatch(/^architect mailed you\./);
  });
});

describe("C3 the target's ambient items count as present", () => {
  it("devops' ambient question replaced and the next result is about devops while luna is new: devops is not no longer waiting", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000); w.pending(DEVOPS, "sess-d");
    expect((await w.call()).att!.note).toContain("devops is blocked");
    w.advance(TTL); w.cleared(DEVOPS, "sess-d"); w.advance(1_000); w.pending(DEVOPS, "sess-d");
    w.send("s1"); w.reply("s1", "A."); w.advance(NOTE_GAP_MS + TTL);
    const { att } = await w.call({ structured: { ok: true, id: "sess-d" } });
    expect(names(att)).toEqual(["luna"]);
    expect(uw(att).no_longer_waiting).toBeUndefined();
  });
});

describe("C4 a question asked during the gap replaces the kept one", () => {
  it("devops is blocked; during the quiet gap it is answered and asks again: the new question is mentioned and delivered", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000); w.pending(DEVOPS, "sess-d");
    expect((await w.call()).att!.note).toContain("devops is blocked");
    w.advance(5 * 60_000); w.cleared(DEVOPS, "sess-d"); w.advance(1_000); w.pending(DEVOPS, "sess-d");
    w.advance(6 * 60_000);
    const { att } = await w.call();
    expect(att!.note).toContain("devops is blocked");
    expect((await w.real("whos_next", {})).text).toBe("devops has a question.");
  });
});

describe("C5 an open handle does not hide an ambient question", () => {
  it("devops is blocked and a send to it is refused (its handle stays open): the question is still mentioned, delivered once, and never twice", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000);
    w.send("sess-d");   // the open handle of the refused send
    const ev = w.pending(DEVOPS, "sess-d");
    const first = await w.call();
    expect(first.att!.note).toContain("devops is blocked");
    expect(uw(first.att).agents_total).toBe(1);
    w.advance(TTL);
    const next = await w.real("whos_next", {});
    expect(next.text).toBe("devops has a question.");
    expect((await w.real("whos_next", {})).text).toBe("Nothing is waiting.");
    // the same pending later arrives as its own needs_you item: not a second question
    const h = w.markers.openFor(["claude-static"], 5)[0].handle;
    w.store.upsert({ id: needsYouId(ev.seq), kind: "needs_you", rank: 0, agent: "devops", session: "sess-d", handle: h, since: w.now(), ref: "r1", summary: "Q?", untrusted: true }, w.now() + 86_400_000);
    w.advance(NOTE_GAP_MS + TTL);
    expect((await w.call()).att).toBeUndefined();
  });
  it("inline still hides it while the handle is open", async () => {
    const w = noticeWorld({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000); w.send("sess-d"); w.pending(DEVOPS, "sess-d"); w.advance(TTL);
    expect((await w.real("whos_next", {})).text).toBe("Nothing is waiting.");
  });
});
