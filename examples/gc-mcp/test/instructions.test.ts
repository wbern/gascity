// The served instructions (item 9): the not-approved sentence, the catch-up-off routing line and the conditional step-up line.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ATTENTION_LINE, CATCH_UP_LINE, INSTRUCTIONS, instructionsFor, NO_CATCH_UP_LINE, STEPUP_LINE } from "../src/instructions.js";
import { stepUpListed } from "../src/server.js";
import { boot, CB, CLAUDE, type Booted } from "./fixtures/e2e.js";

// Claude Code cuts MCP server instructions at 4,096 characters (code.claude.com/docs/en/mcp, "For MCP server authors").
const CLIENT_CUT = 4096;
const SECRET = Buffer.from("0123456789abcdefghij");
const dirs: string[] = [];
let s: Booted | undefined;
afterEach(() => { s?.close(); s = undefined; dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
const instructions = async (tok: string): Promise<string> => (await s!.rpc(tok, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw", version: "1" } })).result.instructions;
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-instr-")); dirs.push(d); return d; };

describe("known unsent sentence", () => {
  it("says a call is unsent only when the app reports it declined or its approval expired, and a bare timeout is unknown", () => {
    expect(INSTRUCTIONS).toContain("Say it never reached Gas City only if known unsent: the app says the call was declined or its approval expired. A bare timeout is unknown. Then ask before retrying.");
  });
  it("sits beside the never-resend rule, which it must not contradict", () => {
    expect(INSTRUCTIONS).toContain("Never resend one whose outcome is unknown");
    expect(INSTRUCTIONS.indexOf("known unsent")).toBeGreaterThan(INSTRUCTIONS.indexOf("Never resend one whose outcome is unknown"));
    expect(INSTRUCTIONS.indexOf("known unsent") - INSTRUCTIONS.indexOf("Never resend one whose outcome is unknown")).toBeLessThan(700);
  });
  it("keeps the base text under the self-imposed cap of 1900 characters", () => {
    expect(INSTRUCTIONS.length).toBeLessThan(1900);
  });
});

describe("routing lines", () => {
  it("catch-up on names catch_up; off names briefing and whats_new, so no general phrasing is left unclaimed", () => {
    expect(instructionsFor({ catchUp: true })).toContain(CATCH_UP_LINE);
    expect(instructionsFor({ catchUp: true })).not.toContain(NO_CATCH_UP_LINE);
    expect(instructionsFor({ catchUp: false })).toContain(NO_CATCH_UP_LINE);
    expect(instructionsFor({ catchUp: false })).not.toContain("catch_up");
    expect(NO_CATCH_UP_LINE).toMatch(/how are things/);
    expect(NO_CATCH_UP_LINE).toMatch(/is anything going on/);
    expect(NO_CATCH_UP_LINE).toMatch(/briefing/);
    expect(NO_CATCH_UP_LINE).toMatch(/what's new/);
    expect(NO_CATCH_UP_LINE).not.toMatch(/whats_new/);
  });
  it("CATCH_UP_LINE routes what's new with a duration to catch_up, binds an answer to the item's request_id, and sends 'more from one agent' through send_to_session and wait_for_reply", () => {
    expect(CATCH_UP_LINE).toMatch(/what's new \(with or without a time like 30m\)[^.]*use catch_up/);
    expect(CATCH_UP_LINE).toContain("Answer a listed question or permission with respond_to_session and that item's request_id.");
    expect(CATCH_UP_LINE).toContain("For more from one agent, send the person's words to it with send_to_session and wait_for_reply, then say the answer as that agent's.");
    expect(CATCH_UP_LINE).not.toMatch(/ask_for_recap|dig deeper|Speak its headline/);
  });
});

describe("step-up line", () => {
  it("is conditional: it says to check the lock, not that writes always start locked", () => {
    expect(STEPUP_LINE).toBe("Writes may be locked: before the first change check unlock_status or a result's lock line; if locked, ask for the 6-digit code and call unlock.");
    expect(instructionsFor({ stepUp: true }).endsWith(STEPUP_LINE)).toBe(true);
    expect(instructionsFor({ stepUp: false })).not.toContain(STEPUP_LINE);
    expect(instructionsFor()).not.toContain(STEPUP_LINE);
  });

  const W = { client: "c", scopes: ["gc:read", "gc:write"] };
  const stepup = { fake: true } as never, writes = { active: true } as never;
  it("is listed only with step-up on, writes active and a gc:write token", () => {
    expect(stepUpListed({ stepup, writes } as never, W)).toBe(true);
  });
  it("is not listed without step-up", () => { expect(stepUpListed({ writes } as never, W)).toBe(false); });
  it("is not listed with writes switched off (the kill switch), because unlock is not listed then either", () => {
    expect(stepUpListed({ stepup, writes: { active: false } } as never, W)).toBe(false);
    expect(stepUpListed({ stepup } as never, W)).toBe(false);
  });
  it("is not listed for a token without gc:write, or for no token", () => {
    expect(stepUpListed({ stepup, writes } as never, { client: "c", scopes: ["gc:read"] })).toBe(false);
    expect(stepUpListed({ stepup, writes } as never, undefined)).toBe(false);
  });

  it("over the wire: carried by a gc:write token on a step-up host and by no other token", async () => {
    s = await boot({ writes: { enabled: true }, stepup: { secret: SECRET } });
    const rw = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token, ro = (await s.login(CLAUDE, CB, "gc:read")).token.access_token;
    expect(await instructions(rw)).toContain(STEPUP_LINE);
    expect(await instructions(ro)).not.toContain(STEPUP_LINE);
  });
  it("over the wire: not carried when the kill switch has switched writes off", async () => {
    const dir = tmp();
    s = await boot({ writes: { enabled: true }, stepup: { secret: SECRET } }, dir);
    const rw = (await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token;
    fs.writeFileSync(path.join(dir, "WRITES_DISABLED"), "");
    expect(await instructions(rw)).not.toContain(STEPUP_LINE);
  });
  it("over the wire: not carried without step-up", async () => {
    s = await boot({ writes: { enabled: true } });
    expect(await instructions((await s.login(CLAUDE, CB, "gc:read gc:write")).token.access_token)).not.toContain(STEPUP_LINE);
  });
});

describe("the composed instructions", () => {
  it("stay under the 4096-character cut some clients apply, with every line on", () => {
    const all = instructionsFor({ notices: true, catchUp: true, stepUp: true });
    expect(all).toContain(ATTENTION_LINE);
    expect(all.length).toBeLessThan(CLIENT_CUT);
    expect(instructionsFor({ notices: true, catchUp: false, stepUp: true }).length).toBeLessThan(CLIENT_CUT);
  });
});

describe("recap level 3 instruction (S3)", () => {
  it("the facts-by-category sentence is added at level 3 with catch_up listed, and only then", async () => {
    const { instructionsFor, CATCH_UP_SHAPE_LINE } = await import("../src/instructions.js");
    expect(instructionsFor({ catchUp: true, recapLevel: 3 })).toContain(CATCH_UP_SHAPE_LINE);
    for (const o of [{ catchUp: true, recapLevel: 2 }, { catchUp: true }, { catchUp: false, recapLevel: 3 }]) expect(instructionsFor(o)).not.toContain(CATCH_UP_SHAPE_LINE);
    expect(instructionsFor({ catchUp: true, recapLevel: 2 })).toBe(instructionsFor({ catchUp: true }));
  });
  it("it says facts, the agent's words are its own, recorded attribution only, and what could not be read", async () => {
    const { CATCH_UP_SHAPE_LINE } = await import("../src/instructions.js");
    expect(CATCH_UP_SHAPE_LINE).toMatch(/order given/); expect(CATCH_UP_SHAPE_LINE).toMatch(/never yours/); expect(CATCH_UP_SHAPE_LINE).toMatch(/as recorded/); expect(CATCH_UP_SHAPE_LINE).toMatch(/could not be read/);
  });
});
