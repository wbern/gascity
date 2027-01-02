// Recap S3 "broke": new, ongoing, unknown (acceptance 1 and G6). Pure classification plus the history read over a fake city.
import { describe, expect, it } from "vitest";
import { classifyBroke, LOOKBACK_MS } from "../src/catch-up-s3-broke.js";
import type { FailureGroup, WindowEvent } from "../src/order-failures.js";

const FROM = Date.parse("2026-12-27T10:13:00Z"), H = 3_600_000;
const group = (subject: string, count = 2, reason = "timeout"): FailureGroup => ({ subject, count, first: new Date(FROM + H).toISOString(), last: new Date(FROM + 2 * H).toISOString(), reason, success_checked: true });
const fail = (subject: string, agoH: number, message = "timeout"): WindowEvent => ({ seq: 1, ts: new Date(FROM - agoH * H).toISOString(), type: "order.failed", subject, message });
const lb = (events: WindowEvent[], complete = true) => ({ events, complete });

describe("classifyBroke", () => {
  it("a chronic order is ongoing with failing_since; a fresh one is new", () => {
    const r = classifyBroke({ failing: [group("chronic"), group("fresh")], recovered: [], lookback: lb([fail("chronic", 3), fail("chronic", 20)]), history: new Map(), fromAt: FROM });
    expect(r.ongoing.map((o) => o.order)).toEqual(["chronic"]);
    expect(r.ongoing[0].failing_since).toBe(new Date(FROM - 20 * H).toISOString());
    expect(r.ongoing[0].since_at_least).toBe(false);
    expect(r.new.map((o) => o.order)).toEqual(["fresh"]);
  });
  it("a success before the window ends the old streak: new, with last_ok_before", () => {
    const r = classifyBroke({ failing: [group("a")], recovered: [], lookback: lb([fail("a", 30)]), history: new Map([["a", { lastOk: FROM - 10 * H }]]), fromAt: FROM });
    expect(r.ongoing).toEqual([]);
    expect(r.new[0].last_ok_before).toBe(new Date(FROM - 10 * H).toISOString());
  });
  it("only the failures after the newest success count for failing_since", () => {
    const r = classifyBroke({ failing: [group("a")], recovered: [], lookback: lb([fail("a", 5), fail("a", 9), fail("a", 40)]), history: new Map([["a", { lastOk: FROM - 20 * H }]]), fromAt: FROM });
    expect(r.ongoing[0].failing_since).toBe(new Date(FROM - 9 * H).toISOString());
  });
  it("since_at_least when the oldest failure is within an hour of the lookback edge, or the lookback was cut", () => {
    expect(classifyBroke({ failing: [group("a")], recovered: [], lookback: lb([fail("a", LOOKBACK_MS / H - 0.5)]), history: new Map(), fromAt: FROM }).ongoing[0].since_at_least).toBe(true);
    expect(classifyBroke({ failing: [group("a")], recovered: [], lookback: lb([fail("a", 3)], false), history: new Map(), fromAt: FROM }).ongoing[0].since_at_least).toBe(true);
  });
  it("G6: a lookback that failed or was cut never makes an order new; it is unknown", () => {
    for (const lookback of [undefined, lb([], false), lb([fail("other", 2)], false)]) {
      const r = classifyBroke({ failing: [group("a", 4)], recovered: [], lookback, history: new Map(), fromAt: FROM });
      expect(r.new).toEqual([]); expect(r.unknown).toEqual([{ order: "a", count: 4, why: "not_checked" }]);
    }
  });
  it("a complete lookback that does not list the order makes it new", () => expect(classifyBroke({ failing: [group("a")], recovered: [], lookback: lb([fail("other", 2)]), history: new Map(), fromAt: FROM }).new).toHaveLength(1));
  it("history unreadable: the events verdict stands with history_checked false", () => {
    const r = classifyBroke({ failing: [group("a"), group("b")], recovered: [], lookback: lb([fail("a", 3)]), history: new Map([["a", "unreadable"], ["b", "unreadable"]]), fromAt: FROM });
    expect(r.ongoing[0]).toMatchObject({ order: "a", history_checked: false });
    expect(r.new[0]).toMatchObject({ order: "b", history_checked: false });
  });
  it("reason_changed compares the window's reason with the newest lookback reason", () => {
    const r = classifyBroke({ failing: [group("a", 2, "disk full")], recovered: [], lookback: lb([fail("a", 3, "timeout")]), history: new Map(), fromAt: FROM });
    expect(r.ongoing[0].reason_changed).toBe(true);
    expect(classifyBroke({ failing: [group("a", 2, "timeout")], recovered: [], lookback: lb([fail("a", 3, "timeout")]), history: new Map(), fromAt: FROM }).ongoing[0].reason_changed).toBe(false);
  });
  it("recovered groups are named, not judged", () => expect(classifyBroke({ failing: [], recovered: [group("r")], lookback: lb([]), history: new Map(), fromAt: FROM }).recovered).toEqual(["r"]));
});

describe("review H11 and H5", () => {
  const hist = (o: object) => new Map([["a", o as never]]);
  it("H11: a steady failure plus one 40 hour old failure is not 'since' 40 hours ago when the history read only reached back 5 runs", () => {
    const steady = Array.from({ length: 30 }, (_, i) => fail("a", 1 + i * 0.08));
    const r = classifyBroke({ failing: [group("a")], recovered: [], lookback: lb([...steady, fail("a", 40)]), history: hist({ horizon: FROM - 3 * H }), fromAt: FROM });
    expect(r.ongoing[0].failing_since >= new Date(FROM - 3 * H).toISOString()).toBe(true); expect(r.ongoing[0].since_at_least).toBe(true);
  });
  it("J2a: fewer rows than asked for does not prove the history ends there: without a success it is always since_at_least, never earlier than the oldest row read", () => {
    const r = classifyBroke({ failing: [group("a")], recovered: [], lookback: lb([fail("a", 3), fail("a", 40)]), history: hist({ horizon: FROM - 5 * H }), fromAt: FROM });
    expect(r.ongoing[0].failing_since).toBe(new Date(FROM - 3 * H).toISOString()); expect(r.ongoing[0].since_at_least).toBe(true);
  });
  it("J2a: no row at all read: only the newest failure on record is claimed", () => {
    const r = classifyBroke({ failing: [group("a")], recovered: [], lookback: lb([fail("a", 3), fail("a", 40)]), history: hist({}), fromAt: FROM });
    expect(r.ongoing[0].failing_since).toBe(new Date(FROM - 3 * H).toISOString()); expect(r.ongoing[0].since_at_least).toBe(true);
  });
  it("H11: a known success still bounds the run", () => {
    const r = classifyBroke({ failing: [group("a")], recovered: [], lookback: lb([fail("a", 3), fail("a", 40)]), history: hist({ lastOk: FROM - 20 * H, horizon: FROM - 30 * H }), fromAt: FROM });
    expect(r.ongoing[0].failing_since).toBe(new Date(FROM - 3 * H).toISOString());
  });
  it("H5: a group whose own history check was not read is history_checked false, never silently new", () => {
    const g = { ...group("a"), success_checked: false };
    const r = classifyBroke({ failing: [g], recovered: [], lookback: lb([]), history: hist({}), fromAt: FROM });
    expect(r.new[0].history_checked).toBe(false);
  });
});
