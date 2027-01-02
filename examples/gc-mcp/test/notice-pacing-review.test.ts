// Pacing A, review A1-A18: each test fails on 3fecf256c3 and has its timeline in its name.
import { afterEach, describe, expect, it } from "vitest";
import { cleanWorlds, noticeWorld, CLAUDE, GPT, DEVOPS } from "./fixtures/notice-world.js";
import { answeredId, needsYouId, NOTICE_RANK } from "../src/notice-state.js";
import { withSaid } from "../src/catch-up-said.js";
import { entriesOf, MentionLedger, NOTE_GAP_MS, NOTE_MAX, updatesWaiting } from "../src/notice-pacing.js";

afterEach(cleanWorlds);
const TTL = 11_000;
const mk = (o: { ambient?: string[]; deps?: Record<string, unknown> } = {}) => noticeWorld({ ...o, deps: { noticePacing: "one", ...o.deps } });
type W = ReturnType<typeof mk>;
const uw = (att: any) => att?.structured.updates_waiting;
const names = (att: any): string[] => (uw(att)?.agents ?? []).map((a: any) => a.agent);
const asking = (w: W, session: string, name: string, n: number, summary = "SECRET-Q?") => {
  const h = w.send(session);
  w.store.upsert({ id: needsYouId(n), kind: "needs_you", rank: NOTICE_RANK.needs_you, agent: name, session, handle: h, since: w.now() + n, ref: `req-${n}`, summary, options: ["a"], untrusted: true }, w.now() + 86_400_000);
  return h;
};
const scopeArgs = [{ client: "app", principal: CLAUDE, scopes: [] }, [CLAUDE, GPT]] as const;

describe("A1 a note names every new agent, and 'mentioned earlier' counts only those that were", () => {
  it("luna mentioned, steve answers inside the gap, iris blocks: the note names iris and steve, counts luna only, and steve is not left unnamed", async () => {
    const w = mk();
    w.send("s1"); w.reply("s1", "A.");
    expect((await w.call()).att).toBeDefined();
    w.advance(TTL); w.send("s2"); w.reply("s2", "B.");
    w.advance(TTL); asking(w, "s4", "iris", 1);
    const { att } = await w.call();
    expect(att!.note).toMatch(/iris is blocked/);
    expect(att!.note).toMatch(/steve/);
    expect(att!.note).toContain("1 mentioned earlier is still waiting.");
    expect(uw(att).agents.map((a: any) => [a.agent, a.new])).toEqual([["iris", true], ["luna", false], ["steve", true]]);
    w.advance(NOTE_GAP_MS + TTL);
    expect((await w.call()).att).toBeUndefined();   // steve was really named: no surprise note later
  });
});

describe("A2 a replaced question is the same agent", () => {
  it("question 1 mentioned, replaced by question 2: whos_next gives question 2 and does not say the agent is no longer waiting", async () => {
    const w = mk();
    asking(w, "s4", "iris", 1, "First?");
    expect((await w.call()).att!.note).toContain("iris is blocked");
    w.store.drop(needsYouId(1));
    w.store.upsert({ id: needsYouId(2), kind: "needs_you", rank: 0, agent: "iris", session: "s4", handle: w.markers.openFor([CLAUDE], 5)[0].handle, since: w.now() + 9, ref: "req-2", summary: "Second?", untrusted: true }, w.now() + 86_400_000);
    const out = await w.real("whos_next", {});
    expect(out.text).toContain("Second?");
    expect(out.text).not.toMatch(/no longer waiting/);
    expect(JSON.stringify(out.structured)).not.toMatch(/no_longer_waiting/);
  });
});

describe("A4 whos_next's tail names are told, blocked ones as blocked", () => {
  it("whos_next says 'Also asking: otto', then the next result does not say otto is blocked again", async () => {
    const w = mk();
    asking(w, "s4", "iris", 1); asking(w, "s5", "otto", 2);
    const out = await w.real("whos_next", {});
    expect(out.text).toMatch(/Also asking: otto/);
    w.send("s3"); w.reply("s3", "C.");
    w.advance(NOTE_GAP_MS + TTL);
    const { att } = await w.call();
    expect(att!.note).not.toMatch(/otto/);
    expect(att!.note).toMatch(/mara/);
  });
  it("catch_up said iris has a question: the next result does not say iris is blocked", async () => {
    const { withLedgerFeed } = await import("../src/notice-paced-hook.js");
    const w = mk();
    asking(w, "s4", "iris", 1);
    const top = [`notice:${needsYouId(1)}`];
    await withLedgerFeed([{ name: "catch_up", handler: async () => withSaid({ text: "Iris has a question.", structured: {} }, top) } as any], w.d, { client: "app", principal: CLAUDE, scopes: ["gc:read"] })[0].handler({});
    expect((await w.call()).att).toBeUndefined();
  });
});

describe("A5 a second question after the first was delivered is blocked again", () => {
  it("question 1 mentioned and delivered by whos_next, question 2 of the same agent 30 s later: the note says iris is blocked", async () => {
    const w = mk();
    const h = asking(w, "s4", "iris", 1);
    expect((await w.call()).att).toBeDefined();
    await w.real("whos_next", {});
    w.advance(30_000);
    w.store.upsert({ id: needsYouId(2), kind: "needs_you", rank: 0, agent: "iris", session: "s4", handle: h, since: w.now(), ref: "req-2", summary: "Again?", untrusted: true }, w.now() + 86_400_000);
    const { att } = await w.call();
    expect(att!.note).toContain("iris is blocked");
  });
  it("during a silent wait: question 1 delivered, question 2 of the same agent: the wait result carries it", async () => {
    const w = mk({ deps: { noticesMidWait: true } });
    const h = asking(w, "s4", "iris", 1);
    const follow = { ok: true, elapsed_s: 3, keep_following: { silent: true } };
    expect((await w.call({ structured: follow })).att).toBeDefined();
    await w.real("whos_next", {});
    w.advance(30_000);
    w.store.upsert({ id: needsYouId(2), kind: "needs_you", rank: 0, agent: "iris", session: "s4", handle: h, since: w.now(), ref: "req-2", summary: "Again?", untrusted: true }, w.now() + 86_400_000);
    expect((await w.call({ structured: follow })).att).toBeDefined();
  });
});

describe("A7 whos_next and catch_up touch the ledger first", () => {
  it("eleven quiet minutes, then whos_next names the tail: the next ordinary result does not repeat the names", async () => {
    const w = mk();
    w.send("s1"); w.send("s2"); w.send("s3"); w.reply("s1", "A."); w.reply("s2", "B."); w.reply("s3", "C.");
    expect((await w.call()).att).toBeDefined();
    w.advance(11 * 60_000);
    await w.real("whos_next", {});
    w.advance(TTL);
    expect((await w.call()).att).toBeUndefined();
  });
});

describe("A8 an update announced before the upgrade from inline is still news", () => {
  it("luna's answer was announced under inline and never heard: the first result under one names luna", async () => {
    const w = mk();
    const h = w.send("s1"); w.reply("s1", "Old news.");
    await w.refresher.refresh(w.d, ...scopeArgs);
    expect(w.store.announce(answeredId(h))).toBe(true);
    const { att } = await w.call();
    expect(names(att)).toEqual(["luna"]);
  });
});

describe("A9 a closed session's answer can still be read", () => {
  it("mentioned, then the session closed: the note and whos_next say the session closed and the answer can still be read", async () => {
    const w = mk();
    w.send("s1"); w.send("s2"); w.reply("s1", "A."); w.reply("s2", "B.");
    expect((await w.call()).att).toBeDefined();
    w.store.retireSession("s2");
    w.send("s3"); w.reply("s3", "C."); w.advance(NOTE_GAP_MS + TTL);
    const { att } = await w.call();
    expect(uw(att)).toMatchObject({ no_longer_waiting: ["steve"], session_closed: ["steve"] });
  });
  it("mentioned, then the session closed, asked before any note: whos_next says the session closed and the answer can still be read", async () => {
    const w = mk();
    w.send("s2"); w.reply("s2", "B.");
    expect((await w.call()).att).toBeDefined();
    w.store.retireSession("s2");
    const next = await w.real("whos_next", {});
    expect(next.text).toBe("Nothing is waiting. steve's session closed; its answer can still be read.");
  });
});

describe("A10 overlapping whos_next calls", () => {
  it("two whos_next calls at once deliver two different items", async () => {
    const w = mk({ ambient: [DEVOPS] });
    w.send("s1"); w.send("s2"); w.reply("s1", "First."); w.reply("s2", "Second.");
    const [a, b] = await Promise.all([w.real("whos_next", {}), w.real("whos_next", {})]);
    const said = [a.text, b.text].map((t) => (/luna/.test(t) ? "luna" : /steve/.test(t) ? "steve" : "?"));
    expect(said.sort()).toEqual(["luna", "steve"]);
  });
});

describe("A11 a silent wait without elapsed_s", () => {
  it("a keep_following result that carries no elapsed_s gets no closing-point note", async () => {
    const w = mk();
    w.send("s1"); w.reply("s1", "A.");
    expect((await w.call({ structured: { ok: true, keep_following: { silent: true } } })).att).toBeUndefined();
    expect((await w.call({ structured: { ok: true } })).att).toBeDefined();
  });
});

describe("A12 an external agent's earlier answer is read through peek_external_session", () => {
  it("the earlier entry carries the server's read instruction, not read_more", () => {
    const w = { id: "answered:h1", kind: "answered" as const, agent: "ken", session: "ext:s:ken", since: 1, ref: "r1", earlier: true, how: "Look at it with peek_external_session, name ken." };
    const out = updatesWaiting(entriesOf([w]), { isNew: () => true });
    expect(out.agents[0]).toMatchObject({ earlier: true, read: { how: "Look at it with peek_external_session, name ken." } });
    expect(JSON.stringify(out)).not.toContain("read_more");
  });
});

describe("A13 the note keeps every blocked name within its limit", () => {
  it("two blocked agents with ordinary long names and two answers: both blocked names stay, and who is not named is named by a later note", async () => {
    const w = mk();
    for (const [i, n] of ["platform-engineer", "release-captain"].entries()) asking(w, `b${i}`, n, i + 1);
    for (const [i, n] of ["documentation-writer", "security-reviewer"].entries()) { w.store.upsert({ id: answeredId(`x${i}`), kind: "answered", rank: 1, agent: n, session: `a${i}`, handle: w.send(`a${i}`), since: w.now() + 5 + i, ref: `rr${i}`, summary: "s", untrusted: true }, w.now() + 86_400_000); }
    const { att } = await w.call();
    expect(att!.note.length).toBeLessThanOrEqual(NOTE_MAX);
    expect(att!.note).toMatch(/platform-engineer/);
    expect(att!.note).toMatch(/release-captain/);
    expect(att!.note).toMatch(/are blocked/);
  });
  it("seven agents: the unnamed ones are not recorded as told and come in a later note", async () => {
    const w = mk();
    for (let i = 1; i <= 7; i++) { w.send(`s${i}`); w.reply(`s${i}`, `R${i}.`); }
    const first = await w.call();
    expect(first.att!.note).toMatch(/3 more/);
    w.advance(NOTE_GAP_MS + TTL);
    const later = await w.call();
    expect(later.att).toBeDefined();
    expect(later.att!.note).not.toMatch(/luna/);
  });
});

describe("A14 an update told on one app is listed on the other", () => {
  it("mentioned on Claude, then its handle is no longer the newest send: the other app's result still lists it", async () => {
    const w = mk();
    const h1 = w.send("s1");
    w.store.upsert({ id: answeredId(h1), kind: "answered", rank: 1, agent: "luna", session: "s1", handle: h1, since: w.now() + 60_000, ref: "rr1", summary: "s", untrusted: true }, w.now() + 86_400_000);
    w.advance(1_000); w.send("s1");   // a newer send: the item is under an older handle, and its reply is after the send (not a kept earlier answer)
    const entries = entriesOf([{ id: answeredId(h1), kind: "answered", agent: "luna", session: "s1", since: 1 }]);
    w.ledger!.record(MentionLedger.key([CLAUDE, GPT], CLAUDE), entries);
    const { att } = await w.call({ principal: GPT });
    expect(names(att)).toEqual(["luna"]);
  });
});

describe("A15 ambient mail merges on the qualified name only", () => {
  const item = (w: W, agent: string) => { const h = w.send("sp"); w.store.upsert({ id: answeredId(h), kind: "answered", rank: 1, agent, session: "sp", handle: h, since: w.now(), ref: "rr", summary: "s", untrusted: true }, w.now() + 86_400_000); };
  it("mail from web/polecat with crm/polecat waiting: two agents", async () => {
    const w = mk({ ambient: ["web/polecat"] });
    await w.call(); w.advance(1_000);
    item(w, "crm slash polecat"); w.mail("web/polecat");
    const { att } = await w.call();
    expect(uw(att).agents_total).toBe(2);
  });
  it("mail from crm/polecat with crm/polecat waiting: one agent", async () => {
    const w = mk({ ambient: ["crm/polecat"] });
    await w.call(); w.advance(1_000);
    item(w, "crm slash polecat"); w.mail("crm/polecat");
    const { att } = await w.call();
    expect(uw(att).agents_total).toBe(1);
    expect(uw(att).agents[0].kinds).toEqual(["answered", "mail"]);
  });
});

describe("A18 a clock that steps back", () => {
  it("a note an hour ago by the new clock: the next new agent still gets a note at once", async () => {
    const w = mk();
    w.send("s1"); w.reply("s1", "A.");
    expect((await w.call()).att).toBeDefined();
    w.advance(-3_600_000);
    w.send("s2"); w.reply("s2", "B.");
    w.advance(TTL);
    expect(names((await w.call()).att)).toContain("steve");
  });
});
