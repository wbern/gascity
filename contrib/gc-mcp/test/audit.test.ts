import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditLog } from "../src/audit.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-audit-"));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AuditLog", () => {
  it("rotates by size and keeps a bounded number of files", () => {
    const dir = tmp();
    const a = new AuditLog(path.join(dir, "a.jsonl"), () => new Date(0), 400);
    for (let i = 0; i < 60; i++) a.write({ kind: "auth", note: "x".repeat(40) });
    expect(fs.readdirSync(dir).sort()).toEqual(["a.jsonl", "a.jsonl.1", "a.jsonl.2", "a.jsonl.3"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("redacts secrets in arguments and notes", () => {
    const dir = tmp();
    const f = path.join(dir, "a.jsonl");
    new AuditLog(f).write({
      kind: "tool",
      args: { q: "Bearer abcdefghijklmnop1234567890" },
      note: "password=hunter2hunter2",
    });
    const s = fs.readFileSync(f, "utf8");
    expect(s).not.toContain("abcdefghijklmnop1234567890");
    expect(s).not.toContain("hunter2hunter2");
    expect((fs.statSync(f).mode & 0o777).toString(8)).toBe("600");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is a no-op without a file", () => {
    expect(() => new AuditLog(null).write({ kind: "auth", note: "x" })).not.toThrow();
  });

  it("never throws when the log cannot be written, and warns once on stderr", () => {
    const dir = tmp();
    const f = path.join(dir, "logs", "a.jsonl");
    const log = new AuditLog(f);
    // Replace the log's directory with a file: every append now fails.
    fs.rmSync(path.dirname(f), { recursive: true, force: true });
    fs.writeFileSync(path.dirname(f), "");
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => {
      log.write({ kind: "auth", note: "one" });
      log.write({ kind: "auth", note: "two" });
    }).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/audit log write failed/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
