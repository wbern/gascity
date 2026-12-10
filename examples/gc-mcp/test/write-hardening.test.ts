// Write-side hardening (bead gcw-0vz84): domain-write switch, session lists on mail recipients and sling targets,
// per-client write buckets, audit client id + target, provenance prefix, write-tool annotations.
import { describe, it, expect } from "vitest";
import { GcClient } from "../src/gc-client.js";
import { WriteGate, WRITE_SCOPE, type WriteConfig } from "../src/writes.js";
import { buildTools, type Deps } from "../src/tools.js";

const DOMAIN = ["mail_send", "mail_reply", "mail_mark_read", "bead_create", "bead_sling"] as const;
const ARGS: Record<(typeof DOMAIN)[number], Record<string, unknown>> = {
  mail_send: { to: "crm/steve", subject: "Hi", body: "Hello there" },
  mail_reply: { id: "m1", body: "Yes please" },
  mail_mark_read: { id: "m1" },
  bead_create: { title: "A task", rig: "gas-city-wbern", description: "Do the thing" },
  bead_sling: { target: "polecat", bead: "b1", rig: "gas-city-wbern" },
};
const SESS = [
  { id: "gc2-wisp-www", alias: "claude-william", template: "claude-william", state: "active", running: true },
  { id: "gc2-wisp-ste", alias: "steve", template: "crm/steve", state: "active", running: true },
];

interface Post { path: string; body: any }
function setup(cfg: Partial<WriteConfig> = {}, opts: { mailFrom?: string; mailGet?: "fail" } = {}) {
  const posts: Post[] = [], gets: string[] = [], audit: any[] = [];
  const fetchImpl = (async (u: string, o: RequestInit) => {
    const p = new URL(u).pathname.replace(/^\/v0\/city\/[^/]+/, "");
    if (o?.method === "POST") { posts.push({ path: p, body: JSON.parse(String(o.body)) }); return new Response(JSON.stringify({ id: "created-1", status: "accepted", request_id: "r1" }), { status: 202 }); }
    gets.push(p);
    if (p === "/sessions") return new Response(JSON.stringify({ items: SESS, total: SESS.length }), { status: 200 });
    if (/^\/mail\/[^/]+$/.test(p)) {
      if (opts.mailGet === "fail") return new Response("{}", { status: 500 });
      return new Response(JSON.stringify({ id: p.split("/")[2], from: opts.mailFrom ?? "crm/steve", to: "human", subject: "s", body: "b" }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as unknown as typeof fetch;
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "c", fetchImpl });
  const gate = new WriteGate(gc, { enabled: true, ...cfg }, (e) => audit.push(e));
  const deps: Deps = { gc, writes: gate, mailAgent: "human", now: () => new Date() };
  const who = { client: "ChatGPT (owner client)", principal: "oauth-client-chatgpt", scopes: ["gc:read", WRITE_SCOPE] };
  const tool = (name: string, w = who) => buildTools(deps, w).find((t) => t.name === name);
  const call = async (name: (typeof DOMAIN)[number], args: Record<string, unknown> = ARGS[name], w = who) => {
    const { id, ...body } = args as any;
    return gate.operation(w, name, id === undefined ? "city" : String(id), body);
  };
  return { posts, gets, audit, gate, deps, who, tool, call };
}

describe("(a) GC_MCP_DOMAIN_WRITES switch", () => {
  it("is on by default: every domain write tool is listed and sends", async () => {
    const s = setup();
    for (const name of DOMAIN) {
      expect(s.tool(name), name).toBeDefined();
      expect((await s.call(name)).structured.sent, name).toBe(true);
    }
    expect(s.posts).toHaveLength(DOMAIN.length);
  });
  it("off: refuses every domain write tool with a structured reason, sends nothing, and keeps session writes working", async () => {
    const s = setup({ domainWrites: false });
    for (const name of DOMAIN) {
      const r = await s.call(name);
      expect(r.structured, name).toMatchObject({ sent: false, reason: "domain_writes_disabled" });
      expect(r.text, name).toMatch(/mail and bead actions are switched off/i);
      expect(s.tool(name), name).toBeUndefined();
    }
    expect(s.posts).toHaveLength(0);
    expect(s.audit.filter((e) => e.result === "domain_writes_disabled")).toHaveLength(DOMAIN.length);
    expect(s.tool("send_to_session")).toBeDefined();
    expect((await s.gate.submit(s.who, "steve", "hello")).structured.sent).toBe(true);
  });
});

describe("(a) the session write lists also guard mail recipients and sling targets", () => {
  it("mail_send to a recipient outside the allow list is refused; inside it succeeds", async () => {
    const s = setup({ allow: ["crm/*"] });
    const out = await s.call("mail_send", { to: "mayor", subject: "Hi" });
    expect(out.structured).toMatchObject({ sent: false, reason: "not_in_allow_list" });
    expect(out.text).toBe("mayor is not on the write allow list, so nothing was sent.");
    expect(s.posts).toHaveLength(0);
    expect((await s.call("mail_send", { to: "crm/steve", subject: "Hi" })).structured.sent).toBe(true);
    expect(s.posts).toHaveLength(1);
  });
  it("the rig-qualified name also counts: allow gas-city-wbern/* permits to=architect in rig gas-city-wbern", async () => {
    const s = setup({ allow: ["gas-city-wbern/*"] });
    expect((await s.call("mail_send", { to: "architect", rig: "gas-city-wbern", subject: "Hi" })).structured.sent).toBe(true);
    expect((await s.call("mail_send", { to: "architect", subject: "Hi" })).structured.reason).toBe("not_in_allow_list");
  });
  it("deny wins over allow for mail recipients", async () => {
    const s = setup({ allow: ["crm/*"], deny: ["crm/steve"] });
    const out = await s.call("mail_send", { to: "crm/steve", subject: "Hi" });
    expect(out.structured).toMatchObject({ sent: false, reason: "denied_session" });
    expect(out.text).toBe("crm/steve is on the do-not-write list, so nothing was sent.");
    expect(s.posts).toHaveLength(0);
  });
  it("mail_reply checks the original sender (looked up only when a list is configured) and fails closed", async () => {
    const open = setup();
    expect((await open.call("mail_reply")).structured.sent).toBe(true);
    expect(open.gets).toEqual([]);                                             // no lists: no extra lookup, today's behaviour
    const ok = setup({ allow: ["crm/*"] }, { mailFrom: "crm/steve" });
    expect((await ok.call("mail_reply")).structured.sent).toBe(true);
    expect(ok.gets).toEqual(["/mail/m1"]);
    const no = setup({ allow: ["crm/*"] }, { mailFrom: "mayor" });
    expect((await no.call("mail_reply")).structured).toMatchObject({ sent: false, reason: "not_in_allow_list" });
    const down = setup({ deny: ["mayor"] }, { mailGet: "fail" });
    expect((await down.call("mail_reply")).structured).toMatchObject({ sent: false, reason: "recipient_unknown" });
    expect([...no.posts, ...down.posts]).toHaveLength(0);
  });
  it("bead_sling to a non-allowed target is refused; an allowed one (bare or rig-qualified) is sent", async () => {
    const s = setup({ allow: ["gas-city-wbern/polecat", "reviewer"] });
    const out = await s.call("bead_sling", { target: "deployer", bead: "b1", rig: "gas-city-infra" });
    expect(out.structured).toMatchObject({ sent: false, reason: "not_in_allow_list" });
    expect(out.text).toBe("gas-city-infra/deployer is not on the write allow list, so nothing was sent.");
    expect((await s.call("bead_sling", { target: "polecat", bead: "b1", rig: "gas-city-wbern" })).structured.sent).toBe(true);
    expect((await s.call("bead_sling", { target: "reviewer", bead: "b2", rig: "gas-city-wbern" })).structured.sent).toBe(true);
    const d = setup({ deny: ["*/deployer"] });
    expect((await d.call("bead_sling", { target: "deployer", bead: "b1", rig: "gas-city-infra" })).structured.reason).toBe("denied_session");
    expect(s.posts).toHaveLength(2);
    expect(d.posts).toHaveLength(0);
  });
  it("bead_create and mail_mark_read have no recipient, so a list does not block them", async () => {
    const s = setup({ allow: ["nobody"] });
    expect((await s.call("bead_create")).structured.sent).toBe(true);
    expect((await s.call("mail_mark_read")).structured.sent).toBe(true);
  });
});

describe("(g) per-client write buckets inside a global outer cap", () => {
  const A = { client: "Claude (owner client)", principal: "oauth-a", scopes: ["gc:read", WRITE_SCOPE] };
  const B = { client: "Some registered app", principal: "oauth-b", scopes: ["gc:read", WRITE_SCOPE] };
  const mail = (s: ReturnType<typeof setup>, who: typeof A, n: number) => s.gate.operation(who, "mail_send", "city", { to: "crm/steve", subject: `s${n}` });
  it("one client exhausting its bucket does not block another", async () => {
    const s = setup({ perMinute: 2 });
    for (const n of [1, 2]) expect((await mail(s, B, n)).structured.sent).toBe(true);
    const r = await mail(s, B, 3);
    expect(r.structured).toMatchObject({ sent: false, reason: "rate_limited", limit: "client" });
    expect((await mail(s, A, 1)).structured.sent).toBe(true);                    // the owner is not starved
    expect((await s.gate.submit(A, "steve", "hello")).structured.sent).toBe(true); // session writes share the per-client bucket
    expect((await mail(s, A, 2)).structured).toMatchObject({ reason: "rate_limited", limit: "client" });
  });
  it("the global cap stays an outer bound across clients, and a global refusal spends nothing", async () => {
    const s = setup({ perMinute: 2, globalPerMinute: 3 });
    for (const n of [1, 2]) expect((await mail(s, B, n)).structured.sent).toBe(true);
    expect((await mail(s, A, 1)).structured.sent).toBe(true);
    const r = await mail(s, A, 2);
    expect(r.structured).toMatchObject({ sent: false, reason: "rate_limited", limit: "global" });
    expect(s.posts).toHaveLength(3);
  });
  it("defaults: a single client still gets 20 a minute; the global default allows three clients that many", async () => {
    const s = setup();
    for (let n = 0; n < 20; n++) expect((await mail(s, A, n)).structured.sent, `write ${n}`).toBe(true);
    expect((await mail(s, A, 20)).structured.reason).toBe("rate_limited");
    for (let n = 0; n < 20; n++) expect((await mail(s, B, n)).structured.sent, `B write ${n}`).toBe(true);
  });
  it("clients with the same display name but different OAuth ids get separate buckets", async () => {
    const s = setup({ perMinute: 1 });
    expect((await mail(s, { ...A, client: "ChatGPT" }, 1)).structured.sent).toBe(true);
    expect((await mail(s, { ...B, client: "ChatGPT" }, 1)).structured.sent).toBe(true);
  });
});
