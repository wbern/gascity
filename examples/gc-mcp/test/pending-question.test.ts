// gcw-0un4k: a session with an open question (an AskUserQuestion dialog) refuses typed text with 409 pending_interaction, and answers only
// respond action "select" with one of its options. gc-mcp called that refusal "could not be confirmed", clipped the reason, and offered no
// documented way to answer the question. These tests hold the remote path: surface the question, answer it with select, then send.
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GcClient, WRITE_OPS } from "../src/gc-client.js";
import { GUIDE } from "../src/guide.js";
import { buildTools, type Deps } from "../src/tools.js";
import { SendMarkers, WRITE_SCOPE, WriteGate } from "../src/writes.js";

const SID = "gc2-5s6gyi";
const SESSIONS = { total: 1, items: [{ id: SID, alias: "crm/designer", template: "crm/designer", state: "active", running: true }] };
const OPTIONS = ["Raise limit to 64 (Recommended)", "Waive code review", "Wait for pipeline fix"];
const QUESTION = { request_id: "tmux-question-5a54fd7bf9e5653d", kind: "question", prompt: "PR #2931 (Satin...) How do you want to ship?", options: OPTIONS };
const APPROVAL = { request_id: "req-approve-1", kind: "approval", prompt: "Run rm -rf build?", options: ["allow", "deny"] };
const conflict = (detail: string) => ({ status: 409, json: { title: "Session State Conflict", status: 409, detail } });

/** A supervisor that behaves like core: typed text is refused while anything is pending, and a question only takes select + one option. */
function supervisor(initial: typeof QUESTION | typeof APPROVAL | null = QUESTION, opts: { stop?: { status: number; json: unknown }; dismiss?: "supported" | "unavailable" } = {}) {
  let pending: any = initial;
  const posts: { path: string; body: any }[] = [];
  const answer = (p: string, body: any): { status: number; json: unknown } => {
    if (p.endsWith("/submit")) {
      if (pending) return conflict(`pending_interaction: pending interaction: ${pending.kind} "${pending.prompt}" (request ${pending.request_id}) is waiting for an answer; respond to it (select one of its options) or answer it in the terminal (gc session attach <session>); text sent now would select one of its options`);
      return { status: 202, json: { request_id: "req-sub", status: "accepted" } };
    }
    if (p.endsWith("/respond")) {
      if (!pending) return conflict("no_pending: no pending interaction");
      if (body.request_id && body.request_id !== pending.request_id) return conflict(`invalid_interaction: pending interaction does not match request: pending ${pending.request_id}, request ${body.request_id}`);
      if (pending.kind === "question" && body.action === "dismiss" && opts.dismiss === "supported") { pending = null; return { status: 202, json: { id: SID, status: "accepted" } }; }
      if (pending.kind === "question" && body.action === "dismiss" && opts.dismiss === "unavailable") return conflict("action_unavailable: this runtime cannot dismiss a question");
      if (pending.kind === "question" && (body.action !== "select" || !pending.options.includes(body.text)))
        return conflict(`invalid_interaction: pending interaction does not match request: interaction action unavailable: a question takes action "select" with one of its options, got action ${JSON.stringify(body.action)}`);
      pending = null;
      return { status: 202, json: { id: SID, status: "accepted" } };
    }
    if (p.endsWith("/stop")) return opts.stop ?? { status: 200, json: { status: "ok", id: SID } };
    return { status: 404, json: { detail: "no route" } };
  };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const p = new URL(url).pathname.replace(/^\/v0\/city\/[^/]+/, "");
    if (String(init?.method) === "POST") {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      posts.push({ path: p, body });
      const r = answer(p, body);
      return new Response(JSON.stringify(r.json), { status: r.status });
    }
    if (p === "/sessions") return Response.json(SESSIONS);
    if (p === `/session/${SID}/pending`) return Response.json({ supported: true, ...(pending ? { pending } : {}) });
    if (p === `/session/${SID}`) return Response.json({ ...SESSIONS.items[0], last_active: new Date().toISOString() });
    return Response.json({});
  }) as unknown as typeof fetch;
  return { fetchImpl, posts, kinds: () => posts.map((x) => x.path.split("/").at(-1)) };
}

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
function gate(sup = supervisor(), journal = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gcmcp-q-"));
  dirs.push(dir);
  const events: any[] = [];
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: sup.fetchImpl });
  const markers = new SendMarkers();
  const g = new WriteGate(gc, { enabled: true, controlDir: dir, ...(journal ? { journalFile: path.join(dir, "journal.json") } : {}) }, (e) => events.push(e), Date.now, markers);
  return { g, gc, markers, events, sup };
}
const W = { client: "Claude (owner client)", principal: "p1", scopes: ["gc:read", WRITE_SCOPE] };

describe("send_to_session to a session waiting on a question (409 pending_interaction)", () => {
  it("says the message was NOT sent, reads the question and its options, and never says 'could not be confirmed'", async () => {
    const { g } = gate();
    const r = await g.submit(W, "crm/designer", "Before deciding, check PR #2931", "follow_up");
    expect(r.structured).toMatchObject({ sent: false, reason: "waiting_for_answer", session: SID, pending: { request_id: QUESTION.request_id, kind: "question", prompt: QUESTION.prompt, options: OPTIONS } });
    expect(r.structured.handle).toBeUndefined();
    expect(r.text).not.toMatch(/could not be confirmed/i);
    expect(r.text).toContain(QUESTION.prompt);
    expect(r.text).toContain("Raise limit to 64 (Recommended), Waive code review or Wait for pipeline fix");
    expect(r.text).toMatch(/was not sent/);
    expect(r.text).toMatch(/respond_to_session/);
  });

  it("after the question is answered with select, the same message is sent again, not returned from the replay cache or the journal", async () => {
    for (const journal of [false, true]) {
      const sup = supervisor();
      const { g } = gate(sup, journal);
      const first = await g.submit(W, "crm/designer", "Ship it once the limit is raised", "default");
      expect(first.structured.reason, `journal=${journal}`).toBe("waiting_for_answer");
      const answered = await g.respond(W, "crm/designer", "select", "Raise limit to 64 (Recommended)", QUESTION.request_id);
      expect(answered.structured.sent).toBe(true);
      const again = await g.submit(W, "crm/designer", "Ship it once the limit is raised", "default");
      expect(again.structured, `journal=${journal}`).toMatchObject({ sent: true });
      expect(again.structured.replayed).toBeUndefined();
      expect(sup.kinds()).toEqual(["submit", "respond", "submit"]);
    }
  });

  it("the audit log records the refusal as not sent", async () => {
    const { g, events } = gate();
    await g.submit(W, "crm/designer", "hello", "default");
    expect(events.at(-1)).toMatchObject({ result: "waiting_for_answer", ok: false });
  });
});

describe("respond_to_session answers a question with select and one of its options", () => {
  it("select + the exact option label is sent with the pending request id when none was given", async () => {
    const sup = supervisor();
    const { g } = gate(sup);
    const r = await g.respond(W, "crm/designer", "select", "Waive code review");
    expect(r.structured).toMatchObject({ sent: true, action: "select" });
    expect(sup.posts.at(-1)).toEqual({ path: `/session/${SID}/respond`, body: { action: "select", text: "Waive code review", request_id: QUESTION.request_id } });
  });

  it("an option label or its number given as the action is answered as select with that option's label", async () => {
    for (const [action, label] of [["Waive code review", "Waive code review"], ["2", "Waive code review"], ["wait for pipeline fix", "Wait for pipeline fix"]]) {
      const sup = supervisor();
      const r = await gate(sup).g.respond(W, "crm/designer", action);
      expect(r.structured, action).toMatchObject({ sent: true });
      expect(sup.posts.at(-1)!.body, action).toEqual({ action: "select", text: label, request_id: QUESTION.request_id });
    }
  });

  it("a word other than select names the option in its text: action waive, text 'Waive code review' is answered as select", async () => {
    const sup = supervisor();
    const r = await gate(sup).g.respond(W, "crm/designer", "waive", "Waive code review");
    expect(r.structured.sent).toBe(true);
    expect(sup.posts.at(-1)!.body).toMatchObject({ action: "select", text: "Waive code review" });
  });

  it("free text that is not an option is refused before sending, with every option spoken in full", async () => {
    const sup = supervisor();
    const r = await gate(sup).g.respond(W, "crm/designer", "other", "Before deciding, check PR #2931 and tell me what the limit protects");
    expect(r.structured).toMatchObject({ sent: false, reason: "action_not_accepted", pending: { options: OPTIONS } });
    expect(r.text).toContain("Raise limit to 64 (Recommended), Waive code review or Wait for pipeline fix");
    expect(r.text).toMatch(/terminal/);
    expect(r.text).not.toMatch(/could not be confirmed/i);
    expect(sup.posts).toEqual([]);
  });

  it("a request id for an older question surfaces the API's refusal in full and the options of the question now open", async () => {
    const sup = supervisor();
    const r = await gate(sup).g.respond(W, "crm/designer", "select", "Waive code review", "tmux-question-older");
    expect(r.structured).toMatchObject({ sent: false, reason: "action_not_accepted", status: 409, pending: { request_id: QUESTION.request_id } });
    expect(r.text).toContain("pending interaction does not match request: pending tmux-question-5a54fd7bf9e5653d, request tmux-question-older");
    expect(r.text).toContain("Waive code review");
    expect(r.text).not.toMatch(/could not be confirmed/i);
  });

  it("nothing pending any more is said plainly and reported as not sent", async () => {
    const sup = supervisor(null);
    const r = await gate(sup).g.respond(W, "crm/designer", "allow");
    expect(r.structured).toMatchObject({ sent: false, reason: "nothing_pending" });
    expect(r.text).toMatch(/not waiting for an answer/);
  });

  it("the approval path is unchanged: allow is sent as allow", async () => {
    const sup = supervisor(APPROVAL);
    const r = await gate(sup).g.respond(W, "crm/designer", "allow", undefined, APPROVAL.request_id);
    expect(r.structured).toMatchObject({ sent: true, action: "allow" });
    expect(sup.posts.at(-1)!.body).toEqual({ action: "allow", request_id: APPROVAL.request_id });
  });

  it("an option label given while an approval is pending is refused: say allow or deny", async () => {
    const sup = supervisor(APPROVAL);
    const r = await gate(sup).g.respond(W, "crm/designer", "Waive code review");
    expect(r.structured).toMatchObject({ sent: false, reason: "bad_action" });
    expect(r.text).toMatch(/allow or deny/);
    expect(sup.posts).toEqual([]);
  });
});

describe("respond_to_session dismiss closes a question without choosing (core gcw-el7gy)", () => {
  it("dismiss is sent to core unchanged, with the open question's request id", async () => {
    const sup = supervisor(QUESTION, { dismiss: "supported" });
    const r = await gate(sup).g.respond(W, "crm/designer", "dismiss");
    expect(r.structured).toMatchObject({ sent: true, action: "dismiss" });
    expect(sup.posts).toEqual([{ path: `/session/${SID}/respond`, body: { action: "dismiss", request_id: QUESTION.request_id } }]);
  });
  it("a supervisor without dismiss (409 invalid_interaction) gets the fallback: use stop_turn or answer an option", async () => {
    const sup = supervisor(QUESTION);
    const r = await gate(sup).g.respond(W, "crm/designer", "dismiss");
    expect(r.structured).toMatchObject({ sent: false, reason: "action_not_accepted", status: 409 });
    expect(r.text).toMatch(/cannot dismiss questions yet; use stop_turn or answer an option/);
    expect(r.text).toContain("Raise limit to 64 (Recommended), Waive code review or Wait for pipeline fix");
    expect(r.text).not.toMatch(/could not be confirmed/i);
  });
  it("409 action_unavailable is reported like action_not_accepted, with the same fallback", async () => {
    const sup = supervisor(QUESTION, { dismiss: "unavailable" });
    const r = await gate(sup).g.respond(W, "crm/designer", "dismiss");
    expect(r.structured).toMatchObject({ sent: false, reason: "action_not_accepted", status: 409 });
    expect(r.text).toMatch(/cannot dismiss questions yet; use stop_turn or answer an option/);
    expect(r.text).toContain("this runtime cannot dismiss a question");
  });
  it("respond_to_session's description says what dismiss does", () => {
    const { g, gc, markers } = gate();
    const respond = buildTools({ gc, mailAgent: "human", now: () => new Date(), writes: g, markers }, W).find((t) => t.name === "respond_to_session")!;
    expect(respond.description).toMatch(/dismiss closes the question without choosing \(like Esc\)/);
    expect(respond.description).toMatch(/accepts messages again/);
  });
});

describe("stop_turn stops what an agent is doing now", () => {
  it("is one fixed POST /session/{id}/stop with an empty body", async () => {
    expect(WRITE_OPS.stop.path).toBe("/session/{id}/stop");
    const sup = supervisor(null);
    const r = await gate(sup).g.stop(W, "crm/designer");
    expect(r.structured).toMatchObject({ sent: true, session: SID, action: "stop" });
    expect(r.text).toMatch(/Stopped what crm slash designer was doing/);
    expect(sup.posts).toEqual([{ path: `/session/${SID}/stop`, body: {} }]);
  });

  it("a runtime that cannot interrupt a turn is reported as not stopped, with the reason", async () => {
    const sup = supervisor(null, { stop: { status: 501, json: { detail: "turn_interrupt_unsupported: runtime cannot interrupt a turn" } } });
    const r = await gate(sup).g.stop(W, "crm/designer");
    expect(r.structured).toMatchObject({ sent: false, reason: "stop_unsupported", status: 501 });
    expect(r.text).not.toMatch(/could not be confirmed/i);
  });
});

describe("the tools say how to answer a question", () => {
  const tools = () => {
    const { g, gc, markers } = gate();
    const d: Deps = { gc, mailAgent: "human", now: () => new Date(), writes: g, markers };
    return buildTools(d, W);
  };
  it("send_to_session names waiting_for_answer and the two-step: answer with respond_to_session select, then send again", () => {
    const send = tools().find((t) => t.name === "send_to_session")!;
    expect(send.description).toMatch(/waiting_for_answer/);
    expect(send.description).toMatch(/respond_to_session/);
  });
  it("respond_to_session documents select + option for questions and allow/deny for approvals", () => {
    const respond = tools().find((t) => t.name === "respond_to_session")!;
    expect(respond.description).toMatch(/question/);
    expect(respond.description).toMatch(/select/);
    expect(respond.description).toMatch(/allow or deny/);
    expect(respond.description).toMatch(/request_id/);
  });
  it("stop_turn is a write tool, distinct from interrupt_now", () => {
    const stop = tools().find((t) => t.name === "stop_turn")!;
    expect(stop.isWrite).toBe(true);
    expect(stop.description).toMatch(/interrupt_now/);
  });
  it("session_state reads the question's options and how to answer them", async () => {
    const state = tools().find((t) => t.name === "session_state")!;
    const r = await state.handler({ session: "crm/designer" });
    expect(r.text).toContain("Raise limit to 64 (Recommended), Waive code review or Wait for pipeline fix");
    expect(r.text).toMatch(/select/);
  });
  it("the communication guide says how to relay a waiting question, and that free text is terminal-only", () => {
    const rules = GUIDE.communication.rules.join(" ");
    expect(rules).toMatch(/waiting_for_answer/);
    expect(rules).toMatch(/respond_to_session/);
    expect(rules).toMatch(/terminal/);
  });
});
