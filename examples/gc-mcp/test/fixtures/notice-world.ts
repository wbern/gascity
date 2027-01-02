// A fake city for notice tests: sessions that answer on demand, a fill-able /events stream, a fake clock, a real notice-state.json, and the hook run on a stand-in result the way server.ts does.
// Shared by the pacing tests and the inline goldens. `deps` overrides (for example noticePacing) merge into the deps of every call.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient } from "../../src/gc-client.js";
import { SendMarkers } from "../../src/reply-state.js";
import { buildTools, type ToolResult, type ToolDef } from "../../src/tools.js";
import { ownerScope, SharedTurnCache } from "../../src/anything-back.js";
import { NoticeStore } from "../../src/notice-state.js";
import { attachNotice, NoticeRefresher } from "../../src/notices.js";
import { AmbientNotices } from "../../src/notice-ambient.js";

// Pacing modules are imported lazily (top-level await), so the inline goldens can be re-recorded on a commit that does not have them yet.
const pacing = await import("../../src/notice-pacing.js").catch(() => undefined);
const pacedHook = await import("../../src/notice-paced-hook.js").catch(() => undefined);
export const T0 = 1_800_000_000_000;
export const DAY = 86_400_000;
export const iso = (ms: number) => new Date(ms).toISOString();
export const CLAUDE = "claude-static", GPT = "chatgpt-static", OTHER = "dcr-client";
export const DEVOPS = "gas-city-infra/devops", ARCH = "gas-city-wbern/architect";
export const who = (principal = CLAUDE) => ({ client: "app", principal, scopes: ["gc:read"] });
export const NAMES: Record<string, string> = { s1: "luna", s2: "steve", s3: "mara", s4: "iris", s5: "otto", s6: "pia" };

interface Reply { text: string; at: number }
interface Ev { type: string; seq: number; ts: string; actor: string; payload: Record<string, unknown> }
const dirs: string[] = [];
export const cleanWorlds = () => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true }));

export function noticeWorld(o: { ambient?: string[]; deps?: Record<string, unknown>; file?: string; start?: number; markers?: SendMarkers } = {}) {
  let t = o.start ?? T0;
  let seq = 100;
  const replies: Record<string, Reply[]> = {};
  const running = new Set<string>();
  const events: Ev[] = [];
  const flags = { failEvents: false };
  const reads = { details: 0 };
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/events")) {
      if (flags.failEvents) return new Response("boom", { status: 500 });
      const type = u.searchParams.get("type"), actor = u.searchParams.get("actor");
      const items = events.filter((e) => e.type === type && (!actor || e.actor === actor)).sort((a, b) => b.seq - a.seq);
      return Response.json({ items, total: items.length });
    }
    const m = /\/session\/([^/]+)(\/transcript)?$/.exec(u.pathname);
    if (!m) return Response.json({});
    const id = decodeURIComponent(m[1]);
    const all = replies[id] ?? [];
    if (m[2]) return Response.json({ id, format: "conversation", turns: all.map((r) => ({ role: "assistant", text: r.text, timestamp: iso(r.at) })) });
    reads.details++;
    const last = all.at(-1);
    return Response.json({ id, alias: NAMES[id] ?? id, state: "active", running: true, turn: { state: running.has(id) ? "running" : "ended" }, activity: running.has(id) ? "working" : "idle", last_active: iso(last ? last.at : T0) });
  }) as unknown as typeof fetch });
  const clock = { now: () => t, sleep: (_ms: number) => new Promise<void>(() => {}) };
  const markers = o.markers ?? new SendMarkers({ now: () => t });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notice-world-")); dirs.push(dir);
  const file = o.file ?? path.join(dir, "notice-state.json");
  const store = new NoticeStore({ file, now: () => t });
  const shared = new SharedTurnCache();
  const paced = o.deps?.noticePacing === "one";
  const ledger = paced ? new pacing!.MentionLedger({ now: () => t }) : undefined;
  const refresher = new NoticeRefresher({ store, shared, now: () => t, ...(ledger ? { mentioned: (scope: readonly string[]) => ledger.mentioned(scope) } : {}) });
  const ambient = o.ambient ? new AmbientNotices({ ownerIds: [CLAUDE, GPT], agents: o.ambient, now: () => t, keepAcrossGaps: paced }) : undefined;
  const d: any = { gc, markers, mailAgent: "human", now: () => new Date(t), clock, defaultSession: "s1", scopeOf: ownerScope([CLAUDE, GPT]), attentionNotices: true, noticeStore: store, noticeRefresher: refresher, sharedTurns: shared,
    ...(ambient ? { ambient } : {}), ...(ledger ? { noticeLedger: ledger } : {}), ...o.deps };
  const send = (session: string, client = CLAUDE) => markers.create(client, session, t);
  const reply = (session: string, text: string, at = t + 1_000) => { (replies[session] ??= []).push({ text, at }); t = Math.max(t, at); };
  const add = (type: string, actor: string, payload: Record<string, unknown>, at = t): Ev => { const e = { type, seq: ++seq, ts: iso(at), actor, payload }; events.push(e); return e; };
  const closeBead = (actor: string, title = "retire expired campaigns") => add("bead.closed", actor, { bead: { issue_type: "task", ephemeral: false, assignee: actor, title } });
  const mail = (from: string, to = "human") => add("mail.sent", from, { message: { from, to, subject: "SECRET-SUBJECT quarterly numbers", body: "SECRET-BODY do the thing" } });
  const pending = (alias: string, session: string) => add("session.pending", alias, { session_id: session, request_id: "r1", kind: "question", prompt: "SECRET-PROMPT?", options: ["a"], alias, template: alias });
  const cleared = (alias: string, session: string) => add("session.pending_cleared", alias, { session_id: session, request_id: "r1", alias, template: alias });
  /** A finished ambient look (the 10 s cache is not under test), then the hook on a stand-in result. */
  const call = async (over: { name?: string; structured?: Record<string, unknown>; text?: string; isWrite?: true; args?: Record<string, unknown>; principal?: string; deps?: Record<string, unknown> } = {}) => {
    const r: ToolResult = { text: over.text ?? "ok", structured: over.structured ?? { ok: true } };
    const tool = { name: over.name ?? "list_sessions", isWrite: over.isWrite } as Pick<ToolDef, "name" | "isWrite">;
    const dd = { ...d, ...over.deps };
    const hook = dd.noticePacing === "one" ? pacedHook!.attachPaced : attachNotice;
    if (dd.ambient) { (dd.ambient as any).finishedAt = undefined; dd.ambient.touch(); await dd.ambient.refresh(dd); }
    return { r, att: await hook(dd, who(over.principal), tool, over.args ?? {}, r) as any };
  };
  const real = async (name: string, args: Record<string, unknown>, principal = CLAUDE, deps: Record<string, unknown> = {}) => buildTools({ ...d, ...deps }, who(principal)).find((x) => x.name === name)!.handler(args);
  const advance = (ms: number) => { t += ms; };
  return { d, flags, ledger, store, markers, reply, send, call, real, advance, running, events, add, closeBead, mail, pending, cleared, now: () => t, refresher, ambient, reads, dir, file };
}
