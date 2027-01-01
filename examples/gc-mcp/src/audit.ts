import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensurePrivateDir, saveReason } from "./private-json.js";
import { redactText } from "./redact.js";

export interface AuditEvent {
  kind: "tool" | "auth" | "write";
  client?: string;
  app?: string;      // OAuth client display name (Claude / ChatGPT), never a secret
  tool?: string;
  args?: unknown;
  ok?: boolean;
  ms?: number;
  chars?: number;
  note?: string;
  // tool events: what the request said about its client (metadata only, gcw-i4rq1)
  era?: "modern" | "legacy";
  protocol?: string;
  tasks_declared?: boolean;
  client_name?: string;
  client_version?: string;
  extensions?: string[];
  // write events (Phase 4): who, where, what kind, how long, a short redacted preview, and the outcome
  session?: string;
  intent?: string;
  length?: number;
  preview?: string;
  result?: string;
  target?: string;   // whom a write reaches: session id, mail recipient, sling target (rig-qualified), "mail:<id>"
  rig?: string;
  ref?: string;      // the mail message or bead the write acts on
  template?: string;   // spawn_session: the agent template started
  alias?: string;      // spawn_session: the alias asked for
  request_id?: string; // spawn_session / send_to_session: the supervisor's request id
  code?: string;       // send_to_session: the error code of a request.failed
  command?: string;  // run_command: the redacted command, in full (at most 8000 characters) only on its "started" line, else clipped. Its output is never audited
  reply_source?: string;           // external wait: where the reply text came from (transcript or terminal); never the text itself
  reply_source_fallback?: string;  // why a transcript read fell back to the terminal (a short reason, never text)
  command_sha256?: string;  // run_command: sha256 of the redacted command, to match a clipped line to its "started" line
}

/** A stable, non-secret tag for an OAuth client id: the first 8 hex characters of its SHA-256 (the same tag the tool lines use). */
export const clientTag = (clientId: string): string => crypto.createHash("sha256").update(clientId).digest("hex").slice(0, 8);

// Append-only JSONL, size-rotated (keeps .1 .2 .3). Arguments and notes are redacted and
// clipped; tokens and passphrases are never passed in.
export class AuditLog {
  constructor(private file: string | null, private now: () => Date = () => new Date(), private maxBytes = 5_000_000) {
    if (file) { try { ensurePrivateDir(path.dirname(file)); } catch (e) { this.failed(e); } }
  }
  private failing = false;
  /** One stderr line per failure episode and one when appends work again: an audit failure drops the entry and never changes a tool result. */
  private failed(e: unknown) {
    const code = (e as NodeJS.ErrnoException)?.code;
    this.reason = saveReason(typeof code === "string" ? code : undefined);
    if (this.failing) return;
    this.failing = true;
    console.error(`gc-mcp: audit log is not being written: ${saveReason(typeof code === "string" ? code : undefined)} (${code ?? "EUNKNOWN"}) writing ${this.file ? path.basename(this.file) : "audit"}; entries are dropped until it works again`);
  }
  private rotate() {
    if (!this.file) return;
    try {
      if (fs.statSync(this.file).size < this.maxBytes) return;
    } catch { return; }
    for (let i = 2; i >= 1; i--) { try { fs.renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`); } catch { /* missing */ } }
    fs.renameSync(this.file, `${this.file}.1`);
  }
  /** The last failure's plain reason while entries are being dropped, else undefined. */
  get lastReason(): string | undefined { return this.failing ? this.reason : undefined; }
  private reason = "";
  /** Never throws. True when the line was written, or when no audit file is configured; false when it was dropped. A caller whose line is a precondition (run_command's "started") must not act on false. */
  write(e: AuditEvent): boolean {
    if (!this.file) return true;
    try { this.append(e); if (this.failing) { this.failing = false; console.error("gc-mcp: audit log is written again"); } return true; }
    catch (err) { this.failed(err); return false; }
  }
  private append(e: AuditEvent) {
    if (!this.file) return;
    this.rotate();
    const line = JSON.stringify({ ts: this.now().toISOString(), ...e,
      args: e.args === undefined ? undefined : redactText(JSON.stringify(e.args)).slice(0, 300),
      note: e.note ? redactText(e.note).slice(0, 200) : undefined,
      command: e.command === undefined ? undefined : redactText(e.command),
      // redact BEFORE clipping (a clipped secret can fall under a pattern threshold), one line, first 80 characters only
      preview: e.preview ? redactText(e.preview).replace(/\s+/g, " ").trim().slice(0, 80) : undefined });
    try { fs.appendFileSync(this.file, line + "\n", { mode: 0o600 }); }
    catch (e) {
      // The directory is created at startup and again here: if that first mkdir failed (or the directory was removed), entries land as soon as the fault clears.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      ensurePrivateDir(path.dirname(this.file));
      fs.appendFileSync(this.file, line + "\n", { mode: 0o600 });
    }
  }
}
