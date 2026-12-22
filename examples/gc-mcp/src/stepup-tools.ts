// The three step-up tools a gc:write token sees when GC_MCP_STEPUP_TOTP=1: unlock(code), lock_now(), unlock_status().
import { z } from "zod";
import type { ToolDef } from "./tools.js";
import { WRITE_SCOPE, type WriteCtx } from "./writes.js";
import type { Caller, StepUp, UnlockRefusal, UnlockStatus } from "./stepup.js";

const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

/** "30 minutes", "4 hours", "1 hour", "90 minutes": whole hours when exact, else minutes rounded up. */
export function spokenDuration(seconds: number): string {
  if (seconds >= 3600 && seconds % 3600 === 0) { const h = seconds / 3600; return `${h} hour${h === 1 ? "" : "s"}`; }
  const m = Math.max(1, Math.ceil(seconds / 60));
  return `${m} minute${m === 1 ? "" : "s"}`;
}

/** Appended to every write tool's description while step-up is on: ask for the code BEFORE a write fails on the lock. */
export const LOCKED_WRITE_HINT = " Locked? Check unlock_status before retrying.";

/** One line saying whether this caller's writes are locked, for read answers (briefing, city_status, list_sessions, city_guide) to carry. Only when step-up is on and the token
 *  can write at all; checking does not keep it unlocked. */
export function unlockState(stepup: StepUp | undefined, who: WriteCtx | undefined): { line: string; status: UnlockStatus } | undefined {
  if (!stepup || !who?.scopes.includes(WRITE_SCOPE)) return undefined;
  const status = stepup.status({ principal: who.principal ?? "", fam: who.fam ?? "" });
  const line = status.state === "unlocked" ? `Writes unlocked, ${spokenDuration(status.idle_remaining_s)} idle left.`
    : "Writes are locked; say unlock and your 6-digit code before asking for a change.";
  return { line, status };
}

const REFUSED: Record<UnlockRefusal, (blockedS: number) => string> = {
  bad_input: () => "Say the 6 digits your authenticator shows.",
  bad_code: () => "That code was not accepted. Say the code your authenticator shows now.",
  replay: () => "That code was already used. Wait for the next code and say it again.",
  locked_out: (s) => `Too many wrong codes. Unlocking is blocked for ${spokenDuration(s)}.`,
  no_family: () => "This connection cannot be unlocked. Reconnect the app and try again.",
};

export function buildStepUpTools(stepup: StepUp, who: WriteCtx): ToolDef[] {
  const caller: Caller = { principal: who.principal ?? "", fam: who.fam ?? "", app: who.client };
  const idle = spokenDuration(stepup.idleMs / 1000), max = spokenDuration(stepup.maxMs / 1000);
  return [
    {
      name: "unlock", title: "Unlock changes with the owner's code", secretArgs: true,
      description: `Use when the person says unlock and a 6-digit code. Unlocks sending and other changes for this app only, until ${idle} pass without a change or ${max} after unlocking. Pass the digits exactly as said. Confirm the unlock only if the result has unlocked:true. If no result comes back, say you got no unlock result from Gas City and call unlock_status to check. Ask for another code only if unlock_status shows locked. Never guess why a result is missing or reuse a code.`,
      inputShape: { code: z.string().min(1).max(16) },
      annotations: { destructiveHint: false, openWorldHint: false, idempotentHint: false },
      handler: async (a) => {
        const r = stepup.unlock(caller, String(a.code));
        if (r.ok) return { text: `Unlocked for this app. It locks again after ${idle} without a change, and after ${max} at most.`, structured: { unlocked: true, idle_remaining_s: r.idle_remaining_s, hard_remaining_s: r.hard_remaining_s } };
        return { text: REFUSED[r.reason](r.unlock_blocked_s), structured: { unlocked: false, reason: r.reason, unlock_blocked_s: r.unlock_blocked_s } };
      },
    },
    {
      name: "lock_now", title: "Lock changes now",
      description: "Use when the person says lock, lock now or lock it. Locks changes for every connected app at once; reading still works.",
      inputShape: {},
      annotations: { destructiveHint: false, openWorldHint: false, idempotentHint: true },
      handler: async () => {
        const n = stepup.lockNow(caller);
        return { text: "Locked. Every app needs a new code before it can make changes.", structured: { locked: true, closed: n } };
      },
    },
    {
      name: "unlock_status", title: "Are changes unlocked",
      description: "Use when the person asks whether changes are unlocked, or how long is left. Checking does not keep it unlocked.",
      inputShape: {}, annotations: RO,
      handler: async () => {
        const st = stepup.status(caller);
        const blocked = st.unlock_blocked_s ? ` Unlocking is blocked for ${spokenDuration(st.unlock_blocked_s)} after too many wrong codes.` : "";
        const text = st.state === "unlocked"
          ? `Unlocked. It locks after ${spokenDuration(st.idle_remaining_s)} without a change, ${spokenDuration(st.hard_remaining_s)} at most.${blocked}`
          : `Locked.${blocked}`;
        return { text, structured: { ...st } };
      },
    },
  ];
}
