import { readVerdict } from "./access.js";
import { clean, clip, speakName, type ToolResult } from "./text.js";
import type { Deps } from "./tools.js";
import { assistantTurnsOf, turnState } from "./voice.js";
import type { WriteCtx } from "./writes.js";

const MAX_TRACKED = 500;
const MAX_CHECKS = 8;
const TTL_MS = 86_400_000;
const SEND_TIME = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short" });

interface Pending {
  who: WriteCtx;
  handle: string;
  session: string;
  name: string;
  since: number;
  waited: boolean;
  notified: boolean;
  delivered: boolean;
  checked: number;
}

/** One bounded tracker per server. Notices belong to the OAuth grant that sent the message. */
export class LateReplies {
  private entries = new Map<string, Pending>();
  private waits = new Map<string, number>();
  private polling = false;

  constructor(private deps: Deps, private push?: (text: string) => Promise<void>, private now = Date.now) {}

  /** Count targeted waits, including the initial task handshake, until their tool call returns. */
  begin(who: WriteCtx, tool: string): () => void {
    if (!who.grant || tool !== "wait_for_reply") return () => {};
    const grant = who.grant;
    this.waits.set(grant, (this.waits.get(grant) ?? 0) + 1);
    return () => {
      const remaining = (this.waits.get(grant) ?? 1) - 1;
      if (remaining) this.waits.set(grant, remaining);
      else this.waits.delete(grant);
    };
  }

  private candidates(grant?: string): Pending[] {
    const now = this.now();
    for (const [handle, entry] of this.entries) if (now - entry.since >= TTL_MS) this.entries.delete(handle);
    return [...this.entries.values()]
      .filter(e => !e.delivered && (grant === undefined ? e.waited && !e.notified : e.who.grant === grant) && !this.waits.has(e.who.grant!))
      .sort((a, b) => a.checked - b.checked)
      .slice(0, MAX_CHECKS);
  }

  private async ready(entry: Pending): Promise<boolean> {
    entry.checked = this.now();
    const client = entry.who.principal ?? entry.who.client;
    try {
      const marker = this.deps.markers?.resolve(client, entry.handle);
      if (!marker || marker.cancelledAt !== undefined || this.deps.markers!.get(client, entry.session) !== entry.since) return false;
      const detail = await this.deps.gc.get<any>(`/session/${encodeURIComponent(entry.session)}`, {}, 750);
      if (!detail || typeof detail !== "object") return false;
      const ref = { ...detail, id: entry.session };
      if (!readVerdict(this.deps, entry.who, ref).ok || turnState(detail, ref) !== "ended") return false;
      if (detail.program_status?.state === "blocked" || detail.program_status?.state === "error") return false;
      const active = Date.parse(String(detail.last_active ?? ""));
      if (Number.isFinite(active) && active <= entry.since) return false;
      const turns = await assistantTurnsOf(this.deps, entry.session, 750);
      const current = this.deps.markers?.resolve(client, entry.handle);
      return current?.cancelledAt === undefined && !!current && this.deps.markers!.get(client, entry.session) === entry.since
        && Array.isArray(turns) && turns.some(t => !!t.text?.trim() && Date.parse(t.timestamp ?? "") > entry.since);
    } catch {
      // A missed observation can be checked again without changing the tool result.
      return false;
    }
  }

  /** Add a notice to the next normal tool response, after accounting for a reply in that response itself. */
  async after(who: WriteCtx, tool: string, result: ToolResult): Promise<ToolResult> {
    if (!who.grant) return result;
    const s = result.structured;
    const sent = s.send && typeof s.send === "object" ? s.send as Record<string, unknown> : s;
    const handle = s.handle ?? sent.handle;
    if (typeof handle === "string") {
      let entry = this.entries.get(handle);
      if (!entry && tool === "send_to_session" && s.sent === true && typeof sent.session === "string") {
        const marker = this.deps.markers?.resolve(who.principal ?? who.client, handle);
        if (marker) {
          entry = { who, handle, session: sent.session, name: clip(clean(String(sent.name ?? sent.session)).replace(/\s+/g, " "), 60), since: marker.since, waited: false, notified: false, delivered: false, checked: 0 };
          this.entries.set(handle, entry);
          if (this.entries.size > MAX_TRACKED) this.entries.delete(this.entries.keys().next().value!);
        }
      }
      if (entry?.who.grant === who.grant) {
        if (s.turn_complete === true || s.reason === "wait_cancelled") entry.delivered = true;
        if (s.next) entry.waited ||= tool === "wait_for_reply" || !!s.send;
      }
    }
    if (typeof s.reply_id === "string" && typeof s.id === "string" && (tool === "latest_reply" || s.turn_complete === true)) {
      const at = Date.parse(String(s.at ?? ""));
      for (const entry of this.entries.values()) {
        if (entry.who.grant === who.grant && entry.session === s.id && at > entry.since) entry.delivered = true;
      }
    }
    if (Array.isArray(s.agents)) for (const agent of s.agents) {
      const entry = this.entries.get(agent?.handle);
      if (entry?.who.grant === who.grant && typeof agent.reply_id === "string") entry.delivered = true;
    }
    const checks = this.candidates(who.grant).filter(e => e.handle !== handle);
    const ready = await Promise.all(checks.map(e => this.ready(e)));
    const replies = checks.filter((entry, i) => ready[i] && !entry.delivered);
    if (!replies.length) return result;
    for (const entry of replies) entry.delivered = true;
    const pending_replies = replies.map(({ name, handle, since }) => ({ name, handle, sent_at: new Date(since).toISOString() }));
    const notices = replies.map(e => `${speakName(e.name)} replied to your ${SEND_TIME.format(e.since)} message.`);
    return { ...result, text: [...notices, result.text].filter(Boolean).join("\n"), structured: { ...s, pending_replies } };
  }

  /** An opted-in destination receives only a short notice, once per handle. */
  async poll(): Promise<void> {
    const push = this.push;
    if (!push || this.polling) return;
    this.polling = true;
    try {
      const checks = this.candidates();
      const ready = await Promise.all(checks.map(e => this.ready(e)));
      await Promise.all(checks.map(async (entry, i) => {
        if (!ready[i] || entry.delivered || entry.notified || this.waits.has(entry.who.grant!)) return;
        entry.notified = true;
        await push(`${clip(speakName(entry.name), 54)} replied to your message. Ask: anything back?`);
      }));
    } finally { this.polling = false; }
  }
}
