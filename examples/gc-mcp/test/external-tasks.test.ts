// G15: an external handle is never a Task. Its probe would be built with read scope and no token family, so a terminal_quiet result would read as locked forever.
import { describe, it, expect, afterEach } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { CB, CLAUDE, type Booted } from "./fixtures/e2e.js";
import { startWorld, world } from "./fixtures/external-world.js";

let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; });

describe("external handles and MCP Tasks", () => {
  it("a client that declares the tasks extension gets a plain result for an external handle's wait, never a task", async () => {
    const w = world({ unified: { stateDirs: [] } });
    const { s: b, unlock } = await startWorld(w, (x) => { s = x; });
    await unlock();
    const tok = (await b.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const tasks = new TasksClientExtension();
    const client = new Client({ name: "claude-like", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [tasks] });
    await client.connect(new StreamableHTTPClientTransport(new URL(b.res), { requestInit: { headers: { authorization: `Bearer ${tok}` } } }));
    try {
      await tasks.callTool({ name: "unlock", arguments: { code: (await import("../src/stepup.js")).totp(Buffer.from("0123456789abcdefghij"), Math.floor(w.clk.t / 1000)) } });
      w.steve.onEnter = (_t, p) => { p.lines.push("thinking"); };
      const sent = await tasks.callTool({ name: "send_to_session", arguments: { session: "steve", text: "go" } });
      if (sent.kind !== "result") throw new Error("a send never answers with a task");
      const handle = (sent.result.structuredContent as { handle: string }).handle;
      const out = await tasks.callTool({ name: "wait_for_reply", arguments: { handle, max_seconds: 1 } });
      expect(out.kind).toBe("result");
    } finally { await client.close(); }
  });
});
