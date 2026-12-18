import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { buildTools, type Deps } from "./tools.js";
import type { WriteCtx } from "./writes.js";
import { INSTRUCTIONS } from "./instructions.js";

export interface CallInfo { tool: string; args: unknown; ok: boolean; ms: number; chars: number }

/** The spoken text first, then the structured content serialized as text. The MCP spec says a tool returning structured content SHOULD also
 *  return it as text, for clients that only read `content`: a text-only chat client otherwise never sees a handle, cursor, reply id or list. */
export function toContent(r: { text: string; structured: Record<string, unknown> }): { type: "text"; text: string }[] {
  return [{ type: "text", text: r.text }, ...(Object.keys(r.structured ?? {}).length ? [{ type: "text" as const, text: JSON.stringify(r.structured) }] : [])];
}

export function createMcpServer(deps: Deps, onCall?: (c: CallInfo) => void, who?: WriteCtx): McpServer {
  const server = new McpServer({ name: "gas-city", version: "0.3.0" }, { instructions: INSTRUCTIONS });
  for (const t of buildTools(deps, who)) {
    server.registerTool(
      t.name,
      { title: t.title, description: t.description, inputSchema: z.object(t.inputShape), annotations: t.annotations },
      async (args: unknown) => {
        const t0 = Date.now();
        try {
          const r = await t.handler(args ?? {});
          // write tools audit themselves (redacted preview, outcome); their arguments never go through the generic line
          onCall?.({ tool: t.name, args: t.isWrite || t.secretArgs ? undefined : args, ok: true, ms: Date.now() - t0, chars: r.text.length });
          return { content: toContent(r), structuredContent: r.structured };
        } catch (e) {
          onCall?.({ tool: t.name, args: t.isWrite || t.secretArgs ? undefined : args, ok: false, ms: Date.now() - t0, chars: 0 });
          throw e;
        }
      },
    );
  }
  return server;
}
