import { describe, it, expect } from "vitest";
import { freshnessOf, freshnessHint, withFreshness, POSSIBLY_STALE_AFTER_MS } from "../src/freshness.js";

const written = "2026-12-19T09:00:00Z";
const transcript = { provider_session_id: "2a7799d0-1111-4222-8333-444444444444", transcript_last_entry_at: written };
const after = (ms: number) => new Date(Date.parse(written) + ms).toISOString();

describe("transcript freshness (gcw-etnyx)", () => {
  it("is stale while an interaction is pending: an open prompt is not in the transcript yet", () => {
    const f = freshnessOf({ transcript, pending: { kind: "approval" }, lastActive: written });
    expect(f).toMatchObject({ stale: true, possibly_stale: false, pending_interaction: "approval", transcript_last_entry_at: written, provider_session_id: transcript.provider_session_id });
    expect(freshnessHint(f)).toMatch(/waiting on a prompt/i);
  });
  it("is possibly stale when only last_active suggests newer activity", () => {
    const f = freshnessOf({ transcript, pending: null, lastActive: after(POSSIBLY_STALE_AFTER_MS + 1000) });
    expect(f).toMatchObject({ stale: false, possibly_stale: true, session_last_active: after(POSSIBLY_STALE_AFTER_MS + 1000) });
    expect(freshnessHint(f)).toMatch(/may be newer/i);
  });
  it("is fresh when nothing is pending and activity is within the threshold", () => {
    const f = freshnessOf({ transcript, pending: null, lastActive: after(POSSIBLY_STALE_AFTER_MS - 1000) });
    expect(f).toMatchObject({ stale: false, possibly_stale: false });
    expect(freshnessHint(f)).toBeUndefined();
  });
  it("does not guess when the pending read failed or times are missing", () => {
    expect(freshnessOf({ transcript, pending: undefined, lastActive: after(10 * POSSIBLY_STALE_AFTER_MS) })).toMatchObject({ stale: false, possibly_stale: true, pending_unknown: true });
    expect(freshnessOf({ transcript: {}, pending: null, lastActive: after(10 * POSSIBLY_STALE_AFTER_MS) })).toMatchObject({ stale: false, possibly_stale: false });
    expect(freshnessOf({ transcript, pending: null, lastActive: "not a time" })).toMatchObject({ stale: false, possibly_stale: false });
  });
  it("never carries untrusted strings longer than a timestamp or id", () => {
    const f = freshnessOf({ transcript: { provider_session_id: "x".repeat(500), transcript_last_entry_at: "y".repeat(500) }, pending: { kind: "z".repeat(500) } });
    expect(String(f.provider_session_id ?? "").length).toBeLessThanOrEqual(128);
    expect(f.transcript_last_entry_at).toBeUndefined();
    expect(String(f.pending_interaction).length).toBeLessThanOrEqual(32);
  });
});

describe("withFreshness", () => {
  const stale = freshnessOf({ transcript, pending: { kind: "approval" } });
  it("adds freshness and the hint to structured output, and to text when it fits", () => {
    const r = withFreshness({ text: "short", structured: { found: true } }, stale, 280);
    expect(r.structured).toMatchObject({ found: true, freshness: { stale: true }, freshness_hint: freshnessHint(stale) });
    expect(r.text).toBe(`short ${freshnessHint(stale)}`);
  });
  it("keeps a spoken text within its limit, leaving the hint in structured output", () => {
    const long = "x".repeat(270);
    const r = withFreshness({ text: long, structured: {} }, stale, 280);
    expect(r.text).toBe(long);
    expect(r.structured.freshness_hint).toBe(freshnessHint(stale));
  });
  it("adds no hint for a fresh read", () => {
    const r = withFreshness({ text: "t", structured: {} }, freshnessOf({ transcript, pending: null }));
    expect(r.text).toBe("t");
    expect(r.structured.freshness_hint).toBeUndefined();
  });
});
