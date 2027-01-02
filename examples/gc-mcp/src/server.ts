import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { buildTools, type Deps } from "./tools.js";
import { WRITE_SCOPE, type WriteCtx } from "./writes.js";
import { instructionsFor } from "./instructions.js";
import { attachNotice } from "./notices.js";
import { attachPaced, pacedBlocks } from "./notice-paced-hook.js";
import { isExtKey } from "./external-route.js";
import { contentBlocks, runMaybeAsTask, type TaskRuntime } from "./tasks.js";
import { callShape, type CallShape } from "./call-shape.js";

export interface CallInfo { tool: string; args: unknown; ok: boolean; ms: number; chars: number; shape: CallShape }

/** The spoken text first, then the structured content serialized as text. The MCP spec says a tool returning structured content SHOULD also
 *  return it as text, for clients that only read `content`: a text-only chat client otherwise never sees a handle, cursor, reply id or list. */
export function toContent(r: { text: string; structured: Record<string, unknown> }): { type: "text"; text: string }[] {
  return contentBlocks(r);
}

/** A tool result reached the person: confirm the answer a catch_up call left pending in their scope. Only a catch_up call carrying a page token counts as a later call. */
function touchCatchUp(deps: Deps, who: WriteCtx | undefined, tool: string, args: unknown): void {
  if (tool === "catch_up_status") return;   // asking where catch up would start is not a later call: it confirms nothing, so the answer it gave stays true for the next catch_up
  const scope = deps.catchUp?.scopeOf(who?.principal ?? who?.client);
  if (!deps.catchUp || !scope) return;
  const page = (args as { page?: unknown } | null | undefined)?.page;
  deps.catchUp.touch(scope, { tool, page: typeof page === "string" && page !== "" });
}

/** The step-up tools are listed only while step-up is on, writes are active and the token holds gc:write (the same condition buildTools uses), so only then do the instructions mention unlocking. */
export function stepUpListed(deps: Deps, who: WriteCtx | undefined): boolean {
  return !!deps.stepup && deps.writes?.active === true && who !== undefined && who.scopes.includes(WRITE_SCOPE);
}

/** The deps a request runs with. On a 2026-07-28 request the voice hold and quiet wording are dropped: a Tasks request carries a long wait itself and keeps its results
 *  exactly as they were. This is a RUNTIME difference only. No tool definition reads either setting (they are frozen constants), and test/frozen-tools.test.ts runs
 *  buildTools on both results of this function to prove the lists match. */
export function eraDeps(allDeps: Deps, modern: boolean): Deps {
  return modern ? { ...allDeps, voiceHoldS: undefined, voiceQuietFollow: undefined } : allDeps;
}

/**
 * True when a wait_for_reply handle must NOT become an MCP task: an external agent's handle (its probe could never read it) or one reply state cannot read right now.
 * An unreadable handle is "not a task" on purpose: creating a task for it would follow something this server cannot check, and returning false here would mean "go ahead and make one".
 */
export function neverATask(markers: { resolve: (client: string, handle: string) => { session: string } | undefined } | undefined, client: string, handle: string): boolean {
  try { const m = markers?.resolve(client, handle); return m !== undefined && isExtKey(m.session); }
  catch { return true; }
}

/** `tasks` only for a 2026-07-28 request: a 2025-era client cannot declare the extension, and its answers stay exactly as they were. */
export function createMcpServer(allDeps: Deps, onCall?: (c: CallInfo) => void, who?: WriteCtx, tasks?: TaskRuntime): McpServer {
  const deps = eraDeps(allDeps, tasks !== undefined);
  const server = new McpServer({ name: "gas-city", version: "0.3.0" }, { instructions: instructionsFor({ notices: deps.noticeStore?.enabled === true, pacing: deps.noticePacing, catchUp: deps.catchUpOn === true, recapLevel: deps.recapLevel, beforeReply: deps.recapBeforeReply === true && deps.recapMarks?.enabled === true, stepUp: stepUpListed(deps, who) }), ...(tasks ? { extensions: [tasks.extension] } : {}) });
  for (const t of buildTools(deps, who)) {
    server.registerTool(
      t.name,
      { title: t.title, description: t.description, inputSchema: z.object(t.inputShape), annotations: t.annotations },
      async (args: unknown, ctx) => {
        const t0 = Date.now();
        const shape = callShape(ctx);
        try {
          const r = await runMaybeAsTask(t, (args ?? {}) as Record<string, unknown>, ctx, tasks, who, (h) => neverATask(deps.markers, who?.principal ?? who?.client ?? "", h));
          // write tools audit themselves (redacted preview, outcome); their arguments never go through the generic line
          onCall?.({ tool: t.name, args: t.isWrite || t.secretArgs ? undefined : args, ok: true, ms: Date.now() - t0, chars: "task" in r ? 0 : r.text.length, shape });
          touchCatchUp(deps, who, t.name, args);
          if ("task" in r) return r.task;
          // An attention notice rides as its own first text block AND in structuredContent.notices; the audit line above counted only the tool's own text.
          if (deps.noticePacing === "one") {
            // Pacing `one`: the tool's own text stays first and untouched; the note is its own later block; nothing is placed before the answer.
            const paced = await attachPaced(deps, who, t, args, r);
            if (paced) return { content: pacedBlocks(r, paced, toContent), structuredContent: paced.structured };
            return { content: toContent(r), structuredContent: r.structured };
          }
          const notice = await attachNotice(deps, who, t, args, r);
          if (notice) return { content: [{ type: "text" as const, text: notice.text }, ...toContent({ text: r.text, structured: notice.structured })], structuredContent: notice.structured };
          return { content: toContent(r), structuredContent: r.structured };
        } catch (e) {
          onCall?.({ tool: t.name, args: t.isWrite || t.secretArgs ? undefined : args, ok: false, ms: Date.now() - t0, chars: 0, shape });
          throw e;
        }
      },
    );
  }
  return server;
}
