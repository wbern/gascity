// Recap S4 through the real app: OAuth, HTTP MCP, the write gate, the recap marks file and the bookmark file, with GC_MCP_RECAP_BEFORE_REPLY on, at recap levels 2 and 3, for each reply tool.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { GcClient } from "../src/gc-client.js";
import { boot, CB, CLAUDE, type Booted } from "./fixtures/e2e.js";

const T0 = 1_800_000_000_000, H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
let s: Booted | undefined;
let tmp: string | undefined;
afterEach(() => { s?.close(); s = undefined; if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); tmp = undefined; });

function supervisor() {
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const p = new URL(url).pathname;
    if (init?.method === "POST") return Response.json({ request_id: "req-1", status: "accepted" }, { status: 202 });
    if (p.endsWith("/sessions")) return Response.json({ total: 1, items: [{ id: "s1", alias: "helper", state: "active", running: true }] });
    if (p.endsWith("/s1/transcript")) return Response.json({ id: "s1", format: "conversation", turns: [
      { id: "t1", role: "assistant", text: "Unheard work: the migration ran.", timestamp: iso(T0 - 5 * H) },
      { id: "t2", role: "user", text: "Deploy please", timestamp: iso(T0) },
      { id: "t3", role: "assistant", text: "The deploy finished.", timestamp: iso(T0 + 1_000) }] });
    const m = /\/session\/s1$/.exec(p);
    if (m) return Response.json({ id: "s1", alias: "helper", state: "active", running: true, turn: { state: "ended" }, activity: "idle", last_active: iso(T0 + 1_000) });
    return Response.json({});
  }) as unknown as typeof fetch;
  return { gc: new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl }), mailAgent: "human", now: () => new Date(T0) };
}

/** A recap-marks.json that says the owner last heard helper 6 hours ago. */
function marksFile(): string {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "recap-s4-e2e-"));
  const file = path.join(tmp, "recap-marks.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, scopes: [{ key: "owner", last_call_at: T0 - 5 * 60_000, tracking_from: T0 - 9 * H, absences: [], heard: { s1: T0 - 6 * H }, updated_at: T0 - 5 * 60_000 }] }), { mode: 0o600 });
  return file;
}

describe.each([2, 3])("recap level %i, the switch on, over HTTP", (level) => {
  it.each(["latest_reply", "read_more", "wait_for_reply"])("%s: a 6 h old mark and one unheard turn: earlier_unheard, with the reply first and whole", async (tool) => {
    const recapMarksFile = marksFile();
    s = await boot({ writes: { enabled: true }, now: () => T0, callsPerMinute: 1000, recapMarksFile, catchUpStateFile: path.join(tmp!, "catch-up-state.json"),
      deps: { ...supervisor(), recapLevel: level, catchUpOn: true, recapBeforeReply: true } });
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    const sent = (await s.call(tok, "send_to_session", { session: "helper", text: "Deploy please" })).structuredContent;
    const args = tool === "wait_for_reply" ? { handle: sent.handle, max_seconds: 1 } : tool === "read_more" ? { session: "helper", offset: 0 } : { session: "helper" };
    const r = await s.call(tok, tool, args);
    expect(r.content[0].text).toContain("The deploy finished.");
    expect(r.structuredContent.page).toBe("The deploy finished.");
    expect(r.structuredContent.earlier_unheard).toMatchObject({ since: iso(T0 - 6 * H), turns: 1, untrusted: true, words: [{ at: iso(T0 - 5 * H), text: "Unheard work: the migration ran." }] });
    expect(r.content.some((c: { text: string }) => c.text.includes("earlier_unheard"))).toBe(true);
    const again = await s.call(tok, tool, tool === "wait_for_reply" ? { handle: sent.handle, max_seconds: 1 } : args);
    expect(again.structuredContent.earlier_unheard).toBeUndefined();   // never twice in a row
    const list = await s.rpc(tok, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(list.result.instructions).toContain("earlier_unheard");
  });
  it("the switch off, the same day: no field and no instruction line", async () => {
    const recapMarksFile = marksFile();
    s = await boot({ writes: { enabled: true }, now: () => T0, callsPerMinute: 1000, recapMarksFile, catchUpStateFile: path.join(tmp!, "catch-up-state.json"), deps: { ...supervisor(), recapLevel: level, catchUpOn: true } });
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "send_to_session", { session: "helper", text: "Deploy please" });
    const r = await s.call(tok, "latest_reply", { session: "helper" });
    expect(JSON.stringify(r)).not.toContain("earlier_unheard");
    const init = await s.rpc(tok, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.result.instructions).not.toContain("earlier_unheard");
  });
});

describe("the instruction line needs the marks", () => {
  it("the switch on at recap level 1 (no marks file is read): no field and no instruction line", async () => {
    const recapMarksFile = marksFile();
    s = await boot({ writes: { enabled: true }, now: () => T0, callsPerMinute: 1000, recapMarksFile, catchUpStateFile: path.join(tmp!, "catch-up-state.json"), deps: { ...supervisor(), recapLevel: 1, catchUpOn: true, recapBeforeReply: true } });
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "send_to_session", { session: "helper", text: "Deploy please" });
    expect(JSON.stringify(await s.call(tok, "latest_reply", { session: "helper" }))).not.toContain("earlier_unheard");
    const init = await s.rpc(tok, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.result.instructions).not.toContain("earlier_unheard");
  });
});
