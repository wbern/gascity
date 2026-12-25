// Attention notices: an item is SEEN once the person has read it. A read tool that returns an agent's reply for a session (at or after the item's reply time,
// or exactly the item's reply), or names the item's handle, marks that session's items seen. Applied in buildTools on both return paths, not in server.ts,
// so it also runs when the Tasks probe calls wait_for_reply's handler directly. It only observes: the tool's own result is returned untouched.
import { ownerScope } from "./anything-back.js";
import type { NoticeStore } from "./notice-state.js";
import type { Deps, ToolDef, ToolResult } from "./tools.js";
import type { WriteCtx } from "./writes.js";

/** A handle's notice entries live as long as the handle does (reply-state.ts: 24 h from the send). */
export const HANDLE_TTL_MS = 86_400_000;
const MAX_HANDLES_READ = 50;

/** The tools whose result can hand the person an agent's reply. */
export const REPLY_READ_TOOLS: ReadonlySet<string> = new Set(["latest_reply", "read_more", "read_session", "wait_for_reply", "task_status"]);

interface Delivered { session: string; at?: number; replyId?: string; handle?: string; final: boolean }   // final: the result says the turn is over, so this is the answer and not progress

/** The replies a result carries: one per agent in an anything-back answer, one for a single-session read, and the finished result inside task_status. */
export function repliesDelivered(structured: unknown, depth = 0): Delivered[] {
  if (!structured || typeof structured !== "object") return [];
  const s = structured as Record<string, unknown>;
  const out: Delivered[] = [];
  const at = (v: unknown) => { const ms = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(ms) ? ms : undefined; };
  if (Array.isArray(s.agents)) {
    for (const a of s.agents as Record<string, unknown>[]) {
      if (a && typeof a.reply_id === "string" && typeof a.session === "string") out.push({ session: a.session, replyId: a.reply_id, at: at(a.at), final: a.turn_complete === true && a.interim !== true, ...(typeof a.handle === "string" ? { handle: a.handle } : {}) });
    }
  } else if (s.found === true && s.changed !== true && typeof s.reply_id === "string" && typeof s.id === "string") {
    out.push({ session: s.id, replyId: s.reply_id, at: at(s.at), final: s.turn_complete === true && s.interim !== true, ...(typeof s.handle === "string" ? { handle: s.handle } : {}) });
  }
  if (depth === 0 && s.result) out.push(...repliesDelivered(s.result, 1));
  return out;
}

/** Mark the caller's items these replies cover as seen, and move the cursor of the caller's open handles on those sessions past them. A reply the result calls final
 *  closes the handle: it must never become an item, and neither may a later turn of that agent. Progress only moves the cursor, so the real answer is still found.
 *  Another client's items and handles are never touched. Reading a reply also starts a fresh refresh for the caller's scope. Never throws: the answer the person
 *  asked for matters more than the bookkeeping. */
export function markSeenFrom(store: NoticeStore, result: ToolResult, d?: Deps, who?: WriteCtx): void {
  try {
    const got = repliesDelivered(result.structured);
    if (!got.length) return;
    if (!d?.markers) return;
    const scope = (d.scopeOf ?? ownerScope([]))(who?.principal ?? who?.client ?? "");
    const owns = (handle: string) => scope.some((c) => d.markers?.resolve(c, handle) !== undefined);
    store.markSeenWhere((i) => owns(i.handle) && got.some((r) => i.session === r.session && (i.handle === r.handle || i.ref === r.replyId || (r.at !== undefined && i.since <= r.at))));
    for (const h of d.markers.openFor(scope, MAX_HANDLES_READ)) {
      for (const r of got) {
        if (r.session !== h.session || r.at === undefined || r.replyId === undefined || r.at < h.since) continue;
        const cursor = store.cursor(h.handle);
        if ((cursor?.at ?? -1) < r.at) store.advanceCursor(h.handle, r.replyId, r.at, h.since + HANDLE_TTL_MS, r.final);
        else if (r.final && cursor?.at === r.at) store.closeCursor(h.handle);   // the same reply, now known to be the answer
      }
    }
    // The reply was read inside the refresh cache window: look again now, so a turn-ended handle closes before the agent's next turn can be announced under it.
    if (d.noticeRefresher && scope.length) { d.noticeRefresher.invalidate(scope); void d.noticeRefresher.refresh(d, who, scope); }
  } catch (e) { console.error(`gc-mcp: marking notices seen failed: ${(e as Error).message}`); }
}

/** The tool whose success answers a waiting agent. */
export const RESPOND_TOOL = "respond_to_session";

/** An answer that was sent settles the caller's needs_you items on that session (just the answered request when the call names it), so the question is not read out again. */
export function markAnsweredFrom(store: NoticeStore, result: ToolResult, args: unknown, d?: Deps, who?: WriteCtx): void {
  try {
    const s = result.structured;
    if (s.sent !== true || typeof s.session !== "string" || !d?.markers) return;
    const requestId = (args as { request_id?: unknown } | null)?.request_id;
    const scope = (d.scopeOf ?? ownerScope([]))(who?.principal ?? who?.client ?? "");
    const owns = (handle: string) => scope.some((c) => d.markers?.resolve(c, handle) !== undefined);
    store.markSeenWhere((i) => i.kind === "needs_you" && i.session === s.session && owns(i.handle) && (typeof requestId !== "string" || requestId === "" || i.ref === requestId));
    // The cached look still shows the question: look again, so nothing offers it inside the cache window.
    if (d.noticeRefresher && scope.length) { d.noticeRefresher.invalidate(scope); void d.noticeRefresher.refresh(d, who, scope); }
  } catch (e) { console.error(`gc-mcp: marking an answered question seen failed: ${(e as Error).message}`); }
}

/** Wrap the reply-reading tools so a returned reply marks its item seen, and respond_to_session so an answer settles its question. Without a store (flag off) the tools come back untouched. */
export function withSeenMarking(tools: ToolDef[], store: NoticeStore | undefined, d?: Deps, who?: WriteCtx): ToolDef[] {
  if (!store) return tools;
  return tools.map((t) => {
    if (REPLY_READ_TOOLS.has(t.name)) return { ...t, handler: async (args: unknown): Promise<ToolResult> => { const r = await t.handler(args); markSeenFrom(store, r, d, who); return r; } };
    if (t.name === RESPOND_TOOL) return { ...t, handler: async (args: unknown): Promise<ToolResult> => { const r = await t.handler(args); markAnsweredFrom(store, r, args, d, who); return r; } };
    return t;
  });
}
