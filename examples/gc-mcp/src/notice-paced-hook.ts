// Notice pacing (GC_MCP_NOTICE_PACING=one): the hook. The tool's own text stays first and untouched; what other agents have waiting rides after it as one short note and as
// structuredContent.updates_waiting, names only. Nothing is announced or marked seen by being mentioned: an update is delivered only when the person asks (whos_next, or a read of that agent).
import { keptEarlier, sendWindows } from "./notice-seen.js";
import { excluded, callerScope, targetOf, visibleTo, NOTICE_BUDGET_MS } from "./notices.js";
import { speakable } from "./notice-waiting.js";
import { canon, entriesOf, MentionLedger, noLongerWaiting, noteText, planNote, updatesWaiting, type ItemState, type Waiter } from "./notice-pacing.js";
import type { StoredNotice } from "./notice-state.js";
import { speakName } from "./text.js";
import { saidIds } from "./catch-up-said.js";
import type { Deps, ToolDef, ToolResult } from "./tools.js";
import { realClock } from "./voice.js";
import type { WriteCtx } from "./writes.js";

const MAX_HANDLES_READ = 50;

/** What the paced hook adds to a result: the note (its own block, after the tool's text) and the structured content with updates_waiting in it. */
export interface Paced { note: string; structured: Record<string, unknown> }

/** The ledger key of this caller: the owner scope and the client. Two apps of one owner share delivery (seen), never what they were told. */
export const ledgerKeyOf = (d: Deps, who: WriteCtx | undefined, scope = callerScope(d, who)): string => MentionLedger.key(scope, who?.principal ?? who?.client ?? "");

export const ownWaiter = (i: StoredNotice, o: { earlier?: boolean; how?: string } = {}): Waiter => ({ id: i.id, kind: i.kind, agent: i.agent, session: i.session, since: i.since, ref: i.ref, ...(i.words !== undefined ? { words: i.words } : {}),
  ...(i.options?.length ? { options: i.options.length } : {}), ...(o.earlier ? { earlier: true } : {}), ...(o.earlier && o.how ? { how: o.how } : {}) });

/** The ambient news as waiters (pacing `one` never announces it: a mention is not a delivery). Ambient mail and closed work merge with an own agent on the QUALIFIED name only. */
export function ambientWaiters(d: Deps, who: WriteCtx | undefined, scope: readonly string[], skipSession?: string): Waiter[] {
  const a = d.ambient;
  if (!a || !a.eligible(who?.principal ?? who?.client)) return [];
  return a.waitingFor(d, scope, skipSession).map((i) => ({ id: i.id, kind: i.kind, agent: a.label(i), qual: speakName(i.agent), ...(i.session ? { session: i.session } : {}), since: i.at }));
}

/** A needs_you item for a pending the person already heard as an ambient question is the same question: it is marked seen, never listed again. */
export function heardAsAmbient(d: Deps, i: StoredNotice): boolean {
  const m = i.kind === "needs_you" ? /^needs_you:(\d+)$/.exec(i.id) : null;
  if (!m || !d.ambient?.heardQuestion(Number(m[1]))) return false;
  d.noticeStore?.markSeen(i.id);
  return true;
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
    const following = r.structured.keep_following !== undefined;
    const midWait = following && d.noticesMidWait === true;
    if (following && !midWait) return undefined;   // the closing point is never in the middle of a wait (whatever fields the result carries)
    ambient?.kick(d);
    await Promise.race([refresher.refresh(d, who, scope), (d.clock ?? realClock).sleep(NOTICE_BUDGET_MS)]);
    // One synchronous block from here: overlapping calls in this process mention an update once.
    const open = d.markers.openFor(scope, MAX_HANDLES_READ);
    const { newest } = sendWindows(open);
    const unseen = store.unseen();   // an item announced before an upgrade from `inline` and never heard is still news
    const kept = keptEarlier(store, open, unseen, true);
    const state = ledger.state(key);
    const toldAnywhere = ledger.mentioned(scope);   // told on either app: still listed here, or it is never mentioned on the other
    const target = targetOf(d, scope, args, r);
    const own = speakable(d, unseen.filter((i) => !heardAsAmbient(d, i) && (newest.get(i.session) === i.handle || kept.has(i.id) || toldAnywhere.has(i.id)) && visibleTo(d, who, i)
      && (i.session !== target || (kept.has(i.id) && !following))));
    // An external agent is read through peek_external_session, never read_more; when the route cannot say how (no held snapshot), the plain instruction is used.
    const how = (i: StoredNotice) => (i.source !== "external" ? undefined : (who && d.unified ? d.unified.howToRead(who, i.handle) : "") || `Look at it with peek_external_session, name ${i.agent}.`);
    const waiters = [...own.map((i) => ownWaiter(i, { earlier: kept.has(i.id) && i.session === target, how: how(i) })), ...ambientWaiters(d, who, scope, target)];
    const all = entriesOf(waiters);
    const entries = midWait ? all.filter((e) => e.blocked) : all;
    const now = ledger.nowMs();
    const plan = planNote({ entries, state, now, midWait });
    if (!plan.rides) return undefined;
    // The agent this result is about is waiting too, even though its own items are left out of the list: a replaced question is not a vanished one.
    const aboutThis = new Set([...unseen.filter((i) => i.session === target).map((i) => i.session), ...(target ? ambientWaiters(d, who, scope).filter((w) => w.session === target).map((w) => w.session!) : [])]);
    const gone = midWait ? { agents: [] as string[], closed: [] as string[], drop: [] as string[] } : noLongerWaiting(state, stateFn(d, new Set(waiters.flatMap((w) => [w.id, canon(w.id)]))), all, aboutThis);
    const { text, named } = noteText(plan, { midWait });
    const updates = updatesWaiting(entries, { isNew: (e) => plan.newKeys.has(e.key), reminders: plan.reminders, noLonger: gone.agents, closed: gone.closed, named });
    ledger.forget(key, gone.drop);
    // Only who the note really named is told: an agent past its name limit stays new and is named by a later note.
    ledger.record(key, named, { reminded: plan.reminders.filter((e) => named.includes(e)), blockedTold: plan.blockedNew.filter((e) => named.includes(e)), note: true });
    return { note: text, structured: { ...r.structured, updates_waiting: updates } };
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
 * Pacing `one`: catch_up names the agents that are waiting (it is excluded from the hook, so it never carries a note). What it actually SAID (the ids of the items it spoke or listed, carried
 * internally on the result, see catch-up-said.ts; voice drops what does not fit) is recorded for this client, so the next ordinary result does not repeat it. `notice:<id>` is that notice;
 * `pending:<session>` is a session's open question, which is that session's needs_you items and an ambient question of it. Never throws, never changes the result.
 */
export function withLedgerFeed(tools: ToolDef[], d: Deps, who?: WriteCtx): ToolDef[] {
  const store = d.noticeStore, ledger = d.noticeLedger;
  if (d.noticePacing !== "one" || !store || !ledger || !d.markers) return tools;
  return tools.map((t) => t.name !== "catch_up" ? t : { ...t, handler: async (args: unknown): Promise<ToolResult> => {
    const r = await t.handler(args);
    try {
      const scope = callerScope(d, who);
      const said = saidIds(r);
      if (scope.length && store.enabled && said?.length) {
        const key = ledgerKeyOf(d, who, scope);
        ledger.touch(key);
        const notices = new Set(said.filter((x) => x.startsWith("notice:")).map((x) => x.slice("notice:".length)));
        const sessions = new Set(said.filter((x) => x.startsWith("pending:")).map((x) => x.slice("pending:".length)));
        const own = speakable(d, store.unseen().filter((i) => (notices.has(i.id) || (i.kind === "needs_you" && sessions.has(i.session))) && scope.some((c) => d.markers!.resolve(c, i.handle) !== undefined) && visibleTo(d, who, i)));
        const asked = ambientWaiters(d, who, scope).filter((w) => w.kind === "question" && w.session !== undefined && sessions.has(w.session));
        const entries = entriesOf([...own.map((i) => ownWaiter(i)), ...asked]);
        if (entries.length) ledger.record(key, entries, { blockedTold: entries.filter((e) => e.blocked) });
        // A session catch_up listed whose item does not exist yet (the refresh has not run): remember it by session, so the item that appears for THAT question is told and a later one is not.
        const have = new Set([...own.map((i) => i.session), ...asked.map((w) => w.session)]);
        ledger.recordPending(key, [...sessions].filter((x) => !have.has(x)));
      }
    } catch (e) { console.error(`gc-mcp: recording catch_up names for pacing failed: ${(e as Error).message}`); }
    return r;
  } });
}
