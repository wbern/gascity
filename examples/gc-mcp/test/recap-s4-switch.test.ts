// Recap S4: the switch GC_MCP_RECAP_BEFORE_REPLY: its start-up lines, and the one instruction line, which is served only when the switch can act.
import { describe, expect, it } from "vitest";
import { recapLevelNotes } from "../src/recap-level.js";
import { BEFORE_REPLY_LINE, instructionsFor } from "../src/instructions.js";

describe("GC_MCP_RECAP_BEFORE_REPLY start-up lines", () => {
  it("on at recap level 1 or 0: says it has no effect below level 2", () => {
    for (const level of [0, 1]) expect(recapLevelNotes(level, { catchUp: true, notices: true, beforeReply: true }).join("\n")).toMatch(/GC_MCP_RECAP_BEFORE_REPLY has no effect below recap level 2/);
  });
  it("on at level 2 with catch-up off: says the heard mark alone is used", () => {
    expect(recapLevelNotes(2, { catchUp: false, notices: true, beforeReply: true }).join("\n")).toMatch(/recap before the reply uses the heard mark only/);
  });
  it("on at level 2 or 3 with catch-up on, or off: no line about it", () => {
    for (const level of [2, 3]) expect(recapLevelNotes(level, { catchUp: true, notices: true, beforeReply: true }).join("\n")).not.toMatch(/BEFORE_REPLY|before the reply/);
    expect(recapLevelNotes(1, { catchUp: true, notices: true }).join("\n")).not.toMatch(/BEFORE_REPLY/);
  });
});

describe("the instruction line", () => {
  it("is exactly G5's wording", () => {
    expect(BEFORE_REPLY_LINE).toBe("If a result has `earlier_unheard`, give one sentence on it before the reply, say it is that agent's, then give the reply as usual, never instead of it. Say nothing passed or was approved unless its words say so.");
  });
  it("is served only when asked for; without it the instructions are as they were, at every level", () => {
    for (const recapLevel of [0, 1, 2, 3]) for (const catchUp of [true, false]) {
      expect(instructionsFor({ catchUp, recapLevel })).not.toContain("earlier_unheard");
      expect(instructionsFor({ catchUp, recapLevel, beforeReply: false })).toBe(instructionsFor({ catchUp, recapLevel }));
      expect(instructionsFor({ catchUp, recapLevel, beforeReply: true }).split("\n")).toContain(BEFORE_REPLY_LINE);
    }
  });
});
