// Recap S3 (gcw-who65) G9: GC_MCP_RECAP_LANDED_KEYS is validated at startup; unset means none.
import { describe, expect, it } from "vitest";
import { parseLandedKeys, MAX_LANDED_KEYS } from "../src/landed-keys.js";
import { parseRecapLevel, recapLevelNotes } from "../src/recap-level.js";

describe("GC_MCP_RECAP_LANDED_KEYS", () => {
  it("unset or empty is no keys", () => { expect(parseLandedKeys(undefined)).toEqual({ keys: [] }); expect(parseLandedKeys("  ")).toEqual({ keys: [] }); });
  it("a comma list, trimmed and de-duplicated", () => expect(parseLandedKeys(" gascity.merged_pr_number, gascity.merged_at ,gascity.merged_at")).toEqual({ keys: ["gascity.merged_pr_number", "gascity.merged_at"] }));
  it("more than 8 keys refuses to start", () => {
    const r = parseLandedKeys(Array.from({ length: MAX_LANDED_KEYS + 1 }, (_, i) => `k${i}`).join(","));
    expect(r).toHaveProperty("error");
  });
  it.each(["a b", "a;b", "a\nb", "x".repeat(65), "key=1", "../x", "a,,b"])("refuses a bad key %j", (raw) => expect(parseLandedKeys(raw)).toHaveProperty("error"));
  it("the error never echoes a long value", () => { const r = parseLandedKeys(`${"z".repeat(500)} x`) as { error: string }; expect(r.error.length).toBeLessThan(200); });
  it("a key that would expose the owner's address is refused", () => expect(parseLandedKeys("owner")).toHaveProperty("error"));
});

describe("level 3 start-up notes", () => {
  it("level 3 no longer acts as level 2", () => { expect(recapLevelNotes(3, { catchUp: true, notices: true }).join(" ")).not.toMatch(/reserved|acts as level 2/); });
  it("level 3 without catch_up says it has no effect", () => expect(recapLevelNotes(3, { catchUp: false, notices: true }).join(" ")).toMatch(/level 3.*GC_MCP_CATCH_UP is off/));
  it("keys without level 3 say they have no effect", () => expect(recapLevelNotes(2, { catchUp: true, notices: true, landedKeys: 2 }).join(" ")).toMatch(/GC_MCP_RECAP_LANDED_KEYS.*no effect/));
  it("still parses 0-3 only", () => { expect(parseRecapLevel("3")).toEqual({ level: 3 }); expect(parseRecapLevel("4")).toHaveProperty("error"); });
});
