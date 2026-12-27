import { GcClient } from "../../src/gc-client.js";
import type { WindowEvent } from "../../src/order-failures.js";
import type { HistoryRow } from "./catch-up-replay.js";

/** A client over a canned event list (paged by offset cursor) and canned order history. */
export function fakeCity(events: WindowEvent[], history: Record<string, HistoryRow[] | "fail"> = {}, o: { pageCalls?: number[]; historyCalls?: string[]; failFromPage?: number } = {}) {
  const fetchImpl = (async (url: string) => {
    const u = new URL(url), ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    if (u.pathname.endsWith("/events")) {
      const limit = Number(u.searchParams.get("limit")), start = Number(u.searchParams.get("cursor") ?? 0);
      o.pageCalls?.push(start / limit);
      if (o.failFromPage !== undefined && start / limit >= o.failFromPage) return new Response("{}", { status: 503 });
      const next = start + limit < events.length ? String(start + limit) : undefined;
      return ok({ items: events.slice(start, start + limit), total: Math.min(limit, events.length), next_cursor: next });
    }
    if (u.pathname.endsWith("/orders/history")) {
      const name = u.searchParams.get("scoped_name")!;
      o.historyCalls?.push(name);
      const h = history[name];
      if (h === "fail") return new Response("{}", { status: 503 });
      return ok({ entries: (h ?? []).slice(0, Number(u.searchParams.get("limit"))) });
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  return new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl });
}
