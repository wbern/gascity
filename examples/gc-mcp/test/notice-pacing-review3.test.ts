// Pacing A, third review C1-C5: each test fails on faec0aec24 and has its timeline in its name.
import { afterEach, describe, expect, it } from "vitest";
import { cleanWorlds, noticeWorld, DEVOPS, ARCH } from "./fixtures/notice-world.js";
import { cleanup, harness, OWNER, OWNER_CLIENT } from "./fixtures/catch-up-harness.js";
import { NOW } from "./fixtures/catch-up-city.js";
import { answeredId, needsYouId, NoticeStore } from "../src/notice-state.js";
import { MentionLedger, NOTE_GAP_MS, entriesOf } from "../src/notice-pacing.js";
import { NoticeRefresher } from "../src/notices.js";
import { SharedTurnCache } from "../src/anything-back.js";
import { attachPaced } from "../src/notice-paced-hook.js";
import { SendMarkers } from "../src/reply-state.js";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";

afterEach(() => { cleanWorlds(); cleanup(); });
const TTL = 11_000, QUIET = 11 * 60_000;
const mk = (o: { ambient?: string[] } = {}) => noticeWorld({ ...o, deps: { noticePacing: "one" } });
const uw = (att: any) => att?.structured.updates_waiting;
const names = (att: any): string[] => (uw(att)?.agents ?? []).map((a: any) => a.agent);

describe("C1/D2 catch_up is the first call and the question has no item yet (real refresher, real catch_up)", () => {
  const MIN = 60_000;
  function mkc(level: number) {
    const c = { t: NOW.getTime() }; const now = () => c.t; const markers = new SendMarkers({ now });
    const store = new NoticeStore({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "c1-")), "n.json"), now });
    const ledger = new MentionLedger({ now }); const sharedTurns = new SharedTurnCache();
    const noticeRefresher = new NoticeRefresher({ store, shared: sharedTurns, now, mentioned: (s) => ledger.mentioned(s) });
    const pending: any[] = [], sessionPending: any = {};
    const h = harness({ pending, sessionPending, detail: { "s-w3": { state: "active", running: true, turn: { state: "running" } } }, deps: { recapLevel: level, noticeStore: store, markers, noticeLedger: ledger, noticePacing: "one", noticeRefresher, sharedTurns, scopeOf: (x: string) => [x] } as any });
    markers.create(OWNER_CLIENT, "s-w3", c.t - 10 * MIN);
    const ask = (rid: string, at = c.t) => { const p = { request_id: rid, kind: "question", prompt: `Prompt ${rid}?`, options: ["main"] }; pending.splice(0, 9, { session_id: "s-w3", request_id: rid, kind: "question" }); sessionPending["s-w3"] = p; h.city.push("session.pending", { ts: new Date(at).toISOString(), payload: { session_id: "s-w3", ...p, alias: "ops/worker-3", template: "ops/worker-3" } } as any); };
    const clear = (rid: string, at = c.t) => { pending.splice(0); delete sessionPending["s-w3"]; h.city.push("session.pending_cleared", { ts: new Date(at).toISOString(), payload: { session_id: "s-w3", request_id: rid, alias: "ops/worker-3" } } as any); };
    const hook = async (s: any = { ok: true }) => await attachPaced({ ...h.deps(), now: () => new Date(c.t) } as any, OWNER, { name: "city_status" }, {}, { text: "ok", structured: s });
    return { c, h, store, ask, clear, hook };
  }
  for (const level of [0, 1, 2]) for (const format of ["voice", "text"] as const) it(`level ${level}, ${format}: worker-3 asks while the person is away and catch_up says so first: no blocked note, then the 10-minute reminder, then no longer waiting once it is answered; a NEW question is announced at once`, async () => {
    const x = mkc(level);
    x.ask("a", x.c.t - 5 * MIN);
    const r = await x.h.bare({ format });
    expect(r.text.toLowerCase()).toMatch(/worker.?3/);
    x.c.t += 11_000;
    expect(await x.hook()).toBeUndefined();   // the refresh starts (it may land after this result)
    x.c.t += 11_000;
    expect(await x.hook()).toBeUndefined();   // the item appears now, and it is covered: told
    expect(x.store.unseen().map((i) => i.kind)).toEqual(["needs_you"]);
    let note: string | undefined;
    for (let i = 0; i < 12 && !note; i++) { x.c.t += MIN; note = (await x.hook())?.note; }
    expect(note).toMatch(/worker-3 still waiting from earlier/);   // the reminder exists because the item was adopted as told
    expect(await x.hook()).toBeUndefined();
    x.c.t += 20_000; x.clear("a"); x.c.t += 1_000; x.ask("b"); x.c.t += 11_000;
    expect((await x.hook())?.note).toContain("worker-3 is blocked");   // a new question is news
  });
  it("a question that replaced the listed one while catch_up ran is not covered by it (a repeat is fine, a skip is not)", () => {
    const l = new MentionLedger({ now: () => 1_000 });
    const key = MentionLedger.key(["a"], "a");
    l.recordPending(key, ["s1"], 500);   // catch_up started at 500
    const e = (since: number) => entriesOf([{ id: `needs_you:${since}`, kind: "needs_you", agent: "iris", session: "s1", since }])[0];
    l.adopt(key, [e(900)]);              // asked at 900, after catch_up started
    expect(l.state(key).items.size).toBe(0);
    l.adopt(key, [e(400)]);              // the listed one
    expect(l.state(key).items.size).toBe(1);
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

describe("D1 the question is given whichever look lands first", () => {
  const ask = (w: any, n = 1) => {
    const h = w.markers.openFor(["claude-static"], 5)[0].handle;
    w.store.upsert({ id: needsYouId(n), kind: "needs_you", rank: 0, agent: "devops", session: "sess-d", handle: h, since: w.now(), ref: "r1", summary: "Merge now or wait?", options: ["merge", "wait"], untrusted: true }, w.now() + 86_400_000);
  };
  it("devops (listed) asks, the ambient look answers first, the person then messages it and the needs_you item appears: who's next gives the question's text and options", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000);
    const ev = w.pending(DEVOPS, "sess-d"); w.advance(TTL);
    expect((await w.real("whos_next", {})).text).toBe("devops has a question.");
    w.advance(TTL); w.send("sess-d"); ask(w, ev.seq);
    const next = await w.real("whos_next", {});
    expect(next.text).toContain("Merge now or wait?");
    expect(next.text).toContain("merge, wait");
  });
  it("the send comes first and the needs_you item with it: who's next gives the question's text and options, and twice is nothing waiting", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000);
    w.send("sess-d"); const ev = w.pending(DEVOPS, "sess-d"); ask(w, ev.seq);
    const next = await w.real("whos_next", {});
    expect(next.text).toContain("Merge now or wait?");
    expect((await w.real("whos_next", {})).text).toBe("Nothing is waiting.");
  });
  it("inline still hides it while the handle is open", async () => {
    const w = noticeWorld({ ambient: [DEVOPS, ARCH] });
    await w.call(); w.advance(1_000); w.send("sess-d"); w.pending(DEVOPS, "sess-d"); w.advance(TTL);
    expect((await w.real("whos_next", {})).text).toBe("Nothing is waiting.");
  });
});
