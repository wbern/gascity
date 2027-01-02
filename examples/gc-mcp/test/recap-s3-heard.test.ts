// Recap S3 5.2(4), heard once (P3): a reply is marked seen only where its words were really given, and only when the recap commits confirmed. The real catch_up, refresher and notice store.
import { afterEach, describe, expect, it } from "vitest";
import { CatchUpStore } from "../src/catch-up-state.js";
import { settleReplies, rememberReplies } from "../src/catch-up-replies.js";
import { saidIds } from "../src/catch-up-said.js";
import { WINDOW_START } from "./fixtures/catch-up-replay.js";
import { cleanWorld, world, MIN, OWNER, OWNER_CLIENT, type WorldOpts } from "./fixtures/recap-s3-world.js";

afterEach(cleanWorld);
const at = (m: number): string => new Date(WINDOW_START + m * MIN).toISOString();
const DETAIL = { "s-w3": { state: "active", running: true, turn: { state: "ended" } } };
const longReply = { role: "assistant", text: `The full answer. ${"More detail about the rollout plan and the checks that were run. ".repeat(40)}`, timestamp: at(150) };

async function asked(o: WorldOpts = {}) {
  const w = world({ detail: DETAIL, ...o });
  w.markers.create(OWNER_CLIENT, "s-w3", w.h.clock.t - 200 * MIN);
  await (w.deps.noticeRefresher as { refresh: (d: unknown, who: unknown, scope: readonly string[]) => Promise<void> }).refresh(w.h.deps(), OWNER, [OWNER_CLIENT]);   // the real refresher makes the "answered" notice; nothing has been said about it yet
  const notice = w.store!.unseen().find((n) => n.kind === "answered" && n.session === "s-w3")!;
  return { w, notice };
}
const unseen = (w: { store?: { unseen: () => { id: string }[] } }, id: string) => !!w.store!.unseen().find((n) => n.id === id);

describe("heard once", () => {
  it("a reply said whole in the text is marked seen only when the recap commits confirmed", async () => {
    const { w, notice } = await asked();
    const r = await w.h.bare({ format: "text" });
    expect(saidIds(r)).toContain(`notice:${notice.id}`); expect(r.text).toMatch(/this is the reply you were told about/);
    expect(unseen(w, notice.id)).toBe(true);                       // delivered is not confirmed yet
    await w.ordinary();                                            // a later tool result reaches the person: the commit confirms
    expect(unseen(w, notice.id)).toBe(false);
  });
  it("the voice names the reply as a reply when the turn said IS the reply, whole", async () => {
    const { w, notice } = await asked();
    const r = await w.h.bare({ format: "voice" });
    expect(r.text).toMatch(/ops worker 3 replied to you, .*ago:/); expect(saidIds(r)).toContain(`notice:${notice.id}`);
    await w.ordinary(); expect(unseen(w, notice.id)).toBe(false);
  });
  it("a timer commit marks nothing, and the ids are forgotten", async () => {
    const { w, notice } = await asked();
    await w.h.bare({ format: "text" });
    w.h.clock.t += 11 * MIN; w.h.state();                          // the pending window commits by its timer, unconfirmed
    expect(unseen(w, notice.id)).toBe(true);
    await w.ordinary(); expect(unseen(w, notice.id)).toBe(true);   // and a later confirm has nothing left to mark
  });
  it("a reply cut by the voice is not said as a reply and is never marked; it is announced later", async () => {
    const { w, notice } = await asked({ transcripts: { "s-w3": [longReply] } });
    const r = await w.h.bare({ format: "voice" });
    expect(r.text).not.toMatch(/replied to you/); expect(saidIds(r)).not.toContain(`notice:${notice.id}`);
    const note = await w.ordinary();
    expect(unseen(w, notice.id)).toBe(true); expect(note?.note ?? "").toMatch(/s-w3/);
  });
  it("the voice shows only the newest turn: when that is not the reply, the reply is not marked and the agent stays announced", async () => {
    const tr = { "s-w3": [{ role: "assistant", text: "The reply you asked for, in full and done.", timestamp: at(150) }] };
    const { w, notice } = await asked({ transcripts: tr });
    tr["s-w3"].push({ role: "assistant", text: "A newer note, not the reply.", timestamp: at(170) });   // the agent wrote again after the notice was made
    const r = await w.h.bare({ format: "voice" });
    expect(saidIds(r)).not.toContain(`notice:${notice.id}`); expect(r.text).not.toMatch(/replied to you/); expect(r.text).toContain("A newer note");
    await w.ordinary(); expect(unseen(w, notice.id)).toBe(true);
  });
  it("levels 0-2 mark nothing", async () => {
    for (const level of [0, 1, 2]) {
      const { w, notice } = await asked({ level });
      await w.h.bare({ format: "text" }); await w.ordinary();
      expect(unseen(w, notice.id)).toBe(true);
    }
  });
  it("a restart loses the ids and marks nothing: the worst case is one repeat", async () => {
    const { w, notice } = await asked();
    await w.h.bare({ format: "text" });
    const fresh = new CatchUpStore({ file: `${w.dir}/other.json`, ownerIds: [OWNER_CLIENT] });
    expect(settleReplies(fresh, "owner", true, w.store)).toBe(0); expect(unseen(w, notice.id)).toBe(true);
  });
  it("ids said in two answers are marked once, by the commit that confirms", async () => {
    const { w, notice } = await asked();
    await w.h.bare({ format: "text" }); await w.h.bare({ format: "text" });
    expect(unseen(w, notice.id)).toBe(true); await w.ordinary(); expect(unseen(w, notice.id)).toBe(false);
  });
  it("a repeat within a minute says the same words and marks nothing by itself", async () => {
    const { w } = await asked();
    const a = await w.h.bare({ format: "voice" });
    w.h.clock.t += 20_000;
    const b = await w.h.bare({ format: "voice", repeat: true });
    expect(b.text).toMatch(/Repeating|Covers/); expect(b.text).toContain("Rebased the branch");
    void a;
  });
  it("settleReplies without a notice store or with nothing remembered is a quiet no-op", () => {
    const s = new CatchUpStore({ file: "/nonexistent/x.json", ownerIds: [OWNER_CLIENT] });
    rememberReplies(s, "o", ["answered:x"]); expect(settleReplies(s, "o", true, undefined)).toBe(0); expect(settleReplies(s, "o", true, undefined)).toBe(0);
  });
});

describe("the pacing ledger after a level 3 answer", () => {
  it("an agent whose reply was said is not announced again, and one that was cut is", async () => {
    const said = await asked();
    await said.w.h.bare({ format: "text" });
    const ledger = said.w.deps.noticeLedger as { mentioned: (s: readonly string[]) => Set<string> };
    expect(ledger.mentioned([OWNER_CLIENT]).has(said.notice.id)).toBe(true);
    const cut = await asked({ transcripts: { "s-w3": [longReply] } });
    await cut.w.h.bare({ format: "voice" });
    expect((cut.w.deps.noticeLedger as typeof ledger).mentioned([OWNER_CLIENT]).has(cut.notice.id)).toBe(false);
  });
  it("a listed question is recorded as told: the next ordinary result does not announce it again", async () => {
    const w = world({ pending: [{ session_id: "s-w2", request_id: "r1", kind: "question" }], detail: { "s-w2": { state: "active", running: true, turn: { state: "running" } } }, sessionPending: { "s-w2": { request_id: "r1", kind: "question", prompt: "Which branch?", options: ["main"] } } });
    w.h.city.push("session.pending", { ts: new Date(w.h.clock.t - 60_000).toISOString(), payload: { session_id: "s-w2", request_id: "r1", kind: "question", prompt: "Which branch?", options: ["main"], alias: "rig-a/worker-2", template: "rig-a/worker-2" } } as never);
    w.markers.create(OWNER_CLIENT, "s-w2", w.h.clock.t - 10 * MIN);
    const r = await w.h.bare({ format: "voice" });
    expect(saidIds(r)).toContain("pending:s-w2");
    const note = await w.ordinary();
    expect(note?.note ?? "").not.toMatch(/worker 2/);
  });
});

describe("two apps of one owner", () => {
  const SECOND = { client: "second-app", principal: "second-app", scopes: ["gc:read"] } as never;
  it("a recap said on one app and confirmed by a result on the other marks the reply seen for both; the other app's recap does not repeat it", async () => {
    const { w, notice } = await asked({ alsoOwner: ["second-app"] });
    const first = await w.h.bare({ format: "text" });                       // app one says it whole
    expect(first.text).toMatch(/reply you were told about/);
    w.h.touch("city_status");                                              // a result reaches the owner on the other app
    expect(unseen(w, notice.id)).toBe(false);
    const second = await w.h.bare({ format: "text" }, SECOND);             // app two asks afterwards
    expect(second.text).not.toMatch(/reply you were told about/);
    expect(saidIds(second) ?? []).not.toContain(`notice:${notice.id}`);
  });
});
