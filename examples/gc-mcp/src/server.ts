import type { LateReplies } from "./late-replies.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { buildTools, type Deps } from "./tools.js";
import type { WriteCtx } from "./writes.js";
import { INSTRUCTIONS } from "./instructions.js";
import { contentBlocks, runMaybeAsTask, type TaskRuntime } from "./tasks.js";

export interface CallInfo { tool: string; args: unknown; ok: boolean; ms: number; chars: number }

/** The spoken text first, then the structured content serialized as text. The MCP spec says a tool returning structured content SHOULD also
 *  return it as text, for clients that only read `content`: a text-only chat client otherwise never sees a handle, cursor, reply id or list. */
export function toContent(r: { text: string; structured: Record<string, unknown> }): { type: "text"; text: string }[] {
  return contentBlocks(r);
}

/** `tasks` only for a 2026-07-28 request: a 2025-era client cannot declare the extension, and its answers stay exactly as they were. */
export function createMcpServer(deps: Deps, onCall?: (c: CallInfo) => void, who?: WriteCtx, tasks?: TaskRuntime, lateReplies?: LateReplies): McpServer {
  const server = new McpServer({ name: "gas-city", version: "0.3.0" }, { instructions: INSTRUCTIONS, ...(tasks ? { extensions: [tasks.extension] } : {}) });
  for (const t of buildTools(deps, who)) {
    server.registerTool(
      t.name,
      { title: t.title, description: t.description, inputSchema: z.object(t.inputShape), annotations: t.annotations },
      async (args: unknown, ctx) => {
        const t0 = Date.now();
        const input = (args ?? {}) as Record<string, unknown>;
        const endWait = who && lateReplies ? lateReplies.begin(who, t.name) : () => {};
        try {
          const r = await runMaybeAsTask(t, input, ctx, tasks, who).finally(endWait);
          // write tools audit themselves (redacted preview, outcome); their arguments never go through the generic line
          onCall?.({ tool: t.name, args: t.isWrite || t.secretArgs ? undefined : args, ok: true, ms: Date.now() - t0, chars: "task" in r ? 0 : r.text.length });
          if ("task" in r) return r.task;
          const result = who && lateReplies ? await lateReplies.after(who, t.name, r) : r;
          return { content: toContent(result), structuredContent: result.structured };
        } catch (e) {
          onCall?.({ tool: t.name, args: t.isWrite || t.secretArgs ? undefined : args, ok: false, ms: Date.now() - t0, chars: 0 });
          throw e;
        }
      },
    );
  }
  return server;
}
