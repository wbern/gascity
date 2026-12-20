import { describe, expect, it } from "vitest";
import { toContent } from "../src/server.js";
import { contentBlocks, toCallToolResult } from "../src/tasks.js";

// A silent wait_for_reply window returns text "". Strict non-Tasks clients (ChatGPT, Codex, Gemini) may reject an empty text block,
// so the spoken block is omitted and the structured JSON block carries the answer on its own.
describe("tool result content blocks", () => {
  const structured = { continue_wait: { handle: "h1" }, turn_complete: false };

  it("omits an empty spoken text block when structured content is present", () => {
    expect(toContent({ text: "", structured })).toEqual([{ type: "text", text: JSON.stringify(structured) }]);
    expect(toCallToolResult({ text: "", structured }).content).toEqual([{ type: "text", text: JSON.stringify(structured) }]);
  });

  it("keeps spoken text first, then the structured JSON", () => {
    expect(contentBlocks({ text: "Sent to helper.", structured })).toEqual([
      { type: "text", text: "Sent to helper." },
      { type: "text", text: JSON.stringify(structured) },
    ]);
  });

  it("never returns an empty content array", () => {
    expect(contentBlocks({ text: "", structured: {} })).toEqual([{ type: "text", text: "" }]);
    expect(contentBlocks({ text: "ok", structured: {} })).toEqual([{ type: "text", text: "ok" }]);
  });
});
