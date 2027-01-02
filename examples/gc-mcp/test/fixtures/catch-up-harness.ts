// The catch_up tool over the fake city of catch-up-city.ts, with a real bookmark store on a temporary file and a clock the test moves.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CatchUpStore, type Mark } from "../../src/catch-up-state.js";
import { buildTools, type Deps } from "../../src/tools.js";
import { SendMarkers, WRITE_SCOPE, WriteGate, type WriteConfig, type WriteCtx } from "../../src/writes.js";
import type { AuditEvent } from "../../src/audit.js";
import { BOOKMARK, catchUpCity, NOW, type CityOpts } from "./catch-up-city.js";

export const OWNER_CLIENT = "owner-client";
export const SCOPE = "owner";
export const OWNER: WriteCtx = { client: OWNER_CLIENT, principal: OWNER_CLIENT, scopes: ["gc:read"] } as WriteCtx;
/** The owner's token with gc:write: what a write-scoped recap test needs. */
export const WRITER: WriteCtx = { client: OWNER_CLIENT, principal: OWNER_CLIENT, scopes: ["gc:read", WRITE_SCOPE] } as WriteCtx;
const dirs: string[] = [];
export const cleanup = (): void => { dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); };

export interface HarnessOpts extends CityOpts {
  /** The bookmark at the start: none (first use), committed (confirmed), or committed unconfirmed (its answer timed out). */
  bookmark?: "none" | "committed" | "unconfirmed";
  deps?: Partial<Deps>;
  file?: string;
  /** More client ids that are the same owner (a second app): they share the bookmark scope. */
  alsoOwner?: string[];
  /** Writes on, with a WriteGate over the fake city (and its send markers); the config is merged over { enabled: true }. */
  writes?: Partial<WriteConfig>;
}

export function harness(o: HarnessOpts = {}) {
  const city = catchUpCity(o);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-"));
  dirs.push(dir);
  const file = o.file ?? path.join(dir, "catch-up-state.json");
  const clock = { t: NOW.getTime() };
  const errors: string[] = [];
  const store = new CatchUpStore({ file, ownerIds: [OWNER_CLIENT, ...(o.alsoOwner ?? [])], now: () => clock.t, onError: (e) => errors.push(e) });
  const seed = (bookmark: Mark, confirmed: boolean): void => {
    store.begin(SCOPE, { from: { seq: 0, at: bookmark.at - 3_600_000 }, through: bookmark, answered_at: clock.t });
    if (confirmed) store.touch(SCOPE, { tool: "city_status", page: false });
    else { clock.t += 11 * 60_000; store.get(SCOPE); clock.t -= 11 * 60_000; }
  };
  if (o.bookmark === "committed" || o.bookmark === undefined) seed(BOOKMARK, true);
  if (o.bookmark === "unconfirmed") { const t = clock.t; clock.t = t - 11 * 60_000; seed(BOOKMARK, false); clock.t = t; }
  const audit: AuditEvent[] = [];
  const markers = new SendMarkers();
  const gate = o.writes ? new WriteGate(city.gc, { enabled: true, controlDir: dir, ...o.writes }, (e) => audit.push(e), () => clock.t, markers) : undefined;
  const deps = (): Deps => ({ gc: city.gc, mailAgent: "human", now: () => new Date(clock.t), catchUpOn: true, catchUp: store, ...(gate ? { writes: gate, markers } : {}), ...o.deps } as Deps);
  const tool = (who: WriteCtx = OWNER) => buildTools(deps(), who).find((t) => t.name === "catch_up")!;
  /** One call; `touch` plays the server wrapper (every result touches the scope) unless told not to. */
  const call = async (args: Record<string, unknown> = {}, who: WriteCtx = OWNER) => {
    const r = await tool(who).handler(args);
    const page = typeof args.page === "string" && args.page !== "";
    store.touch(SCOPE, { tool: "catch_up", page });
    return r;
  };
  /** A call without the touch: what the tool itself does. */
  const bare = (args: Record<string, unknown> = {}, who: WriteCtx = OWNER) => tool(who).handler(args);
  const touch = (name = "city_status", page = false) => store.touch(SCOPE, { tool: name, page });
  /** Any tool of the same build, by name. */
  const named = (name: string, who: WriteCtx = OWNER) => buildTools(deps(), who).find((t) => t.name === name);
  return { city, store, clock, errors, file, dir, call, bare, touch, tool, named, deps, gate, audit, markers, state: () => store.get(SCOPE) };
}
