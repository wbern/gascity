// Attention notices: an item is SEEN once the person has read it. A read tool that returns an agent's reply for a session (at or after the item's reply time,
// or exactly the item's reply), or names the item's handle, marks that session's items seen. Applied in buildTools on both return paths, not in server.ts,
// so it also runs when the Tasks probe calls wait_for_reply's handler directly. It only observes: the tool's own result is returned untouched.
import type { NoticeStore } from "./notice-state.js";
import type { ToolDef, ToolResult } from "./tools.js";

/** The tools whose result can hand the person an agent's reply. */
export const REPLY_READ_TOOLS: ReadonlySet<string> = new Set(["latest_reply", "read_more", "read_session", "wait_for_reply", "task_status"]);

interface Delivered { session: string; at?: number; replyId?: string; handle?: string }

/** The replies a result carries: one per agent in an anything-back answer, one for a single-session read, and the finished result inside task_status. */
export function repliesDelivered(structured: unknown, depth = 0): Delivered[] {
  if (!structured || typeof structured !== "object") return [];
  const s = structured as Record<string, unknown>;
  const out: Delivered[] = [];
  const at = (v: unknown) => { const ms = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(ms) ? ms : undefined; };
  if (Array.isArray(s.agents)) {
    for (const a of s.agents as Record<string, unknown>[]) {
      if (a && typeof a.reply_id === "string" && typeof a.session === "string") out.push({ session: a.session, replyId: a.reply_id, at: at(a.at), ...(typeof a.handle === "string" ? { handle: a.handle } : {}) });
    }
  } else if (s.found === true && s.changed !== true && typeof s.reply_id === "string" && typeof s.id === "string") {
    out.push({ session: s.id, replyId: s.reply_id, at: at(s.at), ...(typeof s.handle === "string" ? { handle: s.handle } : {}) });
  }
  if (depth === 0 && s.result) out.push(...repliesDelivered(s.result, 1));
  return out;
}

/** Mark the items these replies cover as seen. Never throws: the answer the person asked for matters more than the bookkeeping. */
export function markSeenFrom(store: NoticeStore, result: ToolResult): void {
  try {
    const got = repliesDelivered(result.structured);
    if (!got.length) return;
    store.markSeenWhere((i) => got.some((r) => i.session === r.session && (i.handle === r.handle || i.ref === r.replyId || (r.at !== undefined && i.since <= r.at))));
  } catch (e) { console.error(`gc-mcp: marking notices seen failed: ${(e as Error).message}`); }
}

/** Wrap the reply-reading tools so a returned reply marks its item seen. Without a store (flag off) the tools come back untouched. */
export function withSeenMarking(tools: ToolDef[], store: NoticeStore | undefined): ToolDef[] {
  if (!store) return tools;
  return tools.map((t) => (REPLY_READ_TOOLS.has(t.name)
    ? { ...t, handler: async (args: unknown): Promise<ToolResult> => { const r = await t.handler(args); markSeenFrom(store, r); return r; } }
    : t));
}
