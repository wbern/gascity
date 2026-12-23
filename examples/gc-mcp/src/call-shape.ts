// What one tools/call says about its client, as metadata only (gcw-i4rq1): the protocol era, whether the request declares the Tasks
// extension, the client's name and version and the extension ids it declared. Content, arguments and capability values never appear, so
// the audit line can answer "why did this client not get a task" without storing anything a person said.
import type { ServerContext } from "@modelcontextprotocol/server";
import { declaresTasksExtension } from "@modelcontextprotocol/server/ext/tasks";

const META = "io.modelcontextprotocol/";
const MAX_FIELD = 64;
const MAX_EXTENSIONS = 8;

export interface CallShape {
  era: "modern" | "legacy";     // modern: 2026-07-28 per-request _meta envelope; legacy: 2025-era traffic
  protocol?: string;            // the envelope's protocol version
  tasks_declared: boolean;
  client_name?: string;
  client_version?: string;
  extensions?: string[];        // ids of the extensions the request declared
}

const rec = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v.replace(/[^\x20-\x7e]/g, "?").slice(0, MAX_FIELD) : undefined);

/** The shape of this request's client. A request without the 2026-07-28 envelope is "legacy" and declares nothing. */
export function callShape(ctx: ServerContext): CallShape {
  const envelope = rec((ctx.mcpReq as { envelope?: unknown } | undefined)?.envelope);
  if (!envelope) return { era: "legacy", tasks_declared: false };
  const info = rec(envelope[`${META}clientInfo`]);
  const extensions = rec(rec(envelope[`${META}clientCapabilities`])?.extensions);
  const ids = extensions ? Object.keys(extensions).map((k) => text(k)).filter((k): k is string => !!k).slice(0, MAX_EXTENSIONS) : [];
  const protocol = text(envelope[`${META}protocolVersion`]), name = text(info?.name), version = text(info?.version);
  return { era: "modern", ...(protocol ? { protocol } : {}), tasks_declared: declaresTasksExtension(ctx),
    ...(name ? { client_name: name } : {}), ...(version ? { client_version: version } : {}), ...(ids.length ? { extensions: ids } : {}) };
}
