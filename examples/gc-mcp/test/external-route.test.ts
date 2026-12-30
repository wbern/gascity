// Routing for send_to_session and wait_for_reply (GC_MCP_EXTERNAL_UNIFIED): which of the city or an external agent a name or handle means.
import { describe, it, expect } from "vitest";
import { EXTERNAL_RESOLVE_TIMEOUT_MS, handleKey, parseKey, routeSession, lockedNoMatch, type RouteDeps } from "../src/external-route.js";
import type { Discovery } from "../src/external.js";
import { WRITE_SCOPE } from "../src/writes.js";

const STEVE = { name: "steve", socket: "ken", session: "codex_steve", id: "$3" };
const DISC: Discovery = { sessions: [STEVE, { name: "owl", socket: "ken", session: "owl", id: "$4" }], rejected: [], unreachable: [] };
const who = { client: "c", principal: "p", fam: "f", scopes: [WRITE_SCOPE] };
const reader = { client: "c", principal: "p", fam: "f", scopes: ["gc:read"] };

function deps(o: Partial<RouteDeps> & { city?: { id: string; alias?: string }[]; incomplete?: boolean; unlocked?: boolean; discovery?: Discovery } = {}) {
  const calls = { discover: 0, city: 0 };
  const d: RouteDeps = {
    sockets: ["ken"],
    unlocked: () => o.unlocked ?? true,
    discover: async () => { calls.discover++; return o.discovery ?? DISC; },
    cityList: async () => { calls.city++; return { items: o.city ?? [], complete: !o.incomplete }; },
    sleep: o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    ...(o.discover ? { discover: o.discover } : {}), ...(o.cityList ? { cityList: o.cityList } : {}),
  };
  return { d, calls };
}

describe("handle keys", () => {
  it("round-trips ext:<socket>:<digits>:<name> and refuses an unconfigured socket", () => {
    const k = handleKey("ken", "$3", "steve");
    expect(k).toBe("ext:ken:3:steve");
    expect(parseKey(k, ["ken"])).toEqual({ socket: "ken", id: "$3", name: "steve" });
    expect(parseKey(k, ["other"])).toBeUndefined();
    expect(parseKey("ext:ken:x:steve", ["ken"])).toBeUndefined();
    expect(parseKey("steve", ["ken"])).toBeUndefined();
  });
});

describe("rule 1: a handle", () => {
  it("an ext: handle of a configured socket is external, even when locked", async () => {
    const { d, calls } = deps({ unlocked: false });
    expect(await routeSession({ who, handleSession: "ext:ken:3:steve" }, d)).toEqual({ kind: "handle", key: { socket: "ken", id: "$3", name: "steve" } });
    expect(calls).toEqual({ discover: 0, city: 0 });
  });
  it("any other handle is the city's, untouched", async () => {
    const { d, calls } = deps();
    expect(await routeSession({ who, handleSession: "sess-1234" }, d)).toEqual({ kind: "city" });
    expect(await routeSession({ who, handleSession: "ext:gone:3:steve" }, d)).toEqual({ kind: "city" });
    expect(calls).toEqual({ discover: 0, city: 0 });
  });
});

describe("rule 2: external:<name>", () => {
  it("is external only, with no city read", async () => {
    const { d, calls } = deps();
    expect(await routeSession({ who, session: "external:steve" }, d)).toEqual({ kind: "external", name: "steve", explicit: true, found: STEVE });
    expect(calls.city).toBe(0);
  });
  it("an unknown external name is external and not found; a bad slug is the city's", async () => {
    const { d } = deps();
    expect(await routeSession({ who, session: "external:nobody" }, d)).toEqual({ kind: "external", name: "nobody", explicit: true, found: undefined });
    expect(await routeSession({ who, session: "external:Bad Name" }, d)).toEqual({ kind: "city" });
  });
  it("locked: external, and nothing is discovered", async () => {
    const { d, calls } = deps({ unlocked: false });
    expect(await routeSession({ who, session: "external:steve" }, d)).toEqual({ kind: "external", name: "steve", explicit: true });
    expect(calls.discover).toBe(0);
  });
});

describe("rule 3: a plain name", () => {
  it("an exact external name, with no city session of that name, is external after exactly one city read", async () => {
    const { d, calls } = deps({ city: [{ id: "mc-1", alias: "mayor" }, { id: "mc-2", alias: "steve-the-builder" }] });   // a city PARTIAL match never blocks
    expect(await routeSession({ who, session: "steve" }, d)).toMatchObject({ kind: "external", name: "steve", explicit: false, found: STEVE });
    expect(calls).toEqual({ discover: 1, city: 1 });
  });
  it("spoken forms normalise: 'Steve' and 'the steve agent'", async () => {
    const { d } = deps();
    expect(await routeSession({ who, session: "Steve" }, d)).toMatchObject({ kind: "external", name: "steve" });
    expect(await routeSession({ who, session: "the steve agent" }, d)).toMatchObject({ kind: "external", name: "steve" });
  });
  it("a city-only name costs no second city read", async () => {
    const { d, calls } = deps();
    expect(await routeSession({ who, session: "mayor" }, d)).toEqual({ kind: "city" });
    expect(calls).toEqual({ discover: 1, city: 0 });
  });
  it("a city session whose identifier equals the name is an ambiguity: nothing is chosen, both spellings are offered", async () => {
    const { d } = deps({ city: [{ id: "gc-77", alias: "steve" }] });
    const r = await routeSession({ who, session: "steve", flag: "sent" }, d);
    expect(r).toMatchObject({ kind: "refuse", result: { structured: { sent: false, ambiguous: true,
      candidates: [{ session: "gc-77", source: "city" }, { session: "external:steve", source: "external" }] } } });
    expect((r as { result: { text: string } }).result.text).toContain("external:steve");
  });
  it("an incomplete or failed city list refuses and never guesses", async () => {
    const a = await routeSession({ who, session: "steve", flag: "found" }, deps({ incomplete: true }).d);
    expect(a).toMatchObject({ kind: "refuse", result: { structured: { found: false, reason: "incomplete_sessions" } } });
    const b = await routeSession({ who, session: "steve", flag: "found" }, deps({ cityList: async () => { throw new Error("down"); } }).d);
    expect(b).toMatchObject({ kind: "refuse", result: { structured: { found: false, reason: "incomplete_sessions" } } });
  });
  it("discovery capped at 1500 ms: a timeout means no external names, so the city path", async () => {
    let release = () => {};
    const hang = new Promise<Discovery>((r) => { release = () => r(DISC); });
    const slept: number[] = [];
    const { d } = deps({ discover: () => hang, sleep: async (ms) => { slept.push(ms); } });
    expect(await routeSession({ who, session: "steve" }, d)).toEqual({ kind: "city" });
    expect(slept).toEqual([EXTERNAL_RESOLVE_TIMEOUT_MS]);
    release();
  });
  it("a failing discovery is the city path too", async () => {
    const { d } = deps({ discover: async () => { throw new Error("tmux"); } });
    expect(await routeSession({ who, session: "steve" }, d)).toEqual({ kind: "city" });
  });
  it("only a caller who holds gc:write and is unlocked, with a valid name, ever triggers discovery", async () => {
    for (const [w, unlocked, session] of [[reader, true, "steve"], [who, false, "steve"], [who, true, "no such name!"]] as const) {
      const { d, calls } = deps({ unlocked });
      expect(await routeSession({ who: w, session }, d)).toEqual({ kind: "city" });
      expect(calls.discover).toBe(0);
    }
  });
});

describe("rule 4: no session", () => {
  it("is the city default, never external", async () => {
    const { d, calls } = deps();
    expect(await routeSession({ who }, d)).toEqual({ kind: "city" });
    expect(await routeSession({ who, session: "  " }, d)).toEqual({ kind: "city" });
    expect(calls).toEqual({ discover: 0, city: 0 });
  });
});

describe("rule 5: locked and the city says no match", () => {
  const nomatch = { text: 'No session matches "steve".', structured: { found: false } };
  it("adds external_locked and one sentence, for a writer", () => {
    const r = lockedNoMatch(nomatch, "found");
    expect(r.structured).toMatchObject({ found: false, external_locked: true });
    expect(r.text).toBe('No session matches "steve". External agents are locked; unlock to check them.');
  });
  it("a send's no_such_session gets the same", () => {
    const r = lockedNoMatch({ text: 'No session matches "steve", so nothing was sent.', structured: { sent: false, reason: "no_such_session" } }, "sent");
    expect(r.structured).toMatchObject({ sent: false, reason: "no_such_session", external_locked: true });
  });
  it("leaves every other answer alone", () => {
    for (const [s, f] of [[{ found: true }, "found"], [{ found: false, ambiguous: true }, "found"], [{ sent: false, reason: "bad_text" }, "sent"], [{ sent: true }, "sent"]] as const) {
      const r = { text: "t", structured: s as Record<string, unknown> };
      expect(lockedNoMatch(r, f)).toBe(r);
    }
  });
});
