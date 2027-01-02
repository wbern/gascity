// How a recap is said: the spoken shape (a headline that is never cut, up to three items and an offer of more, within BRIEFING_MAX), the text shape (every item with
// its id and ISO time), and the page token that carries a window and an offset. Pure functions of the sections; nothing here reads the city.
import { z } from "zod";
import { BRIEFING_MAX } from "./briefing.js";
import type { Mark } from "./catch-up-state.js";
import { SECTION_IDS, SECTION_LIST_MAX, type Item, type Section, type SectionId } from "./catch-up-sections.js";
import { plural } from "./text.js";
import { UNTRUSTED_MARK } from "./voice.js";

/** Items on the first answer and on every page. */
export const TOP_ITEMS = 3;
/** A page token that asks to start this far down the list is refused. */
export const MAX_PAGE_OFFSET = 200;
/** Said first when the newest recap may not have been heard. At most 45 characters. */
export const UNCONFIRMED_SENTENCE = "Earlier recap may be unheard; say repeat.";
export const NO_EARLIER_RECAP = "There's no earlier recap to repeat.";
/** The last line of the text shape: every name here is a real tool (test/catch-up.test.ts holds it to that). */
export const EXPAND_HINT = "Expand before answering: bead_show <id> for a decision or closed work, mail_inbox for mail, read_session <session> for an agent, whos_next for what is waiting, catch_up with page for more.";

const andList = (xs: readonly string[]): string => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
export { andList };

/** "3 hours 49 minutes", "12 minutes", "2 days 5 hours": a span as it is said. */
export function relative(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return plural(m, "minute");
  const h = Math.floor(m / 60), rest = m % 60;
  if (h < 48) return `${plural(h, "hour")}${rest ? ` ${plural(rest, "minute")}` : ""}`;
  const days = Math.floor(h / 24), hours = h % 24;
  return `${plural(days, "day")}${hours ? ` ${plural(hours, "hour")}` : ""}`;
}

export const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Fri 25 Dec 17:45 UTC": the server has no timezone, so the absolute time is UTC. */
export const utcLabel = (ms: number): string => { const t = new Date(ms), p = (n: number) => String(n).padStart(2, "0"); return `${DAYS[t.getUTCDay()]} ${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())} UTC`; };

// ---------------------------------------------------------------- the list behind both shapes

/** Items in the order they are handed out: round-robin over the non-empty sections in their fixed order, so the first page speaks about each part of the city before it goes deeper. */
export function ranked(sections: readonly Section[]): Item[] {
  const out: Item[] = [];
  for (let round = 0; sections.some((s) => round < s.items.length); round++) for (const s of sections) if (round < s.items.length) out.push(s.items[round]);
  return out;
}

const sectionRank = (id: SectionId): number => SECTION_IDS.indexOf(id);
/** A page of items, spoken in section order. */
export const inSectionOrder = (items: readonly Item[]): Item[] => [...items].sort((a, b) => sectionRank(a.section) - sectionRank(b.section));

export const countOf = (sections: readonly Section[], id: SectionId): number => sections.find((s) => s.id === id)?.items.length ?? 0;
const extraOf = (sections: readonly Section[], id: SectionId, key: string): number => Number(sections.find((s) => s.id === id)?.extra[key] ?? 0);

/** What could not be read, by section: the headline says so in place of a count. */
export interface Missing { broken?: boolean; landed?: boolean; moving?: boolean; needs?: boolean; notices?: boolean; needsText?: string }

/** "4 jobs failing, no work closed, 3 agents worked, nothing new needs you (3 older decisions open)": every part is a count or the explicit empty phrase. */
export function headlineParts(sections: readonly Section[], missing: Missing, o: { landedAtLeast?: boolean } = {}): string {
  const failing = extraOf(sections, "broken", "failing_orders"), stuck = extraOf(sections, "broken", "stuck_sessions");
  const broken = missing.broken && !failing && !stuck ? "couldn't read the failing jobs"
    : failing || stuck ? [failing ? `${plural(failing, "job")} failing` : "", stuck ? `${plural(stuck, "agent")} stuck` : ""].filter(Boolean).join(" and ") : "nothing failing";
  const landed = countOf(sections, "landed") - extraOf(sections, "landed", "earlier");
  const closed = missing.landed && !landed ? "couldn't read closed work" : landed ? `${o.landedAtLeast ? "at least " : ""}${plural(landed, "work item")} closed` : "no work closed";
  const moved = countOf(sections, "moving");
  const moving = missing.moving && !moved ? "couldn't read the agents" : moved ? `${plural(moved, "agent")} worked` : "no agent turns";
  const needs = countOf(sections, "needs_you");
  const older = extraOf(sections, "needs_you", "older_decisions");
  const need = missing.needs && !needs ? (missing.needsText ?? "couldn't read decisions and mail") : missing.notices && !needs ? "couldn't read attention notices" : needs ? `${needs} ${needs === 1 ? "thing needs" : "things need"} you` : `nothing new needs you${older ? ` (${plural(older, "older decision")} open)` : ""}`;
  return [broken, closed, moving, need].join(", ");
}

// ---------------------------------------------------------------- spoken shape

export interface VoiceInput {
  /** The unconfirmed-recap sentence, when it applies. Never cut. */
  prefix?: string;
  /** The lead and the parts: "Since you caught up 3 hours 49 minutes ago: 4 jobs failing, ...". Never cut. */
  headline: string;
  /** What could not be read, what was not reached, what was not checked: said after the headline and never cut. */
  notes: readonly string[];
  /** Items in hand-out order. */
  items: readonly Item[];
  /** Items beyond the ones in `items` that a page would give. */
  rest: number;
}

/** One spoken sentence per item; the untrusted mark stands once, before the first agent-written text. */
function speakItems(items: readonly Item[], tight: boolean): string {
  let marked = false;
  return items.map((i) => {
    const { lead, text } = i.speak(tight);
    if (!text) return `${lead}.`;
    const said = marked ? `${lead}: ${text}` : `${lead} ${UNTRUSTED_MARK}: ${text}`;
    marked = true;
    return /[.!?]$/.test(said) ? said : `${said}.`;
  }).join(" ");
}

const moreLine = (rest: number): string => (rest > 0 ? `Want more? ${rest} more.` : "");

/**
 * The answer within BRIEFING_MAX characters. The prefix, the headline and the notes are never cut; items give way instead: three, then two, then two shortened,
 * then one, then one shortened, then none. Returns the text and the items it spoke, in section order.
 */
export function fitVoice(v: VoiceInput, max: number = BRIEFING_MAX): { text: string; spoken: Item[] } {
  const top = v.items.slice(0, TOP_ITEMS);
  const attempts: [number, boolean][] = [[3, false], [2, false], [2, true], [1, false], [1, true], [0, false]];
  let last = { text: "", spoken: [] as Item[] };
  for (const [n, tight] of attempts) {
    const spoken = inSectionOrder(top.slice(0, n));
    const text = [v.prefix, v.headline.endsWith(".") ? v.headline : `${v.headline}.`, ...v.notes, speakItems(spoken, tight), moreLine(v.rest)].filter(Boolean).join(" ");
    last = { text, spoken };
    if (text.length <= max) break;
  }
  return last;
}

/** A page: the next items in section order, then the offer of more. */
export function pageVoice(items: readonly Item[], rest: number): string {
  const body = speakItems(inSectionOrder(items), false);
  return [body || "That's everything.", moreLine(rest)].filter(Boolean).join(" ");
}

// ---------------------------------------------------------------- text shape

export interface TextInput {
  prefix?: string;
  headline: string;
  window: string;
  notes: readonly string[];
  sections: readonly Section[];
  expand: boolean;
  /** Level 1: when who is waiting or the decisions could not be read, the needs-you line says so instead of "nothing new". */
  needsUnread?: string;
}

const TITLES: Record<SectionId, [string, string]> = {
  needs_you: ["Needs you", "nothing new."],
  broken: ["Broken", "nothing failing."],
  landed: ["Landed", "no work closed."],
  moving: ["Moving", "no agent turns."],
};

/** Every item with its id and ISO times, section by section, ending with the tools that expand it. */
export function textBody(t: TextInput): string {
  const out: string[] = [];
  if (t.prefix) out.push(t.prefix);
  out.push(`${t.headline}.`, t.window);
  for (const n of t.notes) out.push(n);
  for (const id of SECTION_IDS) {
    const s = t.sections.find((x) => x.id === id);
    const [title, empty] = TITLES[id];
    if (!s || !s.items.length) { out.push(`${title}: ${id === "needs_you" && t.needsUnread ? `${t.needsUnread}.` : empty}`); }
    else {
      out.push(`${title} (${s.items.length}):`);
      out.push(...s.items.slice(0, SECTION_LIST_MAX).map((i) => `- ${i.line}`));
      if (s.items.length > SECTION_LIST_MAX) out.push(`- ${s.items.length - SECTION_LIST_MAX} more not listed here (all are counted in structured).`);
    }
    if (id === "needs_you" && s) {
      const older = Number(s.extra.older_decisions ?? 0), mail = Number(s.extra.older_unread_mail ?? 0);
      if (older) out.push(`${plural(older, "older decision")} still open.`);
      if (mail) out.push(`${mail} older unread mail.`);
    }
    if (id === "moving" && s) for (const u of (s.extra.unchecked as { name: string; session_id: string; reason: string }[] | undefined) ?? []) out.push(`Not checked: ${u.name} (${u.session_id}), ${u.reason}.`);
  }
  if (t.expand) out.push(EXPAND_HINT);
  return out.join("\n");
}

// ---------------------------------------------------------------- page tokens

const mark = z.object({ seq: z.number().int().nonnegative(), at: z.number().int().nonnegative() }).strict();
const token = z.object({ v: z.literal(1), from: mark, through: mark, offset: z.number().int().nonnegative().max(MAX_PAGE_OFFSET - 1) }).strict();
/** A frozen window and how far down its list the next page starts. */
export type PageToken = z.infer<typeof token>;

/** "c1.<from seq>.<from at>.<through seq>.<through at>.<offset>": digits and dots only, because anything longer and mixed would be redacted as if it were a secret on its way out. */
export const encodePage = (t: PageToken): string => ["c1", t.from.seq, t.from.at, t.through.seq, t.through.at, t.offset].join(".");

/** The token, or undefined when it is not one this server issued (wrong shape, offset over the limit). */
export function decodePage(raw: string): PageToken | undefined {
  const parts = raw.split(".");
  if (parts.length !== 6 || parts[0] !== "c1" || !parts.slice(1).every((p) => /^\d{1,16}$/.test(p))) return undefined;
  const [fs, fa, ts, ta, offset] = parts.slice(1).map(Number);
  const r = token.safeParse({ v: 1, from: { seq: fs, at: fa }, through: { seq: ts, at: ta }, offset });
  return r.success ? r.data : undefined;
}

export type { Mark };
