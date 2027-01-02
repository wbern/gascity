// catch_up_status (GC_MCP_CATCH_UP): where catch_up would start right now, and why, without recapping and without changing anything. It is read-only all the way down: it reads the bookmark
// through `CatchUpStore.peek` (an expired pending is shown settled, never saved), the marks through `RecapMarks.peekView` (the view a call now would leave, never stored), and it is not
// presence (`withRecapMarks` returns it untouched) and never confirms a pending recap (`touchCatchUp` skips it). The start itself comes from `decideWindow`, the function catch_up uses,
// so the two can not disagree: they differ only by what happens between the two calls (time passing, another tool call confirming a pending recap, the timer committing one).
import { z } from "zod";
import { plural, guard, type ToolResult } from "./text.js";
import { readVerdict } from "./access.js";
import { listPages, spokenName, type SessionRef } from "./sessions.js";
import { advance, PENDING_TTL_MS } from "./catch-up-state.js";
import { decideWindow, type StartInput } from "./catch-up-window.js";
import { hardBudget, leg } from "./catch-up-read.js";
import { relative, utcLabel } from "./catch-up-shape.js";
import { CATCH_UP_FORMATS, notCoveredLine, voiceCoverLine } from "./catch-up.js";
import { UNTRUSTED_MARK } from "./voice.js";
import type { Deps, ToolDef, ToolDefinition } from "./tools.js";
import type { WriteCtx } from "./writes.js";

const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
/** At most this many agents are named in the structured result; by voice, two. */
export const STATUS_AGENTS_MAX = 8, STATUS_AGENTS_VOICE = 2;

export const CATCH_UP_STATUS_DESCRIPTION = "Use only when the person asks how far back catch up will go, when they last caught up, or where catch up starts from. It is read-only: it gives no recap and does not move where catch up starts. For what did I miss, what's new or how's it going, use catch_up. Pass format voice when speaking.";

/** Frozen like catch_up's (reads no Deps): a change to it resets the person's permission for this tool. */
export const CATCH_UP_STATUS_DEF: ToolDefinition = {
  name: "catch_up_status", title: "Show where catch up would start (read-only)", description: CATCH_UP_STATUS_DESCRIPTION,
  inputShape: { format: z.enum(CATCH_UP_FORMATS).optional() },
  annotations: RO,
};

const iso = (ms: number): string => new Date(ms).toISOString();
const andList = (xs: readonly string[]): string => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** The tool, or nothing while GC_MCP_CATCH_UP is off, so it is not even listed. */
export function buildCatchUpStatusTools(d: Deps, who?: WriteCtx): ToolDef[] {
  if (d.catchUpOn !== true) return [];
  return [{
    ...CATCH_UP_STATUS_DEF,
    handler: guard(async (a: { format?: (typeof CATCH_UP_FORMATS)[number] }): Promise<ToolResult> => {
      const voice = a?.format === "voice";
      const now = d.now().getTime();
      const level = d.recapLevel ?? 0;
      const client = who?.principal ?? who?.client;
      const store = d.catchUp, scope = store?.scopeOf(client);
      const usable = !!store && store.enabled && !!scope;
      const state = usable ? store!.peek(scope!) : undefined;
      const committed = usable ? state?.committed ?? null : null;
      const l2 = level >= 2 && !!d.recapMarks;
      const marksScope = l2 ? d.recapMarks!.scopeOf(client) : undefined;
      const marksOff = l2 && !d.recapMarks!.enabled;
      const marksView = l2 && marksScope ? d.recapMarks!.peekView(marksScope, now) : undefined;
      const input: StartInput = { now, usable, storeOff: !!store && !store.enabled, committed, ...(marksView ? { marksView } : {}), gap: state?.gap ?? null };
      const dec = decideWindow(input);
      const ago = (t: number): string => `${relative(now - t)} ago`;

      // A recap given and not yet confirmed: the next call of any kind but catch_up (or ten minutes) commits it, and the start then moves to it.
      const pend = state?.pending ?? null;
      const after = pend ? decideWindow({ ...input, committed: committed ? advance(committed, pend.through) : pend.through }) : undefined;
      const moves = !!pend && !!after && after.from.at !== dec.from.at;
      const expiresAt = pend ? pend.answered_at + PENDING_TTL_MS : undefined;
      const last = state?.last_recap ?? null;

      // Per agent (level 2+): what the marks know. An agent the caller may not read, or one that can not be resolved, is neither named nor counted.
      const unavailable: string[] = [];
      if (marksOff) unavailable.push("when you were last here");
      let agents: { name: string; heard_up_to: string }[] | undefined, more = 0;
      if (l2 && marksScope && d.recapMarks!.enabled) {
        const heard = d.recapMarks!.heardList(marksScope);
        if (heard.length) {
          const hard = hardBudget();
          try {
            const r = await leg(hard, () => listPages<SessionRef>(d.gc, "/sessions", {}, 5, 200, hard.left, hard.signal));
            if (!r.ok) unavailable.push("the agents");
            else {
              if (r.value.partial || r.value.truncated) unavailable.push("some agents");
              const byId = new Map(r.value.items.map((s) => [s.id, s]));
              const ok = heard.flatMap((h) => { const s = byId.get(h.session); return s && readVerdict(d, who, s).ok ? [{ name: spokenName(s), heard_up_to: iso(h.upTo), at: h.upTo }] : []; });
              agents = ok.slice(0, STATUS_AGENTS_MAX).map(({ name, heard_up_to }) => ({ name, heard_up_to }));
              more = Math.max(0, ok.length - STATUS_AGENTS_MAX);
              if (!agents.length) agents = undefined;
            }
          } finally { hard.stop(); }
        }
      }

      const notCovered = dec.plan?.notCovered ?? [];
      const degraded = store?.degraded === true;
      const pStart = dec.plan?.cutFrom ?? dec.from.at;

      // ---- the words
      let s1: string;
      switch (dec.source) {
        case "bookmark":
          s1 = dec.cappedAtWeek ? `Catch up would start 7 days back, its limit: your last recap was ${ago(committed!.at)}, and nothing older than a week is covered.` : `Catch up would start from your last recap, ${ago(dec.from.at)}, and cover everything since.`;
          break;
        case "away":
          s1 = dec.cappedAtWeek ? `Catch up would start 7 days back, its limit: you stepped away ${ago(pStart)}.` : `Catch up would start from when you stepped away, ${ago(dec.from.at)}.`;
          break;
        case "recent": s1 = `Catch up would start 12 hours back; your last recap was ${ago(committed!.at)}.`; break;
        case "first_use": s1 = "You haven't had a recap yet, so catch up would cover the last 12 hours."; break;
        case "unavailable": s1 = "I couldn't read where you left off, so catch up would cover the last 12 hours."; break;
        default: s1 = "I don't keep a catch up position for this app, so catch up would cover the last 12 hours."; break;
      }
      // A recap given and not yet confirmed: the sentence says the start includes it (never "haven't had a recap yet" while one is pending; never a third clause at the limit).
      const includes = !!pend && moves && dec.from.at < pend.through.at, got = pend ? relative(now - pend.answered_at) : "";
      const limitLines: string[] = [];
      if (includes && dec.source === "first_use") s1 = `Catch up would cover the last 12 hours, including the recap you got ${got} ago.`;
      else if (includes && dec.cappedAtWeek) {
        s1 = `Catch up would start 7 days back, its limit, so it includes the recap you got ${got} ago.`;
        limitLines.push(dec.source === "away" ? `You stepped away ${ago(pStart)}, and nothing older than a week is covered.` : `Your last recap was ${ago(committed!.at)}, and nothing older than a week is covered.`);
      }
      else if (includes) s1 = `${s1.replace(/\.$/, "")}, so it includes the recap you got ${got} ago.`;
      else if (pend && dec.source === "first_use") s1 = "Catch up would cover the last 12 hours.";
      const mins = expiresAt !== undefined ? Math.max(1, Math.ceil((expiresAt - now) / 60_000)) : 0;
      const sPending = pend && moves && after ? `After another question, or in ${plural(mins, "minute")}, it starts ${after.from.at === pend.through.at ? "from that recap" : ago(after.from.at)} instead.` : undefined;
      const gapLine = dec.gapBeforeAt !== undefined ? `Earlier closed work before ${ago(dec.gapBeforeAt)} isn't covered.` : undefined;
      const sState = degraded ? "The position is only kept in memory right now, so after a restart it may start earlier." : marksOff ? "I couldn't read when you were last here." : undefined;
      const sCover = voiceCoverLine(notCovered, now) ?? gapLine;
      const agentVoice = agents ? `You've heard ${andList(agents.slice(0, STATUS_AGENTS_VOICE).map((x) => `${x.name} up to ${ago(Date.parse(x.heard_up_to))}`))}${agents.length + more > STATUS_AGENTS_VOICE ? `, and ${plural(agents.length + more - STATUS_AGENTS_VOICE, "more agent")}` : ""}.` : undefined;
      const sAgents = l2 && !marksOff ? agentVoice : !l2 ? "One position covers all agents." : undefined;
      // One second sentence by voice, in this order: a pending recap, the state of the position, what is not covered, the agents (or the one position).
      const s2 = sPending ?? sState ?? sCover ?? sAgents;
      const voiceText = [s1, s2].filter(Boolean).join(" ");

      const lines = [`${s1}`, ...(sPending ? [sPending] : []), `It would start at ${utcLabel(dec.from.at)}.`];
      if (last) lines.push(last.confirmed ? `Your last recap ended ${ago(last.through.at)}.` : `Your last recap ended ${ago(last.through.at)}, and may not have been heard: it was saved by the timer, not confirmed.`);
      lines.push(...limitLines);
      if (dec.plan?.weekCut && !dec.cappedAtWeek) lines.push("Anything older than a week isn't covered.");
      lines.push(...notCovered.map((n) => notCoveredLine(n, now)));
      if (gapLine) lines.push(gapLine);
      if (sState) lines.push(sState);
      if (agents) lines.push(`You've heard these agents up to (an agent's name is its own, ${UNTRUSTED_MARK}): ${agents.map((x) => `${x.name} ${ago(Date.parse(x.heard_up_to))}`).join("; ")}${more ? `; and ${plural(more, "more agent")}` : ""}.`);
      else if (!l2) lines.push("One position covers all agents.");
      if (unavailable.length) lines.push(`I couldn't read ${andList(unavailable)}.`);

      const structured: Record<string, unknown> = {
        starts_at: iso(dec.from.at), source: dec.source, capped: dec.cappedAtWeek || dec.plan?.weekCut === true,
        ...(dec.source === "away" ? { stepped_away_at: iso(pStart) } : {}),
        committed_at: committed ? iso(committed.at) : null, recap_level: level, degraded,
        last_recap: last ? { through: iso(last.through.at), confirmed: last.confirmed } : null,
        ...(last && !last.confirmed ? { last_recap_confirmed: false } : {}),
        pending: pend && after ? { answered_at: iso(pend.answered_at), expires_at: iso(expiresAt!), start_if_confirmed: iso(after.from.at) } : null,
        not_covered: notCovered.map((n) => ({ from: iso(n.from), to: iso(n.to), kind: n.kind, ...(n.merged ? { merged: n.merged } : {}), ...(n.clamped ? { clamped: true } : {}) })),
        ...(dec.gapBeforeAt !== undefined ? { closed_work_not_covered_before: iso(dec.gapBeforeAt) } : {}),
        ...(agents ? { agents, ...(more ? { agents_more: more } : {}), untrusted: true } : {}),
        ...(unavailable.length ? { unavailable } : {}),
      };
      return { text: voice ? voiceText : lines.join("\n"), structured };
    }),
  }];
}
