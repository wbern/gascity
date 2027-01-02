// Attention notices: whos_next, the pull side. The person asks "who's next?" and gets the ONE best unseen item, announced or not, starting with the item itself:
// no list and no preamble (decision D11). Who else is waiting comes last, by name (notice-waiting.ts). Reading an item out marks it announced and seen, so it never rides a later notice.
import { body, callerScope, view, visibleTo } from "./notices.js";
import { sendWindows } from "./notice-seen.js";
import { speakable, waitingEntries, waitingTail, waitingView, MAX_NAMED, type Tail } from "./notice-waiting.js";
import { PREVIEW_CHARS } from "./anything-back.js";
import { redactText } from "./redact.js";
import { clean, clip, guard, type ToolResult } from "./text.js";
import { SPOKEN_MAX } from "./target.js";
import type { Deps, ToolDef, ToolDefinition } from "./tools.js";
import { ambientWaiters, heardAsAmbient, ledgerKeyOf, ownWaiter, stateFn } from "./notice-paced-hook.js";
import { asTail, canon, entriesOf, told as toldTo, compareWaiters, noLongerSentence, noLongerWaiting, updatesWaiting, type Waiter } from "./notice-pacing.js";
import { MAX_LISTED } from "./notice-waiting.js";
import type { StoredNotice } from "./notice-state.js";
import type { WriteCtx } from "./writes.js";

/** A clipped answer's spoken preview is never shortened below this to make room for names. */
const MIN_PREVIEW_CHARS = 100;

export const EMPTY_QUEUE_TEXT = "Nothing is waiting.";
const UNAVAILABLE_TEXT = "I cannot tell what is waiting: the notice state is unavailable.";

/** Frozen (see src/voice.ts): reads no Deps. */
export const WHOS_NEXT_DEF: ToolDefinition = {
  name: "whos_next", title: "Who is next: the next agent waiting for the person",
  description: "Use when the person asks who's next, what's next, which is the next agent, or just next. Gives the ONE next item waiting for them, the oldest question or answer first, and names who else is waiting; call it again for the one after. Takes no arguments.",
  inputShape: {},
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },   // like latest_reply: it marks the item seen in this server's own state only
};

/** The tool, or nothing while attention notices are off, so the tool is not even listed. */
export function buildWhosNextTool(d: Deps, who?: WriteCtx): ToolDef[] {
  const { noticeStore: store, noticeRefresher: refresher, markers } = d;
  if (!store || !refresher || !markers) return [];
  return [{
    ...WHOS_NEXT_DEF,
    handler: guard(async (): Promise<ToolResult> => {
      const scope = callerScope(d, who);
      if (scope.length) await refresher.refresh(d, who, scope);   // never raced against a budget: the person asked for this answer
      // Reply state must never fail this read, and a failed read must never become a definite answer: unreadable ownership is "I cannot tell", not "nothing is waiting".
      let unreadable = false;
      const owns = (handle: string) => { try { return scope.some((c) => markers.resolve(c, handle) !== undefined); } catch { unreadable = true; return false; } };
      let open: ReturnType<typeof markers.openFor> = [];
      try { open = markers.openFor(scope, 50); } catch { unreadable = true; }
      const newest = sendWindows(open).newest;
      const earlier = (i: { session: string; handle: string }) => newest.has(i.session) && newest.get(i.session) !== i.handle;   // an answer to an older send, still unheard
      const waiting = store.enabled ? store.unseen().filter((i) => owns(i.handle) && visibleTo(d, who, i)) : [];
      if (unreadable) return { text: UNAVAILABLE_TEXT, structured: { notices: [], unavailable: true } };
      if (d.noticePacing === "one" && d.noticeLedger && store.enabled) return pacedNext(d, who, scope, () => store.unseen().filter((i) => owns(i.handle) && visibleTo(d, who, i)), earlier);
      const pick = waiting[0];
      if (!pick && store.enabled && d.ambient?.eligible(who?.principal ?? who?.client)) {
        d.ambient.touch();
        await d.ambient.refresh(d);   // like the refresh above: the person asked for this answer
        const news = d.ambient.next(d, scope);
        if (news) return { text: redactText(news.text), structured: { notices: [news.view], ...(news.more ? { notices_more: news.more } : {}) } };
      }
      if (!pick) return store.enabled
        ? { text: EMPTY_QUEUE_TEXT, structured: { notices: [] } }
        : { text: UNAVAILABLE_TEXT, structured: { notices: [], unavailable: true } };
      if (!store.markSeen(pick.id)) return { text: UNAVAILABLE_TEXT, structured: { notices: [], unavailable: true } };
      const others = speakable(d, waiting.slice(1));
      const more = others.length;
      const entries = waitingEntries(pick, others);
      const { text, tail } = whosNextFit(pick, entries, earlier(pick));
      return {
        text: redactText(text),
        structured: { notices: [view(pick, false, earlier(pick))], ...(more ? { notices_more: more, notices_waiting: waitingView(entries, tail.named) } : {}) },
      };
    }),
  }];
}

/** The item with the tail after it, at most SPOKEN_MAX characters when it can be: three names, then two, then one; then a clipped answer gives up preview. A question is never shortened. */
export function whosNextFit(pick: Parameters<typeof body>[0], entries: Parameters<typeof waitingTail>[0], earlier = false): { text: string; tail: Tail } {
  const join = (previewMax: number, count: number) => {
    const tail = waitingTail(entries, count);
    return { text: `${body(pick, { write: false, trim: false, previewMax, earlier })}${tail.text ? ` ${tail.text}` : ""}`, tail };
  };
  for (let count = Math.min(MAX_NAMED, entries.length); count >= 1; count--) {
    const out = join(PREVIEW_CHARS, count);
    if (out.text.length <= SPOKEN_MAX) return out;
  }
  const clipped = clip(clean(pick.summary), PREVIEW_CHARS).endsWith("…");
  const lastTry = join(PREVIEW_CHARS, 1);
  if (!entries.length || pick.kind === "needs_you" || !clipped) return entries.length ? lastTry : join(PREVIEW_CHARS, 0);
  for (let preview = PREVIEW_CHARS - 1; preview >= MIN_PREVIEW_CHARS; preview--) {
    const out = join(preview, 1);
    if (out.text.length <= SPOKEN_MAX) return out;
  }
  return join(MIN_PREVIEW_CHARS, 1);
}

/**
 * Pacing `one`: the ONE best item of everything waiting (the person's own blockers, including an ambient question, first; then answers oldest first; then mail and closed work), delivered and marked
 * seen. The rest is `updates_waiting`: names, kinds and counts, no text. What the ledger was told is updated here too (only the names this answer really said), so an ordinary result never repeats
 * names the person just heard, and an agent that was mentioned and is gone is said to be no longer waiting. After the one await, everything (read, pick, mark) is one synchronous block, so two
 * overlapping calls never deliver the same item.
 */
async function pacedNext(d: Deps, who: WriteCtx | undefined, scope: readonly string[], readOwn: () => StoredNotice[], earlier: (i: { session: string; handle: string }) => boolean): Promise<ToolResult> {
  const store = d.noticeStore!, ledger = d.noticeLedger!;
  const key = ledgerKeyOf(d, who, [...scope]);
  const ambient = d.ambient?.eligible(who?.principal ?? who?.client) ? d.ambient : undefined;
  if (ambient) { ambient.touch(); await ambient.refresh(d); }   // the person asked for this answer: never raced against a budget
  ledger.touch(key);   // a call of its own: the next result must not start from an empty ledger
  // A read-denied agent is neither delivered nor named nor counted here: the deny list can match a name, and a name is as much a leak as a line of text.
  const own = speakable(d, readOwn().filter((i) => !heardAsAmbient(d, i)));
  const ownById = new Map(own.map((i) => [i.id, i]));
  const waiters: Waiter[] = [...own.map((i) => ownWaiter(i)), ...ambientWaiters(d, who, [...scope])].sort(compareWaiters);
  const state = ledger.state(key);
  const pick = waiters[0];
  const rest = waiters.slice(1);
  const entries = entriesOf(rest, pick?.session);
  // The picked agent is waiting too: a replaced question is the same agent's, never "no longer waiting".
  const gone = noLongerWaiting(state, stateFn(d, new Set(waiters.flatMap((w) => [w.id, canon(w.id)]))), entriesOf(waiters));
  const sayGone = noLongerSentence(gone.agents, gone.closed);
  const told = (e: { ids: string[] }) => e.ids.some((id) => toldTo(state, id));
  const updates = (namedCount = 0) => (entries.length || gone.agents.length
    ? { updates_waiting: updatesWaiting(entries, { isNew: (e) => !told(e), noLonger: gone.agents, closed: gone.closed, named: entries.slice(0, namedCount) }) } : {});
  /** Forget what was delivered or went away, and record only the agents the spoken tail named (blocked ones as told blocked). */
  const bookkeeping = (delivered: string[], namedCount: number) => {
    ledger.forget(key, [...delivered, ...gone.drop]);
    const named = entries.slice(0, namedCount);
    ledger.record(key, named, { blockedTold: named.filter((e) => e.blocked) });
  };
  const cannot = ambient ? ambient.unconfirmed(d, [...scope]) : [];
  const sayCannot = cannot.length ? `I cannot confirm whether ${cannot.slice(0, 3).join(", ")}${cannot.length > 3 ? ` and ${cannot.length - 3} more` : ""} still ${cannot.length > 1 ? "have questions" : "has a question"}.` : "";
  const extra = cannot.length ? { cannot_confirm: cannot } : {};
  const fit = (text: string) => redactText([text, sayGone, sayCannot].reduce((out, add) => (add && out.length + 1 + add.length <= SPOKEN_MAX ? `${out} ${add}` : out)));
  if (!pick) {
    const out = { text: sayCannot ? redactText(sayCannot) : fit(EMPTY_QUEUE_TEXT), structured: { notices: [], ...extra, ...updates() } };
    bookkeeping([], 0);
    return out;
  }
  const item = ownById.get(pick.id);
  if (item) {
    if (!store.markSeen(item.id)) return { text: UNAVAILABLE_TEXT, structured: { notices: [], unavailable: true } };
    const { text, tail } = whosNextFit(item, asTail(entries), earlier(item));
    const out = { text: fit(text), structured: { notices: [view(item, false, earlier(item))], ...extra, ...updates(tail.named) } };
    bookkeeping([item.id], tail.named);
    return out;
  }
  const news = d.ambient?.take(pick.id);
  if (!news) return { text: UNAVAILABLE_TEXT, structured: { notices: [], unavailable: true } };
  const tail = waitingTail(asTail(entries));
  const out = { text: fit(`${news.text}${tail.text ? ` ${tail.text}` : ""}`), structured: { notices: [news.view], ...extra, ...updates(tail.named) } };
  bookkeeping([pick.id], tail.named);
  return out;
}
