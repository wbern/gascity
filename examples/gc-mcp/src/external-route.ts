// Which agent does a name or a handle mean: a city session, or one of the owner's external agents (GC_MCP_EXTERNAL_UNIFIED)? Runs before the city path in
// send_to_session and wait_for_reply. The city path is never touched unless an external agent is the better, unambiguous answer, and nothing here reaches tmux
// for a caller who is locked, has no write scope, or named nothing.
import { AGENT_NAME, type Discovery, type ExternalSession } from "./external.js";
import { normalize, type SessionRef } from "./sessions.js";
import { SPOKEN_MAX } from "./target.js";
import { clip, type ToolResult } from "./text.js";
import { WRITE_SCOPE, type WriteCtx } from "./writes.js";

/** The most a plain name waits to learn whether an external agent has it; a timeout means "no external names". */
export const EXTERNAL_RESOLVE_TIMEOUT_MS = 1500;
export const LOCKED_NOTE = "External agents are locked; unlock to check them.";
const KEY = /^ext:([A-Za-z0-9-]{1,64}):(\d{1,9}):([a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?)$/;
const EXPLICIT = /^external:([a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?)$/;

export interface HandleKey { socket: string; id: string; name: string }
/** The send-marker session of an external handle. The socket may not hold "_" (the marker pattern forbids it). */
export const handleKey = (socket: string, sessionId: string, name: string): string => `ext:${socket}:${sessionId.replace(/^\$/, "")}:${name}`;
/** An external handle's key, when its socket is a configured one; anything else is not an external handle. */
export function parseKey(session: string, sockets: readonly string[]): HandleKey | undefined {
  const m = KEY.exec(session);
  return m && sockets.includes(m[1]) ? { socket: m[1], id: `$${m[2]}`, name: m[3] } : undefined;
}
/** The shape of an external handle's marker session, whatever is configured (a rollback may leave one behind); a city session id never has it. */
export const isExtKey = (session: string): boolean => KEY.test(session);

export interface RouteDeps {
  sockets: readonly string[];
  /** Whether this caller has an active unlock (a read: it extends nothing). */
  unlocked: (who: WriteCtx) => boolean;
  discover: () => Promise<Discovery>;
  /** The whole city session list once; complete is false when a page failed or was cut. */
  cityList: () => Promise<{ items: SessionRef[]; complete: boolean }>;
  sleep: (ms: number) => Promise<void>;
  /** Called when the capped lookup is over, so the timer behind `sleep` does not outlive it. */
  cancel?: () => void;
}
export interface RouteInput {
  who: WriteCtx;
  /** What the caller said; undefined or blank means the city default. */
  session?: string;
  /** The marker's session when the call carries a handle. */
  handleSession?: string;
  /** Which refusal flag the tool uses: send says sent:false, wait says found:false. */
  flag?: "sent" | "found";
}
export type Routed =
  | { kind: "city" }
  | { kind: "handle"; key: HandleKey }
  | { kind: "external"; name: string; explicit: boolean; found?: ExternalSession }
  | { kind: "refuse"; result: ToolResult };

const refusal = (flag: "sent" | "found" | undefined, text: string, more: Record<string, unknown>): ToolResult =>
  ({ text: clip(text, SPOKEN_MAX), structured: { [flag ?? "found"]: false, ...more } });

/** Discovery with the cap: a hang or a failure is "no external names". */
async function discoverCapped(d: RouteDeps): Promise<Discovery | undefined> {
  let stop = () => {};
  const timeout = new Promise<undefined>((r) => { stop = () => r(undefined); d.sleep(EXTERNAL_RESOLVE_TIMEOUT_MS).then(() => r(undefined), () => r(undefined)); });
  try { return await Promise.race([d.discover().catch(() => undefined), timeout]); } catch { return undefined; } finally { stop(); d.cancel?.(); }
}

export async function routeSession(i: RouteInput, d: RouteDeps): Promise<Routed> {
  if (i.handleSession !== undefined) {
    const key = parseKey(i.handleSession, d.sockets);
    return key ? { kind: "handle", key } : { kind: "city" };
  }
  const said = (i.session ?? "").trim();
  if (!said) return { kind: "city" };
  const writer = i.who.scopes.includes(WRITE_SCOPE);
  const explicit = EXPLICIT.exec(said);
  if (explicit) {
    const name = explicit[1];
    if (!writer || !d.unlocked(i.who)) return { kind: "external", name, explicit: true };
    const disc = await discoverCapped(d);
    return { kind: "external", name, explicit: true, found: disc?.sessions.find((s) => s.name === name) };
  }
  const key = normalize(said);
  if (!writer || !d.unlocked(i.who) || !AGENT_NAME.test(key)) return { kind: "city" };
  const disc = await discoverCapped(d);
  const found = disc?.sessions.find((s) => s.name === key);
  if (!found) return { kind: "city" };
  let list: { items: SessionRef[]; complete: boolean } | undefined;
  try { list = await d.cityList(); } catch { list = undefined; }
  if (!list?.complete) return { kind: "refuse", result: refusal(i.flag, "The session list is incomplete, so I cannot safely choose between a city session and an external agent. Nothing was done.", { reason: "incomplete_sessions" }) };
  const same = list.items.find((s) => [s.id, s.alias, s.session_name, s.template, s.agent_name].some((x) => x && normalize(String(x)) === key));
  if (same) {
    return { kind: "refuse", result: refusal(i.flag, `There is a city session and an external agent both called ${found.name}, so nothing was done. Say external:${found.name} for the external agent, or ${same.id} for the city session.`,
      { ambiguous: true, candidates: [{ session: same.id, source: "city" }, { session: `external:${found.name}`, source: "external" }] }) };
  }
  return { kind: "external", name: found.name, explicit: false, found };
}

/** The city said "no match" and external agents are locked: the same answer, plus one sentence that says so for EVERY unmatched name (so it reveals nothing). */
export function lockedNoMatch(r: ToolResult, flag: "sent" | "found"): ToolResult {
  const s = r.structured;
  const noMatch = flag === "sent" ? s.sent === false && s.reason === "no_such_session" : s.found === false && s.ambiguous === undefined && s.reason === undefined && r.text.startsWith("No session matches");
  if (!noMatch) return r;
  return { text: `${r.text} ${LOCKED_NOTE}`, structured: { ...s, external_locked: true } };
}
