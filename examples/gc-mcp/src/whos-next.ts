// Attention notices: whos_next, the pull side. The person asks "who's next?" and gets the ONE best unseen item, announced or not, starting with the item itself:
// no list and no preamble (decision D11). The count of the others comes last. Reading an item out marks it announced and seen, so it never rides a later notice.
import { body, callerScope, view } from "./notices.js";
import { redactText } from "./redact.js";
import { guard, type ToolResult } from "./text.js";
import type { Deps, ToolDef } from "./tools.js";
import type { WriteCtx } from "./writes.js";

export const EMPTY_QUEUE_TEXT = "Nothing is waiting.";
const UNAVAILABLE_TEXT = "I cannot tell what is waiting: the notice state is unavailable.";

/** The tool, or nothing while attention notices are off, so the tool is not even listed. */
export function buildWhosNextTool(d: Deps, who?: WriteCtx): ToolDef[] {
  const { noticeStore: store, noticeRefresher: refresher, markers } = d;
  if (!store || !refresher || !markers) return [];
  return [{
    name: "whos_next", title: "Who is next: the next agent waiting for the person",
    description: "Use when the person asks who's next, what's next, which is the next agent, or just next. Gives the ONE next item waiting for them, the oldest question or answer first, and says how many more are waiting; call it again for the one after. Takes no arguments.",
    inputShape: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },   // like latest_reply: it marks the item seen in this server's own state only
    handler: guard(async (): Promise<ToolResult> => {
      const scope = callerScope(d, who);
      if (scope.length) await refresher.refresh(d, who, scope);   // never raced against a budget: the person asked for this answer
      const owns = (handle: string) => scope.some((c) => markers.resolve(c, handle) !== undefined);
      const waiting = store.enabled ? store.unseen().filter((i) => owns(i.handle)) : [];
      const pick = waiting[0];
      if (!pick) return store.enabled
        ? { text: EMPTY_QUEUE_TEXT, structured: { notices: [] } }
        : { text: UNAVAILABLE_TEXT, structured: { notices: [], unavailable: true } };
      if (!store.markSeen(pick.id)) return { text: UNAVAILABLE_TEXT, structured: { notices: [], unavailable: true } };
      const more = waiting.length - 1;
      return {
        text: redactText(`${body(pick, { write: false, trim: false })}${more ? ` ${more} more waiting.` : ""}`),
        structured: { notices: [view(pick, false)], ...(more ? { notices_more: more } : {}) },
      };
    }),
  }];
}
