// Append-only JSONL audit log, size-rotated (keeps .1 .2 .3). Arguments and
// notes are redacted and clipped; tokens and passphrases are never passed in.
import fs from "node:fs";
import path from "node:path";
import { redactText } from "./redact.js";

/** One audit record. */
export interface AuditEvent {
  kind: "tool" | "auth";
  /** A short hash of the OAuth client id, never the id itself. */
  client?: string;
  /** OAuth client display name, never a secret. */
  app?: string;
  tool?: string;
  args?: unknown;
  ok?: boolean;
  ms?: number;
  chars?: number;
  note?: string;
}

/** The audit log. A null file disables it. */
export class AuditLog {
  private warned = false;

  constructor(
    private readonly file: string | null,
    private readonly now: () => Date = () => new Date(),
    private readonly maxBytes = 5_000_000,
  ) {
    if (file) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  }

  /** Append one record. Never throws: a failed write is reported once on stderr. */
  write(e: AuditEvent): void {
    if (!this.file) return;
    try {
      this.rotate(this.file);
      const line = JSON.stringify({
        ts: this.now().toISOString(),
        ...e,
        args: e.args === undefined ? undefined : redactText(JSON.stringify(e.args)).slice(0, 300),
        note: e.note ? redactText(e.note).slice(0, 200) : undefined,
      });
      fs.appendFileSync(this.file, line + "\n", { mode: 0o600 });
      this.warned = false;
    } catch (err) {
      if (!this.warned) console.error(`gc-mcp: audit log write failed: ${(err as Error).message}`);
      this.warned = true;
    }
  }

  private rotate(file: string): void {
    try {
      if (fs.statSync(file).size < this.maxBytes) return;
    } catch {
      return;
    }
    for (let i = 2; i >= 1; i--) {
      try {
        fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`);
      } catch {
        // Not there yet.
      }
    }
    fs.renameSync(file, `${file}.1`);
  }
}
