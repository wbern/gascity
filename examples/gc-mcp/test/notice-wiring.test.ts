// Attention notices, slice 0: createApp hands the notice store to the tools. notice-seen.test.ts builds its own deps with buildTools, so it cannot notice a
// createApp that forgets to pass the store; this boots the real app with the flag on and a seeded notice-state.json, makes a real MCP tools/call, and reads the file.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient } from "../src/gc-client.js";
import { boot, CB, CLAUDE, type Booted } from "./fixtures/e2e.js";

const REPLY_AT = Date.parse("2026-12-25T12:00:02.000Z");
const REPLY = "Everything is green.";
const DAY = 86_400_000;
const HANDLE = (n: string) => `h${n.repeat(8)}-${n.repeat(4)}-${n.repeat(4)}-${n.repeat(4)}-${n.repeat(12)}`;
const dirs: string[] = [];
let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

const fakeCity = () => new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string) => {
  const p = new URL(url).pathname;
  if (p.endsWith("/sessions")) return Response.json({ total: 2, items: [{ id: "s1", alias: "luna", state: "active", running: true }, { id: "s2", alias: "steve", state: "active", running: true }] });
  const m = /\/session\/([^/]+)(\/transcript)?$/.exec(p);
  if (!m) return Response.json({});
  const id = decodeURIComponent(m[1]);
  if (m[2]) return Response.json({ id, format: "conversation", turns: [{ role: "assistant", text: REPLY, timestamp: new Date(REPLY_AT).toISOString() }] });
  return Response.json({ id, alias: id === "s1" ? "luna" : "steve", state: "active", running: true, turn: { state: "ended" }, activity: "idle", last_active: new Date(REPLY_AT).toISOString() });
}) as unknown as typeof fetch });

const seeded = (n: string, session: string) => ({ id: `answered:${HANDLE(n)}`, kind: "answered", rank: 1, agent: session, session, handle: HANDLE(n), since: REPLY_AT, ref: "aaaaaaaaaaaa",
  summary: REPLY, untrusted: true, announced: true, seen: false, expiresAt: Date.now() + DAY });

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-notice-wiring-")); dirs.push(dir);
  const file = path.join(dir, "notice-state.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, items: [seeded("1", "s1"), seeded("2", "s2")], cursors: [] }), { mode: 0o600 });
  const replyStateFile = path.join(dir, "reply-state.json");   // the items' handles are the owner's own sends: only those items are the caller's to mark
  const open = (n: string, session: string) => ({ handle: HANDLE(n), client: CLAUDE, session, since: REPLY_AT - 60_000, expiresAt: Date.now() + DAY });
  fs.writeFileSync(replyStateFile, JSON.stringify({ version: 1, handles: [open("1", "s1"), open("2", "s2")] }), { mode: 0o600 });
  return { file, replyStateFile, read: () => JSON.parse(fs.readFileSync(file, "utf8")).items as { session: string; seen: boolean }[] };
}
const seenOf = (items: { session: string; seen: boolean }[]) => Object.fromEntries(items.map((i) => [i.session, i.seen]));

describe("createApp wires the notice store into the tools", () => {
  it("flag on: a real tools/call that returns s1's reply leaves s1's item seen:true in notice-state.json, and only that one", async () => {
    const w = setup();
    s = await boot({ noticeStateFile: w.file, replyStateFile: w.replyStateFile, deps: { gc: fakeCity(), attentionNotices: true } });
    const tok = (await s.login(CLAUDE, CB, "gc:read")).token.access_token;
    const r = await s.call(tok, "latest_reply", { session: "s1" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ found: true, id: "s1" });
    expect(seenOf(w.read())).toEqual({ s1: true, s2: false });
  });

  it("flag on with writes enabled (the other deps branch in createApp): the same call marks it seen", async () => {
    const w = setup();
    s = await boot({ noticeStateFile: w.file, replyStateFile: w.replyStateFile, writes: { enabled: true }, deps: { gc: fakeCity(), attentionNotices: true } });
    const tok = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    await s.call(tok, "latest_reply", { session: "s1" });
    expect(seenOf(w.read())).toEqual({ s1: true, s2: false });
  });

  it("flag off: the same call leaves notice-state.json exactly as it was", async () => {
    const w = setup();
    const before = fs.readFileSync(w.file, "utf8");
    s = await boot({ noticeStateFile: w.file, replyStateFile: w.replyStateFile, deps: { gc: fakeCity() } });
    const tok = (await s.login(CLAUDE, CB, "gc:read")).token.access_token;
    await s.call(tok, "latest_reply", { session: "s1" });
    expect(fs.readFileSync(w.file, "utf8")).toBe(before);
  });
});
