// SYNTHETIC Claude Code transcript records, in the shapes the real ones have (keys and types only). Nothing here is, or is derived from, a real transcript.
export const SID = "11111111-2222-4333-8444-555555555555";
let seq = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
const iso = (ms: number) => new Date(ms).toISOString();

export interface Ctx { sessionId?: string; at: number }
const base = (c: Ctx, over: Record<string, unknown> = {}) => ({ uuid: uuid(), sessionId: c.sessionId ?? SID, timestamp: iso(c.at), cwd: "/work/project", ...over });

/** A typed prompt: a user record with string content and promptSource. */
export const prompt = (c: Ctx, text: string | { type: string; text: string }[], over: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "user", ...base(c), promptSource: "user", message: { role: "user", content: text }, ...over });
/** A message queued while the agent was busy: an attachment record. */
export const queued = (c: Ctx, text: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "attachment", ...base(c), attachment: { type: "queued_command", commandMode: "prompt", prompt: text }, ...over });
/** One assistant record holds ONE content block; records of one API message share message.id. */
export const assistant = (c: Ctx, block: Record<string, unknown> | string, o: { id?: string; stop?: string | null; over?: Record<string, unknown> } = {}) =>
  JSON.stringify({ type: "assistant", ...base(c), message: { id: o.id ?? `msg_${seq}`, role: "assistant", content: typeof block === "string" ? block : [block], stop_reason: o.stop === undefined ? null : o.stop }, ...(o.over ?? {}) });
export const text = (t: string) => ({ type: "text", text: t });
export const thinking = (t: string) => ({ type: "thinking", thinking: t, signature: "sig" });
export const toolUse = (name: string, input: Record<string, unknown>) => ({ type: "tool_use", id: `toolu_${seq}`, name, input });
export const toolResult = (c: Ctx, out: string) => JSON.stringify({ type: "user", ...base(c), message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${seq}`, content: out }] } });
export const turnEnd = (c: Ctx, over: Record<string, unknown> = {}) => JSON.stringify({ type: "system", subtype: "turn_duration", ...base(c), durationMs: 1234, ...over });
export const interrupt = (c: Ctx) => JSON.stringify({ type: "user", ...base(c), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
export const compactSummary = (c: Ctx, t: string) => JSON.stringify({ type: "user", ...base(c), isCompactSummary: true, message: { role: "user", content: t } });
export const noise = (c: Ctx) => JSON.stringify({ type: "attachment", ...base(c), attachment: { type: "todo_reminder", content: [] } });

/** A whole turn: the prompt, optional tool-call phase, the final text, and its turn_duration. */
export function turn(c: Ctx, p: string, finalText: string, o: { tools?: boolean; withEnd?: boolean; endTurn?: boolean } = {}): string[] {
  const out: string[] = [prompt(c, p)]; c.at += 1000;
  if (o.tools) {
    out.push(assistant(c, thinking("PRIVATE THINKING"), { id: "m1" })); c.at += 500;
    out.push(assistant(c, text("Let me look."), { id: "m1" })); c.at += 500;
    out.push(assistant(c, toolUse("Read", { file_path: "SECRET-TOOL-INPUT" }), { id: "m1", stop: "tool_use" })); c.at += 500;
    out.push(toolResult(c, "SECRET-TOOL-OUTPUT")); c.at += 500;
  }
  out.push(assistant(c, text(finalText), { id: `m_final_${seq}`, stop: o.endTurn === false ? null : "end_turn" })); c.at += 500;
  if (o.withEnd !== false) { out.push(turnEnd(c)); c.at += 500; }
  return out;
}
export const jsonl = (lines: string[]) => lines.join("\n") + "\n";
