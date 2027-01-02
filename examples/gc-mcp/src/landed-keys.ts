// GC_MCP_RECAP_LANDED_KEYS (recap S3): a comma list of at most 8 metadata keys a closed bead may carry that the recap shows verbatim in `landed.extra`
// (for example gascity.merged_pr_number on this fork). Unset means none. Names are validated at start-up; the values are agent-side text: redacted, clipped and untrusted where they are used.
export const MAX_LANDED_KEYS = 8;
const KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
/** Keys that are never surfaced: the bead's `owner` is an e-mail address. */
const NEVER = new Set(["owner", "created_by", "email", "assignee"]);

/** The keys a setting names, or an error message for the start-up refusal. */
export function parseLandedKeys(raw: string | undefined): { keys: string[] } | { error: string } {
  const v = (raw ?? "").trim();
  if (v === "") return { keys: [] };
  const keys: string[] = [];
  for (const part of v.split(",")) {
    const k = part.trim();
    if (!KEY.test(k)) return { error: `GC_MCP_RECAP_LANDED_KEYS: ${JSON.stringify(k.slice(0, 40))} is not a metadata key (letters, digits and . _ : -, at most 64)` };
    if (NEVER.has(k.toLowerCase())) return { error: `GC_MCP_RECAP_LANDED_KEYS: ${JSON.stringify(k)} is never shown` };
    if (!keys.includes(k)) keys.push(k);
  }
  if (keys.length > MAX_LANDED_KEYS) return { error: `GC_MCP_RECAP_LANDED_KEYS names ${keys.length} keys; at most ${MAX_LANDED_KEYS}` };
  return { keys };
}
