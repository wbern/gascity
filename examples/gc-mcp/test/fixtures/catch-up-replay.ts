// Fully synthetic replay of a busy city window for the catch-up work: the counts and cadence of a 4 hour stretch, with neutral names.
// Events come newest first, as GET /events returns them; history answers come from `history`.
import type { WindowEvent } from "../../src/order-failures.js";

export const WINDOW_END = Date.parse("2026-12-27T14:02:00Z");
export const WINDOW_START = Date.parse("2026-12-27T10:13:00Z");
const MIN = 60_000;

export interface HistoryRow { created_at: string; labels: string[] }

export function replay(): { events: WindowEvent[]; history: Record<string, HistoryRow[]> } {
  const events: WindowEvent[] = [];
  let seq = 0;
  const add = (at: number, type: string, extra: Partial<WindowEvent> = {}) => events.push({ seq: ++seq, ts: new Date(at).toISOString(), type, ...extra });
  const failed = (at: number, subject: string, message: string) => add(at, "order.failed", { subject, message });

  for (let i = 0; i < 57; i++) failed(WINDOW_START + i * 4 * MIN, "rig-a/deps-check", "seq=1: order timeout of 5m0s exceeded: context deadline exceeded");   
  for (let at = WINDOW_START + 7 * MIN; at < WINDOW_END; at += 30 * MIN) failed(at, "audit-job", "exit status 1: audit-job: STALLED — items=6 oldest=2h0m0s\nstack follows");
  failed(WINDOW_START + 60 * MIN, "backup-job", "exit status 78: backup-job: /home/x/a/b: not a git repository");
  failed(WINDOW_START + 90 * MIN, "sweep-job", "context canceled");
  failed(WINDOW_START + 120 * MIN, "env-job", "trigger-env-failed: env file missing");
  for (let i = 0; i < 3000; i++) add(WINDOW_START + (i % 230) * MIN, i % 2 ? "order.fired" : "order.completed", { subject: "rig-a/deps-check" });
  for (let i = 0; i < 600; i++) add(WINDOW_START + (i % 230) * MIN, "bead.closed", { actor: "worker-1", payload: { bead: { no_history: true } } });
  events.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts) || b.seq - a.seq);

  const at = (m: number) => new Date(WINDOW_START + m * MIN).toISOString();
  const history: Record<string, HistoryRow[]> = {
    "rig-a/deps-check": [{ created_at: at(225), labels: ["exec-failed"] }],
    "audit-job": [{ created_at: at(200), labels: ["exec-failed"] }],
    "backup-job": [{ created_at: at(60), labels: ["exec-failed"] }],
    "sweep-job": [{ created_at: at(100), labels: ["wisp"] }, { created_at: at(90), labels: ["wisp-canceled"] }],
    "env-job": [{ created_at: at(121), labels: ["trigger-env-failed"] }, { created_at: at(30), labels: ["exec"] }],
  };
  return { events, history };
}
