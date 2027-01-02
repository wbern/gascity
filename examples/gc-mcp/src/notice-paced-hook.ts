// Notice pacing (GC_MCP_NOTICE_PACING=one): the hook. The tool's own text stays first and untouched; what other agents have waiting rides after it as one short note and as
// structuredContent.updates_waiting, names only. Nothing is announced or marked seen by being mentioned: an update is delivered only when the person asks (whos_next, or a read of that agent).
import { keptEarlier, sendWindows } from "./notice-seen.js";
import { excluded, callerScope, targetOf, visibleTo, NOTICE_BUDGET_MS } from "./notices.js";
import { speakable } from "./notice-waiting.js";
import { entriesOf, MentionLedger, noLongerWaiting, noteText, planNote, updatesWaiting, type ItemState, type PacedEntry, type Waiter } from "./notice-pacing.js";
import type { StoredNotice } from "./notice-state.js";
import { clean } from "./text.js";
import { MAX_LISTED } from "./notice-waiting.js";
import type { Deps, ToolDef, ToolResult } from "./tools.js";
import { realClock } from "./voice.js";
import type { WriteCtx } from "./writes.js";

const MAX_HANDLES_READ = 50;

/** What the paced hook adds to a result: the note (its own block, after the tool's text) and the structured content with updates_waiting in it. */
export interface Paced { note: string; structured: Record<string, unknown> }

/** The ledger key of this caller: the owner scope and the client. Two apps of one owner share delivery (seen), never what they were told. */
export const ledgerKeyOf = (d: Deps, who: WriteCtx | undefined, scope = callerScope(d, who)): string => MentionLedger.key(scope, who?.principal ?? who?.client ?? "");

const ownWaiter = (i: StoredNotice, earlier: boolean): Waiter => ({ id: i.id, kind: i.kind, agent: i.agent, session: i.session, since: i.since, ref: i.ref, ...(i.words !== undefined ? { words: i.words } : {}),
  ...(i.options?.length ? { options: i.options.length } : {}), ...(earlier ? { earlier: true } : {}) });

/** The ambient news as waiters (pacing `one` never announces it: a mention is not a delivery). */
export function ambientWaiters(d: Deps, who: WriteCtx | undefined, scope: readonly string[], skipSession?: string): Waiter[] {
  const a = d.ambient;
  if (!a || !a.eligible(who?.principal ?? who?.client)) return [];
  return a.waitingFor(d, scope, skipSession).map((i) => ({ id: i.id, kind: i.kind, agent: a.label(i), ...(i.session ? { session: i.session } : {}), since: i.at }));
}

/** How the store and the ambient news see one id the ledger holds. An id that is not in the waiting set is gone, delivered or retired; one only filtered out of this result (another agent's target, a handle
 *  that is no longer the newest send) is still waiting. */
export function stateFn(d: Deps, inSet: ReadonlySet<string>): (id: string) => ItemState {
  const store = d.noticeStore;
  const retired = new Set(store?.enabled ? store.peekRetired(() => true).map((i) => i.id) : []);
  return (id) => {
    if (inSet.has(id)) return "waiting";
    if (id.startsWith("ambient:")) { const s = d.ambient?.stateOf(id); return s === "unseen" ? "waiting" : s === "seen" ? "delivered" : "gone"; }
    const i = store?.get(id);
    if (!i) return "gone";
    return i.seen ? (retired.has(id) ? "retired" : "delivered") : "waiting";
  };
}

/** The notice for this result, or nothing. Same guarantees as attachNotice: never throws, never delays a call past NOTICE_BUDGET_MS. */
export async function attachPaced(d: Deps, who: WriteCtx | undefined, tool: Pick<ToolDef, "name" | "isWrite">, args: unknown, r: ToolResult): Promise<Paced | undefined> {
  const store = d.noticeStore, refresher = d.noticeRefresher, ledger = d.noticeLedger;
  if (!store?.enabled || !refresher || !d.markers || !ledger) return undefined;
  try {
    const ambient = d.ambient?.eligible(who?.principal ?? who?.client) ? d.ambient : undefined;
    ambient?.touch();
    const scope = callerScope(d, who);
    const key = scope.length ? ledgerKeyOf(d, who, scope) : undefined;
    if (key) ledger.touch(key);   // every result counts toward the call, excluded tools included
    if (excluded(d, tool, r) || !key) return undefined;
    ambient?.kick(d);
    await Promise.race([refresher.refresh(d, who, scope), (d.clock ?? realClock).sleep(NOTICE_BUDGET_MS)]);
    // One synchronous block from here: overlapping calls in this process mention an update once.
    const open = d.markers.openFor(scope, MAX_HANDLES_READ);
    const { newest } = sendWindows(open);
    const unannounced = store.unannounced();
    const kept = keptEarlier(store, open, unannounced);
    const state = ledger.state(key);
    const target = targetOf(d, scope, args, r);
    const following = r.structured.keep_following !== undefined;
    const midWait = following && d.noticesMidWait === true;
    const own = speakable(d, unannounced.filter((i) => (newest.get(i.session) === i.handle || kept.has(i.id) || state.items.has(i.id)) && visibleTo(d, who, i)
      && (i.session !== target || (kept.has(i.id) && !following))));
    const waiters = [...own.map((i) => ownWaiter(i, kept.has(i.id) && i.session === target)), ...ambientWaiters(d, who, scope, target)];
    const all = entriesOf(waiters);
    const entries = midWait ? all.filter((e) => e.blocked) : all;
    const now = ledger.nowMs();
    const plan = planNote({ entries, state, now, midWait });
    if (!plan.rides) return undefined;
    const gone = midWait ? { agents: [] as string[], drop: [] as string[] } : noLongerWaiting(state, stateFn(d, new Set(waiters.map((w) => w.id))), new Set(all.map((e) => e.key)));
    const note = noteText(plan, { midWait, total: entries.length });
    const updates = updatesWaiting(entries, { isNew: (e) => plan.newKeys.has(e.key), reminders: plan.reminders, noLonger: gone.agents });
    ledger.forget(key, gone.drop);
    const listed = new Map<string, PacedEntry>();
    for (const e of [...entries.slice(0, MAX_LISTED), ...plan.mention]) listed.set(e.key, e);
    ledger.record(key, [...listed.values()], { reminded: plan.reminders, blockedTold: plan.blockedNew, note: true });
    return { note, structured: { ...r.structured, updates_waiting: updates } };
  } catch (e) {
    console.error(`gc-mcp: attaching pacing notes failed: ${(e as Error).message}`);
    return undefined;
  }
}

/** The wire content of a result that carries a paced note: the tool's own text, then the note, then the structured content as text. With no own text (a silent wait window) the note leads. */
export function pacedBlocks(r: { text: string; structured: Record<string, unknown> }, p: Paced, blocks: (r: { text: string; structured: Record<string, unknown> }) => { type: "text"; text: string }[]): { type: "text"; text: string }[] {
  const all = blocks({ text: r.text, structured: p.structured });
  const at = r.text === "" ? 0 : 1;
  return [...all.slice(0, at), { type: "text", text: p.note }, ...all.slice(at)];
}

/**
 * Pacing `one`: catch_up names the agents that are waiting (it is excluded from the hook, so it never carries a note). The names its text actually said are recorded for this client, so
 * the next ordinary result does not repeat what the person just heard. Only a spoken name counts: an agent the text did not say stays unmentioned. Never throws, never changes the result.
 */
export function withLedgerFeed(tools: ToolDef[], d: Deps, who?: WriteCtx): ToolDef[] {
  const store = d.noticeStore, ledger = d.noticeLedger;
  if (d.noticePacing !== "one" || !store || !ledger || !d.markers) return tools;
  return tools.map((t) => t.name !== "catch_up" ? t : { ...t, handler: async (args: unknown): Promise<ToolResult> => {
    const r = await t.handler(args);
    try {
      const scope = callerScope(d, who);
      if (scope.length && store.enabled) {
        const said = r.text.toLowerCase();
        const own = speakable(d, store.unseen().filter((i) => scope.some((c) => d.markers!.resolve(c, i.handle) !== undefined) && visibleTo(d, who, i)));
        const named = own.filter((i) => i.agent.split(" slash ").pop()!.toLowerCase() !== "" && said.includes(clean(i.agent.split(" slash ").pop()!).toLowerCase()));
        if (named.length) ledger.record(ledgerKeyOf(d, who, scope), entriesOf(named.map((i) => ownWaiter(i, false))));
      }
    } catch (e) { console.error(`gc-mcp: recording catch_up names for pacing failed: ${(e as Error).message}`); }
    return r;
  } });
}
