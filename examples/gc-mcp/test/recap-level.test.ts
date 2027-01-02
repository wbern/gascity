// GC_MCP_RECAP_LEVEL parsing and the start-up "no effect" lines (G4).
import { describe, expect, it } from "vitest";
import { parseRecapLevel, recapLevelNotes } from "../src/recap-level.js";

describe("recap level", () => {
  it("0 to 3 parse; unset is 0; 4 and anything else is an error naming the variable", () => {
    expect(parseRecapLevel(undefined)).toEqual({ level: 0 }); expect(parseRecapLevel(" 2 ")).toEqual({ level: 2 });
    for (const bad of ["4", "9", "-1", "x", "1.5"]) expect(parseRecapLevel(bad)).toEqual({ error: expect.stringContaining("GC_MCP_RECAP_LEVEL must be 0, 1, 2 or 3") });
  });
  it("a level whose prerequisite is off says it has no effect", () => {
    expect(recapLevelNotes(0, { catchUp: false, notices: false })).toEqual([]);
    expect(recapLevelNotes(1, { catchUp: false, notices: false })[0]).toContain("no effect");
    expect(recapLevelNotes(1, { catchUp: true, notices: false })).toEqual([]);
    expect(recapLevelNotes(2, { catchUp: false, notices: true }).join("\n")).toContain("window has no effect");
    expect(recapLevelNotes(2, { catchUp: true, notices: false })).toEqual([]);
    expect(recapLevelNotes(3, { catchUp: true, notices: true }).join("\n")).toContain("acts as level 2");
  });
});
