// A session waiting on a person: an approval (answered allow or deny) or a question (answered with action select and one of its options;
// free text and "chat about this" only work in the terminal). Prompt and options are the agent's text: untrusted, redacted and clipped.
import type { GcClient } from "./gc-client.js";
import { untrusted } from "./text.js";

/** The respond action that answers a question; its text names one option (core: tmux QuestionSelectAction). */
export const QUESTION_SELECT = "select";
/** The respond action that closes a question without choosing (like Esc); core gcw-el7gy. Older supervisors refuse it. */
export const QUESTION_DISMISS = "dismiss";
export const MAX_OPTION_CHARS = 200;
const PROMPT_CHARS = 400;

export interface Pending { request_id: string; kind: string; prompt: string; options: string[] }
interface PendingWire { pending?: { request_id?: string; kind?: string; prompt?: string; options?: unknown[] | null } }

/** The open interaction, or undefined when none is open. A failed read rejects, so the caller can say it does not know. */
export async function readPending(gc: GcClient, id: string, timeoutMs?: number, signal?: AbortSignal): Promise<Pending | undefined> {
  const p = (await gc.get<PendingWire>(`/session/${encodeURIComponent(id)}/pending`, {}, timeoutMs, undefined, signal))?.pending;
  if (!p?.request_id) return undefined;
  return {
    request_id: p.request_id, kind: p.kind ?? "", prompt: untrusted(p.prompt, PROMPT_CHARS),
    options: (p.options ?? []).filter((o): o is string => typeof o === "string").map((o) => untrusted(o, MAX_OPTION_CHARS)),
  };
}

export const isQuestion = (p: Pending | undefined): p is Pending => p?.kind === "question";

/** The option the person named, by its label (any case) or, when no label matches, its number from 1; undefined when it names none. */
export function optionNamed(options: string[], said: string | undefined): string | undefined {
  const s = said?.trim().toLowerCase();
  if (!s) return undefined;
  const byLabel = options.find((o) => o.trim().toLowerCase() === s);
  if (byLabel) return byLabel;
  const n = /^\d{1,2}$/.test(s) ? Number(s) : 0;
  return n >= 1 && n <= options.length ? options[n - 1] : undefined;
}

/** "A, B or C", every option in full. */
export function spokenOptions(options: string[]): string {
  return options.length <= 1 ? (options[0] ?? "") : `${options.slice(0, -1).join(", ")} or ${options.at(-1)}`;
}

/** How the person answers it from here. */
export function howToAnswer(p: Pending): string {
  if (!isQuestion(p)) return "Answer with respond_to_session, allow or deny.";
  return p.options.length
    ? `Options: ${spokenOptions(p.options)}. Answer with respond_to_session, action select and one option.`
    : "Answer with respond_to_session, action select and the option.";
}
