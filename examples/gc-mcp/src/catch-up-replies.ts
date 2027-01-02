// Recap S3, heard once (spec 5.2(4)): an agent's reply that a level 3 recap really said whole is marked seen when that recap's window commits CONFIRMED (a later tool result reached the
// person). A timer commit marks nothing, and neither does a lower level. The ids are kept in memory per scope; a restart loses them and the worst case is one repeat.
import type { CatchUpStore } from "./catch-up-state.js";
import type { NoticeStore } from "./notice-state.js";

const told = new WeakMap<CatchUpStore, Map<string, Set<string>>>();
const MAX_IDS = 100;

/** The notice ids an answer said whole, waiting for its commit. */
export function rememberReplies(store: CatchUpStore, scope: string, ids: readonly string[]): void {
  if (!ids.length) return;
  const all = told.get(store) ?? told.set(store, new Map()).get(store)!;
  const set = all.get(scope) ?? all.set(scope, new Set()).get(scope)!;
  for (const id of ids) set.add(id);
  while (set.size > MAX_IDS) set.delete(set.values().next().value!);
}

/** A pending answer committed: confirmed marks what it said seen; unconfirmed forgets it. Never throws. */
export function settleReplies(store: CatchUpStore, scope: string, confirmed: boolean, notices: NoticeStore | undefined): number {
  const set = told.get(store)?.get(scope);
  if (!set?.size) return 0;
  told.get(store)!.delete(scope);
  if (!confirmed || !notices?.enabled) return 0;
  let n = 0;
  for (const id of set) { try { if (notices.markSeen(id)) n++; } catch { /* a mark never fails a call */ } }
  return n;
}
