// Recap S4 (gcw-48dp7): latest_reply, read_more and wait_for_reply are byte-identical to develop (recorded at 06383b341f, before any S4 change) whenever there is nothing to add:
// the switch off (whatever the mark says), and the switch on with nothing unheard. Levels 0 to 3, voice and chat, the Tasks result form included. One test per case, level and tool,
// so none is long. RECORD_GOLDEN=1 on that commit re-records (all at once).
import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import { a, cleanWorld, H, MIN, T0, u, world, type T, type WorldOpts } from "./fixtures/recap-s4-world.js";

const GOLDEN = new URL("./fixtures/recap-s4-golden.json", import.meta.url);
const record = process.env.RECORD_GOLDEN === "1";
const recorded: Record<string, unknown> = {};
const golden: Record<string, unknown> = record ? {} : JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
const own = (): T[] => [u("status?", T0 - 10 * MIN), a("Let me check.", T0 - 9 * MIN), a("All green now.", T0 - 5 * MIN)];
const earlier = (): T[] => [a("Started the migration.", T0 - 5 * H), a("Migration paused on a lock.", T0 - 4 * H), ...own()];
const CASES: Record<string, WorldOpts> = {
  offThreeHourMark: { turns: earlier(), markAgo: 3 * H, bookmarkAgo: 6 * H },
  onNinetyMinuteMark: { turns: earlier(), on: true, markAgo: 90 * MIN, bookmarkAgo: 6 * H },
  onNothingBetween: { turns: own(), on: true, markAgo: 3 * H, bookmarkAgo: 6 * H },
  onNoMarkNoAbsence: { turns: earlier(), on: true },
};
const rec = (r: { text: string; structured: unknown }) => ({ text: r.text, structured: r.structured });
const check = (key: string, value: unknown): void => { if (record) recorded[key] = value; else expect(JSON.parse(JSON.stringify(value))).toEqual(golden[key]); };
afterAll(() => { if (record) fs.writeFileSync(GOLDEN, JSON.stringify(recorded, null, 1) + "\n"); });

for (const [name, base] of Object.entries(CASES)) for (const level of [0, 1, 2, 3]) describe(`${name} at level ${level}: byte-identical to develop`, () => {
  const opts = (): WorldOpts => ({ ...base, level, bookmark: level >= 2 });
  for (const mode of ["voice", "chat"]) {
    const args = mode === "chat" ? { mode: "chat" } : {};
    const key = `${name}:L${level}:${mode}`;
    it(`${mode} latest_reply`, async () => { try { const w = world(opts()); check(`${key}:latest_reply`, rec(await w.tool("latest_reply").handler({ session: "devops", ...args }))); } finally { cleanWorld(); } });
    it(`${mode} read_more`, async () => { try { const w = world(opts()); check(`${key}:read_more`, rec(await w.tool("read_more").handler({ session: "devops", offset: 0, ...args }))); } finally { cleanWorld(); } });
    it(`${mode} wait_for_reply, and its Tasks form`, async () => {
      try {
        const w = world(opts()); const handle = w.send(10 * MIN);
        const r = await w.tool("wait_for_reply").handler({ handle, max_seconds: 1, ...args });
        check(`${key}:wait_for_reply`, rec(r)); check(`${key}:wait_for_reply:task`, w.asTask(r));
      } finally { cleanWorld(); }
    });
  }
});
