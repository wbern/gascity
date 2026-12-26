// Who else is waiting: the pure tail builder shared by whos_next and the notice hook, and the whos_next budget around it.
import { describe, it, expect } from "vitest";
import { speakable, waitingEntries, waitingTail, waitingView } from "../src/notice-waiting.js";
import { NOTICE_RANK, type NoticeKind, type StoredNotice } from "../src/notice-state.js";
import { whosNextFit } from "../src/whos-next.js";
import { SPOKEN_MAX } from "../src/target.js";

let n = 0;
const item = (agent: string, kind: NoticeKind = "answered", over: Partial<StoredNotice> = {}): StoredNotice => {
  n++;
  return { id: `${kind}:${n}`, kind, rank: NOTICE_RANK[kind], agent, session: over.session ?? `sess-${agent}`, handle: `h${String(n % 10).repeat(8)}-0000-0000-0000-${String(n).padStart(12, "0")}`,
    since: n, ref: "r", summary: "Done.", untrusted: true, announced: false, seen: false, expiresAt: 9e15, ...over };
};
const tail = (picked: StoredNotice, others: StoredNotice[], count?: number) => waitingTail(waitingEntries(picked, others), count).text;
const pick = item("devops");

describe("waitingTail", () => {
  it("is empty with nobody else waiting", () => { expect(tail(pick, [])).toBe(""); });
  it("names one, two and three agents waiting", () => {
    expect(tail(pick, [item("mayor")])).toBe("Also waiting: mayor.");
    expect(tail(pick, [item("mayor"), item("designer")])).toBe("Also waiting: mayor and designer.");
    expect(tail(pick, [item("mayor"), item("designer"), item("steve")])).toBe("Also waiting: mayor, designer and steve.");
  });
  it("splits asking from waiting, questions first, each in queue order", () => {
    expect(tail(pick, [item("designer"), item("architect", "needs_you")])).toBe("Also asking: architect. Waiting: designer.");
    expect(tail(pick, [item("architect", "needs_you"), item("steve", "needs_you")])).toBe("Also asking: architect and steve.");
  });
  it("names three in all and counts the rest as agents", () => {
    const others = ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9"].map((a) => item(a));
    expect(tail(pick, others)).toBe("Also waiting: a1, a2 and a3. And 6 more.");
    const mixed = [item("w1"), item("q1", "needs_you"), item("q2", "needs_you"), item("w2"), item("w3")];
    expect(tail(pick, mixed)).toBe("Also asking: q1 and q2. Waiting: w1. And 2 more.");
  });
  it("collapses an agent's items to one entry and names the picked agent's second item as 'again'", () => {
    const others = [item("mayor"), item("mayor", "needs_you"), item("devops", "answered", { session: pick.session })];
    const entries = waitingEntries(pick, others);
    expect(entries.map((e) => [e.short, e.items])).toEqual([["mayor", 2], ["devops again", 1]]);
    expect(waitingTail(entries).text).toBe("Also asking: mayor. Waiting: devops again.");
  });
  it("speaks the last segment of a name, clipped to 24, and the full name when two share a segment", () => {
    expect(tail(pick, [item("crm slash steve")])).toBe("Also waiting: steve.");
    expect(tail(pick, [item("x".repeat(60))])).toBe(`Also waiting: ${"x".repeat(23)}….`);
    expect(tail(pick, [item("crm slash steve"), item("gc slash steve")])).toBe("Also waiting: crm slash steve and gc slash steve.");
  });
  it("can be cut to fewer names, counting the rest", () => {
    const others = [item("a1"), item("a2"), item("a3")];
    expect(tail(pick, others, 1)).toBe("Also waiting: a1. And 2 more.");
  });
});

describe("waitingView and read deny", () => {
  it("counts items and agents, and lists at most eight", () => {
    const others = [...Array.from({ length: 9 }, (_, i) => item(`a${i}`)), item("a0")];
    const entries = waitingEntries(pick, others);
    const v = waitingView(entries, waitingTail(entries).named);
    expect(v).toMatchObject({ items: 10, agents: 9, named: 3 });
    expect(v.list).toHaveLength(8);
    expect(v.list[0]).toEqual({ agent: "a0", kinds: ["answered"], items: 2 });
  });
  it("carries names and kinds only: no summary, option, handle or session id", () => {
    const secret = item("mayor", "needs_you", { summary: "SECRET-SUMMARY", options: ["SECRET-OPTION"] });
    const entries = waitingEntries(pick, [secret]);
    const all = JSON.stringify([waitingTail(entries), waitingView(entries, 1)]);
    for (const s of ["SECRET-SUMMARY", "SECRET-OPTION", secret.handle, secret.session]) expect(all).not.toContain(s);
  });
  it("drops a read-denied agent: neither named nor counted", () => {
    const d: any = { readDeny: ["crm/*"] };
    const kept = speakable(d, [item("crm slash steve"), item("mayor")]);
    expect(kept.map((i) => i.agent)).toEqual(["mayor"]);
  });
});

describe("whosNextFit: the 280-character budget", () => {
  const LONG = `${"word ".repeat(40)}`.trim();
  const clipped = (agent: string) => item(agent, "answered", { summary: `${LONG.slice(0, 159)}…`, words: 240 });
  it("keeps item plus tail within 280 by dropping names, then shortening the preview, never below 100", () => {
    const others = Array.from({ length: 9 }, (_, i) => item(`agent${i}`));
    const p = clipped("devops");
    const out = whosNextFit(p, waitingEntries(p, others));
    expect(out.text.length).toBeLessThanOrEqual(SPOKEN_MAX);
    expect(out.tail.named).toBeGreaterThanOrEqual(1);
    expect(out.text).toContain("And 8 more.");
    expect(out.text).toContain("offer to read it.");
  });
  it("gives a short answer all three names", () => {
    const others = Array.from({ length: 4 }, (_, i) => item(`agent${i}`));
    const out = whosNextFit(item("devops"), waitingEntries(item("devops"), others));
    expect(out.tail.named).toBe(3);
  });
  it("never shortens a question: it takes a one-name tail and may pass 280", () => {
    const q = item("architect", "needs_you", { summary: "q".repeat(150), options: ["o".repeat(100), "p".repeat(100), "r".repeat(100)] });
    const out = whosNextFit(q, waitingEntries(q, [item("mayor"), item("steve")]));
    expect(out.text.length).toBeGreaterThan(SPOKEN_MAX);
    expect(out.text).toContain("Also waiting: mayor. And 1 more.");
    expect(out.text).toContain("p".repeat(100));
  });
});
