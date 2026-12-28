// Switches that used to turn a default-on tool feature off and are now always on, because a tool definition must not depend on a setting (item 9: a
// client's "Always allow" is keyed on the definition). The refusal is permanent, or lasts until the ADR-0014 config-file move: if this check were
// deleted, a host that still sets one to 0 would silently get the feature it asked to turn off, which is the outcome the refusal exists to prevent.

/** The retired names and what each controlled, as the refusal says it. */
export const RETIRED_FLAGS = {
  GC_MCP_CHAT_READS: "chat-sized pages (mode, max_chars) on latest_reply, read_more and read_session",
  GC_MCP_WAIT_DEFAULT_10S: "wait_for_reply's 10 s default wait",
  GC_MCP_REPLY_WORDS: "send_to_session's reply_words",
  GC_MCP_ANYTHING_BACK: "latest_reply's and wait_for_reply's answer over all open sends (cursor)",
  GC_MCP_SEND_WAIT: "send_to_session's wait",
  GC_MCP_VOICE_LINE: "send_to_session's voice",
  GC_MCP_MAIL_NOTIFY: "mail_send's and mail_reply's notify and dedup",
} as const satisfies Record<string, string>;

export interface RetiredFlagReport {
  /** Set to 1: harmless, said once so the operator removes it. */
  notes: string[];
  /** Set to 0 or to anything else: the start must be refused. Every offender is listed, so one start reports them all. */
  refusals: string[];
}

/** Checks every retired name in one pass. Unset and empty are fine, 1 is noted, everything else refuses. */
export function checkRetiredFlags(env: NodeJS.ProcessEnv): RetiredFlagReport {
  const report: RetiredFlagReport = { notes: [], refusals: [] };
  for (const [name, controlled] of Object.entries(RETIRED_FLAGS)) {
    const v = env[name];
    if (v === undefined || v === "") continue;
    if (v === "1") report.notes.push(`${name} is retired and always on; remove it`);
    else if (v === "0") report.refusals.push(`${name}=0 is no longer supported: ${controlled} is always on`);
    else report.refusals.push(`${name} is retired and always on, and must be unset or 1, got ${JSON.stringify(v).slice(0, 20)}`);
  }
  return report;
}
