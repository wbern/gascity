// MCP Tasks for gc-mcp (gcw-1j6ex). A client that declares io.modelcontextprotocol/tasks in a request's _meta envelope (claude.ai on
// protocol 2026-07-28) gets a task instead of a blocking answer from a wait_for_reply that would block, and follows it with tasks/get.
// send_to_session always answers at once (gcw-nlcd0): a task held the send open until the reply arrived, which blocked follow-ups.
// Every other client gets exactly the old answers.
//
// The SDK's TasksExtension speaks the protocol (tasks/get|update|cancel, refusal for undeclared clients, principal binding); this
// module is its TaskStore. A task's state is LAZY: tasks/get runs one short, non-blocking pass of the same reply logic wait_for_reply
// uses (via `probe`), so there is no background worker and a restart loses nothing but in-flight requests. Records live in a private
// file like reply-state and the send journal, and belong to the OAuth grant (client id + token family) that created them.
import crypto from "node:crypto";
import { z } from "zod";
import { ProtocolError, ProtocolErrorCode, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import { declaresTasksExtension, TasksExtension, type CreateTaskParams, type DetailedTask, type Task, type TaskAccess, type TaskStore } from "@modelcontextprotocol/server/ext/tasks";
import { loadPrivateJson, savePrivateJson, ReplyStateError, SaveHealth } from "./private-json.js";
import type { ToolDef } from "./tools.js";
import type { ToolResult } from "./text.js";
import type { WriteCtx } from "./writes.js";
import { isFailureReason } from "./agent-failure.js";

/** Retention: a day of agent work plus the hour the spec asks for on top of the expected run. */
export const TASK_TTL_MS = 25 * 60 * 60 * 1000;
/** Polling hint; the campaign bound is 30 s. */
export const TASK_POLL_MS = 5_000;
const MAX_TASKS = 200;
/** tasks.json must stay under loadPrivateJson's 1 MB cap, or a restart refuses to start: keep a margin, drop the oldest settled results first. */
const FILE_BUDGET_BYTES = 900_000;
/** Stored status and acknowledgement texts are clipped, so even MAX_TASKS working tasks fit the budget. */
const MAX_TEXT = 1_000;
const clipText = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s);
const TERMINAL = ["completed", "failed", "cancelled"] as const;

/** The grant a request belongs to: OAuth client id plus token family (one per authorization, kept across refreshes). */
export function grantOf(auth: { clientId?: string; extra?: Record<string, unknown> } | undefined): string | undefined {
  const fam = auth?.extra?.fam;
  return auth?.clientId && typeof fam === "string" ? `${auth.clientId}|${fam}` : undefined;
}

/** What a reply task needs to look at its reply again: the send handle and the identity wait_for_reply resolves it with. */
export interface ReplyTask { kind: "reply"; handle: string; client: string; principal: string; ack: string }
const ReplyTaskSchema = z.object({ kind: z.literal("reply"), handle: z.string().min(1).max(64), client: z.string().max(200), principal: z.string().min(1).max(200), ack: z.string().max(4000) });

export type ProbeOutcome =
  | { state: "working"; message: string }
  | { state: "completed"; message: string; result: CallToolResult }
  | { state: "failed"; message: string }
  | { state: "cancelled"; message: string };
/** One short look at a reply, through wait_for_reply's own logic. */
export type ReplyProbe = (task: ReplyTask) => Promise<ProbeOutcome>;

/** The tool result a client sees, both as content and structured; the same shape createMcpServer gives every tool. */
export function toCallToolResult(r: ToolResult): CallToolResult {
  return { content: contentBlocks(r), structuredContent: r.structured };
}

/** The spoken text first (omitted when empty: a silent wait window must not hand strict non-Tasks clients an empty text block),
 *  then the structured content serialized as text. Never an empty array: with nothing at all, one empty text block remains. */
export function contentBlocks(r: { text: string; structured: Record<string, unknown> }): { type: "text"; text: string }[] {
  const blocks: { type: "text"; text: string }[] = [];
  if (r.text !== "") blocks.push({ type: "text", text: r.text });
  if (Object.keys(r.structured ?? {}).length) blocks.push({ type: "text", text: JSON.stringify(r.structured) });
  return blocks.length ? blocks : [{ type: "text", text: r.text }];
}

const LOST = new Set(["unknown_handle", "reply_candidate_unavailable", "reply_cursor_unavailable", "conversation_unavailable"]);
/** Maps a wait_for_reply answer onto a task state: only the turn's final message completes it. */
export function outcomeOf(r: ToolResult): ProbeOutcome {
  const s = r.structured as Record<string, unknown>;
  if (s.turn_complete === true) return { state: "completed", message: "The agent finished its turn.", result: toCallToolResult(r) };
  // The agent will not answer (an error it logged, a gone process, a message its log never shows): the task ends with that result, not a wait.
  if (isFailureReason(s.reason)) return { state: "completed", message: r.text, result: toCallToolResult(r) };
  // The send was reported failed after it was accepted: no reply will come, and the task ends with that result.
  if (s.reason === "not_delivered") return { state: "completed", message: r.text, result: toCallToolResult(r) };
  if (s.reason === "wait_cancelled") return { state: "cancelled", message: r.text };
  if (typeof s.reason === "string" && LOST.has(s.reason)) return { state: "failed", message: r.text };
  return { state: "working", message: r.text };
}

const RecordSchema = z.object({
  taskId: z.string().min(1).max(64), principal: z.string().max(400).optional(), createdAt: z.number(), updatedAt: z.number(),
  ttlMs: z.number().int().nullable(), pollIntervalMs: z.number().int().optional(), context: ReplyTaskSchema,
  status: z.enum(["working", ...TERMINAL]), statusMessage: z.string().max(8000).optional(),
  result: z.record(z.string(), z.unknown()).optional(), error: z.object({ code: z.number(), message: z.string() }).optional(),
});
type TaskRecord = z.infer<typeof RecordSchema>;

/** A durable TaskStore whose working tasks are evaluated on read. One server process owns the file. */
export class GcTaskStore implements TaskStore {
  private tasks = new Map<string, TaskRecord>();
  private readonly now: () => number;
  private readonly health: SaveHealth;
  constructor(private readonly o: { file?: string; now?: () => number; probe: ReplyProbe; onCancel?: (task: ReplyTask) => Promise<void> }) {
    this.now = o.now ?? Date.now;
    this.health = new SaveHealth("task state", o.file, this.now);
    if (o.file) {
      const raw = loadPrivateJson(o.file);
      if (raw !== undefined) {
        const parsed = z.object({ tasks: z.array(RecordSchema) }).safeParse(raw);
        if (!parsed.success) throw new ReplyStateError("Invalid task state; refusing to discard task records");
        for (const t of parsed.data.tasks) this.tasks.set(t.taskId, t);
      }
    }
  }

  async create(params: CreateTaskParams): Promise<Task> {
    const parsed = ReplyTaskSchema.parse(params.context);
    const context = { ...parsed, ack: clipText(parsed.ack) };
    const t = this.now();
    const rec: TaskRecord = { taskId: crypto.randomUUID(), principal: params.principal, createdAt: t, updatedAt: t, ttlMs: params.ttlMs,
      pollIntervalMs: params.pollIntervalMs, context, status: "working", statusMessage: context.ack };
    this.prune();
    this.tasks.set(rec.taskId, rec);
    this.save();   // durable before the client can ask for it when the disk allows; otherwise memory-only and saved again later
    return this.wire(rec);
  }

  async get(taskId: string, access?: TaskAccess): Promise<DetailedTask | undefined> {
    const rec = this.visible(taskId, access);
    if (!rec) return undefined;
    if (rec.status === "working") await this.refresh(rec);
    return this.wire(rec);
  }

  async update(taskId: string, _responses: unknown, access?: TaskAccess): Promise<boolean> {
    if (!this.visible(taskId, access)) return false;
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "This task never asks for input; follow it with tasks/get.");
  }

  async cancel(taskId: string, access?: TaskAccess): Promise<boolean> {
    const rec = this.visible(taskId, access);
    if (!rec) return false;
    if (rec.status !== "working") return true;   // idempotent on terminal tasks
    await this.o.onCancel?.(rec.context);
    this.settle(rec, { state: "cancelled", message: "Stopped following this reply. The agent was not interrupted." });
    return true;
  }

  /** This grant's tasks, newest first, for task_status. */
  list(principal: string | undefined): TaskRecord[] {
    return [...this.tasks.values()].filter((r) => this.alive(r) && r.principal === principal).sort((a, b) => b.createdAt - a.createdAt);
  }

  private visible(taskId: string, access?: TaskAccess): TaskRecord | undefined {
    const rec = this.tasks.get(taskId);
    if (!rec || !this.alive(rec)) return undefined;
    return rec.principal !== undefined && rec.principal !== access?.principal ? undefined : rec;   // no existence leak to another grant
  }
  private alive(r: TaskRecord): boolean { return r.ttlMs === null || this.now() < r.createdAt + r.ttlMs; }

  private async refresh(rec: TaskRecord): Promise<void> {
    let outcome: ProbeOutcome;
    try { outcome = await this.o.probe(rec.context); }
    catch (e) { outcome = { state: "working", message: `Could not check the reply just now (${e instanceof Error ? e.message : String(e)}); still following it.` }; }
    if (rec.status !== "working") return;   // a concurrent cancel won
    if (outcome.state === "working") { const message = clipText(outcome.message); if (message !== rec.statusMessage) { rec.statusMessage = message; rec.updatedAt = this.now(); this.save(); } return; }
    this.settle(rec, outcome);
  }

  private settle(rec: TaskRecord, outcome: Exclude<ProbeOutcome, { state: "working" }>): void {
    rec.status = outcome.state;
    rec.statusMessage = clipText(outcome.message);
    rec.updatedAt = this.now();
    if (outcome.state === "completed") rec.result = outcome.result as Record<string, unknown>;
    if (outcome.state === "failed") rec.error = { code: ProtocolErrorCode.InternalError, message: outcome.message };
    this.save();
  }

  private wire(r: TaskRecord): DetailedTask {
    const base = { taskId: r.taskId, statusMessage: r.statusMessage, createdAt: new Date(r.createdAt).toISOString(), lastUpdatedAt: new Date(r.updatedAt).toISOString(),
      ttlMs: r.ttlMs, ...(r.pollIntervalMs !== undefined ? { pollIntervalMs: r.pollIntervalMs } : {}) };
    if (r.status === "completed") return { ...base, status: "completed", result: r.result ?? {} };
    if (r.status === "failed") return { ...base, status: "failed", error: r.error ?? { code: ProtocolErrorCode.InternalError, message: r.statusMessage ?? "failed" } };
    return { ...base, status: r.status };
  }

  /** Drops expired tasks, then the oldest settled ones beyond the cap; a working task is never dropped early. */
  private prune(): void {
    for (const [id, r] of this.tasks) if (!this.alive(r)) this.tasks.delete(id);
    const settled = [...this.tasks.values()].filter((r) => r.status !== "working").sort((a, b) => a.updatedAt - b.updatedAt);
    while (this.tasks.size >= MAX_TASKS && settled.length) this.tasks.delete(settled.shift()!.taskId);
  }
  private save(): void {
    if (!this.o.file) return;
    const size = (r: TaskRecord) => Buffer.byteLength(JSON.stringify(r)) + 1;   // + the separating comma
    let total = 12;   // {"tasks":[]}
    for (const r of this.tasks.values()) total += size(r);
    const settled = [...this.tasks.values()].filter((r) => r.status !== "working").sort((a, b) => a.updatedAt - b.updatedAt);
    while (total > FILE_BUDGET_BYTES && settled.length) { const r = settled.shift()!; total -= size(r); this.tasks.delete(r.taskId); }
    // A failed save keeps the task in memory (so tasks/get and wait_for_reply still work, and no orphan is left), logs once, and saves again at the next change.
    try { savePrivateJson(this.o.file, { tasks: [...this.tasks.values()] }); this.health.ok(); }
    catch (e) { this.health.failed(e); }
  }
}

/** What createMcpServer needs to offer tasks on one 2026-07-28 request. */
export interface TaskRuntime { extension: TasksExtension; store: GcTaskStore }
export function taskRuntime(store: GcTaskStore): TaskRuntime {
  return { store, extension: new TasksExtension(store, { principal: (ctx) => grantOf(ctx.http?.authInfo), defaultTtlMs: TASK_TTL_MS, defaultPollIntervalMs: TASK_POLL_MS }) };
}

/**
 * Runs a tool for a request that may take a task. Only wait_for_reply (with a handle, and only when one short look does not already
 * hold the final answer) becomes a task; every gate has run before a task exists. send_to_session never does (gcw-nlcd0).
 */
export async function runMaybeAsTask(t: ToolDef, args: Record<string, unknown>, ctx: ServerContext, tasks: TaskRuntime | undefined, who: WriteCtx | undefined, isExternal?: (handle: string) => boolean): Promise<ToolResult | { task: CallToolResult }> {
  const declared = !!tasks && declaresTasksExtension(ctx) && !!who?.principal;
  // An external agent's handle is never a task (decided by the marker's ext: prefix, before any probe): its probe is built with read scope and no token family, so it would read as locked forever.
  if (declared && t.name === "wait_for_reply" && typeof args.handle === "string" && !isExternal?.(args.handle)) {
    const r = await t.handler({ ...args, max_seconds: 1 });
    const first = r.structured as Record<string, unknown>;
    if (first.turn_complete === true || first.continue_wait === undefined || isFailureReason(first.reason)) return r;
    return { task: await tasks!.extension.create(ctx, { context: { kind: "reply", handle: args.handle, client: who!.client, principal: who!.principal!, ack: r.text } satisfies ReplyTask }) };
  }
  return t.handler(args);
}

/** task_status: a task's state without the extension, for a client that stopped tracking it (Claude stops after 7 days). */
export function buildTaskTools(store: GcTaskStore | undefined, who: WriteCtx & { grant?: string } | undefined): ToolDef[] {
  if (!store) return [];
  const brief = (r: { taskId: string; status: string; statusMessage?: string; createdAt: number }) => ({ task_id: r.taskId, status: r.status, created_at: new Date(r.createdAt).toISOString(), status_message: r.statusMessage });
  return [{
    name: "task_status", title: "Check on a task",
    description: "Use to check a task from wait_for_reply after your client stopped following it. No task_id lists this connection's tasks; with task_id, reports that task and, once the agent's turn ended, its final answer.",
    inputShape: { task_id: z.string().min(1).max(64).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    handler: async (a: { task_id?: string }) => {
      const principal = who?.grant;
      if (!a.task_id) {
        const tasks = store.list(principal).slice(0, 20).map(brief);
        return { text: tasks.length ? `${tasks.length} task${tasks.length === 1 ? "" : "s"}: ${tasks.map((x) => `${x.task_id} ${x.status}`).join("; ")}.` : "No tasks for this connection.", structured: { tasks } };
      }
      const t = await store.get(a.task_id, { principal });
      if (!t) return { text: "No such task for this connection.", structured: { found: false, task_id: a.task_id } };
      const result = t.status === "completed" ? (t.result as CallToolResult) : undefined;
      const answer = result?.content?.find((c) => c.type === "text") as { text?: string } | undefined;
      return { text: answer?.text || t.statusMessage || t.status,
        structured: { found: true, task_id: t.taskId, status: t.status, status_message: t.statusMessage, ...(result ? { result: result.structuredContent } : {}) } };
    },
  }];
}
