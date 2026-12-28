// The spoken shape of a recap: the 400 character budget, the round-robin pick, the untrusted mark, the tail, the fit loop and the unconfirmed-recap sentence.
import { describe, it, expect } from "vitest";
import { BRIEFING_MAX } from "../src/briefing.js";
import { buildBroken, buildMoving, type Item, type Section } from "../src/catch-up-sections.js";
import { UNCONFIRMED_SENTENCE, TOP_ITEMS, decodePage, encodePage, fitVoice, headlineParts, pageVoice, ranked, relative } from "../src/catch-up-shape.js";
import { UNTRUSTED_MARK } from "../src/voice.js";
import type { FailureGroup } from "../src/order-failures.js";

const failure = (subject: string, count: number, reason: string): FailureGroup => ({ subject, count, first: "2026-12-27T10:00:00.000Z", last: "2026-12-27T11:00:00.000Z", reason, success_checked: true });
const deps = {} as never;
const FROM = { seq: 1, at: Date.parse("2026-12-27T10:13:00Z") }, THROUGH = { seq: 99, at: Date.parse("2026-12-27T14:02:00Z") };
const turn = (min: number, text: string) => ({ role: "assistant", text, timestamp: new Date(FROM.at + min * 60_000).toISOString() });

const broken = (n: number): Section => buildBroken(deps, undefined, Array.from({ length: n }, (_, i) => failure(`rig-a/job-${i}`, 5 + i, "order timeout of 5m0s exceeded: context deadline exceeded")), [], new Map(), []);
const moving = (n: number): Section => buildMoving(Array.from({ length: n }, (_, i) => ({ session: { id: `s${i}`, alias: `team/agent-${i}` }, turns: [turn(10, `Finished item number ${i} and every check is green.`)] })), [], FROM, THROUGH);
const none = (id: Section["id"]): Section => ({ id, items: [], extra: {} });
const speak = (i: Item, tight = false) => i.speak(tight);
const HEADLINE = "Since you caught up 3 hours 49 minutes ago: 4 jobs failing, no work closed, 3 agents worked, nothing new needs you (3 older decisions open)";

describe("relative spans", () => {
  it("says minutes, hours with minutes, and days with hours", () => {
    expect([relative(30_000), relative(12 * 60_000), relative(229 * 60_000), relative(120 * 60_000), relative(49 * 3_600_000), relative(50 * 3_600_000 + 5 * 60_000)])
      .toEqual(["1 minute", "12 minutes", "3 hours 49 minutes", "2 hours", "2 days 1 hour", "2 days 2 hours"]);
  });
});

describe("the headline parts", () => {
  it("is a count or the explicit empty phrase in each part, in the fixed order", () => {
    expect(headlineParts([none("needs_you"), none("broken"), none("landed"), none("moving")], {})).toBe("nothing failing, no work closed, no agent turns, nothing new needs you");
    expect(headlineParts([{ ...none("needs_you"), extra: { older_decisions: 3 } }, broken(4), none("landed"), moving(3)], {})).toBe("4 jobs failing, no work closed, 3 agents worked, nothing new needs you (3 older decisions open)");
    expect(headlineParts([none("needs_you"), broken(1), none("landed"), moving(1)], {})).toContain("1 job failing, no work closed, 1 agent worked");
  });
  it("says what it could not read in place of a count, never a zero", () => {
    expect(headlineParts([none("needs_you"), none("broken"), none("landed"), none("moving")], { broken: true, landed: true, moving: true, needs: true }))
      .toBe("couldn't read the failing jobs, couldn't read closed work, couldn't read the agents, couldn't read decisions and mail");
  });
});

describe("the pick and the budget", () => {
  it("hands out items round-robin over the non-empty sections, and speaks them in section order", () => {
    const secs = [none("needs_you"), broken(3), none("landed"), moving(3)];
    expect(ranked(secs).map((i) => i.id)).toEqual(["order:rig-a/job-0", "session:s0", "order:rig-a/job-1", "session:s1", "order:rig-a/job-2", "session:s2"]);
    const out = fitVoice({ headline: HEADLINE, notes: [], items: ranked(secs), rest: 3 }, 10_000);
    expect(out.spoken.map((i) => i.id)).toEqual(["order:rig-a/job-0", "order:rig-a/job-1", "session:s0"]);   // the top three, broken before moving
  });

  it("fits 400 characters by giving up items, never the headline: three, then two, then fewer as the budget shrinks, then none", () => {
    const items = ranked([none("needs_you"), broken(2), none("landed"), moving(2)]);
    const run = (max: number) => fitVoice({ headline: HEADLINE, notes: [], items, rest: 1 }, max);
    const full = run(10_000);
    expect(full.spoken).toHaveLength(3);
    expect(run(full.text.length - 1).spoken).toHaveLength(2);
    let last = 3;
    for (let max = full.text.length; max >= 100; max -= 10) {
      const t = run(max);
      expect(t.spoken.length).toBeLessThanOrEqual(last);
      last = t.spoken.length;
      expect(t.text).toContain(HEADLINE);
      if (t.spoken.length > 0 || max >= HEADLINE.length + 22) expect(t.text.length <= max || t.spoken.length === 0).toBe(true);
    }
    const none0 = run(100);
    expect(none0.spoken).toHaveLength(0);
    expect(none0.text).toContain("Want more? 1 more.");
    expect(none0.text.length).toBeGreaterThan(100);   // the headline stays whole even when it alone is over the budget
  });

  it("shortens a long reason and a long line before it gives up a second item", () => {
    const long = buildBroken(deps, undefined, [failure("rig-a/job-0", 9, "x".repeat(10) + " " + "word ".repeat(30))], [], new Map(), []);
    const loud = buildMoving([{ session: { id: "s1", alias: "team/a" }, turns: [turn(3, "This line goes on and on and on and on, well past what fits in a short spoken sentence.")] }], [], FROM, THROUGH);
    const items = ranked([none("needs_you"), long, none("landed"), loud]);
    const wide = fitVoice({ headline: HEADLINE, notes: [], items, rest: 0 }, 10_000);
    const squeezed = fitVoice({ headline: HEADLINE, notes: [], items, rest: 0 }, wide.text.length - 15);
    expect(squeezed.spoken).toHaveLength(2);
    expect(squeezed.text.length).toBeLessThan(wide.text.length);
  });

  it("never cuts the unconfirmed sentence, the notes or the offer, and still speaks two items in 400 characters with all three present", () => {
    const items = ranked([none("needs_you"), broken(2), none("landed"), moving(2)]);
    const offer = "Want overseer to dig deeper?";
    const out = fitVoice({ prefix: UNCONFIRMED_SENTENCE, headline: HEADLINE, notes: [], items, rest: 2, offer });
    expect(out.text.length).toBeLessThanOrEqual(BRIEFING_MAX);
    expect(out.spoken.length).toBeGreaterThanOrEqual(2);
    expect(out.text.startsWith(`${UNCONFIRMED_SENTENCE} Since you caught up`)).toBe(true);
    expect(out.text.endsWith(offer)).toBe(true);
    expect(out.text).toContain("Want more? 2 more.");
    const withNotes = fitVoice({ headline: HEADLINE, notes: ["I couldn't read mail, so I'll cover this stretch again next time."], items, rest: 2 }, 300);
    expect(withNotes.text).toContain("I couldn't read mail, so I'll cover this stretch again next time.");
  });

  it("still speaks two items with the unconfirmed sentence and the busy-and-queue offer, the busy line must fit like the idle one", () => {
    const items = ranked([none("needs_you"), broken(2), none("landed"), moving(2)]);
    const out = fitVoice({ prefix: UNCONFIRMED_SENTENCE, headline: HEADLINE, notes: [], items, rest: 2, offer: "overseer is busy; queue it?" });
    expect(out.text.length).toBeLessThanOrEqual(BRIEFING_MAX);
    expect(out.spoken.length).toBeGreaterThanOrEqual(2);
    expect(out.text.endsWith("overseer is busy; queue it?")).toBe(true);
  });

  it("keeps the unconfirmed sentence at 45 characters or fewer", () => { expect(UNCONFIRMED_SENTENCE.length).toBeLessThanOrEqual(45); });
});

describe("agent-written text and the untrusted mark", () => {
  it("stands once, before the first agent-written text, and not at all when no item has agent text", () => {
    const items = ranked([none("needs_you"), broken(2), none("landed"), moving(2)]);
    const text = fitVoice({ headline: HEADLINE, notes: [], items, rest: 0 }, 10_000).text;
    expect(text.match(/untrusted content/g)).toHaveLength(1);
    expect(text.indexOf(UNTRUSTED_MARK)).toBeGreaterThan(text.indexOf("job-0".replace("job-0", "job 0")) - 1);
    expect(text).toMatch(new RegExp(`team agent 0 said ${UNTRUSTED_MARK.replace(/[()]/g, "\\$&")}: Finished item number 0`));
    const onlyOrders = fitVoice({ headline: HEADLINE, notes: [], items: ranked([broken(2)]), rest: 0 }, 10_000).text;
    expect(onlyOrders).not.toContain("untrusted");
  });

  it("scrubs the line an agent wrote: no ids, links or paths, at least three words, and its first line only", () => {
    const sec = buildMoving([{ session: { id: "s9", alias: "team/agent-9" }, turns: [turn(5, "Done.\nSecond line"), turn(9, "See https://example.com/x and gcw-abc12 in /home/x/y\nmore text here")] }], [], FROM, THROUGH);
    const said = speak(sec.items[0]);
    expect(said.text).not.toMatch(/https?:|gcw-|\/home/);
    expect(said.text!.split(/\s+/).length).toBeGreaterThanOrEqual(3);
    expect(sec.items[0].view.line).toBe("See [link] and gcw-abc12 in /home/x/y");
  });

  it("uses the newest in-window turn whose first line is still a sentence, and ignores undated turns and turns outside the window", () => {
    const old = { role: "assistant", text: "A fine long line from before the window began.", timestamp: new Date(FROM.at - 60_000).toISOString() };
    const undated = { role: "assistant", text: "An undated line that must never be used at all." };
    const sec = buildMoving([{ session: { id: "s1", alias: "team/a" }, turns: [old, turn(3, "Merged the shared helpers cleanly now."), turn(8, "ok"), undated] }], [], FROM, THROUGH);
    expect(sec.items[0].view).toMatchObject({ turns: 2, line: "Merged the shared helpers cleanly now." });
  });

  it("names a session with no readable line by its turn count, with no agent text and no mark", () => {
    const sec = buildMoving([{ session: { id: "s1", alias: "team/a" }, turns: [turn(3, "ok"), turn(4, "done")] }], [], FROM, THROUGH);
    expect(speak(sec.items[0])).toEqual({ lead: "team a had 2 turns" });
  });
});

describe("pages and tokens", () => {
  it("speaks the next items in section order with the offer of more, or says there is nothing more", () => {
    const items = ranked([none("needs_you"), broken(2), none("landed"), moving(2)]).slice(1, 4);
    const t = pageVoice(items, 2);
    expect(t.endsWith("Want more? 2 more.")).toBe(true);
    expect(t.indexOf("job 1")).toBeLessThan(t.indexOf("agent"));
    expect(pageVoice([], 0)).toBe("That's everything.");
  });

  it("round-trips a token made of digits and dots only, and refuses anything else", () => {
    const tok = { v: 1 as const, from: { seq: 100, at: 1798366380000 }, through: { seq: 3772, at: 1798380120000 }, offset: TOP_ITEMS };
    const s = encodePage(tok);
    expect(s).toMatch(/^c1(\.\d+){5}$/);
    expect(decodePage(s)).toEqual(tok);
    for (const bad of ["", "c1", "c2.1.2.3.4.5", "c1.1.2.3.4", "c1.1.2.3.4.200", "c1.a.2.3.4.5", "c1.1.2.3.4.5.6", "c1.-1.2.3.4.5", `c1.${"9".repeat(17)}.2.3.4.5`]) expect(decodePage(bad), bad).toBeUndefined();
  });
});
