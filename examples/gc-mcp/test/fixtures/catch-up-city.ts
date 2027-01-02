// A fake supervisor for catch_up: the replay window of catch-up-replay.ts as a city with a monotonic event log, sessions with transcripts, human gates and mail.
// It serves /events (type, since, limit, cursor), /orders/history, /sessions, /pending, /beads, /mail and /session/{id}/transcript, records every call, and lets a
// test fail or hang a path, delay every page, or add an event while a transcript is being read.
import { GcClient } from "../../src/gc-client.js";
import type { WindowEvent } from "../../src/order-failures.js";
import { replay, WINDOW_END, WINDOW_START, type HistoryRow } from "./catch-up-replay.js";
import { acceptedBody, submitOutcomeResponse } from "./request-outcome.js";

export const NOW = new Date(WINDOW_END);
export const BASE_SEQ = 100;                       // the bookmark: committed {seq 100, at WINDOW_START}
export const BOOKMARK = { seq: BASE_SEQ, at: WINDOW_START };
const MIN = 60_000;

export type Variant = "none" | "A" | "B";
export interface CityOpts {
  variant?: Variant;
  volume?: number;                  // extra wisp closes and order bookkeeping, as a multiple of the replay's
  delayMs?: number;                 // injected latency per request
  fail?: string[];                  // path suffixes that answer 503
  hang?: string[];                  // path suffixes that never answer (until aborted)
  noGates?: boolean;
  bare?: boolean;                   // none of the replay's events: an empty city
  events?: WindowEvent[];           // extra events, merged in by time
  hangHead?: boolean;               // the head read (GET /events?limit=1) never answers
  workAtMin?: number;               // minute of the window at which variant A's work closes
  sessions?: Record<string, unknown>[];
  transcripts?: Record<string, Turn[]>;
  pending?: Record<string, unknown>[];
  gates?: Record<string, unknown>[];
  mail?: { total: number; items: Record<string, unknown>[] };
  onTranscript?: (city: City) => void;
  detail?: Record<string, Record<string, unknown>>;   // GET /session/{id} by id (state, turn, submission_capabilities...); an id not listed is 404, as before
  sessionPending?: Record<string, unknown>;           // GET /session/{id}/pending by id: the pending interaction, when one is open
  failDetail?: string[];                              // ids whose GET /session/{id} answers 503
  failSessionPending?: string[];                      // ids whose GET /session/{id}/pending answers 503
  gatesPartial?: boolean;                             // GET /beads (gates) answers partial: true
  mailPartial?: boolean;                              // GET /mail answers partial: true
  sessionsPartial?: boolean;                          // GET /sessions (the default list) answers partial: true
  pendingPartial?: boolean;                           // GET /pending answers partial: true (a backend failed), listing what it did read
  closedPartial?: boolean;                            // the closed-state read answers partial: true (a truncated or failed backend), naming what it did read
  history?: Record<string, { created_at: string; labels: string[] }[]>;   // more /orders/history rows by order (newest first), merged over the replay's
  beads?: Record<string, Record<string, unknown>>;     // GET /bead/{id} by id (title, updated_at); an id not listed is 404
  failEvents?: (q: Record<string, string>) => boolean;  // GET /events answers 503 when this says so (for example only the long lookback read)
  closedSessions?: Record<string, unknown>[];         // GET /sessions?state=closed (the default list does not include them)
}
export interface Turn { role: string; text: string; timestamp?: string }
export interface Post { path: string; body: Record<string, unknown>; key: string }
export interface City { events: WindowEvent[]; posts: Post[]; calls: { path: string; query: Record<string, string> }[]; push: (type: string, extra?: Partial<WindowEvent>) => WindowEvent; gc: GcClient; head: () => number }

const at = (m: number): string => new Date(WINDOW_START + m * MIN).toISOString();
const turns = (n: number, lastMin: number, lastText: string, stepMin: number): Turn[] => {
  const out: Turn[] = [];
  for (let i = 0; i < n; i++) {
    const m = lastMin - (n - 1 - i) * stepMin;
    out.push({ role: "assistant", text: i === n - 1 ? lastText : `Progress note ${i + 1}: still working through the review list.`, timestamp: at(m) });
  }
  return out;
};

export const SESSION_ROWS = [
  { id: "s-w1", alias: "rig-a/worker-1", running: true, state: "active", last_active: at(94) },
  { id: "s-w2", alias: "rig-a/worker-2", running: true, state: "active", last_active: at(222) },
  { id: "s-w3", alias: "ops/worker-3", running: true, state: "active", last_active: at(150) },
  { id: "s-ov", alias: "overseer", running: true, state: "active", last_active: at(100) },
  { id: "s-w4", alias: "rig-b/worker-4", running: true, state: "active", last_active: at(120) },
  { id: "s-w5", alias: "worker-5", running: true, state: "active", last_active: at(10) },
];

export function transcriptsFor(): Record<string, Turn[]> {
  return {
    "s-w1": [{ role: "assistant", text: "Before the window began: starting the review.", timestamp: at(-30) }, ...turns(115, 94, "All seven review items are done and every required check is green.", 0.8)],
    "s-w2": turns(4, 222, "Hourly check: campaign idle, waiting on the owner's decision.", 60),
    "s-w3": turns(5, 150, "Rebased the branch and re-ran the formatter.", 5),
    "s-ov": [{ role: "assistant", text: "Summary posted to the owner before the window.", timestamp: at(-20) }],
    "s-w4": [{ role: "assistant", text: "Handed the batch over before the window.", timestamp: at(-5) }],
    "s-w5": [],
  };
}

export function catchUpCity(o: CityOpts = {}): City {
  const volume = o.volume ?? 1;
  const base = o.bare ? [] : replay().events.filter((e) => e.type !== "bead.closed");
  const closes: WindowEvent[] = [];
  const wisp = (i: number): WindowEvent => ({ seq: 0, ts: at((i % 230)), type: "bead.closed", actor: "worker-1", payload: { bead: { id: `wisp-${i}`, no_history: true } } as never });
  for (let i = 0; i < (o.bare ? 0 : 600 * volume); i++) closes.push(wisp(i));
  const extraBookkeeping: WindowEvent[] = [];
  for (let i = 0; i < 3000 * (volume - 1); i++) extraBookkeeping.push({ seq: 0, ts: at(i % 230), type: i % 2 ? "order.fired" : "order.completed", subject: "rig-a/deps-check" });
  const closed = (id: string, title: string, actor: string, min: number, extra: Record<string, unknown> = {}): WindowEvent[] =>
    [actor, "cache-reconcile"].map((a) => ({ seq: 0, ts: at(min), type: "bead.closed", actor: a, subject: id, payload: { bead: { id, title, issue_type: "task", assignee: actor, ...extra } } as never }));
  const work: WindowEvent[] = [];
  if (o.variant === "A") {
    work.push(...closed("gcw-aa1", "Add retry to the sync worker", "rig-a/worker-1", (o.workAtMin ?? 80) + 40, { metadata: { pr_number: "42", pr_repo: "owner/repo", branch: "polecat/gcw-aa1" } }));
    work.push(...closed("gcw-aa2", "Fix the flaky nightly check", "rig-a/worker-2", o.workAtMin ?? 80));
  }
  if (o.variant === "B") for (let i = 0; i < 26; i++) work.push({ seq: 0, ts: at(20 + i), type: "bead.closed", actor: "order:drift-job", payload: { bead: { id: `gcw-ch${i}`, title: `Chore ${i} for the drift check`, issue_type: "chore" } } as never });
  // monotonic seq: oldest first, then newest first for serving
  const all = [...base, ...closes, ...extraBookkeeping, ...work, ...(o.events ?? [])].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.seq - b.seq);
  all.forEach((e, i) => { e.seq = BASE_SEQ + 1 + i; });
  const events = all.reverse();

  const history: Record<string, HistoryRow[]> = { ...replay().history, ...(o.history ?? {}) };
  const gates = o.gates ?? (o.noGates ? [] : [1, 2, 3].map((n) => ({ id: `gcw-gate${n}`, title: `Gate: human ${n}`, description: `Decision needed: approve the old plan ${n}`, await_type: "human", status: "open", created_at: new Date(WINDOW_START - n * 30 * 86_400_000).toISOString() })));
  const mail = o.mail ?? { total: 1, items: [{ id: "m-old", from: "ops/worker-3", to: "human", subject: "Weekly summary is ready for review", created_at: new Date(WINDOW_START - 3 * 86_400_000).toISOString(), read: false }] };
  const transcripts = o.transcripts ?? transcriptsFor();
  const sessions = o.sessions ?? SESSION_ROWS;
  const calls: City["calls"] = [];
  const failSet = o.fail ?? [], hangSet = o.hang ?? [];
  const posts: Post[] = [];
  const city = { events, calls, posts, head: () => events[0]?.seq ?? 0 } as City;
  city.push = (type, extra = {}) => { const e: WindowEvent = { seq: city.head() + 1, ts: new Date(NOW.getTime() - 1000).toISOString(), type, ...extra }; events.unshift(e); return e; };

  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url), p = u.pathname.replace(/^\/v0\/city\/[^/]+/, ""), q = Object.fromEntries(u.searchParams.entries());
    calls.push({ path: p, query: q });
    const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    if (init?.method === "POST") {
      const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
      posts.push({ path: p, body: JSON.parse(String(init.body)), key: headers["idempotency-key"] });
      return new Response(JSON.stringify(acceptedBody(`req-${posts.length}`)), { status: 202, headers: { "content-type": "application/json" } });
    }
    { const out = submitOutcomeResponse(p); if (out) return out; }
    if (o.hangHead && p === "/events" && q.limit === "1") await new Promise<void>((_, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
    if (hangSet.some((s) => p.endsWith(s))) await new Promise<void>((_, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
    if (failSet.some((s) => p.endsWith(s))) return new Response("{}", { status: 503 });
    if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
    if (p === "/events" && o.failEvents?.(q)) return new Response("{}", { status: 503 });
    if (p === "/events") {
      const limit = Number(q.limit ?? 100), start = Number(q.cursor ?? 0);
      const sinceS = q.since ? (q.since.endsWith("m") ? Number(q.since.slice(0, -1)) * 60 : Number(q.since.replace(/s$/, ""))) : undefined;   // the notice refresher asks in whole minutes
      let list = q.type ? events.filter((e) => e.type === q.type) : events;
      if (sinceS !== undefined) list = list.filter((e) => Date.parse(e.ts) >= NOW.getTime() - sinceS * 1000);
      const next = start + limit < list.length ? String(start + limit) : undefined;
      return ok({ items: list.slice(start, start + limit), total: Math.min(limit, list.length), next_cursor: next });
    }
    { const b = /^\/bead\/([^/]+)$/.exec(p); if (b) return o.beads?.[b[1]] ? ok({ id: b[1], ...o.beads[b[1]] }) : new Response("{}", { status: 404 }); }
    if (p === "/orders/history") { const h = history[q.scoped_name ?? ""]; return ok({ entries: (h ?? []).filter((r) => !q.before || Date.parse(r.created_at) < Date.parse(q.before)).slice(0, Number(q.limit)) }); }
    if (p === "/sessions" && q.state === "closed") return ok({ items: o.closedSessions ?? [], total: (o.closedSessions ?? []).length, ...(o.closedPartial ? { partial: true, partial_errors: ["a backend failed"] } : {}) });
    if (p === "/sessions") return ok({ items: sessions, total: sessions.length, ...(o.sessionsPartial ? { partial: true, partial_errors: ["a backend failed"] } : {}) });
    if (p === "/pending") return ok({ items: o.pending ?? [], total: (o.pending ?? []).length, ...(o.pendingPartial ? { partial: true, partial_errors: ["a backend failed"] } : {}) });
    if (p === "/beads") return ok({ items: q.type === "gate" ? gates : [], total: q.type === "gate" ? gates.length : 0, ...(o.gatesPartial ? { partial: true, partial_errors: ["a backend failed"] } : {}) });
    if (p === "/mail") return ok(o.mailPartial ? { ...mail, partial: true } : mail);
    const detail = /^\/session\/([^/]+)$/.exec(p), pend = /^\/session\/([^/]+)\/pending$/.exec(p);
    if (detail && o.failDetail?.includes(detail[1])) return new Response("{}", { status: 503 });
    if (detail && o.detail?.[detail[1]]) return ok({ id: detail[1], ...o.detail[detail[1]] });
    if (pend && o.failSessionPending?.includes(pend[1])) return new Response("{}", { status: 503 });
    if (pend && o.detail?.[pend[1]]) return ok({ pending: o.sessionPending?.[pend[1]] ?? null });
    const m = /^\/session\/([^/]+)\/transcript$/.exec(p);
    if (m) { o.onTranscript?.(city); return ok({ id: m[1], format: "conversation", turns: transcripts[m[1]] ?? [], pagination: { has_older_messages: false } }); }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  city.gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl });
  return city;
}
