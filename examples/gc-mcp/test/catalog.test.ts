// The skills catalog tools (gcw-62llz S2): list_skills, read_skill and agent_info over the supervisor's skills catalog and agent read.
// GC_MCP_CATALOG (deps.catalog) is ON unless false; false lists none of the three. The tools/list digest with it off is held in
// test/stepup-flag-off.test.ts.
import { describe, it, expect } from "vitest";
import { GcClient, GcError } from "../src/gc-client.js";
import { buildTools, type Deps } from "../src/tools.js";
import { clean } from "../src/text.js";
import { SPOKEN_MAX, UNTRUSTED_MARK } from "../src/voice.js";

const CATALOG_TOOLS = ["list_skills", "read_skill", "agent_info"];
const SKILLS = {
  total: 4, partial: false,
  items: [
    { name: "core.gc-work", description: "Finding, claiming and closing work items", origin: "core", scope: "city", path: "gc-work", agents: ["helper", "rig-a/builder"] },
    { name: "deploy-notes", description: "How this city deploys", origin: "city", scope: "city", path: "deploy-notes", agents: ["rig-a/builder"] },
    { name: "local-tricks", origin: "agent", scope: "agent:helper", path: "local-tricks", agents: ["helper"] },
    { name: "local-tricks", description: "Builder's own notes", origin: "agent", scope: "agent:rig-a/builder", path: "local-tricks", agents: ["rig-a/builder"] },
  ],
};
const AGENTS = {
  total: 2,
  items: [
    { name: "helper", state: "idle", running: true, available: true, suspended: false, pack_derived: false },
    { name: "rig-a/builder", pool: "rig-a/builder", state: "working", running: true, available: true, suspended: false, pack_derived: false },
  ],
};
const BUILDER = {
  name: "rig-a/builder", display_name: "builder", description: "Implements refined stories in rig-a", provider: "claude", model: "opus", pack: "core", rig: "rig-a",
  state: "working", running: true, available: true, suspended: false, pack_derived: false, active_bead: "gcw-12345", activity: "working",
  skills: ["core.gc-work", "deploy-notes", "local-tricks"], prompt_template: "agents/builder/prompt.template.md", last_output: "secret stuff the tool must not echo",
  session: { name: "s-builder-1", attached: false },
};
// GET /sessions as the city sends it: the alias lives on the session, never on the agent record.
const SESSIONS = {
  total: 2,
  items: [
    { id: "gc-s1", session_name: "s-builder-1", alias: "", template: "rig-a/builder", agent_name: "rig-a/builder", state: "active", running: true, attached: false },
    { id: "gc-s2", session_name: "s-helper-1", alias: "", template: "helper", agent_name: "helper", state: "active", running: true, attached: false },
  ],
};
const SKILL_MD = "---\nname: deploy-notes\ndescription: How this city deploys\n---\n\n# Deploy notes\n\nUse `make deploy`. Never paste token: ghp_abcdefghijklmnopqrstuvwxyz0123456789 here.\n";
const skillDetail = (over: Record<string, unknown> = {}) => ({
  name: "deploy-notes", description: "How this city deploys", origin: "city", scope: "city", path: "deploy-notes", file: "SKILL.md", content: SKILL_MD,
  truncated: false, files: ["SKILL.md", "refs/checklist.md"], files_truncated: false, ...over,
});

type Reply = { status?: number; body: unknown };
type Route = (path: string, q: URLSearchParams) => Reply | undefined;
function fixture(route: Route = () => undefined, deps: Partial<Deps> = {}) {
  const calls: string[] = [];
  const gc = new GcClient({ baseUrl: "http://127.0.0.1:1", city: "gc2", fetchImpl: (async (url: string) => {
    const u = new URL(url);
    const p = u.pathname.replace("/v0/city/gc2", "");
    calls.push(p + u.search);
    const r = route(p, u.searchParams)
      ?? (p === "/agents" ? { body: AGENTS }
        : p === "/skills" ? { body: SKILLS }
        : p === "/sessions" ? { body: SESSIONS }
        : p === "/agent/rig-a/builder" ? { body: BUILDER }
        : p === "/agent/helper" ? { body: { ...AGENTS.items[0], skills: null } }
        : p === "/skill/deploy-notes" ? { body: skillDetail() }
        : p === "/bead/gcw-12345" ? { body: { id: "gcw-12345", title: "Ship the release checklist" } }
        : { status: 404, body: { detail: "nope", code: "not-found" } });
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as unknown as typeof fetch });
  const d: Deps = { gc, mailAgent: "human", now: () => new Date("2026-12-19T12:00:00Z"), ...deps };
  const tool = (name: string) => buildTools(d, { client: "c", scopes: ["gc:read"] }).find((t) => t.name === name)!;
  return { calls, tool, d };
}
const problem = (status: number, code: string, detail: string): Reply => ({ status, body: { title: "x", status, detail, code, type: `urn:gascity:error:${code}` } });
const spoken = (s: string) => expect(s.length).toBeLessThanOrEqual(SPOKEN_MAX);

describe("GC_MCP_CATALOG switch", () => {
  it("on by default: the three tools are listed, read-only, with descriptions of at most 420 characters", () => {
    const { tool } = fixture();
    for (const n of CATALOG_TOOLS) {
      const t = tool(n);
      expect(t, n).toBeDefined();
      expect(t.annotations).toMatchObject({ readOnlyHint: true });
      expect(t.description.length, n).toBeLessThanOrEqual(420);
    }
  });
  it("off: none of them is listed", () => {
    const { d } = fixture(undefined, { catalog: false });
    const names = buildTools(d, { client: "c", scopes: ["gc:read"] }).map((t) => t.name);
    for (const n of CATALOG_TOOLS) expect(names).not.toContain(n);
  });
});

describe("GcError carries the problem code", () => {
  it("reads code from a problem body", async () => {
    const { d } = fixture((p) => (p === "/skill/x" ? problem(409, "ambiguous-reference", "skill x exists in scopes a, b; pass scope") : undefined));
    const e = await d.gc.get("/skill/x").catch((x) => x);
    expect(e).toBeInstanceOf(GcError);
    expect(e).toMatchObject({ status: 409, code: "ambiguous-reference" });
  });
});

describe("list_skills", () => {
  it("names how many skills there are and a few of them; structured passes every row through", async () => {
    const { tool, calls } = fixture();
    const r = await tool("list_skills").handler({});
    spoken(r.text);
    expect(r.text).toMatch(/^4 skills/);
    expect(r.text).toContain("core.gc-work");
    expect(calls).toContain("/skills");
    const s = r.structured as any;
    expect(s).toMatchObject({ total: 4, partial: false, hidden_agents: 0, hidden_skills: 0 });
    expect(s.items).toHaveLength(4);
    expect(s.items[0]).toEqual({ name: "core.gc-work", description: "Finding, claiming and closing work items", origin: "core", scope: "city", agents: ["helper", "rig-a/builder"] });
  });
  it("with agent: resolves a spoken part of its name and lists what it receives", async () => {
    const { tool, calls } = fixture();
    const r = await tool("list_skills").handler({ agent: "builder" });
    spoken(r.text);
    expect(calls).toContain("/skills?agent=rig-a%2Fbuilder");
    expect(r.text).toMatch(/for rig a builder/);
    expect((r.structured as any).agent).toBe("rig-a/builder");
  });
  it("a partial catalog is said, and its errors are passed through", async () => {
    const { tool } = fixture((p) => (p === "/skills" ? { body: { ...SKILLS, partial: true, partial_errors: ["pack extra: unreadable"] } } : undefined));
    const r = await tool("list_skills").handler({});
    spoken(r.text);
    expect(r.text).toMatch(/incomplete/i);
    expect(r.structured).toMatchObject({ partial: true, partial_errors: ["pack extra: unreadable"] });
  });
  it("an unknown agent is said, and the catalog is not read", async () => {
    const { tool, calls } = fixture();
    const r = await tool("list_skills").handler({ agent: "nobody" });
    spoken(r.text);
    expect(r.text).toMatch(/no agent matches/i);
    expect(r.structured).toMatchObject({ found: false });
    expect(calls.some((c) => c.startsWith("/skills"))).toBe(false);
  });
  it("an agent the catalog does not know (404 agent-not-found) is said as such", async () => {
    const { tool } = fixture((p) => (p === "/skills" ? problem(404, "agent-not-found", "agent helper not found") : undefined));
    const r = await tool("list_skills").handler({ agent: "helper" });
    spoken(r.text);
    expect(r.text).toMatch(/no agent named helper/i);
    expect(r.structured).toMatchObject({ found: false, reason: "agent_not_found" });
  });
  it("a protected agent is refused like a session read, and the catalog is not read for it", async () => {
    const { tool, calls } = fixture(undefined, { readDeny: ["rig-a/*"] });
    const r = await tool("list_skills").handler({ agent: "builder" });
    spoken(r.text);
    expect(r.text).toMatch(/protected list/);
    expect(r.structured).toMatchObject({ allowed: false, reason: "denied_session" });
    expect(calls.some((c) => c.startsWith("/skills"))).toBe(false);
  });
  it("without agent, a protected agent's private skills and name are hidden and counted, never silently", async () => {
    const { tool } = fixture(undefined, { readDeny: ["rig-a/*"] });
    const r = await tool("list_skills").handler({});
    spoken(r.text);
    const s = r.structured as any;
    expect(s.items).toHaveLength(3);
    expect(s).toMatchObject({ total: 4, hidden_skills: 1, hidden_agents: 1 });
    expect(JSON.stringify(s.items)).not.toContain("rig-a/builder");
    expect(r.text).toMatch(/hidden/);
  });
});

describe("read_skill", () => {
  it("voice: a spoken page of SKILL.md, labelled untrusted, redacted, with files and a continuation", async () => {
    const { tool, calls } = fixture();
    const r = await tool("read_skill").handler({ name: "deploy-notes" });
    spoken(r.text);
    expect(calls).toContain("/skill/deploy-notes");
    expect(r.text).toContain(UNTRUSTED_MARK);
    expect(JSON.stringify(r)).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    const s = r.structured as any;
    expect(s).toMatchObject({ found: true, untrusted: true, name: "deploy-notes", scope: "city", origin: "city", file: "SKILL.md", files: ["SKILL.md", "refs/checklist.md"], truncated: false, files_truncated: false, offset: 0 });
    expect(s.content_id).toMatch(/^[a-f0-9]{12}$/);
    if (!s.done) expect(s.continue_read).toMatchObject({ tool: "read_skill", arguments: { name: "deploy-notes", scope: "city", offset: s.next_offset, content_id: s.content_id } });
  });
  it("chat pages cover the redacted file exactly, keep its markdown lines, and each stays within max_chars", async () => {
    const body = Array.from({ length: 60 }, (_, i) => `## Step ${i}\n\n- run the check number ${i}\n- then write it down in the log\n`).join("\n");
    const content = "---\nname: big\n---\n\n" + body + "\nBearer abcdefghijklmnop1234567890 end.\n";
    const { tool } = fixture((p) => (p === "/skill/big" ? { body: skillDetail({ name: "big", path: "big", content }) } : undefined));
    let args: Record<string, unknown> = { name: "big", mode: "chat", max_chars: 600 };
    const pages: string[] = [];
    for (let i = 0; i < 100; i++) {
      const r = await tool("read_skill").handler(args);
      const s = r.structured as any;
      expect(s.page.length).toBeLessThanOrEqual(600);
      expect(r.text).toContain(UNTRUSTED_MARK);
      pages.push(s.page);
      if (s.done) break;
      args = s.continue_read.arguments;
      expect(args).toMatchObject({ mode: "chat", max_chars: 600 });
    }
    const joined = pages.join("");
    expect(joined).not.toContain("abcdefghijklmnop1234567890");
    expect(joined).toBe(content.replace("Bearer abcdefghijklmnop1234567890", "[redacted]"));
    expect(pages.length).toBeGreaterThan(3);
    expect(pages[1]).toContain("\n## Step");
  });
  it("a secret across a chat page boundary is redacted as a whole, never left in two halves", async () => {
    const content = "w".repeat(184) + "-ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD tail\n";
    const { tool } = fixture((p) => (p === "/skill/edge" ? { body: skillDetail({ name: "edge", path: "edge", content }) } : undefined));
    let args: Record<string, unknown> = { name: "edge", mode: "chat", max_chars: 200 };
    const pages: string[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await tool("read_skill").handler(args);
      pages.push((r.structured as any).page);
      if ((r.structured as any).done) break;
      args = (r.structured as any).continue_read.arguments;
    }
    expect(pages.join("")).not.toMatch(/abcdefghijk|lmnopqrstuvwxyz/);
    expect(pages.join("")).toContain("[redacted]");
  });
  it("voice pages cover the cleaned file, in order, at spoken length", async () => {
    const content = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} says one thing.`).join("\n");
    const { tool } = fixture((p) => (p === "/skill/long" ? { body: skillDetail({ name: "long", path: "long", content }) } : undefined));
    let args: Record<string, unknown> = { name: "long" };
    const pages: string[] = [];
    for (let i = 0; i < 100; i++) {
      const r = await tool("read_skill").handler(args);
      spoken(r.text);
      const s = r.structured as any;
      pages.push(s.page);
      if (s.done) break;
      args = s.continue_read.arguments;
    }
    expect(pages.join(" ")).toBe(clean(content));
  });
  it("an offset past the end says so", async () => {
    const { tool } = fixture();
    const r = await tool("read_skill").handler({ name: "deploy-notes", offset: 100_000 });
    spoken(r.text);
    expect(r.structured).toMatchObject({ found: true, done: true });
    expect(r.text).toMatch(/end of/i);
  });
  it("a changed file between pages is said, never spliced", async () => {
    const { tool } = fixture();
    const r = await tool("read_skill").handler({ name: "deploy-notes", offset: 20, content_id: "000000000000" });
    spoken(r.text);
    expect(r.structured).toMatchObject({ found: true, changed: true, reason: "content_changed" });
    expect((r.structured as any).page).toBeUndefined();
  });
  it("file and scope are passed through, and the file read is named", async () => {
    const { tool, calls } = fixture((p, q) => (p === "/skill/deploy-notes" && q.get("file") ? { body: skillDetail({ file: q.get("file"), content: "- [ ] tests\n- [ ] notes\n" }) } : undefined));
    const r = await tool("read_skill").handler({ name: "deploy-notes", scope: "city", file: "refs/checklist.md" });
    expect(calls).toContain("/skill/deploy-notes?scope=city&file=refs%2Fchecklist.md");
    expect(r.structured).toMatchObject({ file: "refs/checklist.md", done: true });
    expect(r.text).toContain("refs/checklist.md");
  });
  it("a truncated file says it holds only the start", async () => {
    const { tool } = fixture((p) => (p === "/skill/deploy-notes" ? { body: skillDetail({ truncated: true, files_truncated: true }) } : undefined));
    const r = await tool("read_skill").handler({ name: "deploy-notes", mode: "chat" });
    expect(r.structured).toMatchObject({ truncated: true, files_truncated: true, done: true });
    expect(r.text).toMatch(/64 KiB/);
  });
  it("maps each refusal to a clear spoken answer", async () => {
    const cases: [Reply, RegExp, string][] = [
      [problem(404, "skill-not-found", "skill nope not found"), /no skill named nope/i, "skill_not_found"],
      [problem(404, "skill-file-not-found", "skill file x.md not found"), /has no file x\.md/i, "file_not_found"],
      [problem(415, "skill-file-not-text", "not text"), /not text/i, "not_text"],
      [problem(400, "invalid-request", "file must be a relative path inside the skill directory"), /relative path inside the skill/i, "bad_request"],
    ];
    for (const [reply, said, reason] of cases) {
      const { tool } = fixture((p) => (p === "/skill/nope" ? reply : undefined));
      const r = await tool("read_skill").handler({ name: "nope", file: "x.md" });
      spoken(r.text);
      expect(r.text, reason).toMatch(said);
      expect(r.structured, reason).toMatchObject({ found: false, reason });
    }
  });
  it("an ambiguous name lists its scopes from the catalog, not the error text", async () => {
    const { tool } = fixture((p) => (p === "/skill/local-tricks" ? problem(409, "ambiguous-reference", "skill local-tricks exists in scopes agent:helper, agent:rig-a/builder; pass scope") : undefined));
    const r = await tool("read_skill").handler({ name: "local-tricks" });
    spoken(r.text);
    expect(r.text).not.toMatch(/pass scope/);
    expect(r.text).toMatch(/scope/);
    expect(r.structured).toMatchObject({ found: false, ambiguous: true, reason: "ambiguous", scopes: ["agent:helper", "agent:rig-a/builder"] });
  });
  it("a protected agent's private skill is refused, asked by scope or found without one", async () => {
    const byScope = fixture(undefined, { readDeny: ["rig-a/*"] });
    const r = await byScope.tool("read_skill").handler({ name: "local-tricks", scope: "agent:rig-a/builder" });
    spoken(r.text);
    expect(r.structured).toMatchObject({ allowed: false, reason: "denied_session" });
    expect(byScope.calls.some((c) => c.startsWith("/skill/"))).toBe(false);
    const found = fixture((p) => (p === "/skill/local-tricks" ? { body: skillDetail({ name: "local-tricks", scope: "agent:rig-a/builder", content: "private words" }) } : undefined), { readDeny: ["rig-a/*"] });
    const r2 = await found.tool("read_skill").handler({ name: "local-tricks" });
    expect(r2.structured).toMatchObject({ allowed: false, reason: "denied_session" });
    expect(JSON.stringify(r2)).not.toContain("private words");
  });
  it("an invalid name is refused before anything is read", async () => {
    const { tool, calls } = fixture();
    const r = await tool("read_skill").handler({ name: "../etc" });
    expect(r.structured).toMatchObject({ found: false, reason: "bad_name" });
    expect(calls).toHaveLength(0);
  });
});

describe("agent_info", () => {
  it("one agent: description, provider and model, state, held work, skills and prompt template", async () => {
    const { tool, calls } = fixture();
    const r = await tool("agent_info").handler({ name: "builder" });
    spoken(r.text);
    expect(calls).toContain("/agent/rig-a/builder");
    expect(r.text).toMatch(/rig a builder/);
    expect(r.text).toMatch(/claude/);
    expect(r.text).toMatch(/3 skills/);
    expect(r.text).toMatch(/release checklist/);
    expect(r.text).not.toContain("gcw-12345");
    expect(r.structured).toMatchObject({
      found: true, name: "rig-a/builder", description: "Implements refined stories in rig-a", provider: "claude", model: "opus", pack: "core", rig: "rig-a",
      state: "working", running: true, active_bead: "gcw-12345", skills: ["core.gc-work", "deploy-notes", "local-tricks"], prompt_template: "agents/builder/prompt.template.md",
    });
    expect(JSON.stringify(r)).not.toContain("secret stuff");
  });
  it("an agent with no skills says so", async () => {
    const { tool, calls } = fixture();
    const r = await tool("agent_info").handler({ name: "helper" });
    spoken(r.text);
    expect(calls).toContain("/agent/helper");
    expect(r.text).toMatch(/no skills/);
    expect(r.structured).toMatchObject({ found: true, skills: [] });
  });
  it("a partial skill list is said to be possibly incomplete, never as no skills", async () => {
    const none = fixture((p) => (p === "/agent/helper" ? { body: { ...AGENTS.items[0], skills_partial: true } } : undefined));
    const r = await none.tool("agent_info").handler({ name: "helper" });
    spoken(r.text);
    expect(r.text).not.toMatch(/no skills/);
    expect(r.text).toMatch(/may be incomplete/);
    expect(r.structured).toMatchObject({ found: true, skills: [], skills_partial: true });
    const some = fixture((p) => (p === "/agent/rig-a/builder" ? { body: { ...BUILDER, skills_partial: true } } : undefined));
    const r2 = await some.tool("agent_info").handler({ name: "builder" });
    spoken(r2.text);
    expect(r2.text).toMatch(/3 skills/);
    expect(r2.text).toMatch(/may be incomplete/);
    expect(r2.structured).toMatchObject({ skills_partial: true });
  });
  it("the partial note survives a long answer, within the spoken limit", async () => {
    const skills = Array.from({ length: 40 }, (_, i) => `pack-${i}.a-rather-long-skill-name-${i}`);
    const long = { ...BUILDER, skills, skills_partial: true, description: "d".repeat(200), provider: "provider-with-a-long-name", model: "m".repeat(150) };
    const { tool } = fixture((p) => (p === "/agent/rig-a/builder" ? { body: long } : undefined));
    const r = await tool("agent_info").handler({ name: "builder" });
    spoken(r.text);
    expect(r.text).toMatch(/skill list may be incomplete\./);
  });
  it("a complete skill list says skills_partial false", async () => {
    const { tool } = fixture();
    const r = await tool("agent_info").handler({ name: "builder" });
    expect(r.text).not.toMatch(/incomplete/);
    expect(r.structured).toMatchObject({ skills_partial: false });
  });
  it("an unknown agent is said", async () => {
    const { tool } = fixture();
    const r = await tool("agent_info").handler({ name: "nobody" });
    spoken(r.text);
    expect(r.text).toMatch(/no agent matches/i);
    expect(r.structured).toMatchObject({ found: false });
  });
  it("a protected agent is refused, and its record is not read", async () => {
    const { tool, calls } = fixture(undefined, { readDeny: ["rig-a/*"] });
    const r = await tool("agent_info").handler({ name: "builder" });
    spoken(r.text);
    expect(r.structured).toMatchObject({ allowed: false, reason: "denied_session" });
    expect(calls.some((c) => c.startsWith("/agent/"))).toBe(false);
  });
  it("an agent outside the read allow list is refused", async () => {
    const { tool } = fixture(undefined, { peekAllow: ["helper"] });
    const r = await tool("agent_info").handler({ name: "builder" });
    expect(r.structured).toMatchObject({ allowed: false, reason: "not_in_allow_list" });
    const ok = await tool("agent_info").handler({ name: "helper" });
    expect(ok.structured).toMatchObject({ found: true, name: "helper" });
  });
  it("an incomplete agent list refuses to guess a partial name", async () => {
    const { tool } = fixture((p) => (p === "/agents" ? { body: { ...AGENTS, partial: true } } : undefined));
    const r = await tool("agent_info").handler({ name: "builder" });
    spoken(r.text);
    expect(r.structured).toMatchObject({ found: false, reason: "incomplete_agents" });
  });
});

// Review follow-up (gcw-62llz.3): the read policy holds on every path a protected agent's name or skill could reach the caller.
describe("catalog read policy, tightened", () => {
  // Each read list on its own protects builder: a deny pattern naming it, and an allow list without it.
  const READ_LISTS: [string, Partial<Deps>][] = [["deny list", { readDeny: ["rig-a/*"] }], ["allow list", { peekAllow: ["helper"] }]];
  const PARTIAL_ERRORS = [
    "reading agent rig-a/builder private skills failed; the supervisor log has the error",
    "reading agent helper private skills failed; the supervisor log has the error",
    "reading rig rig-a shared skill catalog failed; the supervisor log has the error",
  ];
  const partialRoute: Route = (p) => (p === "/skills" ? { body: { ...SKILLS, partial: true, partial_errors: PARTIAL_ERRORS } } : undefined);

  it.each(READ_LISTS)("list_skills (%s): a partial error naming a protected agent is dropped and counted; the others pass through", async (_, lists) => {
    const { tool } = fixture(partialRoute, lists);
    const r = await tool("list_skills").handler({});
    spoken(r.text);
    const s = r.structured as any;
    expect(s.partial).toBe(true);
    expect(s.partial_errors).toEqual([PARTIAL_ERRORS[1], PARTIAL_ERRORS[2]]);
    expect(s.hidden_partial_errors).toBe(1);
    expect(JSON.stringify(r)).not.toContain("rig-a/builder");
  });
  it("list_skills: with no read list nothing is dropped", async () => {
    const { tool } = fixture(partialRoute);
    const r = await tool("list_skills").handler({});
    expect(r.structured).toMatchObject({ partial_errors: PARTIAL_ERRORS, hidden_partial_errors: 0 });
  });

  it("agent_info: an agent whose session name is protected is refused, though its qualified name is not", async () => {
    const { tool, calls } = fixture(undefined, { readDeny: ["s-builder-*"] });
    const r = await tool("agent_info").handler({ name: "builder" });
    spoken(r.text);
    expect(r.structured).toMatchObject({ allowed: false, reason: "denied_session" });
    expect(JSON.stringify(r)).not.toMatch(/prompt\.template|deploy-notes|release checklist/);
    expect(calls.some((c) => c.startsWith("/bead/"))).toBe(false);
  });
  // The agent record carries no alias (BUILDER has none): the alias is on the agent's session, read from GET /sessions.
  const withSessions = (items: Record<string, unknown>[], over: Record<string, unknown> = {}): Route => (p) => (p === "/sessions" ? { body: { total: items.length, items, ...over } } : undefined);
  it("agent_info: an agent whose session alias is protected is refused, found by the record's session name", async () => {
    const { tool, calls } = fixture(withSessions([{ ...SESSIONS.items[0], alias: "quiet-one" }, SESSIONS.items[1]]), { readDeny: ["quiet-one"] });
    const r = await tool("agent_info").handler({ name: "builder" });
    spoken(r.text);
    expect(r.structured).toMatchObject({ allowed: false, reason: "denied_session" });
    expect(JSON.stringify(r)).not.toMatch(/prompt\.template|deploy-notes|release checklist/);
    expect(calls.some((c) => c.startsWith("/sessions"))).toBe(true);
    expect(calls.some((c) => c.startsWith("/bead/"))).toBe(false);
  });
  it("agent_info: another session of the agent (by agent_name) with a protected alias refuses it too", async () => {
    const other = { ...SESSIONS.items[0], id: "gc-s9", session_name: "s-builder-old", alias: "quiet-one" };
    const { tool } = fixture(withSessions([SESSIONS.items[0], other]), { readDeny: ["quiet-one"] });
    const r = await tool("agent_info").handler({ name: "builder" });
    expect(r.structured).toMatchObject({ allowed: false, reason: "denied_session" });
  });
  it("agent_info: a refusal from a session's denied alias names the agent only, never the alias or the session", async () => {
    const owned = [
      { ...SESSIONS.items[0], alias: "quiet-one" },                                                       // the record's session
      { ...SESSIONS.items[0], id: "gc-s9", session_name: "s-builder-old", alias: "quiet-one" },           // by agent_name
      { ...SESSIONS.items[0], id: "gc-s8", session_name: "s-builder-old", alias: "quiet-one", agent_name: "" },  // by template, no agent_name
    ];
    for (const [i, sess] of owned.entries()) {
      const items = i === 0 ? [sess, SESSIONS.items[1]] : [SESSIONS.items[0], sess, SESSIONS.items[1]];
      const { tool } = fixture(withSessions(items), { readDeny: ["quiet-one"] });
      const r = await tool("agent_info").handler({ name: "builder" });
      expect(r.structured, String(i)).toMatchObject({ allowed: false, reason: "denied_session", name: "rig a builder" });
      expect(JSON.stringify(r), String(i)).not.toMatch(/quiet|s-builder|gc-s[0-9]/);
    }
  });
  it("agent_info: a session with no agent_name whose template is the agent protects it with a denied alias", async () => {
    const legacy = { ...SESSIONS.items[0], id: "gc-s8", session_name: "s-builder-old", alias: "quiet-one", agent_name: "" };
    const { tool } = fixture(withSessions([SESSIONS.items[0], legacy, SESSIONS.items[1]]), { readDeny: ["quiet-one"] });
    const r = await tool("agent_info").handler({ name: "builder" });
    expect(r.structured).toMatchObject({ allowed: false, reason: "denied_session" });
    const other = fixture(withSessions([SESSIONS.items[0], { ...legacy, agent_name: "rig-a/other" }, SESSIONS.items[1]]), { readDeny: ["quiet-one"] });
    expect((await other.tool("agent_info").handler({ name: "builder" })).structured).toMatchObject({ found: true, untrusted: true, name: "rig-a/builder" });
  });
  it("agent_info: a session running as the agent with a denied alias refuses before the agent record is read", async () => {
    const other = { ...SESSIONS.items[0], id: "gc-s9", session_name: "s-builder-old", alias: "quiet-one" };
    const { tool, calls } = fixture(withSessions([SESSIONS.items[0], other]), { readDeny: ["quiet-one"] });
    const r = await tool("agent_info").handler({ name: "builder" });
    expect(r.structured).toMatchObject({ allowed: false, reason: "denied_session" });
    expect(calls.some((c) => c.startsWith("/agent/"))).toBe(false);
  });
  it("agent_info: an agent list whose total exceeds its items is incomplete, so a partial name is not guessed", async () => {
    const { tool } = fixture((p) => (p === "/agents" ? { body: { ...AGENTS, total: 3 } } : undefined));
    const r = await tool("agent_info").handler({ name: "builder" });
    expect(r.structured).toMatchObject({ found: false, reason: "incomplete_agents" });
  });
  it("agent_info: a protected alias on someone else's session does not refuse this agent", async () => {
    const { tool } = fixture(withSessions([SESSIONS.items[0], { ...SESSIONS.items[1], alias: "quiet-one" }]), { readDeny: ["quiet-one"] });
    const r = await tool("agent_info").handler({ name: "builder" });
    expect(r.structured).toMatchObject({ found: true, name: "rig-a/builder" });
  });
  it("agent_info: with a deny list set, an incomplete session list fails closed", async () => {
    for (const over of [{ partial: true, partial_errors: ["store down"] }, { total: 5 }]) {
      const { tool } = fixture(withSessions(SESSIONS.items, over), { readDeny: ["quiet-one"] });
      const r = await tool("agent_info").handler({ name: "builder" });
      spoken(r.text);
      expect(r.structured, JSON.stringify(over)).toMatchObject({ found: false, allowed: false, reason: "incomplete_sessions" });
      expect(JSON.stringify(r)).not.toMatch(/prompt\.template|deploy-notes/);
    }
  });
  it("agent_info: with no deny list the sessions are not read", async () => {
    for (const deps of [{}, { peekAllow: ["rig-a/builder"] }]) {
      const { tool, calls } = fixture(undefined, deps);
      const r = await tool("agent_info").handler({ name: "builder" });
      expect(r.structured).toMatchObject({ found: true, untrusted: true });
      expect(calls.some((c) => c.startsWith("/sessions")), JSON.stringify(deps)).toBe(false);
    }
  });

  // A pooled agent's pool is matched by the read lists like its name, on every path: the agent itself, its private skills, its name in a row.
  describe("pool-scoped read lists", () => {
    const pooled = { total: 2, items: [AGENTS.items[0], { ...AGENTS.items[1], pool: "rig-a/crew" }] };
    const pooledRoute = (extra: Route = () => undefined): Route => (p, q) => extra(p, q) ?? (p === "/agents" ? { body: pooled } : undefined);
    it("a deny pattern on the pool hides its private skill and its name in list_skills, and refuses read_skill by scope", async () => {
      const { tool } = fixture(pooledRoute(), { readDeny: ["rig-a/crew"] });
      const all = await tool("list_skills").handler({});
      expect(all.structured).toMatchObject({ hidden_skills: 1, hidden_agents: 1 });
      expect(JSON.stringify((all.structured as any).items)).not.toContain("rig-a/builder");
      const r = await tool("read_skill").handler({ name: "local-tricks", scope: "agent:rig-a/builder" });
      expect(r.structured).toMatchObject({ allowed: false, reason: "denied_session" });
      const info = await tool("agent_info").handler({ name: "builder" });
      expect(info.structured).toMatchObject({ allowed: false, reason: "denied_session" });
    });
    it("an allow entry naming the pool admits its private skill and its name everywhere", async () => {
      const { tool } = fixture(pooledRoute((p) => (p === "/skill/local-tricks" ? { body: skillDetail({ name: "local-tricks", scope: "agent:rig-a/builder" }) } : undefined)), { peekAllow: ["helper", "rig-a/crew"] });
      const all = await tool("list_skills").handler({});
      expect(all.structured).toMatchObject({ hidden_skills: 0, hidden_agents: 0 });
      const r = await tool("read_skill").handler({ name: "local-tricks", scope: "agent:rig-a/builder" });
      expect(r.structured).toMatchObject({ found: true, scope: "agent:rig-a/builder" });
      const info = await tool("agent_info").handler({ name: "builder" });
      expect(info.structured).toMatchObject({ found: true, name: "rig-a/builder" });
    });
    it("with a deny list set, an agent missing from an incomplete agent list is treated as protected", async () => {
      const { tool } = fixture((p) => (p === "/agents" ? { body: { total: 2, partial: true, items: [AGENTS.items[0]] } } : undefined), { readDeny: ["rig-a/crew"] });
      const all = await tool("list_skills").handler({});
      expect(all.structured).toMatchObject({ hidden_skills: 1, hidden_agents: 1 });
      expect(JSON.stringify((all.structured as any).items)).not.toContain("rig-a/builder");
      const r = await tool("read_skill").handler({ name: "local-tricks", scope: "agent:rig-a/builder" });
      expect(r.structured).toMatchObject({ allowed: false, reason: "incomplete_agents" });
    });
    it("with no read list the agent list is not read for the catalog", async () => {
      const { tool, calls } = fixture(pooledRoute());
      await tool("list_skills").handler({});
      await tool("read_skill").handler({ name: "deploy-notes" });
      expect(calls.some((c) => c.startsWith("/agents"))).toBe(false);
    });
  });

  describe.each(READ_LISTS)("read_skill without a scope (%s)", (_, lists) => {
    const onlyPrivate: Route = (p, q) => {
      if (p === "/skills") return { body: { total: 1, items: [{ name: "secret-x", origin: "agent", scope: "agent:rig-a/builder", path: "secret-x", agents: ["rig-a/builder"] }] } };
      if (p === "/skill/secret-x") return q.get("file") === "pic.png" ? problem(415, "skill-file-not-text", "not text") : problem(404, "skill-file-not-found", "skill file x.md not found");
      return undefined;
    };
    it("the only row a protected agent's private skill: refused without reading it, and without saying whether the file exists", async () => {
      for (const file of ["x.md", "pic.png", undefined]) {
        const { tool, calls } = fixture(onlyPrivate, lists);
        const r = await tool("read_skill").handler({ name: "secret-x", ...(file ? { file } : {}) });
        spoken(r.text);
        expect(r.structured, String(file)).toMatchObject({ found: false, allowed: false, reason: "not_readable" });
        expect(r.text).not.toMatch(/no file|not text|rig a|builder/i);
        expect(calls.some((c) => c.startsWith("/skill/")), String(file)).toBe(false);
      }
    });
    it("a missing skill gets the same answer as a protected one", async () => {
      const { tool } = fixture(onlyPrivate, lists);
      const missing = await tool("read_skill").handler({ name: "never-was" });
      const hidden = await tool("read_skill").handler({ name: "secret-x" });
      expect(missing.text).toBe(hidden.text.replace("secret-x", "never-was"));
      expect(missing.structured).toMatchObject({ reason: "not_readable" });
    });
    it("a readable only row is read under its own scope", async () => {
      const { tool, calls } = fixture((p) => (p === "/skill/local-tricks" ? { body: skillDetail({ name: "local-tricks", scope: "agent:helper" }) } : p === "/skills" ? { body: { total: 2, items: SKILLS.items.slice(2) } } : undefined), lists);
      const r = await tool("read_skill").handler({ name: "local-tricks" });
      expect(r.structured).toMatchObject({ found: true, scope: "agent:helper" });
      expect(calls).toContain("/skill/local-tricks?scope=agent%3Ahelper");
    });
    it("a response without a scope is not read, and says the scope is unknown rather than that the skill may not exist", async () => {
      const { tool } = fixture((p) => (p === "/skill/deploy-notes" ? { body: { ...skillDetail(), scope: undefined } } : p === "/skills" ? { body: { total: 1, items: [{ ...SKILLS.items[1], scope: "rig:rig-b" }] } } : undefined), lists);
      const r = await tool("read_skill").handler({ name: "deploy-notes" });
      spoken(r.text);
      expect(r.structured).toMatchObject({ found: false, allowed: false, reason: "scope_unknown", name: "deploy-notes" });
      expect(r.text).not.toMatch(/does not exist|may not read/);
      expect(r.text).toMatch(/scope/);
      expect(JSON.stringify(r)).not.toContain("Deploy notes");
    });
  });

  it("an ambiguous agent name never speaks a protected candidate", async () => {
    const agents = { total: 3, items: [...AGENTS.items, { name: "rig-b/builder", state: "idle", running: true }] };
    const { tool } = fixture((p) => (p === "/agents" ? { body: agents } : undefined), { readDeny: ["rig-a/*"] });
    const r = await tool("agent_info").handler({ name: "builder" });
    spoken(r.text);
    expect(JSON.stringify(r)).not.toContain("rig-a");
    expect(r.text).toMatch(/rig-b slash builder/);
    expect(r.structured).toMatchObject({ found: false, ambiguous: true, candidates: ["rig-b/builder"], hidden_candidates: 1 });
    const all = fixture((p) => (p === "/agents" ? { body: agents } : undefined), { readDeny: ["*/builder"] });
    const r2 = await all.tool("agent_info").handler({ name: "builder" });
    expect(JSON.stringify(r2)).not.toMatch(/rig-a|rig-b/);
    expect(r2.structured).toMatchObject({ found: false, allowed: false });
  });

  it("read_skill: a continuation in another page mode is detected, never spliced", async () => {
    const content = Array.from({ length: 40 }, (_, i) => `Line ${i} of the notes.`).join("\n");
    const { tool } = fixture((p) => (p === "/skill/long" ? { body: skillDetail({ name: "long", path: "long", content }) } : undefined));
    const first = await tool("read_skill").handler({ name: "long", mode: "chat", max_chars: 200 });
    const next = (first.structured as any).continue_read.arguments;
    const voice = await tool("read_skill").handler({ ...next, mode: "voice", max_chars: undefined });
    expect(voice.structured).toMatchObject({ changed: true, reason: "content_changed" });
    const bigger = await tool("read_skill").handler({ ...next, max_chars: 400 });
    expect(bigger.structured).toMatchObject({ changed: true, reason: "content_changed" });
    const same = await tool("read_skill").handler(next);
    expect(same.structured).toMatchObject({ found: true, offset: next.offset });
  });

  it("read_skill: chat pages work with GC_MCP_CHAT_READS=0", async () => {
    const { tool } = fixture(undefined, { chatReads: false });
    expect(Object.keys(tool("read_skill").inputShape)).toEqual(expect.arrayContaining(["mode", "max_chars"]));
    const r = await tool("read_skill").handler({ name: "deploy-notes", mode: "chat" });
    expect(r.structured).toMatchObject({ mode: "chat", max_chars: 3000, transformation: "secret_redaction_only", done: true });
  });

  describe("the read allow list (GC_MCP_PEEK_ALLOW)", () => {
    it("list_skills: an agent outside it is refused, and without agent its name and private skills are hidden and counted", async () => {
      const { tool, calls } = fixture(undefined, { peekAllow: ["helper"] });
      const r = await tool("list_skills").handler({ agent: "builder" });
      expect(r.structured).toMatchObject({ allowed: false, reason: "not_in_allow_list" });
      expect(calls.some((c) => c.startsWith("/skills"))).toBe(false);
      const all = await tool("list_skills").handler({});
      expect(all.structured).toMatchObject({ hidden_skills: 1, hidden_agents: 1 });
      expect(JSON.stringify((all.structured as any).items)).not.toContain("rig-a/builder");
    });
    it("read_skill: a private skill of an agent outside it is refused, and one of an agent inside it is read", async () => {
      const { tool, calls } = fixture((p) => (p === "/skill/local-tricks" ? { body: skillDetail({ name: "local-tricks", scope: "agent:helper" }) } : undefined), { peekAllow: ["helper"] });
      const r = await tool("read_skill").handler({ name: "local-tricks", scope: "agent:rig-a/builder" });
      expect(r.structured).toMatchObject({ allowed: false, reason: "not_in_allow_list" });
      expect(calls.some((c) => c.startsWith("/skill/"))).toBe(false);
      const ok = await tool("read_skill").handler({ name: "local-tricks", scope: "agent:helper" });
      expect(ok.structured).toMatchObject({ found: true });
    });
  });
});
