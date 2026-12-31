// The shared backward tail reader for provider transcripts (GC_MCP_EXTERNAL_REPLY_SOURCE=transcript): one fd, positional reads, bounded by bytes, line size and time.
import { describe, it, expect } from "vitest";
import { readTail, type TailSource } from "../src/transcript-tail.js";

const src = (b: Buffer) => { const reads: [number, number][] = []; const s: TailSource = { size: b.length, read: async (pos, len) => { reads.push([pos, len]); return b.subarray(pos, pos + len); } }; return { s, reads }; };
const clock = (step = 0) => { let t = 0; return () => (t += step); };
const all = (lines: string[]) => undefined as undefined;

describe("readTail", () => {
  it("returns the complete lines of a small file in order, dropping nothing when it starts at byte 0", async () => {
    const { s } = src(Buffer.from('{"a":1}\n{"a":2}\n{"a":3}\n'));
    const r = await readTail(s, { now: clock(), stop: (l, i) => (i.reachedStart ? l : undefined) });
    expect(r.value).toEqual(['{"a":1}', '{"a":2}', '{"a":3}']);
    expect(r.reachedStart).toBe(true);
  });
  it("an unterminated last line (a write in progress) is dropped", async () => {
    const { s } = src(Buffer.from('{"a":1}\n{"a":2'));
    const r = await readTail(s, { now: clock(), stop: (l, i) => (i.reachedStart ? l : undefined) });
    expect(r.value).toEqual(['{"a":1}']);
  });
  it("the first line of a window that does not start at byte 0 is cut and dropped", async () => {
    const text = Array.from({ length: 10 }, (_, i) => `{"n":${i}}`).join("\n") + "\n";
    const { s } = src(Buffer.from(text));
    const r = await readTail(s, { now: clock(), chunk: 20, maxBytes: 40, stop: () => undefined });
    expect(r.reachedStart).toBe(false);
    expect(r.lines.at(-1)).toBe('{"n":9}');
    expect(r.lines.every((l) => l.startsWith('{"n":') && l.endsWith("}"))).toBe(true);   // no half line
    expect(r.lines.length).toBeGreaterThan(0);
  });
  it("a chunk boundary inside a multibyte character does not corrupt it", async () => {
    const text = Array.from({ length: 12 }, () => '{"t":"é漢字😀é"}').join("\n") + "\n";
    for (const chunk of [3, 5, 7, 11]) {
      const { s } = src(Buffer.from(text));
      const r = await readTail(s, { now: clock(), chunk, maxBytes: 10_000, stop: (l, i) => (i.reachedStart ? l : undefined) });
      expect(r.value).toHaveLength(12);
      for (const l of r.value!) expect(JSON.parse(l).t).toBe("é漢字😀é");
    }
  });
  it("a line over the line cap is skipped and counted, and marks the window capped", async () => {
    const big = JSON.stringify({ t: "x".repeat(200) });
    const { s } = src(Buffer.from(`{"a":1}\n${big}\n{"a":3}\n`));
    const r = await readTail(s, { now: clock(), lineMax: 100, stop: (l, i) => (i.reachedStart ? l : undefined) });
    expect(r.value).toEqual(['{"a":1}', '{"a":3}']);
    expect(r.skipped).toBe(1);
    expect(r.capped).toBe(true);
  });
  it("reads no further than the byte cap", async () => {
    const { s, reads } = src(Buffer.from('{"a":1}\n'.repeat(1000)));
    const r = await readTail(s, { now: clock(), chunk: 100, maxBytes: 500, stop: () => undefined });
    expect(reads.reduce((n, [, len]) => n + len, 0)).toBe(500);
    expect(r.reachedStart).toBe(false);
  });
  it("stops reading backward as soon as the source reports its anchor", async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `{"n":${i}}`);
    const { s, reads } = src(Buffer.from(lines.join("\n") + "\n"));
    const r = await readTail(s, { now: clock(), chunk: 1000, maxBytes: 1_000_000, stop: (l) => (l.includes('{"n":1990}') ? "found" : undefined) });
    expect(r.value).toBe("found");
    expect(reads.length).toBeLessThanOrEqual(2);
  });
  it("gives up on the time budget, with what it read", async () => {
    const { s } = src(Buffer.from('{"a":1}\n'.repeat(1000)));
    const r = await readTail(s, { now: clock(400), chunk: 100, budgetMs: 1500, maxBytes: 1_000_000, stop: () => undefined });
    expect(r.budget).toBe(true);
    expect(r.value).toBeUndefined();
  });
  it("a short read (the file shrank) ends the read instead of looping", async () => {
    const s: TailSource = { size: 1000, read: async () => Buffer.alloc(0) };
    const r = await readTail(s, { now: clock(), stop: () => undefined });
    expect(r.reachedStart).toBe(false);
    expect(r.lines).toEqual([]);
  });
});
