// Continuation state (read_session snapshots, gc_api_read pages) is held per
// principal: it survives across stateless HTTP requests of the same OAuth
// client, and is invisible to any other principal.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "../src/server.js";
import type { CallerCtx, Deps } from "../src/tools.js";
import { fakeDeps, session, type Route } from "./fixtures.js";
import { boot, mcpClient } from "./oauth-helpers.js";

const LONG = Array.from({ length: 400 }, (_, i) => `Line ${i} of the original report.`).join("\n");

const routes: Record<string, Route> = {
  "/sessions": { total: 1, items: [session({ id: "s1", alias: "alpha" })] },
  "/session/s1/transcript": {
    id: "s1",
    template: "alpha",
    provider: "claude",
    format: "conversation",
    turns: [
      { id: "e1", role: "user", text: "report please", timestamp: "2026-11-21T16:00:00Z" },
      { id: "e2", role: "assistant", text: LONG, timestamp: "2026-11-21T16:01:00Z" },
    ],
    pagination: { has_older_messages: false },
  },
  "/beads": {
    total: 200,
    items: Array.from({ length: 200 }, (_, i) => ({
      id: `bd-${i}`,
      title: `Work item number ${i}`,
      status: "open",
      issue_type: "task",
      created_at: "2026-11-21T12:00:00Z",
    })),
  },
};

type Structured = Record<string, unknown>;

async function callVia(client: Client, name: string, args: Structured): Promise<Structured> {
  const r = await client.callTool({ name, arguments: args });
  expect(r.isError, JSON.stringify(r.content)).not.toBe(true);
  return r.structuredContent as Structured;
}

async function inMemory(deps: Deps, who: CallerCtx): Promise<Client> {
  const server = createMcpServer(deps, who);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: who.principal, version: "1" });
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

const continueArgs = (r: Structured): Structured =>
  (r.continue_read as { arguments: Structured }).arguments;

describe("continuation state across stateless HTTP requests", () => {
  it("a read_session cursor from one request continues on a fresh connection with the same token", async () => {
    const s = await boot({ routes });
    const tok = await s.login();
    const first = await mcpClient(s.res, tok.access_token);
    const page1 = await callVia(first, "read_session", { session: "alpha", page_bytes: 8192 });
    await first.close();
    expect(page1.found).toBe(true);
    expect(page1.snapshot_end).toBe(false);

    const second = await mcpClient(s.res, tok.access_token);
    const page2 = await callVia(second, "read_session", continueArgs(page1));
    // A lost response is retried with the same arguments and gets the same page.
    const again = await callVia(second, "read_session", continueArgs(page1));
    await second.close();
    expect(page2.found).toBe(true);
    expect(page2.snapshot_id).toBe(page1.snapshot_id);
    expect(again.messages).toEqual(page2.messages);
  });
});

describe("continuation state is bound to the principal", () => {
  it("a read_session cursor of one principal is unavailable to another", async () => {
    const { deps } = fakeDeps(routes);
    const a = await inMemory(deps, { principal: "client-a" });
    const b = await inMemory(deps, { principal: "client-b" });
    const page1 = await callVia(a, "read_session", { session: "alpha", page_bytes: 8192 });
    expect(page1.snapshot_end).toBe(false);
    const stolen = await callVia(b, "read_session", continueArgs(page1));
    expect(stolen).toMatchObject({ found: false, reason: "cursor_unavailable" });
    const own = await callVia(a, "read_session", continueArgs(page1));
    expect(own.found).toBe(true);
    await a.close();
    await b.close();
  });

  it("a gc_api_read page cursor of one principal is refused for another", async () => {
    const { deps } = fakeDeps(routes);
    const a = await inMemory(deps, { principal: "client-a" });
    const b = await inMemory(deps, { principal: "client-b" });
    const first = await callVia(a, "gc_api_read", {
      operation: "get-v0-city-by-city-name-beads",
    });
    expect(typeof first.next_cursor).toBe("string");
    const stolen = await callVia(b, "gc_api_read", { cursor: first.next_cursor });
    expect(stolen).toMatchObject({ error: true, reason: "unknown or expired cursor" });
    const own = await callVia(a, "gc_api_read", { cursor: first.next_cursor });
    expect(own.offset).toBeGreaterThan(0);
    await a.close();
    await b.close();
  });
});
