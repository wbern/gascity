// A fake tmux server with real panes: a scrollback buffer, a visible screen, a cursor, an alternate-screen flag, and an agent that reacts to Enter.
// It answers exactly the commands gc-mcp issues and records every argument array. Used by the unified send/wait tests.
import type { TmuxExec } from "../../src/external.js";

export interface FakePane {
  id: string; pid: number; lines: string[]; rows: number; alt: boolean; historyLimit: number;
  /** What was typed on the prompt line since the last Enter. */
  typed: string;
  /** Called on Enter with the typed text: the fake agent's reaction (push reply lines, flip a state file, ...). */
  onEnter?: (typed: string, pane: FakePane) => void;
  prompt: string;
  gone?: boolean;
  swallowEnter?: boolean;
}
export interface FakeSession { id: string; name: string; tag?: string; pane: FakePane }

export function makePane(id: string, pid: number, o: Partial<FakePane> = {}): FakePane {
  const prompt = o.prompt ?? "> ";
  return { id, pid, rows: 24, alt: false, historyLimit: 2000, typed: "", prompt, lines: ["welcome", prompt], ...o };
}

export function fakeServer(sessions: FakeSession[], socket = "ken") {
  const calls: string[][] = [];
  const by = new Map(sessions.map((s) => [s.id, s]));
  const hist = (p: FakePane) => Math.max(0, p.lines.length - p.rows);
  const info = (p: FakePane, s: FakeSession) => [p.id, p.pid, s.id, hist(p), p.lines.length - 1 - hist(p), p.alt ? 1 : 0, p.historyLimit].join(" ");
  const paneByTarget = (t: string): { p: FakePane; s: FakeSession } | undefined => {
    if (t.startsWith("%")) { for (const s of sessions) if (s.pane.id === t && !s.pane.gone) return { p: s.pane, s }; return undefined; }
    const s = by.get(t.replace(/:$/, ""));
    return s && !s.pane.gone ? { p: s.pane, s } : undefined;
  };
  const exec: TmuxExec = async (args) => {
    calls.push(args);
    const [flag, sock, cmd] = args;
    if (flag !== "-L" || sock !== socket) throw new Error(`no server on ${sock}`);
    const t = args[args.indexOf("-t") + 1];
    switch (cmd) {
      case "list-sessions": return sessions.map((s) => `${s.id}\t${s.name}`).join("\n");
      case "show-options": return `${by.get(t)?.tag ?? ""}\n`;
      case "display-message": {
        const hit = paneByTarget(t);
        if (!hit) throw new Error(`can't find pane: ${t}`);
        return `${info(hit.p, hit.s)}\n`;
      }
      case "capture-pane": {
        const hit = paneByTarget(t);
        if (!hit) throw new Error(`can't find pane: ${t}`);
        const { p } = hit, h = hist(p);
        const si = args.indexOf("-S");
        let from = h;                                            // the visible screen
        if (si >= 0) { const v = args[si + 1]; from = v === "-" ? 0 : Math.max(0, h + Number(v)); }
        const out = p.lines.slice(from);
        if (si < 0) while (out.length < p.rows) out.push("");     // a visible capture is always the full screen
        return `${out.join("\n")}\n`;
      }
      case "send-keys": {
        const hit = paneByTarget(t);
        if (!hit) throw new Error(`can't find pane: ${t}`);
        const p = hit.p;
        if (args.includes("Enter")) {
          if (p.swallowEnter) return "";
          const text = p.typed; p.typed = "";
          p.onEnter?.(text, p);
          if (p.lines[p.lines.length - 1] !== p.prompt) p.lines.push(p.prompt);
          return "";
        }
        const lit = args.slice(args.indexOf("-l") + 1).filter((x) => x !== "--").join("");
        p.typed += lit;
        p.lines[p.lines.length - 1] = `${p.prompt}${p.typed}`;
        return "";
      }
      default: throw new Error(`unexpected ${cmd}`);
    }
  };
  return { exec, calls, sessions, sends: () => calls.filter((c) => c[2] === "send-keys"), reset: () => { calls.length = 0; } };
}
