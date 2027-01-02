// A level 3 catch_up over the fake city of catch-up-city.ts, with the real notice store, refresher, send markers, recap marks and pacing ledger, and one clock the test moves.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NoticeStore } from "../../src/notice-state.js";
import { NoticeRefresher } from "../../src/notices.js";
import { SharedTurnCache } from "../../src/anything-back.js";
import { MentionLedger } from "../../src/notice-pacing.js";
import { attachPaced } from "../../src/notice-paced-hook.js";
import { RecapMarks } from "../../src/recap-marks.js";
import { SendMarkers } from "../../src/reply-state.js";
import { settleReplies } from "../../src/catch-up-replies.js";
import { cleanup, harness, OWNER, OWNER_CLIENT, type HarnessOpts } from "./catch-up-harness.js";
import { NOW } from "./catch-up-city.js";

export const MIN = 60_000, H = 3_600_000;
export { cleanup, NOW, OWNER, OWNER_CLIENT };
const dirs: string[] = [];
export const cleanWorld = (): void => { dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); cleanup(); };

export interface WorldOpts extends HarnessOpts { level?: number; keys?: string[]; pacing?: "one" | "inline"; notices?: boolean; noMarks?: boolean }

/** The harness at recap level `level` (default 3) with marks, and (unless notices: false) the real notice store, refresher, ledger and markers. */
export function world(o: WorldOpts = {}) {
  const ref: { h?: ReturnType<typeof harness> } = {};
  const now = (): number => ref.h!.clock.t;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recap-s3-")); dirs.push(dir);
  const deps: Record<string, unknown> = { recapLevel: o.level ?? 3, ...(o.keys ? { recapLandedKeys: o.keys } : {}), ...o.deps };
  const markers = new SendMarkers({ now });
  const store = o.notices === false ? undefined : new NoticeStore({ file: path.join(dir, "n.json"), now });
  if (store) {
    const ledger = new MentionLedger({ now }), sharedTurns = new SharedTurnCache();
    Object.assign(deps, { noticeStore: store, markers, noticeLedger: ledger, noticePacing: o.pacing ?? "one", noticeRefresher: new NoticeRefresher({ store, shared: sharedTurns, now, mentioned: (s: readonly string[]) => ledger.mentioned(s) }), sharedTurns, attentionNotices: true, scopeOf: (x: string) => [x] });
  }
  const h = harness({ ...o, deps: deps as never });
  ref.h = h;
  const marks = new RecapMarks({ file: path.join(h.dir, "recap-marks.json"), ownerIds: [OWNER_CLIENT, ...(o.alsoOwner ?? [])], now });
  if (!o.noMarks) deps.recapMarks = marks;
  // the same commit hook app.ts installs at level 3
  (h.store as unknown as { o: { onCommit?: (s: string, c: boolean) => void } }).o.onCommit = (scope, confirmed) => { settleReplies(h.store, scope, confirmed, store); };
  /** An ordinary tool result in the same scope, through the notice hook: what confirms a pending recap and what announces other agents. */
  const ordinary = async (name = "city_status", s: Record<string, unknown> = { ok: true }) => {
    h.touch(name);
    return store ? await attachPaced({ ...h.deps(), now: () => new Date(h.clock.t) } as never, OWNER, { name }, {}, { text: "ok", structured: s }) : undefined;
  };
  const st = (r: { structured: Record<string, unknown> }) => r.structured as any;
  return { h, store, marks, markers, ordinary, st, deps, dir, now };
}
