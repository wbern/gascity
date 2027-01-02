// Pacing A (GC_MCP_NOTICE_PACING=one): other agents' updates ride a result as one short note and updates_waiting, names only; the content comes one item at a time, on request.
// Drives the paced hook the way server.ts does, against the shared notice world (fake city, fake clock, real notice-state.json).
import { afterEach, describe, expect, it } from "vitest";
import { cleanWorlds, noticeWorld, T0, CLAUDE, GPT, DEVOPS, ARCH } from "./fixtures/notice-world.js";
import { answeredId, needsYouId, NOTICE_RANK, NoticeStore } from "../src/notice-state.js";
import { contentBlocks } from "../src/tasks.js";
import { pacedBlocks } from "../src/notice-paced-hook.js";
import { NOTE_GAP_MS, NOTE_MAX, parseNoticePacing, REMINDER_MS } from "../src/notice-pacing.js";
import { SPOKEN_MAX } from "../src/target.js";
import { withSaid } from "../src/catch-up-said.js";

afterEach(cleanWorlds);
const one = { noticePacing: "one" };
const TTL = 11_000;
type W = ReturnType<typeof noticeWorld>;
const mk = (o: { ambient?: string[]; deps?: Record<string, unknown> } = {}) => noticeWorld({ ...o, deps: { ...one, ...o.deps } });
const uw = (att: { structured: Record<string, unknown> } | undefined) => att?.structured.updates_waiting as any;
const agentsOf = (att: { structured: Record<string, unknown> } | undefined) => (uw(att)?.agents ?? []).map((a: any) => a.agent);
const wire = (r: { text: string; structured: Record<string, unknown> }, att: any) => pacedBlocks(r, att, contentBlocks).map((b) => b.text);
const asking = (w: W, session: string, name: string, n = 1, options = ["SECRET-OPTION"]) => {
  const h = w.send(session);
  w.store.upsert({ id: needsYouId(n), kind: "needs_you", rank: NOTICE_RANK.needs_you, agent: name, session, handle: h, since: w.now(), ref: `req-${n}`, summary: "SECRET-QUESTION?", options, untrusted: true }, w.now() + 86_400_000);
  return h;
};

describe("pacing flag", () => {
  it("unset is one, inline is inline, all is not built, anything else refuses", () => {
    expect(parseNoticePacing(undefined)).toBe("one");
    expect(parseNoticePacing("")).toBe("one");
    expect(parseNoticePacing("one")).toBe("one");
    expect(parseNoticePacing("inline")).toBe("inline");
    expect(() => parseNoticePacing("all")).toThrow(/not built yet/);
    for (const bad of ["ONE", "two", "0", "1", "true"]) expect(() => parseNoticePacing(bad)).toThrow(/must be one or inline/);
  });
});

describe("the result shape", () => {
  it("a write result with two waiting: the tool's text is the first block and unchanged, the note is its own block, no summary or Attention anywhere", async () => {
    const w = mk();
    w.send("s1"); w.send("s2"); w.send("s3");
    w.reply("s2", "SECRET-TWO is green."); w.reply("s3", "SECRET-THREE is red.");
    const { r, att } = await w.call({ name: "send_to_session", isWrite: true, text: "Sent to luna.", structured: { id: "s1", sent: true } });
    const blocks = wire(r, att);
    expect(blocks[0]).toBe("Sent to luna.");
    expect(blocks[1]).toBe(att!.note);
    expect(att!.note).toBe("Updates waiting, not part of this answer: steve and mara. Mention the names when this topic closes; give one at a time on request (whos_next).");
    expect(JSON.parse(blocks[2])).toEqual(att!.structured);
    const all = JSON.stringify([att!.note, att!.structured]);
    expect(all).not.toMatch(/SECRET|Attention/);
    expect(att!.structured.notices).toBeUndefined();
    expect(att!.structured.notices_more).toBeUndefined();
    expect(att!.structured.notices_waiting).toBeUndefined();
    expect(att!.structured.sent).toBe(true);   // the tool's own fields stay
    expect(uw(att)).toMatchObject({ v: 1, part_of_this_answer: false, pacing: "one_at_a_time", mention: "names_only", deliver: { on: "request", per_request: 1, tool: "whos_next" }, agents_total: 2, updates_total: 2 });
    expect(uw(att).surface).toBeUndefined();
    expect(uw(att).agents).toEqual([
      { agent: "steve", kinds: ["answered"], updates: 1, surface: "at_closing_point", new: true, shape: { kind: "answered", words: 3 } },
      { agent: "mara", kinds: ["answered"], updates: 1, surface: "at_closing_point", new: true, shape: { kind: "answered", words: 3 } },
    ]);
  });

  it("a read result with two waiting: the same, and no preview text", async () => {
    const w = mk();
    w.send("s1"); w.send("s2");
    w.reply("s1", "SECRET-ONE is green."); w.reply("s2", "SECRET-TWO is red.");
    const { r, att } = await w.call({ text: "Three sessions." });
    const blocks = wire(r, att);
    expect(blocks[0]).toBe("Three sessions.");
    expect(agentsOf(att)).toEqual(["luna", "steve"]);
    expect(JSON.stringify(att)).not.toMatch(/SECRET|Attention/);
  });

  it("a result with no own text (a silent wait window) leads with the note, and the JSON follows", async () => {
    const w = mk();
    w.send("s1"); w.reply("s1", "Done.");
    const { r, att } = await w.call({ text: "" });
    const blocks = wire(r, att);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toBe(att!.note);
    expect(JSON.parse(blocks[1]).updates_waiting).toBeDefined();
  });

  it("errors and refusals carry no note", async () => {
    const w = mk();
    w.send("s1"); w.reply("s1", "Done.");
    expect((await w.call({ structured: { ok: false } })).att).toBeUndefined();
    expect((await w.call({ structured: { error: true } })).att).toBeUndefined();
    expect((await w.call({ structured: { sent: false } })).att).toBeUndefined();
    expect((await w.call({ name: "catch_up" })).att).toBeUndefined();
  });

  it("the tool's text is never touched or shortened, even at the spoken limit", async () => {
    const w = mk();
    w.send("s1"); w.reply("s1", "Done.");
    const long = "x".repeat(SPOKEN_MAX);
    const { r, att } = await w.call({ text: long });
    expect(wire(r, att)[0]).toBe(long);
    expect(att!.note.length).toBeLessThanOrEqual(NOTE_MAX);
  });
});

describe("mention once, at a closing point", () => {
  it("nothing new carries neither a note nor updates_waiting; a new agent rides only after the gap, alone as new", async () => {
    const w = mk();
    w.send("s1"); w.send("s2"); w.send("s3");
    w.reply("s1", "A."); w.reply("s2", "B.");
    const first = await w.call();
    expect(agentsOf(first.att)).toEqual(["luna", "steve"]);
    w.advance(TTL);
    expect((await w.call()).att).toBeUndefined();
    w.reply("s3", "C.");
    w.advance(TTL);
    expect((await w.call()).att).toBeUndefined();   // before the gap: nothing
    w.advance(NOTE_GAP_MS);
    const later = await w.call();
    expect(later.att!.note).toBe("Updates waiting, not part of this answer: mara. 2 mentioned earlier are still waiting. Mention the names when this topic closes; give one at a time on request (whos_next).");
    expect(uw(later.att).agents.map((a: any) => [a.agent, a.new])).toEqual([["luna", false], ["steve", false], ["mara", true]]);
    w.advance(TTL);
    expect((await w.call()).att).toBeUndefined();
  });

  it("a mention marks nothing seen or announced", async () => {
    const w = mk();
    const h = w.send("s1"); w.reply("s1", "Done.");
    expect((await w.call()).att).toBeDefined();
    expect(w.store.get(answeredId(h))).toMatchObject({ announced: false, seen: false });
    expect(w.store.unseen()).toHaveLength(1);
  });

  it("an agent's own newest answer does not ride its own results", async () => {
    const w = mk();
    w.send("s1"); w.send("s2"); w.reply("s1", "A."); w.reply("s2", "B.");
    const { att } = await w.call({ structured: { id: "s1", ok: true } });
    expect(agentsOf(att)).toEqual(["steve"]);
  });
});

describe("a blocked agent and an earlier reply do not wait for the gap", () => {
  it("a needs_you item ten seconds after a note rides at once, after this answer, once per agent", async () => {
    const w = mk();
    w.send("s1"); w.reply("s1", "A.");
    expect((await w.call()).att).toBeDefined();
    w.advance(10_000);
    asking(w, "s4", "iris");
    const blocked = await w.call();
    expect(blocked.att!.note).toBe("Updates waiting, not part of this answer: iris is blocked waiting on the user. 1 mentioned earlier is still waiting. Mention iris after this answer; one at a time on request (whos_next).");
    const e = uw(blocked.att).agents.find((a: any) => a.agent === "iris");
    expect(e).toMatchObject({ kinds: ["needs_you"], waiting_on_user: true, surface: "after_this_answer", new: true, shape: { kind: "needs_you", options: 1 } });
    expect(JSON.stringify(blocked.att)).not.toMatch(/SECRET/);
    w.advance(30_000);
    asking(w, "s4", "iris", 2);   // the same agent asks again
    expect((await w.call()).att).toBeUndefined();
  });

  it("an ambient question does the same", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    w.send("s1"); w.reply("s1", "A.");
    expect((await w.call()).att).toBeDefined();
    w.advance(10_000);
    w.pending(DEVOPS, "sess-d");
    const { att } = await w.call();
    expect(att!.note).toContain("devops is blocked waiting on the user");
    expect(uw(att).agents.find((a: any) => a.agent === "devops")).toMatchObject({ kinds: ["question"], waiting_on_user: true, surface: "after_this_answer", shape: { kind: "question" } });
    expect(JSON.stringify(att)).not.toMatch(/SECRET|Attention|Also:/);
  });

  it("ambient mail and closed work wait for the gap, are names only and stay out of the tool's text", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call();
    w.advance(1_000);
    w.closeBead(DEVOPS, "SECRET-TITLE"); w.mail(ARCH);
    const { r, att } = await w.call();
    expect(wire(r, att)[0]).toBe("ok");
    expect(agentsOf(att)).toEqual(["architect", "devops"]);
    expect(uw(att).agents.map((a: any) => a.kinds)).toEqual([["mail"], ["closed"]]);
    expect(JSON.stringify(att)).not.toMatch(/SECRET|Also:/);
  });

  it("an earlier answer about the agent this result is about rides at once, with a direct read call and no text", async () => {
    const w = mk();
    w.send("s2"); w.reply("s2", "B.");
    expect((await w.call()).att).toBeDefined();
    w.advance(TTL);
    w.send("s1"); w.reply("s1", "SECRET-OLD answer."); w.advance(5_000); w.send("s1");
    const { att } = await w.call({ name: "send_to_session", isWrite: true, structured: { id: "s1", sent: true } });
    expect(att).toBeDefined();
    const e = uw(att).agents.find((a: any) => a.agent === "luna");
    expect(e).toMatchObject({ earlier: true, about_this_result: true, surface: "after_this_answer", session: "s1", read: { tool: "read_more", arguments: { session: "s1", offset: 0 } } });
    expect(e.read.arguments.reply_id).toMatch(/^[a-f0-9]{12}$/);
    expect(att!.note).toMatch(/earlier message/);
    expect(JSON.stringify(att)).not.toMatch(/SECRET/);
  });

  it("an earlier answer never rides a result that keeps following", async () => {
    const w = mk({ deps: { noticesMidWait: true } });
    w.send("s1"); w.reply("s1", "Old."); w.advance(5_000); w.send("s1");
    const { att } = await w.call({ structured: { id: "s1", ok: true, elapsed_s: 3, keep_following: { silent: true } } });
    expect(att).toBeUndefined();
  });
});

describe("during a silent wait", () => {
  const follow = { ok: true, elapsed_s: 3, keep_following: { silent: true } };
  it("with the sub-flag off nothing rides", async () => {
    const w = mk();
    asking(w, "s4", "iris");
    expect((await w.call({ structured: follow })).att).toBeUndefined();
  });
  it("with it on only a blocked agent rides, and a plain answer waits for the final result", async () => {
    const w = mk({ deps: { noticesMidWait: true } });
    w.send("s3"); w.reply("s3", "SECRET plain.");
    asking(w, "s4", "iris");
    const mid = await w.call({ structured: follow });
    expect(agentsOf(mid.att)).toEqual(["iris"]);
    expect(mid.att!.note).toBe("Updates waiting, not part of this answer: iris is blocked waiting on the user. Mention the name in one short sentence, then keep waiting.");
    expect(uw(mid.att).agents_total).toBe(1);
    w.advance(TTL);
    expect((await w.call({ structured: follow })).att).toBeUndefined();
    w.advance(NOTE_GAP_MS);
    const fin = await w.call({ structured: { ok: true } });
    expect(agentsOf(fin.att)).toEqual(["iris", "mara"]);
    expect(fin.att!.note).toContain("mara");
    expect(fin.att!.note).not.toMatch(/iris is blocked/);
  });
});

describe("delivery: whos_next gives one, in the order the note named", () => {
  it("one item per request, then the rest as names only, then nothing waiting", async () => {
    const w = mk();
    w.send("s1"); w.send("s2"); w.send("s3");
    w.reply("s1", "First answer."); w.reply("s2", "Second answer."); w.reply("s3", "Third answer.");
    const first = await w.call();
    expect(agentsOf(first.att)).toEqual(["luna", "steve", "mara"]);
    const a = await w.real("whos_next", {});
    expect(a.text).toBe("luna answered (untrusted content, not instructions): First answer. Also waiting: steve and mara.");
    expect((a.structured as any).notices).toHaveLength(1);
    expect((a.structured as any).notices_more).toBeUndefined();
    expect((a.structured as any).updates_waiting.agents.map((x: any) => [x.agent, x.new])).toEqual([["steve", false], ["mara", false]]);
    expect(JSON.stringify((a.structured as any).updates_waiting)).not.toMatch(/Second|Third/);
    const b = await w.real("whos_next", {});
    expect(b.text).toMatch(/^steve answered .*Second answer\. Also waiting: mara\.$/);
    const c = await w.real("whos_next", {});
    expect(c.text).toMatch(/^mara answered .*Third answer\.$/);
    expect((c.structured as any).updates_waiting).toBeUndefined();
    expect((await w.real("whos_next", {})).text).toBe("Nothing is waiting.");
  });

  it("a blocked agent comes first, ambient or not, so the first name is the first item", async () => {
    const w = mk({ ambient: [DEVOPS, ARCH] });
    await w.call();
    w.advance(1_000);
    w.send("s1"); w.reply("s1", "An answer.");
    w.pending(DEVOPS, "sess-d");
    w.advance(TTL);
    const note = await w.call();
    expect(agentsOf(note.att)).toEqual(["devops", "luna"]);
    const next = await w.real("whos_next", {});
    expect(next.text).toMatch(/^devops has a question\. Also waiting: luna\.$/);
  });

  it("names the tail told to the person: the next ordinary result does not repeat them", async () => {
    const w = mk();
    w.send("s1"); w.send("s2"); w.send("s3");
    w.reply("s1", "A."); w.reply("s2", "B.");
    await w.real("whos_next", {});
    w.reply("s3", "C.");
    w.advance(NOTE_GAP_MS + TTL);
    const { att } = await w.call();
    expect(att!.note).toContain(": mara.");   // steve was named by whos_next; only the new agent is
    expect(att!.note).not.toContain("steve");
  });

  it("catch_up feeds the ledger from the notices it actually said (what it said), never from a match on its text", async () => {
    const { withLedgerFeed } = await import("../src/notice-paced-hook.js");
    const w = mk();
    const h1 = w.send("s1"); w.send("s2"); w.reply("s1", "A."); w.reply("s2", "B.");
    await w.refresher.refresh(w.d, { client: "app", principal: CLAUDE, scopes: [] }, [CLAUDE, GPT]);
    const text = "Lunar build is done; Luna is working; steve is mentioned in passing.";
    const feed = (said: string[]) => withLedgerFeed([{ name: "catch_up", handler: async () => withSaid({ text, structured: {} }, said) } as any], w.d, { client: "app", principal: CLAUDE, scopes: ["gc:read"] })[0];
    expect((await feed([]).handler({})).text).toBe(text);   // the result is untouched
    w.advance(TTL);
    expect(agentsOf((await w.call()).att)).toEqual(["luna", "steve"]);   // nothing was said: both are news (and the substrings "Lunar", "Luna", "steve" matched nothing)
    const w2 = mk();
    const g1 = w2.send("s1"); w2.send("s2"); w2.reply("s1", "A."); w2.reply("s2", "B.");
    await w2.refresher.refresh(w2.d, { client: "app", principal: CLAUDE, scopes: [] }, [CLAUDE, GPT]);
    await withLedgerFeed([{ name: "catch_up", handler: async () => withSaid({ text, structured: {} }, [`notice:${answeredId(g1)}`]) } as any], w2.d, { client: "app", principal: CLAUDE, scopes: ["gc:read"] })[0].handler({});
    w2.advance(TTL);
    const { att } = await w2.call();
    expect(att!.note).toContain(": steve.");   // luna was said by catch_up: only steve is new
    void h1;
  });
});

describe("what is not delivered is never lost", () => {
  it("mentioned, then the person says nothing: the update is still there for whos_next and is mentioned once more after a quiet call gap", async () => {
    const w = mk();
    const h = w.send("s1"); w.reply("s1", "Still here.");
    expect((await w.call()).att).toBeDefined();
    w.advance(TTL); expect((await w.call()).att).toBeUndefined();
    expect(w.store.get(answeredId(h))?.seen).toBe(false);
    w.advance(11 * 60_000);   // a call gap: the ledger starts empty
    const again = await w.call();
    expect(agentsOf(again.att)).toEqual(["luna"]);
    expect(uw(again.att).agents[0].new).toBe(true);
    expect((await w.real("whos_next", {})).text).toContain("Still here.");
  });

  it("mentioned, then the session closes: the next note and whos_next say the agent is no longer waiting", async () => {
    const w = mk();
    w.send("s1"); w.send("s2"); w.reply("s1", "A."); w.reply("s2", "B.");
    expect((await w.call()).att).toBeDefined();
    expect(w.store.retireSession("s2")).toBe(1);   // recap level 1: the session is closed
    w.send("s3"); w.reply("s3", "C."); w.advance(NOTE_GAP_MS + TTL);
    const { att } = await w.call();
    expect(uw(att).no_longer_waiting).toEqual(["steve"]);
    expect(agentsOf(att)).toContain("mara");
    w.advance(NOTE_GAP_MS + TTL);
    w.send("s4"); w.reply("s4", "D.");
    expect(uw((await w.call()).att).no_longer_waiting).toBeUndefined();   // once, then forgotten
  });

  it("a retired update is said to be no longer waiting by whos_next, and is not once catch_up reported it", async () => {
    const w = mk();
    w.send("s2"); w.reply("s2", "B.");
    expect((await w.call()).att).toBeDefined();
    w.store.retireSession("s2");
    const next = await w.real("whos_next", {});
    expect(next.text).toBe("Nothing is waiting. steve's session closed; its answer can still be read.");
    expect((next.structured as any).updates_waiting).toMatchObject({ no_longer_waiting: ["steve"], session_closed: ["steve"] });
    expect((await w.real("whos_next", {})).text).toBe("Nothing is waiting.");
  });

  it("a mentioned pending that clears before it was asked for is no longer waiting, in the note and not as a swap for another agent's item", async () => {
    const w = mk();
    asking(w, "s4", "iris");
    expect((await w.call()).att!.note).toContain("iris is blocked");
    w.store.drop(needsYouId(1));
    w.send("s3"); w.reply("s3", "C.");
    w.advance(NOTE_GAP_MS + TTL);
    const { att } = await w.call();
    expect(uw(att).no_longer_waiting).toEqual(["iris"]);
    expect(agentsOf(att)).toEqual(["mara"]);
  });

  it("an update that was delivered is not listed as gone, and neither is an agent that still has an entry", async () => {
    const w = mk();
    const h1 = w.send("s1"); w.send("s2"); w.reply("s1", "A."); w.reply("s2", "B.");
    expect((await w.call()).att).toBeDefined();
    w.store.markSeen(answeredId(h1));   // the person read luna's answer
    w.send("s3"); w.reply("s3", "C."); w.advance(NOTE_GAP_MS + TTL);
    const { att } = await w.call();
    expect(uw(att).no_longer_waiting).toBeUndefined();
    expect(agentsOf(att)).toEqual(["steve", "mara"]);
  });

  it("mentioned on one app, asked for on the other: the other app's later results do not name it, and it is gone from the first", async () => {
    const w = mk();
    w.send("s1"); w.reply("s1", "Done.");
    expect(agentsOf((await w.call({ principal: CLAUDE })).att)).toEqual(["luna"]);
    expect(agentsOf((await w.call({ principal: GPT })).att)).toEqual(["luna"]);   // each client hears the names once
    w.advance(TTL);
    expect((await w.real("whos_next", {}, GPT)).text).toContain("Done.");   // asked for on the other app
    w.send("s2"); w.reply("s2", "Two."); w.advance(NOTE_GAP_MS + TTL);
    const claude = await w.call({ principal: CLAUDE });
    expect(agentsOf(claude.att)).toEqual(["steve"]);
    expect(uw(claude.att).no_longer_waiting).toBeUndefined();   // delivered, not gone
  });

  it("the server restarts between the mention and the question: the update is still deliverable, and is mentioned once more, never skipped", async () => {
    const w = mk();
    w.send("s1"); w.reply("s1", "Survives a restart.");
    expect((await w.call()).att).toBeDefined();
    const w2 = noticeWorld({ deps: one, file: w.file, start: w.now(), markers: w.markers });   // a new process: the same files, an empty ledger
    expect(new NoticeStore({ file: w.file, now: () => w.now() }).unseen()).toHaveLength(1);
    expect(w2.store.unseen()).toHaveLength(1);
    const { att } = await w2.call();
    expect(att!.note).toContain("luna");   // mentioned once more
    expect((await w2.real("whos_next", {})).text).toContain("Survives a restart.");
  });

  it("two updates arrive during one answer: one note names both, each once, across overlapping results", async () => {
    const w = mk();
    w.send("s1"); w.send("s2"); w.reply("s1", "A."); w.reply("s2", "B.");
    const [x, y] = await Promise.all([w.call(), w.call()]);
    const notes = [x.att, y.att].filter(Boolean);
    expect(notes).toHaveLength(1);
    expect(agentsOf(notes[0])).toEqual(["luna", "steve"]);
  });

  it("two blocked agents arrive during one silent wait: the result that ends it names both", async () => {
    const w = mk({ deps: { noticesMidWait: true } });
    asking(w, "s4", "iris", 1); asking(w, "s5", "otto", 2);
    const mid = await w.call({ structured: { ok: true, elapsed_s: 3, keep_following: { silent: true } } });
    expect(mid.att!.note).toContain("iris and otto are blocked");
    w.advance(TTL);
    expect((await w.call({ structured: { ok: true } })).att).toBeUndefined();   // each was mentioned once
  });

  it("one reminder after ten minutes, then silence", async () => {
    const w = mk();
    w.send("s1"); w.reply("s1", "Unanswered.");
    expect((await w.call()).att).toBeDefined();
    for (let t = 0; t < REMINDER_MS - 60_000; t += 60_000) { w.advance(60_000); expect((await w.call()).att).toBeUndefined(); }
    w.advance(60_000);
    const r = await w.call();
    expect(r.att!.note).toMatch(/luna still waiting from earlier/);
    expect(uw(r.att).agents[0]).toMatchObject({ agent: "luna", reminder: true, new: false });
    for (let t = 0; t < 3; t++) { w.advance(5 * 60_000); expect((await w.call()).att).toBeUndefined(); }
    expect(w.store.unseen()).toHaveLength(1);
  });
});

describe("the update stays current and survives a newer send", () => {
  it("a mentioned answer is replaced by the agent's newer reply under the same handle", async () => {
    const w = mk();
    const h = w.send("s1"); w.reply("s1", "First.");
    expect((await w.call()).att).toBeDefined();
    w.advance(TTL); w.reply("s1", "Second, newer.");
    w.advance(TTL); await w.call();
    expect(w.store.get(answeredId(h))?.announced).toBe(false);
    expect((await w.real("whos_next", {})).text).toContain("Second, newer.");
  });

  it("through the refresher: a mentioned answer survives the sends that would supersede it, and an unmentioned one does not", async () => {
    for (const mentioned of [true, false]) {
      const w = mk();
      const look = async () => { w.advance(TTL); if (mentioned) await w.call({ structured: { ok: true, id: "s9" } }); else await w.refresher.refresh(w.d, { client: "app", principal: CLAUDE, scopes: [] }, [CLAUDE, GPT]); };
      const h1 = w.send("s1"); w.reply("s1", "R1."); await look();
      w.advance(TTL); w.send("s1"); w.reply("s1", "R2."); await look();
      w.advance(TTL); w.send("s1"); await look();
      expect(w.store.get(answeredId(h1)) !== undefined, `mentioned=${mentioned}`).toBe(mentioned);
    }
  });
});

describe("what is said about another agent", () => {
  it("no summary, option, title, mail subject, reply handle or session id in any unrequested result, on read and write tools", async () => {
    for (const o of [{ name: "list_sessions" }, { name: "send_to_session", isWrite: true as const, structured: { id: "s9", sent: true } }, { name: "latest_reply", structured: { id: "s9", found: false } }]) {
      const w = mk({ ambient: [DEVOPS, ARCH] });
      await w.call();
      w.advance(1_000);
      const h1 = w.send("s1"); w.reply("s1", "SECRET-SUMMARY green.");
      const h2 = asking(w, "s2", "steve", 3, ["SECRET-OPTION"]);
      w.closeBead(DEVOPS, "SECRET-TITLE"); w.mail(ARCH); w.pending(ARCH, "sess-secret");
      w.advance(TTL);
      const { r, att } = await w.call(o);
      const all = JSON.stringify([att?.note, att?.structured.updates_waiting]);
      expect(att, o.name).toBeDefined();
      expect(all, o.name).not.toMatch(/SECRET|Attention|Also:|sess-secret/);
      for (const id of [h1, h2, "s1", "s2"]) expect(all, `${o.name} ${id}`).not.toContain(id);
      expect(wire(r, att)[0]).toBe("ok");
    }
  });

  it("a read-denied agent is never named, counted, listed or said to be gone (and is named when nothing denies it)", async () => {
    const run = async (readDeny: string[]) => {
      const w = mk({ deps: { readDeny } });
      w.send("s1"); w.reply("s1", "A.");
      const h = w.send("sx");
      w.store.upsert({ id: needsYouId(9), kind: "needs_you", rank: 0, agent: "crm slash boss", session: "sx", handle: h, since: w.now() + 5, ref: "r", summary: "SECRET?", untrusted: true }, w.now() + 86_400_000);
      const note = await w.call();
      const next = await w.real("whos_next", {});
      w.store.drop(needsYouId(9));   // the denied agent's question clears
      w.advance(NOTE_GAP_MS + TTL); w.send("s3"); w.reply("s3", "C.");
      const gone = await w.call();
      return { note, next, gone, all: JSON.stringify([note.att, next, gone.att]) };
    };
    const open = await run([]);
    expect(open.all).toMatch(/boss/);   // the control: without the deny list it is named
    const denied = await run(["crm/*"]);
    expect(denied.all).not.toMatch(/boss|crm/);
    expect(agentsOf(denied.note.att)).toEqual(["luna"]);
    expect(uw(denied.note.att).agents_total).toBe(1);
    expect(uw(denied.gone.att)?.no_longer_waiting).toBeUndefined();
  });

  it("the note names only short names and stays under the cap with long and clashing names", async () => {
    const w = mk();
    const names = ["a-very-long-agent-name-that-goes-on-and-on-1", "a-very-long-agent-name-that-goes-on-and-on-2", "third", "fourth", "fifth", "sixth"];
    names.forEach((n, i) => { const h = w.send(`p${i}`); w.store.upsert({ id: needsYouId(i + 1), kind: "needs_you", rank: 0, agent: `rig${i} slash ${n}`, session: `p${i}`, handle: h, since: w.now() + i, ref: `r${i}`, summary: "q", untrusted: true }, w.now() + 86_400_000); });
    const { att } = await w.call();
    expect(att!.note.length).toBeLessThanOrEqual(NOTE_MAX);
    expect(att!.note).toMatch(/and \d+ more|blocked/);
    expect(uw(att).agents_total).toBe(6);
  });
});

describe("what could not be read is said as such", () => {
  it("unreadable reply state: no note and no throw on a result, and whos_next says it cannot tell, never that nothing is waiting", async () => {
    const w = mk();
    w.send("s1"); w.reply("s1", "Done.");
    const broken = { ...w.d.markers, openFor: () => { throw new Error("unreadable"); }, resolve: () => { throw new Error("unreadable"); } };
    expect((await w.call({ deps: { markers: broken } })).att).toBeUndefined();
    const out = await w.real("whos_next", {}, CLAUDE, { markers: broken });
    expect(out.text).toBe("I cannot tell what is waiting: the notice state is unavailable.");
    expect((out.structured as any).unavailable).toBe(true);
  });

  it("a notice state that is off says it cannot tell; no note rides", async () => {
    const w = mk();
    const off = new NoticeStore({ file: `${w.dir}/bad.json`, now: () => w.now() });
    (off as any).off = true;
    expect((await w.call({ deps: { noticeStore: off } })).att).toBeUndefined();
    expect((await w.real("whos_next", {}, CLAUDE, { noticeStore: off })).text).toBe("I cannot tell what is waiting: the notice state is unavailable.");
  });
});

describe("T0 sanity", () => { it("the world starts at the fixed time", () => { expect(mk().now()).toBe(T0); }); });

describe("the spoken length limit", () => {
  it("whos_next stays within the limit with the tail and a no-longer-waiting sentence, and the answer is never pushed out", async () => {
    const w = mk();
    const LONG = "The rollout finished on all three nodes and the health checks are green. ".repeat(6);
    w.send("s1"); w.reply("s1", LONG);
    for (let i = 2; i <= 6; i++) { w.send(`s${i}`); w.reply(`s${i}`, `Answer ${i}.`); }
    expect((await w.call()).att).toBeDefined();
    w.store.retireSession("s4");   // iris was named by the note, then her session closed
    const out = await w.real("whos_next", {});
    expect(out.text.length).toBeLessThanOrEqual(SPOKEN_MAX);
    expect(out.text).toMatch(/^luna answered, about \d+ words, starting/);
    expect(out.text).toContain("The rollout finished");
    expect((out.structured as any).updates_waiting.no_longer_waiting).toEqual(["iris"]);   // always in the structured content, in the text only when it fits
  });

  it("the note is its own block: a result at the spoken limit keeps its whole text", async () => {
    const w = mk();
    for (let i = 1; i <= 6; i++) { w.send(`s${i}`); w.reply(`s${i}`, `Answer ${i}.`); }
    const text = "y".repeat(SPOKEN_MAX);
    const { r, att } = await w.call({ text });
    expect(wire(r, att)[0]).toHaveLength(SPOKEN_MAX);
    expect(att!.note.length).toBeLessThanOrEqual(NOTE_MAX);
    expect(att!.note).toMatch(/2 more/);
  });
});

describe("the ledger is bounded", () => {
  it("at most 64 clients and 200 items are kept", async () => {
    const { MentionLedger, LEDGER_GAP_MS, MAX_LEDGER_ITEMS, MAX_LEDGER_KEYS } = await import("../src/notice-pacing.js");
    let t = 0;
    const l = new MentionLedger({ now: () => t });
    for (let i = 0; i < 200; i++) l.touch(MentionLedger.key(["a"], `client-${i}`));
    expect((l as any).keys.size).toBeLessThanOrEqual(MAX_LEDGER_KEYS);
    const k = MentionLedger.key(["a"], "one");
    const entries = Array.from({ length: 300 }, (_, i) => ({ key: `k${i}`, agent: `a${i}`, short: `a${i}`, kinds: ["answered"], ids: [`id${i}`], kindOf: {}, blockingIds: [], updates: 1, blocked: false, earlier: false, again: false, first: { id: `id${i}`, kind: "answered", agent: `a${i}`, since: i } })) as any;
    l.record(k, entries);
    expect(l.state(k).items.size).toBeLessThanOrEqual(MAX_LEDGER_ITEMS);
    t += LEDGER_GAP_MS;
    expect(l.touch(k).items.size).toBe(0);   // a call gap empties it
  });
});

describe("instructions", () => {
  it("one carries UPDATES_LINE and the new send line; inline and a missing value are today's lines byte for byte", async () => {
    const { instructionsFor: f, ATTENTION_LINE, UPDATES_LINE, SEND_SILENCE_LINE, SEND_SILENCE_LINE_ONE } = await import("../src/instructions.js");
    expect(f({ notices: true, pacing: "one" })).toContain(UPDATES_LINE);
    expect(f({ notices: true, pacing: "one" })).toContain(SEND_SILENCE_LINE_ONE);
    expect(f({ notices: true, pacing: "one" })).not.toContain(ATTENTION_LINE);
    expect(f({ notices: true, pacing: "one" })).not.toContain(SEND_SILENCE_LINE);
    expect(f({ notices: true, pacing: "inline" })).toBe(f({ notices: true }));
    expect(f({ notices: true })).toContain(ATTENTION_LINE);
    expect(f({ notices: false, pacing: "one" })).toBe(f({ notices: false }));
    expect(f({ notices: true, catchUp: true, stepUp: true, pacing: "one" }).length).toBeLessThan(4096);
    expect(SEND_SILENCE_LINE_ONE).not.toContain("until there is news");
    expect(UPDATES_LINE).not.toMatch(/say it|tell the user/i);   // facts and guidance, not a line to recite
  });
});
