// Recap S4 world: one agent ("devops") with a scripted transcript, the real send markers, recap marks, catch-up bookmark and notice store on temporary files, one clock the test moves, and a
// count of the transcript requests. The tools are the real ones from buildTools, so every wrapper (marks, seen-marking, pacing feed, anything-back) is in the path.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient } from "../../src/gc-client.js";
import { CatchUpStore } from "../../src/catch-up-state.js";
import { RecapMarks } from "../../src/recap-marks.js";
import { NoticeStore } from "../../src/notice-state.js";
import { buildTools, type Deps } from "../../src/tools.js";
import { SendMarkers } from "../../src/reply-state.js";
import { contentBlocks, outcomeOf } from "../../src/tasks.js";
import type { SessionRef } from "../../src/sessions.js";

export const T0 = 1_800_000_000_000;
export const MIN = 60_000, H = 3_600_000;
export const OWNER = "owner-client";
export const SESSION = "gc2-wisp-dev";
export const iso = (ms: number): string => new Date(ms).toISOString();
export interface T { role: "assistant" | "user"; text: string; at: number }
export const a = (text: string, at: number): T => ({ role: "assistant", text, at });
export const u = (text: string, at: number): T => ({ role: "user", text, at });
const dirs: string[] = [];
export const cleanWorld = (): void => { dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); };

export interface WorldOpts {
  turns?: T[];
  level?: number;                  // recap level: marks exist from 2, the level only changes which wrappers exist
  on?: boolean;                    // GC_MCP_RECAP_BEFORE_REPLY (the key is unknown to develop, and ignored there)
  bookmark?: boolean;              // catch-up on, with this bookmark (ms ago) committed and confirmed
  bookmarkAgo?: number;
  bookmarkPending?: number;        // a newer recap, given this long ago (under the timer's 10 minutes) and not yet confirmed: the next call confirms it
  laterUnconfirmed?: number;       // after the confirmed one, a newer recap given this long ago that only the timer committed
  bookmarkUnconfirmed?: boolean;   // the recap was given but no later result confirmed it
  markAgo?: number;                // the heard mark for the agent, ms ago
  absenceAgo?: number;             // an absence that began this long ago (the person was away from then until now)
  sessions?: SessionRef[];
  segmentStart?: number;           // the transcript page is a later segment: its turns are those after this time only
  unavailable?: boolean;           // the transcript endpoint serves a terminal preview
  failTranscript?: boolean;        // the transcript read fails
  deps?: Partial<Deps>;
  store?: boolean;                 // catch-up on with NO bookmark (first use), as bookmark: true gives one
  corruptStore?: boolean;          // catch-up-state.json is garbage: the store turns itself off
  corruptMarks?: boolean;          // recap-marks.json is garbage: the marks turn themselves off
  onCommit?: (scope: string, confirmed: boolean) => void;
  failSessions?: boolean;          // the session list read fails
  alsoOwner?: string[];
  turnState?: "ended" | "running";
  onSleep?: (sleeps: number) => void;   // runs during each sleep of a wait (the transcript can grow while it polls)
  endTurnAfterSleeps?: number;     // the agent's turn ends after this many sleeps of the wait (so a wait reads the transcript twice)
}

export function world(o: WorldOpts = {}) {
  let sleeps = 0;
  const clock = { t: T0, now() { return clock.t; }, async sleep(ms: number) { clock.t += ms; sleeps++; o.onSleep?.(sleeps); if (o.endTurnAfterSleeps !== undefined && sleeps >= o.endTurnAfterSleeps) state.turnState = "ended"; } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recap-s4-")); dirs.push(dir);
  const sessions: SessionRef[] = o.sessions ?? [{ id: SESSION, alias: "devops", template: "devops", state: "active", running: true } as SessionRef];
  const turns: T[] = [...(o.turns ?? [])];
  const calls: { method: string; path: string }[] = [];
  const state = { failTranscript: o.failTranscript === true, unavailable: o.unavailable === true, turnState: o.turnState ?? "ended" };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const uo = new URL(url), p = uo.pathname, method = String(init?.method);
    calls.push({ method, path: p });
    if (p.endsWith("/sessions")) { if (o.failSessions) return new Response("{}", { status: 500 }); return new Response(JSON.stringify({ total: sessions.length, items: sessions }), { status: 200 }); }
    let m = /\/session\/([^/]+)\/transcript$/.exec(p);
    if (m) {
      if (state.failTranscript) return new Response("{}", { status: 500 });
      if (state.unavailable) return new Response(JSON.stringify({ format: "text", turns: [] }), { status: 200 });
      const mine = turns.filter((t) => o.segmentStart === undefined || !Number.isFinite(t.at) || t.at > o.segmentStart).sort((x, y) => (Number.isFinite(x.at) ? x.at : -Infinity) - (Number.isFinite(y.at) ? y.at : -Infinity) || 0)
        .map((t, i) => ({ id: `t${i}-${i}`, role: t.role, text: t.text, timestamp: Number.isFinite(t.at) ? iso(t.at) : undefined }));
      const after = uo.searchParams.get("after");
      const from = after ? mine.findIndex((t) => t.id === after) : -1;
      return new Response(JSON.stringify({ id: m[1], format: "conversation", turns: after && from >= 0 ? mine.slice(from + 1) : mine, pagination: {} }), { status: 200 });
    }
    m = /\/session\/([^/]+)\/pending$/.exec(p);
    if (m) return new Response(JSON.stringify({ supported: true, pending: null }), { status: 200 });
    m = /\/session\/([^/]+)$/.exec(p);
    if (m) return new Response(JSON.stringify({ ...(sessions.find((s) => s.id === m![1]) ?? {}), last_active: iso(clock.t), turn: { state: state.turnState } }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl });
  const now = (): number => clock.t;
  const markers = new SendMarkers({ now });
  const level = o.level ?? 2;
  const ownerIds = [OWNER, ...(o.alsoOwner ?? [])];
  if (o.corruptMarks) fs.writeFileSync(path.join(dir, "recap-marks.json"), "{garbage", { mode: 0o600 });
  if (o.corruptStore) fs.writeFileSync(path.join(dir, "catch-up-state.json"), "{garbage", { mode: 0o600 });
  const marks = level >= 2 ? new RecapMarks({ file: path.join(dir, "recap-marks.json"), ownerIds, now }) : undefined;
  const store = o.bookmark || o.store || o.corruptStore ? new CatchUpStore({ file: path.join(dir, "catch-up-state.json"), ownerIds, now, onError: () => {}, ...(o.onCommit ? { onCommit: o.onCommit } : {}) }) : undefined;
  const notices = new NoticeStore({ file: path.join(dir, "notices.json"), now });
  const deps = (): Deps => ({ gc, mailAgent: "human", now: () => new Date(clock.t), markers, clock, defaultSession: "devops", recapLevel: level,
    ...(marks ? { recapMarks: marks } : {}), ...(store ? { catchUpOn: true, catchUp: store } : {}), scopeOf: (id: string) => (ownerIds.includes(id) ? [...ownerIds] : id ? [id] : []),
    ...(o.on !== undefined ? { recapBeforeReply: o.on } : {}), noticeStore: notices, ...o.deps } as unknown as Deps);
  const who = (client = OWNER) => ({ client, principal: client, scopes: ["gc:read"] }) as never;
  const tool = (name: string, client = OWNER, d: Deps = deps()) => buildTools(d, who(client)).find((t) => t.name === name)!;
  const scope = "owner";
  /** Sets the scene at T0: a mark, a bookmark, an absence, relative to now. */
  const setup = (): void => {
    if (marks) {
      // present before the absence, so a record of the scope exists
      if (o.absenceAgo !== undefined || o.markAgo !== undefined) {
        marks.present(scope, T0 - (o.absenceAgo ?? o.markAgo!) - 10 * MIN);
        marks.present(scope, T0 - 5 * MIN);
      }
      if (o.markAgo !== undefined) marks.heard(scope, SESSION, T0 - o.markAgo);
    }
    if (store && o.bookmark) {
      const at = T0 - (o.bookmarkAgo ?? 6 * H);
      clock.t = at + MIN;   // answered a minute ago, as the store sees it: the timer has not committed it yet
      store.begin(scope, { from: { seq: 0, at: at - H }, through: { seq: 10, at }, answered_at: clock.t });
      if (!o.bookmarkUnconfirmed) store.touch(scope, { tool: "city_status", page: false });
      else clock.t += 11 * MIN, store.get(scope);   // unconfirmed: the timer committed it alone
      clock.t = T0;
      if (o.laterUnconfirmed !== undefined) {
        clock.t = T0 - o.laterUnconfirmed;
        store.begin(scope, { from: { seq: 10, at: T0 - o.laterUnconfirmed - H }, through: { seq: 20, at: T0 - o.laterUnconfirmed }, answered_at: clock.t });
        clock.t = T0;   // more than the timer's 10 minutes later: the next access commits it, unconfirmed
      }
      if (o.bookmarkPending !== undefined) {
        clock.t = T0 - 2 * MIN;
        store.begin(scope, { from: { seq: 30, at: T0 - o.bookmarkPending - H }, through: { seq: 40, at: T0 - o.bookmarkPending }, answered_at: clock.t });
        clock.t = T0;
      }
    }
  };
  setup();
  const heardAt = (): number | undefined => marks?.heardAt(scope, SESSION);
  const send = (ago = 0, n = 1): string => markers.restore(OWNER, SESSION, T0 - ago, `h00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
  const transcriptGets = (): number => calls.filter((c) => c.method === "GET" && /\/transcript$/.test(c.path)).length;
  const structured = (r: { structured: unknown }) => r.structured as Record<string, any>;
  /** What a client of the Tasks path receives for a finished wait. */
  const asTask = (r: { text: string; structured: Record<string, unknown> }) => ({ outcome: outcomeOf(r as never), blocks: contentBlocks(r) });
  return { clock, calls, turns, state, markers, marks, store, notices, dir, deps, tool, who, heardAt, send, transcriptGets, structured, asTask, scope };
}
