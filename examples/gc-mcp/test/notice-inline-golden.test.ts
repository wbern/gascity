// Pacing A: `inline` is byte-identical to develop. Every path where a notice rides on a result, whos_next, the instructions and the follow instruction were recorded from origin/develop
// at 500ab5a3f8 (#414), BEFORE pacing changed anything; `noticePacing` absent and "inline" must both reproduce them exactly. Set RECORD_GOLDEN=1 on a checkout of that commit to re-record.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import { cleanWorlds, noticeWorld, DEVOPS, ARCH, CLAUDE } from "./fixtures/notice-world.js";
import { instructionsFor } from "../src/instructions.js";
import { followInstruction } from "../src/voice.js";
import { needsYouId, NOTICE_RANK } from "../src/notice-state.js";
import { contentBlocks } from "../src/tasks.js";

afterEach(cleanWorlds);
const GOLDEN = new URL("./fixtures/notice-inline-golden.json", import.meta.url);
const LONG = "The rollout finished on all three nodes and the health checks are green. ".repeat(6);

/** Handles are random: name them by first appearance. */
function normalise(v: unknown): unknown {
  const seen = new Map<string, string>();
  const text = JSON.stringify(v).replace(/h[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (h) => { if (!seen.has(h)) seen.set(h, `H${seen.size + 1}`); return seen.get(h)!; });
  return JSON.parse(text);
}
/** What server.ts puts on the wire for a result and its notice. */
const wire = (r: { text: string; structured: Record<string, unknown> }, att?: { text: string; structured: Record<string, unknown> }) =>
  att ? { content: [{ type: "text", text: att.text }, ...contentBlocks({ text: r.text, structured: att.structured })], structuredContent: att.structured } : { content: contentBlocks(r), structuredContent: r.structured };

async function scenarios(pacing: "absent" | "inline"): Promise<Record<string, unknown>> {
  const deps = pacing === "inline" ? { noticePacing: "inline" } : {};
  const out: Record<string, unknown> = {};
  const w = () => noticeWorld({ deps, ambient: [DEVOPS, ARCH] });

  { const x = w(); x.send("s1"); x.reply("s1", "Everything is green."); const { r, att } = await x.call(); out.answered_read = wire(r, att); out.answered_read_second = wire(r, (await x.call()).att); }
  { const x = w(); x.send("s1"); x.send("s2"); x.send("s3"); x.reply("s1", "Done one."); x.reply("s2", "Done two."); x.reply("s3", "Done three."); const { r, att } = await x.call({ name: "send_to_session", isWrite: true, text: "Sent to luna." }); out.answered_write_tail = wire(r, att); }
  { const x = w(); x.send("s1"); x.send("s2"); x.reply("s1", LONG); x.reply("s2", "Short."); const { r, att } = await x.call(); out.clipped_read_tail = wire(r, att); }
  { const x = w(); const h = x.send("s2"); x.store.upsert({ id: needsYouId(7), kind: "needs_you", rank: NOTICE_RANK.needs_you, agent: "steve", session: "s2", handle: h, since: x.now(), ref: "req-1", summary: "Merge now or wait?", options: ["merge", "wait"], untrusted: true }, x.now() + 86_400_000);
    const { r, att } = await x.call(); out.needs_you_read = wire(r, att); }
  { const x = w(); const h = x.send("s2"); x.store.upsert({ id: needsYouId(7), kind: "needs_you", rank: NOTICE_RANK.needs_you, agent: "steve", session: "s2", handle: h, since: x.now(), ref: "req-1", summary: "Merge now or wait?", options: ["merge", "wait"], untrusted: true }, x.now() + 86_400_000);
    const { r, att } = await x.call({ name: "send_to_session", isWrite: true, text: "Sent to luna." }); out.needs_you_write = wire(r, att); }
  { const x = w(); x.send("s1"); x.reply("s1", "Old answer."); x.advance(5_000); x.send("s1"); const { r, att } = await x.call({ name: "send_to_session", isWrite: true, structured: { id: "s1", sent: true }, text: "Sent to luna." }); out.earlier_own_send = wire(r, att); }
  { const x = noticeWorld({ deps: { ...deps, noticesMidWait: true } }); x.send("s1"); x.send("s2"); x.reply("s1", "First."); x.reply("s2", "Second."); const { r, att } = await x.call({ structured: { ok: true, elapsed_s: 3, keep_following: { silent: true } } }); out.midwait_trimmed = wire(r, att); }
  { const x = noticeWorld({ deps: { ...deps, noticesMidWait: true } }); x.send("s1"); x.reply("s1", "First."); const { r, att } = await x.call({ structured: { ok: true, elapsed_s: 3, keep_following: { silent: true } } }); out.midwait_single = wire(r, att); }
  { const x = w(); x.send("s1"); x.reply("s1", "Hello."); const { r, att } = await x.call({ structured: { ok: true, error: true } }); out.error_result = wire(r, att); }
  { const x = w(); await x.call(); x.advance(1_000); x.closeBead(DEVOPS); const { r, att } = await x.call(); out.ambient_closed_read = wire(r, att);
    x.advance(200_000); x.mail(ARCH); const b = await x.call({ name: "send_to_session", isWrite: true, text: "Sent." }); out.ambient_mail_write = wire(b.r, b.att);
    x.advance(200_000); x.pending(DEVOPS, "sess-d"); const c = await x.call(); out.ambient_question = wire(c.r, c.att); }
  { const x = w(); x.send("s1"); x.send("s2"); x.send("s3"); x.reply("s1", "Done one."); x.reply("s2", "Done two."); x.reply("s3", "Done three.");
    out.whos_next_1 = normalise(await x.real("whos_next", {})); out.whos_next_2 = normalise(await x.real("whos_next", {})); out.whos_next_3 = normalise(await x.real("whos_next", {})); out.whos_next_empty = normalise(await x.real("whos_next", {})); }
  { const x = w(); x.send("s1"); x.send("s2"); x.reply("s1", LONG); x.reply("s2", "Short."); out.whos_next_clipped = normalise(await x.real("whos_next", {})); }
  { const x = w(); await x.call(); x.advance(1_000); x.closeBead(DEVOPS); x.pending(ARCH, "sess-a"); x.advance(11_000); out.whos_next_ambient_1 = normalise(await x.real("whos_next", {})); out.whos_next_ambient_2 = normalise(await x.real("whos_next", {})); }
  { const x = w(); x.send("s1"); x.reply("s1", "Done."); x.d.markers = { ...x.d.markers, resolve: () => { throw new Error("unreadable"); }, openFor: () => { throw new Error("unreadable"); } }; out.whos_next_unreadable = normalise(await x.real("whos_next", {})); }
  for (const notices of [false, true]) for (const catchUp of [false, true]) for (const stepUp of [false, true]) out[`instructions_${notices}_${catchUp}_${stepUp}`] = instructionsFor({ notices, catchUp, stepUp, ...(pacing === "inline" ? { pacing: "inline" as never } : {}) });
  out.follow_false = followInstruction(false); out.follow_true = followInstruction(true);
  return normalise(out) as Record<string, unknown>;
}

describe("notice pacing: inline is byte-identical to develop", () => {
  it("every notice path, whos_next, the instructions and the follow instruction match the recorded develop output (pacing absent)", async () => {
    const got = JSON.stringify(await scenarios("absent"), null, 1) + "\n";
    if (process.env.RECORD_GOLDEN === "1") { fs.writeFileSync(GOLDEN, got); return; }
    expect(got).toBe(fs.readFileSync(GOLDEN, "utf8"));
  });
  it("the same with pacing set to inline", async () => {
    if (process.env.RECORD_GOLDEN === "1") return;
    expect(JSON.stringify(await scenarios("inline"), null, 1) + "\n").toBe(fs.readFileSync(GOLDEN, "utf8"));
  });
  it("records something for every path (a golden of empty results proves nothing)", () => {
    if (process.env.RECORD_GOLDEN === "1") return;
    const g = JSON.parse(fs.readFileSync(GOLDEN, "utf8")) as Record<string, any>;
    for (const k of ["answered_read", "answered_write_tail", "clipped_read_tail", "needs_you_read", "needs_you_write", "earlier_own_send", "midwait_trimmed", "ambient_closed_read", "ambient_mail_write", "ambient_question"]) {
      expect(g[k].content[0].text, k).toMatch(/^Attention: /);
      expect(g[k].structuredContent.notices, k).toHaveLength(1);
    }
    expect(g.answered_read_second.content[0].text).not.toMatch(/^Attention:/);
    expect(g.error_result.content[0].text).not.toMatch(/^Attention:/);
    expect(g.whos_next_1.text).toMatch(/Also waiting/);
    expect(g.whos_next_empty.text).toBe("Nothing is waiting.");
    expect(g.whos_next_unreadable.structured.unavailable).toBe(true);
    void CLAUDE;
  });
});
