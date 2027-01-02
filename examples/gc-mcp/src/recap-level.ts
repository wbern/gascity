// GC_MCP_RECAP_LEVEL: 0 (default) to 3. Parsed here so the start-up refusal and the "no effect" lines can be tested without starting the server.
export const MAX_RECAP_LEVEL = 3;

/** The level a setting names, or an error message for the start-up refusal. Unset or empty is 0. */
export function parseRecapLevel(raw: string | undefined): { level: number } | { error: string } {
  const v = (raw ?? "").trim();
  if (v === "") return { level: 0 };
  if (!/^[0-3]$/.test(v)) return { error: `GC_MCP_RECAP_LEVEL must be 0, 1, 2 or 3 (got ${JSON.stringify(v).slice(0, 40)})` };
  return { level: Number(v) };
}

/** Lines for start-up: a level whose prerequisite flag is off says so, as the other sub-flags do. */
export function recapLevelNotes(level: number, on: { catchUp: boolean; notices: boolean }): string[] {
  const out: string[] = [];
  if (level >= 1 && !on.catchUp && !on.notices) out.push(`GC_MCP_RECAP_LEVEL=${level} has no effect at level 1: GC_MCP_CATCH_UP and GC_MCP_ATTENTION_NOTICES are both off`);
  else if (level >= 1 && !on.catchUp) out.push("recap level 1: GC_MCP_CATCH_UP is off, so only the closed-session notice retirement applies");
  if (level >= 2 && !on.catchUp) out.push("recap level 2: GC_MCP_CATCH_UP is off, so the since-you-were-last-here window has no effect; the marks in recap-marks.json are still recorded");
  if (level >= 3) out.push("recap level 3 is reserved for the facts-by-category shape and acts as level 2 for now");
  return out;
}
