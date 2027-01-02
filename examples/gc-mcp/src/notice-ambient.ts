// Ambient notices (GC_MCP_AMBIENT_NOTICES): news about listed agents the person has NOT messaged during this call: a question, mail to them, a closed work item.
// Everything lives in memory (nothing in notice-state.json), built only from core's event fields: no transcript is read. A call is a run of tool results with no
// gap of CALL_GAP_MS; only events from the call count. The refresh is started by a result and never awaited by it, so a line may be one call late but a call is never slower.
import { readVerdict } from "./access.js";
import { spokenTitle } from "./briefing.js";
import { needsYouId } from "./notice-state.js";
import { decide, readEvents, sinceFor, PENDING_CLEARED_EVENT, PENDING_EVENT, type WireEvent } from "./notice-pending.js";
import type { SessionRef } from "./sessions.js";
import { speakName } from "./text.js";
import type { Deps } from "./tools.js";
import { UNTRUSTED_MARK } from "./voice.js";

/** A gap this long between two tool results ends the call: the next result starts a new one. */
export const CALL_GAP_MS = 10 * 60_000;
/** The least time between two ambient lines. */
export const AMBIENT_GAP_MS = 180_000;
/** How long a finished refresh answers. */
export const AMBIENT_TTL_MS = 10_000;
export const MAX_AMBIENT_AGENTS = 8;
const MAX_ITEMS = 100;
const MAX_OPEN_SENDS = 50;
const TITLE_CHARS = 80;
const BEAD_TYPES: ReadonlySet<string> = new Set(["task", "bug", "feature", "epic"]);
export const BEAD_CLOSED_EVENT = "bead.closed";
export const MAIL_SENT_EVENT = "mail.sent";

/** question before mail before closed work. */
export const AMBIENT_RANK = { question: 0, mail: 1, closed: 2 } as const;
export type AmbientKind = keyof typeof AMBIENT_RANK;

/** One piece of news. It never holds mail subject or body: only who sent it. */
export interface AmbientItem {
  id: string;
  kind: AmbientKind;
  /** The qualified name the agent is listed by. */
  agent: string;
  seq: number;
  at: number;
  /** A question's session. */
  session?: string;
  /** A closed item's spoken title; absent when nothing speakable is left of it. */
  title?: string;
  announced: boolean;
  seen: boolean;
  /** A question kept across a call gap: neither mentioned nor delivered until a read of pending events since it was asked has shown it still open. */
  unconfirmed?: boolean;
}

/** An ambient item as the client sees it in structuredContent.notices. */
export interface AmbientView { id: string; kind: "ambient"; about: AmbientKind; agent: string; since: number; untrusted: true; summary?: string }

/** The qualified names a flag value lists: exact names, at most MAX_AMBIENT_AGENTS, no wildcard. Anything else throws. */
export function parseAmbientAgents(raw: string | undefined, validate: (list: string[], what: string) => string[]): string[] {
  const list = [...new Set((raw ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
  validate(list, "GC_MCP_AMBIENT_AGENTS");
  if (list.some((n) => n.includes("*"))) throw new Error("GC_MCP_AMBIENT_AGENTS lists exact agent names: no *");
  if (list.length > MAX_AMBIENT_AGENTS) throw new Error(`GC_MCP_AMBIENT_AGENTS lists at most ${MAX_AMBIENT_AGENTS} agents, got ${list.length}`);
  return list;
}

const asRef = (name: string, session?: string): SessionRef => ({ id: session ?? name, alias: name, agent_name: name });
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const eventAt = (e: WireEvent): number => (typeof e.ts === "string" ? Date.parse(e.ts) : NaN);
const eventSeq = (e: WireEvent): number | undefined => (typeof e.seq === "number" && Number.isInteger(e.seq) && e.seq >= 0 ? e.seq : undefined);

/** The listed agents the read deny list refuses: they are never announced. */
export const deniedAgents = (d: Deps, agents: readonly string[]): string[] => agents.filter((n) => !readVerdict(d, undefined, asRef(n)).ok);

export interface AmbientOptions {
  /** The owner's static clients: only they get ambient items. */
  ownerIds: readonly string[];
  /** Exact qualified agent names; already checked, at most MAX_AMBIENT_AGENTS. */
  agents: readonly string[];
  now: () => number;
  /** Pacing `one`: an unseen item survives a call gap (at most KEEP_MS), so an update that was mentioned and not asked for is still there. `inline` clears them as it always did. */
  keepAcrossGaps?: boolean;
}

/** How long an unseen ambient item survives a call gap in pacing `one`. */
export const KEEP_MS = 86_400_000;

export class AmbientNotices {
  private items = new Map<string, AmbientItem>();
  private callStart: number | undefined;
  private lastCallAt: number | undefined;
  private lastAmbientAt: number | undefined;
  private gen = 0;
  private flight: Promise<void> | undefined;
  private finishedAt: number | undefined;
  /** Per event stream, the highest seq already read: paging stops there. */
  private known = new Map<string, number>();
  private labels: ReadonlyMap<string, string>;

  constructor(private o: AmbientOptions) {
    const lastSegment = (n: string) => n.slice(n.lastIndexOf("/") + 1);
    const count = new Map<string, number>();
    for (const n of o.agents) count.set(lastSegment(n), (count.get(lastSegment(n)) ?? 0) + 1);
    this.labels = new Map(o.agents.map((n) => [n, (count.get(lastSegment(n)) ?? 0) > 1 ? speakName(n) : lastSegment(n)]));
  }

  /** Whether this caller is one of the owner's static clients. */
  eligible(clientId: string | undefined): boolean { return !!clientId && this.o.ownerIds.includes(clientId); }

  /** A tool result happened: it starts a new call after a gap, which clears the queue. Every result touches, excluded tools included. */
  touch(): void {
    const now = this.o.now();
    if (this.lastCallAt === undefined || now < this.lastCallAt || now - this.lastCallAt >= CALL_GAP_MS) {   // a clock that stepped back starts a new call
      this.callStart = now;
      const kept = this.o.keepAcrossGaps ? [...this.items.values()].filter((i) => !i.seen && now - i.at < KEEP_MS).map((i) => (i.kind === "question" ? { ...i, unconfirmed: true } : i)) : [];
      this.items.clear();
      for (const i of kept) this.items.set(i.id, i);
      this.known.clear();
      this.lastAmbientAt = undefined;
      this.finishedAt = undefined;
      this.gen++;
    }
    this.lastCallAt = now;
  }

  /** Start a refresh unless one is running or still fresh. Never awaited by a call; never rejects. */
  kick(d: Deps): void { void this.refresh(d); }

  /** The running or fresh refresh, or a new one. Never rejects. */
  refresh(d: Deps): Promise<void> {
    if (this.callStart === undefined) return Promise.resolve();
    if (this.flight) return this.flight;
    if (this.finishedAt !== undefined && this.o.now() >= this.finishedAt && this.o.now() - this.finishedAt < AMBIENT_TTL_MS) return Promise.resolve();
    const flight = this.run(d, this.gen, this.callStart)
      .catch((e) => console.error(`gc-mcp: reading ambient notices failed: ${(e as Error).message}`))
      .then(() => { if (this.flight === flight) { this.flight = undefined; this.finishedAt = this.o.now(); } });
    this.flight = flight;
    return flight;
  }

  private async run(d: Deps, gen: number, callStart: number): Promise<void> {
    const since = sinceFor(this.o.now(), callStart);
    const found: AmbientItem[] = [];
    const advance: [string, number][] = [];
    const seqs: number[] = [];
    const mailAgent = d.mailAgent;
    const reads = await Promise.allSettled([
      ...this.o.agents.map(async (agent) => {
        const key = `bead:${agent}`;
        for (const e of await readEvents(d.gc, BEAD_CLOSED_EVENT, since, { actor: agent, knownSeq: this.known.get(key) })) {
          const item = this.closed(d, e, agent, callStart);
          const seq = eventSeq(e);
          if (seq !== undefined) advance.push([key, seq]);
          if (item) found.push(item);
        }
      }),
      (async () => {
        for (const e of await readEvents(d.gc, MAIL_SENT_EVENT, since, { knownSeq: this.known.get("mail") })) {
          const seq = eventSeq(e);
          if (seq !== undefined) advance.push(["mail", seq]);
          const item = this.mail(d, e, mailAgent, callStart);
          if (item) found.push(item);
        }
      })(),
      (async () => {
        // A kept question is judged by what happened to it since it was asked, so the read goes back to the oldest one (never more than a day): a question answered during the gap is not still blocked.
        const oldestKept = Math.min(Infinity, ...[...this.items.values()].filter((i) => i.unconfirmed).map((i) => i.at));
        const back = Number.isFinite(oldestKept) ? sinceFor(this.o.now(), Math.min(callStart, oldestKept)) : since;
        const [pending, cleared] = await Promise.all([readEvents(d.gc, PENDING_EVENT, back), readEvents(d.gc, PENDING_CLEARED_EVENT, back)]);
        const listed = new Set<string>(this.o.agents);
        const sessions = new Set(pending.map((e) => ({ s: str(e.payload?.session_id), n: str(e.payload?.alias) || str(e.payload?.template) })).filter((x) => x.s && listed.has(x.n)).map((x) => x.s));
        const decisions = decide(pending, cleared, sessions);
        // Evidence that a kept question is still open: its session's newest event is a pending at or after the question.
        for (const i of this.items.values()) if (i.unconfirmed && i.session && (() => { const dec = decisions.get(i.session!); return dec?.pending === true && dec.seq >= i.seq; })()) i.unconfirmed = false;
        const replaced = new Set<string>();
        for (const [session, dec] of decisions) {
          seqs.push(dec.seq);
          for (const i of this.items.values()) if (i.kind === "question" && i.session === session && i.seq < dec.seq && dec.pending) replaced.add(session);
          // A later event over an older pending ends it: dropped while unannounced, otherwise seen.
          for (const i of [...this.items.values()]) if (i.kind === "question" && i.session === session && i.seq < dec.seq) { if (i.announced) i.seen = true; else this.items.delete(i.id); }
          if (!dec.pending || (dec.at < callStart && !replaced.has(session))) continue;   // one asked during the gap counts when it replaces a kept question
          const item = this.question(d, session, dec.name, dec.seq, dec.at);
          if (item) found.push(item);
        }
      })(),
    ]);
    for (const r of reads) if (r.status === "rejected") console.error(`gc-mcp: reading events for ambient notices failed: ${(r.reason as Error).message}`);
    if (gen !== this.gen) return;   // a new call began while this was reading: its answer is about the old one
    for (const [key, seq] of advance) if (seq > (this.known.get(key) ?? -1)) this.known.set(key, seq);
    for (const i of found) if (!this.items.has(i.id)) this.items.set(i.id, i);
    while (this.items.size > MAX_ITEMS) this.items.delete([...this.items.values()].sort((a, b) => a.seq - b.seq)[0].id);
  }

  private closed(d: Deps, e: WireEvent, agent: string, callStart: number): AmbientItem | undefined {
    const seq = eventSeq(e), at = eventAt(e);
    const bead = (e.payload?.bead ?? {}) as Record<string, unknown>;
    if (seq === undefined || !Number.isFinite(at) || at < callStart || e.actor !== agent) return undefined;
    if (!BEAD_TYPES.has(str(bead.issue_type)) || bead.ephemeral === true || !readVerdict(d, undefined, asRef(agent)).ok) return undefined;
    const title = spokenTitle(bead.title, TITLE_CHARS);
    return { id: `ambient:${seq}`, kind: "closed", agent, seq, at, ...(title ? { title } : {}), announced: false, seen: false };
  }

  private mail(d: Deps, e: WireEvent, mailAgent: string, callStart: number): AmbientItem | undefined {
    const seq = eventSeq(e), at = eventAt(e);
    const m = (e.payload?.message ?? {}) as Record<string, unknown>;
    const from = str(m.from);   // subject and body are never read past this line
    if (seq === undefined || !Number.isFinite(at) || at < callStart || str(m.to) !== mailAgent || from === mailAgent || !this.o.agents.includes(from)) return undefined;
    if (!readVerdict(d, undefined, asRef(from)).ok) return undefined;
    return { id: `ambient:${seq}`, kind: "mail", agent: from, seq, at, announced: false, seen: false };
  }

  private question(d: Deps, session: string, name: string, seq: number, at: number): AmbientItem | undefined {
    if (!this.o.agents.includes(name) || !readVerdict(d, undefined, asRef(name, session)).ok) return undefined;
    return { id: `ambient:${seq}`, kind: "question", agent: name, seq, at, session, announced: false, seen: false };
  }

  /** The news the caller may be told, best first: a question, then mail, then closed work, oldest first. A question the needs_you path owns is left to it. */
  private waiting(d: Deps, scope: readonly string[], o: { skipSession?: string; announcedToo?: boolean } = {}): AmbientItem[] {
    const open = new Set((d.markers?.openFor(scope, MAX_OPEN_SENDS) ?? []).map((h) => h.session));
    return [...this.items.values()]
      .filter((i) => !i.seen && !i.unconfirmed && (o.announcedToo || !i.announced) && (i.kind !== "question" || (i.session !== o.skipSession && (this.o.keepAcrossGaps || !open.has(i.session!)) && d.noticeStore?.get(needsYouId(i.seq)) === undefined)))
      .sort((a, b) => AMBIENT_RANK[a.kind] - AMBIENT_RANK[b.kind] || a.at - b.at || a.seq - b.seq);
  }

  /** The one line for this result, or nothing: at most one per AMBIENT_GAP_MS. Announcing marks it. Synchronous, so overlapping calls announce an item once. */
  pick(d: Deps, scope: readonly string[], target: string | undefined, write: boolean): { text: string; structured: { notices: AmbientView[]; notices_more?: number } } | undefined {
    const now = this.o.now();
    if (this.lastAmbientAt !== undefined && now >= this.lastAmbientAt && now - this.lastAmbientAt < AMBIENT_GAP_MS) return undefined;
    const [first, ...rest] = this.waiting(d, scope, { skipSession: target });
    if (!first) return undefined;
    first.announced = true;
    this.lastAmbientAt = now;
    return { text: `Also: ${this.phrase(first, write ? "write" : "read")}.`, structured: { notices: [this.view(first, write)], ...(rest.length ? { notices_more: rest.length } : {}) } };
  }

  /** whos_next: the best fresh unseen item, announced or not, marked seen. */
  next(d: Deps, scope: readonly string[]): { text: string; view: AmbientView; more: number } | undefined {
    const [first, ...rest] = this.waiting(d, scope, { announcedToo: true });
    if (!first) return undefined;
    first.announced = true;
    first.seen = true;
    return { text: `${this.phrase(first, "read")}.`, view: this.view(first, false), more: rest.length };
  }

  /** Pacing `one`: the fresh unseen news for the caller, never marked by being mentioned (an item is announced or seen only when it is delivered). Best first. */
  waitingFor(d: Deps, scope: readonly string[], skipSession?: string): AmbientItem[] { return this.waiting(d, scope, { skipSession, announcedToo: true }); }
  /** Pacing `one`: how the item stands now: unseen (still waiting), seen (delivered), or gone (the call ended or its question cleared). */
  stateOf(id: string): "unseen" | "seen" | undefined { const i = this.items.get(id); return i ? (i.seen ? "seen" : "unseen") : undefined; }
  /** Event seqs of questions delivered here: the same pending arriving later as the person's own needs_you item is the same question, already heard. */
  private heard = new Set<number>();
  heardQuestion(seq: number): boolean { return this.heard.has(seq); }
  /** Pacing `one`: deliver this item (whos_next chose it): marked seen. */
  take(id: string): { text: string; view: AmbientView } | undefined {
    const i = this.items.get(id);
    if (!i || i.seen) return undefined;
    i.announced = true; i.seen = true;
    if (i.kind === "question") { this.heard.add(i.seq); while (this.heard.size > 200) this.heard.delete(this.heard.values().next().value!); }
    return { text: `${this.phrase(i, "read")}.`, view: this.view(i, false) };
  }
  /** Pacing `one`: the questions kept across a call gap that no read has confirmed yet, by spoken name. whos_next says it cannot confirm them; nothing else mentions them. */
  unconfirmed(d: Deps, scope: readonly string[]): string[] {
    const open = new Set((d.markers?.openFor(scope, MAX_OPEN_SENDS) ?? []).map((h) => h.session));
    return [...this.items.values()].filter((i) => !i.seen && i.unconfirmed && (this.o.keepAcrossGaps || !open.has(i.session ?? "")) && readVerdict(d, undefined, asRef(i.agent, i.session)).ok).map((i) => this.name(i));
  }
  /** The spoken name of the item's agent. */
  label(i: AmbientItem): string { return this.name(i); }

  private name(i: AmbientItem): string { return this.labels.get(i.agent) ?? i.agent; }

  private phrase(i: AmbientItem, tool: "read" | "write"): string {
    const who = this.name(i);
    if (i.kind === "question") return `${who} has a question`;
    if (i.kind === "mail") return `${who} mailed you`;
    return tool === "write" || !i.title ? `${who} closed a work item` : `${who} closed ${UNTRUSTED_MARK}: '${i.title}'`;
  }

  private view(i: AmbientItem, write: boolean): AmbientView {
    return { id: i.id, kind: "ambient", about: i.kind, agent: this.name(i), since: i.at, untrusted: true, ...(!write && i.kind === "closed" && i.title ? { summary: i.title } : {}) };
  }
}
