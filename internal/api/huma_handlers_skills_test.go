package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/gastownhall/gascity/internal/config"
)

// skillFixture is a city on disk with skills in every catalog the resolver
// reads: the city pack, a city import, a rig import and an agent's private
// skills directory.
type skillFixture struct {
	state *fakeState
	h     http.Handler
	root  string
}

// writeSkill creates <root>/<dir>/SKILL.md with frontmatter naming desc and
// returns the skill directory.
func writeSkill(t *testing.T, root, dir, desc, body string) string {
	t.Helper()
	skillDir := filepath.Join(root, dir)
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	content := "---\nname: " + dir + "\ndescription: " + desc + "\n---\n" + body
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return skillDir
}

func writeFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func newSkillFixture(t *testing.T) *skillFixture {
	t.Helper()
	// No compatibility bootstrap packs: the catalog reads only the fixture.
	t.Setenv("GC_HOME", t.TempDir())
	state := newFakeState(t)
	root := state.cityPath

	citySkills := filepath.Join(root, "skills")
	planDir := writeSkill(t, citySkills, "plan", "Plan work", "# Plan\n")
	writeFile(t, filepath.Join(planDir, "references", "guide.md"), []byte("guide text\n"))
	writeFile(t, filepath.Join(planDir, ".secret"), []byte("hidden\n"))
	writeFile(t, filepath.Join(planDir, ".git", "config"), []byte("hidden\n"))

	coreSkills := filepath.Join(root, "packs", "core", "skills")
	writeSkill(t, coreSkills, "gc-work", "City work", "# City gc-work\n")
	rigCoreSkills := filepath.Join(root, "packs", "rigcore", "skills")
	writeSkill(t, rigCoreSkills, "gc-work", "Rig work", "# Rig gc-work\n")
	writeSkill(t, rigCoreSkills, "lint", "Lint code", "# Lint\n")

	plannerSkills := filepath.Join(root, "agents", "planner", "skills")
	writeSkill(t, plannerSkills, "notes", "Take notes", "# Notes\n")

	state.cfg = &config.City{
		Workspace:     config.Workspace{Name: "test-city", Provider: "claude"},
		PackSkillsDir: citySkills,
		PackSkills: []config.DiscoveredSkillCatalog{{
			SourceDir: coreSkills, PackDir: filepath.Join(root, "packs", "core"), PackName: "core", BindingName: "core",
		}},
		RigPackSkills: map[string][]config.DiscoveredSkillCatalog{
			"myrig": {{SourceDir: rigCoreSkills, PackDir: filepath.Join(root, "packs", "rigcore"), PackName: "rigcore", BindingName: "core"}},
		},
		Agents: []config.Agent{
			{
				Name: "planner", Scope: "city", SkillsDir: plannerSkills,
				PromptTemplate: filepath.Join(root, "agents", "planner", "prompt.template.md"),
			},
			{Name: "worker", Dir: "myrig", MaxActiveSessions: intPtr(1)},
			{Name: "tester", Scope: "city", Provider: "test-agent"},
			{Name: "picky", Scope: "city", SkillExclude: []string{"plan", "core.gc-work"}},
		},
		Rigs: []config.Rig{{Name: "myrig", Path: filepath.Join(root, "myrig")}},
		Providers: map[string]config.ProviderSpec{
			"test-agent": {DisplayName: "Test Agent"},
		},
	}
	return &skillFixture{state: state, h: newTestCityHandler(t, state), root: root}
}

func (f *skillFixture) get(t *testing.T, path string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, cityURL(f.state, path), nil)
	rec := httptest.NewRecorder()
	f.h.ServeHTTP(rec, req)
	return rec
}

// assertNoHostPath fails when the body holds the fixture's absolute root.
func (f *skillFixture) assertNoHostPath(t *testing.T, rec *httptest.ResponseRecorder) {
	t.Helper()
	if strings.Contains(rec.Body.String(), f.root) {
		t.Fatalf("response exposes the host path %q: %s", f.root, rec.Body.String())
	}
}

func decodeSkillList(t *testing.T, rec *httptest.ResponseRecorder) ListBody[skillResponse] {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}
	var body ListBody[skillResponse]
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v; body: %s", err, rec.Body.String())
	}
	return body
}

func decodeSkillDetail(t *testing.T, rec *httptest.ResponseRecorder) skillDetailResponse {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}
	var body skillDetailResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v; body: %s", err, rec.Body.String())
	}
	return body
}

func TestSkillListEmptyCity(t *testing.T) {
	t.Setenv("GC_HOME", t.TempDir())
	state := newFakeState(t)
	rec := httptest.NewRecorder()
	newTestCityHandler(t, state).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, cityURL(state, "/skills"), nil))
	body := decodeSkillList(t, rec)
	if body.Total != 0 || len(body.Items) != 0 || body.Partial {
		t.Fatalf("body = %+v, want an empty, complete list", body)
	}
	if !strings.Contains(rec.Body.String(), `"items":[]`) {
		t.Fatalf("items must be an empty array, not null: %s", rec.Body.String())
	}
}

func TestSkillListScopesOriginsAndAgents(t *testing.T) {
	f := newSkillFixture(t)
	rec := f.get(t, "/skills")
	f.assertNoHostPath(t, rec)
	body := decodeSkillList(t, rec)

	want := []skillResponse{
		{Name: "core.gc-work", Description: "City work", Origin: "core", Scope: "city", Path: "gc-work", Agents: []string{"planner"}},
		{Name: "core.gc-work", Description: "Rig work", Origin: "core", Scope: "rig:myrig", Path: "gc-work", Agents: []string{"myrig/worker"}},
		{Name: "core.lint", Description: "Lint code", Origin: "core", Scope: "rig:myrig", Path: "lint", Agents: []string{"myrig/worker"}},
		{Name: "notes", Description: "Take notes", Origin: "agent", Scope: "agent:planner", Path: "notes", Agents: []string{"planner"}},
		{Name: "plan", Description: "Plan work", Origin: "city", Scope: "city", Path: "plan", Agents: []string{"myrig/worker", "planner"}},
	}
	if body.Total != len(want) || len(body.Items) != len(want) {
		t.Fatalf("got %d items (total %d), want %d: %+v", len(body.Items), body.Total, len(want), body.Items)
	}
	for i := range want {
		got := body.Items[i]
		if got.Name != want[i].Name || got.Description != want[i].Description || got.Origin != want[i].Origin ||
			got.Scope != want[i].Scope || got.Path != want[i].Path || !slices.Equal(got.Agents, want[i].Agents) {
			t.Errorf("item %d = %+v, want %+v", i, got, want[i])
		}
	}
}

func TestSkillListAgentFilter(t *testing.T) {
	f := newSkillFixture(t)

	body := decodeSkillList(t, f.get(t, "/skills?agent=myrig/worker"))
	var got []string
	for _, item := range body.Items {
		got = append(got, item.Name+"@"+item.Scope)
	}
	want := []string{"core.gc-work@rig:myrig", "core.lint@rig:myrig", "plan@city"}
	if !slices.Equal(got, want) || body.Total != len(want) {
		t.Fatalf("worker skills = %v (total %d), want %v", got, body.Total, want)
	}

	// skill_exclude narrows the agent's set.
	body = decodeSkillList(t, f.get(t, "/skills?agent=picky"))
	if len(body.Items) != 0 {
		t.Fatalf("picky skills = %+v, want none (every shared skill excluded)", body.Items)
	}
}

func TestSkillListProviderWithoutSkillDirGetsNoSkills(t *testing.T) {
	f := newSkillFixture(t)
	body := decodeSkillList(t, f.get(t, "/skills?agent=tester"))
	if len(body.Items) != 0 || body.Total != 0 {
		t.Fatalf("tester skills = %+v, want none: its provider has no skill directory", body.Items)
	}
	for _, item := range decodeSkillList(t, f.get(t, "/skills")).Items {
		if slices.Contains(item.Agents, "tester") {
			t.Fatalf("%s lists tester among its agents", item.Name)
		}
	}
}

func TestSkillListUnknownAgent(t *testing.T) {
	f := newSkillFixture(t)
	rec := f.get(t, "/skills?agent=nobody")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404; body: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "agent-not-found") {
		t.Fatalf("want agent-not-found code: %s", rec.Body.String())
	}
}

func TestSkillListRejectsUnknownQueryParameter(t *testing.T) {
	f := newSkillFixture(t)
	if rec := f.get(t, "/skills?agnet=planner"); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("status = %d, want 422; body: %s", rec.Code, rec.Body.String())
	}
}

func TestSkillListReportsUnreadableAgentCatalogAsPartial(t *testing.T) {
	for _, tc := range []struct {
		name     string
		agent    int
		provider string
	}{
		{"agent with a skill directory", 0, ""},
		{"agent whose provider has no skill directory", 2, "test-agent"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSkillFixture(t)
			var logs bytes.Buffer
			t.Cleanup(captureLog(t, &logs))
			// A skills_dir under a regular file cannot be read.
			broken := filepath.Join(f.root, "broken-skills")
			writeFile(t, broken, []byte("not a directory"))
			agent := &f.state.cfg.Agents[tc.agent]
			agent.SkillsDir = filepath.Join(broken, "nested")
			qn := agent.QualifiedName()

			body := decodeSkillList(t, f.get(t, "/skills"))
			if !body.Partial || len(body.PartialErrors) != 1 {
				t.Fatalf("body = %+v, want one partial error for the unreadable skills_dir", body)
			}
			if e := body.PartialErrors[0]; !strings.Contains(e, "agent "+qn) || strings.Contains(e, f.root) {
				t.Fatalf("partial error = %q, want it to name agent %s and no host path", e, qn)
			}
			if !strings.Contains(logs.String(), "agent "+qn+" private skills") || !strings.Contains(logs.String(), broken) {
				t.Fatalf("log = %q, want the full error", logs.String())
			}
			// The shared skills still resolve.
			if !slices.ContainsFunc(body.Items, func(s skillResponse) bool { return s.Name == "plan" }) {
				t.Fatalf("items = %+v, want the shared skills", body.Items)
			}
		})
	}
}

func TestAgentDetailLogsUnreadableAgentCatalog(t *testing.T) {
	f := newSkillFixture(t)
	var logs bytes.Buffer
	t.Cleanup(captureLog(t, &logs))
	broken := filepath.Join(f.root, "broken-skills")
	writeFile(t, broken, []byte("not a directory"))
	f.state.cfg.Agents[0].SkillsDir = filepath.Join(broken, "nested")

	rec := f.get(t, "/agent/planner")
	var got agentResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("status = %d, err = %v; body: %s", rec.Code, err, rec.Body.String())
	}
	if want := []string{"core.gc-work", "plan"}; !slices.Equal(got.Skills, want) {
		t.Fatalf("skills = %v, want the shared skills %v", got.Skills, want)
	}
	if !strings.Contains(logs.String(), "api: agent planner: LoadAgentCatalog") {
		t.Fatalf("log = %q, want the resolver's warning", logs.String())
	}
}

func TestSkillGetSkillMarkdownAndFiles(t *testing.T) {
	f := newSkillFixture(t)
	rec := f.get(t, "/skill/plan")
	f.assertNoHostPath(t, rec)
	got := decodeSkillDetail(t, rec)
	if got.Name != "plan" || got.Scope != "city" || got.Origin != "city" || got.Path != "plan" || got.Description != "Plan work" {
		t.Fatalf("identity = %+v", got)
	}
	if got.File != "SKILL.md" || !strings.Contains(got.Content, "# Plan") || got.Truncated {
		t.Fatalf("content = %q (file %q, truncated %v), want SKILL.md body", got.Content, got.File, got.Truncated)
	}
	if want := []string{"SKILL.md", "references/guide.md"}; !slices.Equal(got.Files, want) || got.FilesTruncated {
		t.Fatalf("files = %v (truncated %v), want %v", got.Files, got.FilesTruncated, want)
	}
}

func TestSkillGetFile(t *testing.T) {
	f := newSkillFixture(t)
	got := decodeSkillDetail(t, f.get(t, "/skill/plan?file=references/guide.md"))
	if got.File != "references/guide.md" || got.Content != "guide text\n" || got.Truncated {
		t.Fatalf("got file %q content %q truncated %v", got.File, got.Content, got.Truncated)
	}
}

func TestSkillGetTruncatesLargeFile(t *testing.T) {
	f := newSkillFixture(t)
	big := strings.Repeat("a", skillFileReadLimit+100)
	writeFile(t, filepath.Join(f.root, "skills", "plan", "big.md"), []byte(big))
	got := decodeSkillDetail(t, f.get(t, "/skill/plan?file=big.md"))
	if !got.Truncated || len(got.Content) != skillFileReadLimit {
		t.Fatalf("truncated = %v, len = %d; want truncated at %d", got.Truncated, len(got.Content), skillFileReadLimit)
	}

	exact := strings.Repeat("b", skillFileReadLimit)
	writeFile(t, filepath.Join(f.root, "skills", "plan", "exact.md"), []byte(exact))
	got = decodeSkillDetail(t, f.get(t, "/skill/plan?file=exact.md"))
	if got.Truncated || len(got.Content) != skillFileReadLimit {
		t.Fatalf("a file of exactly the limit: truncated = %v, len = %d", got.Truncated, len(got.Content))
	}
}

func TestSkillGetTruncationKeepsWholeRunes(t *testing.T) {
	f := newSkillFixture(t)
	// "é" is two bytes; an odd prefix length puts the cap inside one.
	big := "x" + strings.Repeat("é", skillFileReadLimit)
	writeFile(t, filepath.Join(f.root, "skills", "plan", "runes.md"), []byte(big))
	got := decodeSkillDetail(t, f.get(t, "/skill/plan?file=runes.md"))
	if !got.Truncated || len(got.Content) != skillFileReadLimit-1 {
		t.Fatalf("truncated = %v, len = %d; want the cap less the split rune", got.Truncated, len(got.Content))
	}
}

func TestSkillGetFileListIsBounded(t *testing.T) {
	f := newSkillFixture(t)
	dir := filepath.Join(f.root, "skills", "plan", "many")
	for i := 0; i < skillFileListLimit+5; i++ {
		writeFile(t, filepath.Join(dir, fmt.Sprintf("f%03d.md", i)), []byte("x"))
	}
	got := decodeSkillDetail(t, f.get(t, "/skill/plan"))
	if len(got.Files) != skillFileListLimit || !got.FilesTruncated {
		t.Fatalf("files = %d (truncated %v), want %d and truncated", len(got.Files), got.FilesTruncated, skillFileListLimit)
	}
}

func TestSkillGetRefusesEscapingPaths(t *testing.T) {
	f := newSkillFixture(t)
	outside := filepath.Join(f.root, "outside.md")
	writeFile(t, outside, []byte("secret\n"))
	if err := os.Symlink(outside, filepath.Join(f.root, "skills", "plan", "escape.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(f.root, "packs"), filepath.Join(f.root, "skills", "plan", "escapedir")); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{
		"../core.gc-work/SKILL.md",
		"../../outside.md",
		"references/../../plan/SKILL.md",
		outside,
		"escape.md",
		"escapedir/core/skills/gc-work/SKILL.md",
	} {
		rec := f.get(t, "/skill/plan?file="+url.QueryEscape(file))
		if rec.Code != http.StatusBadRequest {
			t.Errorf("file %q: status = %d, want 400; body: %s", file, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "secret") {
			t.Errorf("file %q: response leaks the outside file", file)
		}
		f.assertNoHostPath(t, rec)
	}
	// Neither symlink is listed.
	got := decodeSkillDetail(t, f.get(t, "/skill/plan"))
	for _, name := range got.Files {
		if strings.HasPrefix(name, "escape") {
			t.Fatalf("files lists the escaping symlink %q", name)
		}
	}
}

func TestSkillGetFollowsSymlinkInsideSkillDir(t *testing.T) {
	f := newSkillFixture(t)
	if err := os.Symlink("references/guide.md", filepath.Join(f.root, "skills", "plan", "alias.md")); err != nil {
		t.Fatal(err)
	}
	got := decodeSkillDetail(t, f.get(t, "/skill/plan?file=alias.md"))
	if got.Content != "guide text\n" {
		t.Fatalf("content = %q", got.Content)
	}
	if !slices.Contains(got.Files, "alias.md") {
		t.Fatalf("files = %v, want the in-directory symlink listed", got.Files)
	}
}

func TestSkillGetNotFound(t *testing.T) {
	f := newSkillFixture(t)
	// A dot path is not found whatever it is, even a link out of the
	// directory, which a visible path would be refused for.
	if err := os.Symlink(filepath.Join(f.root, "packs"), filepath.Join(f.root, "skills", "plan", ".out")); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ path, code string }{
		{"/skill/nope", "skill-not-found"},
		{"/skill/plan?scope=rig:myrig", "skill-not-found"},
		{"/skill/plan?scope=agent:nobody", "skill-not-found"},
		{"/skill/plan?file=missing.md", "skill-file-not-found"},
		{"/skill/plan?file=references", "skill-file-not-found"},
		{"/skill/plan?file=.secret", "skill-file-not-found"},
		{"/skill/plan?file=.git/config", "skill-file-not-found"},
		{"/skill/plan?file=.git", "skill-file-not-found"},
		{"/skill/plan?file=.out/core/skills/gc-work/SKILL.md", "skill-file-not-found"},
	} {
		rec := f.get(t, tc.path)
		if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), tc.code) {
			t.Errorf("%s: status = %d, want 404 %s; body: %s", tc.path, rec.Code, tc.code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "hidden") {
			t.Errorf("%s: response leaks a dotfile", tc.path)
		}
		if strings.Contains(tc.path, "file=.") && strings.Contains(rec.Body.String(), "regular") {
			t.Errorf("%s: response tells what the dot path is", tc.path)
		}
		f.assertNoHostPath(t, rec)
	}
}

func TestSkillGetScopes(t *testing.T) {
	f := newSkillFixture(t)
	city := decodeSkillDetail(t, f.get(t, "/skill/core.gc-work"))
	if city.Scope != "city" || !strings.Contains(city.Content, "City gc-work") {
		t.Fatalf("default scope = %q content %q, want the city skill", city.Scope, city.Content)
	}
	rig := decodeSkillDetail(t, f.get(t, "/skill/core.gc-work?scope=rig:myrig"))
	if rig.Scope != "rig:myrig" || !strings.Contains(rig.Content, "Rig gc-work") {
		t.Fatalf("rig scope = %q content %q, want the rig skill", rig.Scope, rig.Content)
	}
	// A name with no city skill is read from its only scope.
	notes := decodeSkillDetail(t, f.get(t, "/skill/notes"))
	if notes.Scope != "agent:planner" || notes.Origin != "agent" {
		t.Fatalf("notes = %+v, want the planner's private skill", notes)
	}
	if rec := f.get(t, "/skill/plan?scope=bogus"); rec.Code != http.StatusBadRequest {
		t.Fatalf("malformed scope: status = %d, want 400; body: %s", rec.Code, rec.Body.String())
	}
}

func TestSkillGetAmbiguousWithoutCityScope(t *testing.T) {
	f := newSkillFixture(t)
	writeSkill(t, filepath.Join(f.root, "agents", "worker", "skills"), "notes", "Worker notes", "# Worker notes\n")
	f.state.cfg.Agents[1].SkillsDir = filepath.Join(f.root, "agents", "worker", "skills")
	rec := f.get(t, "/skill/notes")
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "ambiguous-reference") {
		t.Fatalf("status = %d, want 409 ambiguous-reference; body: %s", rec.Code, rec.Body.String())
	}
	got := decodeSkillDetail(t, f.get(t, "/skill/notes?scope=agent:myrig/worker"))
	if !strings.Contains(got.Content, "Worker notes") {
		t.Fatalf("content = %q", got.Content)
	}
}

func TestSkillGetRefusesNonText(t *testing.T) {
	f := newSkillFixture(t)
	writeFile(t, filepath.Join(f.root, "skills", "plan", "logo.png"), []byte{0x89, 'P', 'N', 'G', 0xff, 0xfe, 0x00})
	rec := f.get(t, "/skill/plan?file=logo.png")
	if rec.Code != http.StatusUnsupportedMediaType || !strings.Contains(rec.Body.String(), "skill-file-not-text") {
		t.Fatalf("status = %d, want 415 skill-file-not-text; body: %s", rec.Code, rec.Body.String())
	}
}

func TestAgentDetailCarriesSkillsAndPromptTemplate(t *testing.T) {
	f := newSkillFixture(t)
	rec := f.get(t, "/agent/planner")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body: %s", rec.Code, rec.Body.String())
	}
	f.assertNoHostPath(t, rec)
	var got agentResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if want := []string{"core.gc-work", "notes", "plan"}; !slices.Equal(got.Skills, want) {
		t.Fatalf("skills = %v, want %v", got.Skills, want)
	}
	if got.PromptTemplate != "agents/planner/prompt.template.md" {
		t.Fatalf("prompt_template = %q, want the city-relative path", got.PromptTemplate)
	}

	rec = f.get(t, "/agent/myrig/worker")
	got = agentResponse{}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if want := []string{"core.gc-work", "core.lint", "plan"}; !slices.Equal(got.Skills, want) {
		t.Fatalf("worker skills = %v, want %v", got.Skills, want)
	}
	if got.PromptTemplate != "" {
		t.Fatalf("worker prompt_template = %q, want empty", got.PromptTemplate)
	}
}

func TestAgentDetailPromptTemplatePaths(t *testing.T) {
	cityRoot := filepath.Join(t.TempDir(), "city")
	packDir := filepath.Join(t.TempDir(), "cache", "pack")
	for _, tc := range []struct {
		name, template, sourceDir, want string
	}{
		{"empty", "", "", ""},
		{"city-relative", "prompts/w.template.md", "", "prompts/w.template.md"},
		{"absolute inside the city", filepath.Join(cityRoot, "agents", "w", "prompt.template.md"), "", "agents/w/prompt.template.md"},
		{"pack outside the city", filepath.Join(packDir, "agents", "w", "prompt.template.md"), packDir, "agents/w/prompt.template.md"},
		{"relative path leaving the city", "../cache/pack/agents/w/p.template.md", "", "p.template.md"},
		{"absolute elsewhere", "/opt/prompts/w.template.md", "", "w.template.md"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := agentPromptTemplatePath(config.Agent{PromptTemplate: tc.template, SourceDir: tc.sourceDir}, cityRoot)
			if got != tc.want {
				t.Fatalf("agentPromptTemplatePath = %q, want %q", got, tc.want)
			}
			if filepath.IsAbs(got) {
				t.Fatalf("absolute path %q", got)
			}
		})
	}
}

func TestAgentListOmitsDetailOnlyFields(t *testing.T) {
	f := newSkillFixture(t)
	rec := f.get(t, "/agents")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body: %s", rec.Code, rec.Body.String())
	}
	var raw struct {
		Items []map[string]json.RawMessage `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	if len(raw.Items) == 0 {
		t.Fatal("agent list is empty")
	}
	for _, item := range raw.Items {
		for _, key := range []string{"skills", "skills_partial", "prompt_template"} {
			if _, ok := item[key]; ok {
				t.Fatalf("list item carries detail-only field %q: %s", key, rec.Body.String())
			}
		}
	}
}

// breakDir returns a directory path under a regular file, which every read
// fails on with an error that is not "does not exist".
func (f *skillFixture) breakDir(t *testing.T) string {
	t.Helper()
	broken := filepath.Join(f.root, "broken-skills")
	writeFile(t, broken, []byte("not a directory"))
	return filepath.Join(broken, "nested")
}

func TestSkillListDropsAPartlyReadSharedCatalog(t *testing.T) {
	for _, tc := range []struct {
		name      string
		breakIt   func(f *skillFixture, dir string)
		whats     []string
		wantItems []string
	}{
		{
			// A city import every shared catalog reads. The city pack's
			// "plan", and the rig's own imports, are read before it fails;
			// the materializer gives agents none of a catalog it could not
			// read whole, so neither may the API.
			name:      "city import",
			breakIt:   func(f *skillFixture, dir string) { f.state.cfg.PackSkills[0].SourceDir = dir },
			whats:     []string{"city shared skill catalog", "rig myrig shared skill catalog"},
			wantItems: []string{"notes@agent:planner"},
		},
		{
			name:      "rig import",
			breakIt:   func(f *skillFixture, dir string) { f.state.cfg.RigPackSkills["myrig"][0].SourceDir = dir },
			whats:     []string{"rig myrig shared skill catalog"},
			wantItems: []string{"core.gc-work@city", "notes@agent:planner", "plan@city"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSkillFixture(t)
			var logs bytes.Buffer
			t.Cleanup(captureLog(t, &logs))
			dir := f.breakDir(t)
			tc.breakIt(f, dir)

			rec := f.get(t, "/skills")
			f.assertNoHostPath(t, rec)
			body := decodeSkillList(t, rec)
			if !body.Partial || len(body.PartialErrors) != len(tc.whats) {
				t.Fatalf("partial = %v errors = %q, want errors naming %q", body.Partial, body.PartialErrors, tc.whats)
			}
			for i, what := range tc.whats {
				if !strings.Contains(body.PartialErrors[i], what) {
					t.Fatalf("partial error %d = %q, want it to name %s", i, body.PartialErrors[i], what)
				}
				if !strings.Contains(logs.String(), what) {
					t.Fatalf("log = %q, want the error reading %s", logs.String(), what)
				}
			}
			if !strings.Contains(logs.String(), dir) {
				t.Fatalf("log = %q, want the full error", logs.String())
			}
			var got []string
			for _, item := range body.Items {
				got = append(got, item.Name+"@"+item.Scope)
			}
			if !slices.Equal(got, tc.wantItems) {
				t.Fatalf("items = %v, want %v", got, tc.wantItems)
			}
		})
	}
}

func TestSkillListPartlyReadCatalogGivesAgentsNone(t *testing.T) {
	f := newSkillFixture(t)
	t.Cleanup(captureLog(t, &bytes.Buffer{}))
	f.state.cfg.RigPackSkills["myrig"][0].SourceDir = f.breakDir(t)
	body := decodeSkillList(t, f.get(t, "/skills?agent=myrig/worker"))
	if len(body.Items) != 0 || !body.Partial {
		t.Fatalf("worker skills = %+v (partial %v), want none, partial", body.Items, body.Partial)
	}
}

// getAgent reads GET /agent/{name} into an agentResponse and the raw body.
func (f *skillFixture) getAgent(t *testing.T, name string) (agentResponse, string) {
	t.Helper()
	rec := f.get(t, "/agent/"+name)
	var got agentResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("status = %d, err = %v; body: %s", rec.Code, err, rec.Body.String())
	}
	f.assertNoHostPath(t, rec)
	return got, rec.Body.String()
}

func TestAgentDetailMarksSkillsPartial(t *testing.T) {
	for _, tc := range []struct {
		name       string
		breakIt    func(f *skillFixture, dir string)
		wantSkills []string
	}{
		{
			// The resolver's warning: the private catalog is unreadable.
			name:       "private catalog",
			breakIt:    func(f *skillFixture, dir string) { f.state.cfg.Agents[0].SkillsDir = dir },
			wantSkills: []string{"core.gc-work", "plan"},
		},
		{
			// A shared catalog read error leaves the shared skills out,
			// "plan" included, though it was read before the failure.
			name:       "shared catalog",
			breakIt:    func(f *skillFixture, dir string) { f.state.cfg.PackSkills[0].SourceDir = dir },
			wantSkills: []string{"notes"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSkillFixture(t)
			var logs bytes.Buffer
			t.Cleanup(captureLog(t, &logs))
			dir := f.breakDir(t)
			tc.breakIt(f, dir)

			got, _ := f.getAgent(t, "planner")
			if !slices.Equal(got.Skills, tc.wantSkills) || !got.SkillsPartial {
				t.Fatalf("skills = %v partial = %v, want %v and partial", got.Skills, got.SkillsPartial, tc.wantSkills)
			}
			if !strings.Contains(logs.String(), "api: agent planner:") || !strings.Contains(logs.String(), dir) {
				t.Fatalf("log = %q, want the full error", logs.String())
			}
		})
	}
}

func TestAgentDetailCompleteSkillsOmitsSkillsPartial(t *testing.T) {
	f := newSkillFixture(t)
	got, raw := f.getAgent(t, "planner")
	if got.SkillsPartial || strings.Contains(raw, "skills_partial") {
		t.Fatalf("complete skills marked partial: %s", raw)
	}
}

func TestSkillGetRefusesLinksTheSkillDirCannotFollow(t *testing.T) {
	f := newSkillFixture(t)
	planDir := filepath.Join(f.root, "skills", "plan")
	guide := filepath.Join(planDir, "references", "guide.md")
	for name, target := range map[string]string{
		// An absolute link, though it points inside the skill directory.
		"absalias.md": guide,
		// A relative link that leaves the directory and comes back.
		"roundtrip.md": filepath.Join("..", "plan", "references", "guide.md"),
	} {
		if err := os.Symlink(target, filepath.Join(planDir, name)); err != nil {
			t.Fatal(err)
		}
		rec := f.get(t, "/skill/plan?file="+name)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("file %q: status = %d, want 400; body: %s", name, rec.Code, rec.Body.String())
		}
		f.assertNoHostPath(t, rec)
	}
	got := decodeSkillDetail(t, f.get(t, "/skill/plan"))
	if want := []string{"SKILL.md", "references/guide.md"}; !slices.Equal(got.Files, want) {
		t.Fatalf("files = %v, want %v: a link the directory cannot follow is not listed", got.Files, want)
	}
}

func TestSkillGetFileUnderAFileIsNotFound(t *testing.T) {
	f := newSkillFixture(t)
	// A path component that is a file fails with ENOTDIR, not ENOENT.
	for _, file := range []string{"SKILL.md/x", "references/guide.md/more.md"} {
		rec := f.get(t, "/skill/plan?file="+file)
		if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "skill-file-not-found") {
			t.Errorf("file %q: status = %d, want 404 skill-file-not-found; body: %s", file, rec.Code, rec.Body.String())
		}
		f.assertNoHostPath(t, rec)
	}
}

func TestSkillGetRefusesSymlinkLoop(t *testing.T) {
	f := newSkillFixture(t)
	planDir := filepath.Join(f.root, "skills", "plan")
	for name, target := range map[string]string{"self.md": "self.md", "ping.md": "pong.md", "pong.md": "ping.md"} {
		if err := os.Symlink(target, filepath.Join(planDir, name)); err != nil {
			t.Fatal(err)
		}
	}
	for _, file := range []string{"self.md", "ping.md", "self.md/x"} {
		rec := f.get(t, "/skill/plan?file="+file)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "invalid-request") {
			t.Errorf("file %q: status = %d, want 400 invalid-request; body: %s", file, rec.Code, rec.Body.String())
		}
		f.assertNoHostPath(t, rec)
	}
	got := decodeSkillDetail(t, f.get(t, "/skill/plan"))
	if want := []string{"SKILL.md", "references/guide.md"}; !slices.Equal(got.Files, want) {
		t.Fatalf("files = %v, want %v: a looping link is not listed", got.Files, want)
	}
}

func TestSkillGetRefusesNULInFile(t *testing.T) {
	f := newSkillFixture(t)
	for _, file := range []string{"SKILL.md\x00", "references/\x00guide.md", "\x00"} {
		rec := f.get(t, "/skill/plan?file="+url.QueryEscape(file))
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "invalid-request") {
			t.Errorf("file %q: status = %d, want 400; body: %s", file, rec.Code, rec.Body.String())
		}
	}
}

func TestSkillGetRefusesNULInContent(t *testing.T) {
	f := newSkillFixture(t)
	// Valid UTF-8, but a NUL byte marks a binary file.
	writeFile(t, filepath.Join(f.root, "skills", "plan", "data.bin"), []byte("abc\x00def"))
	rec := f.get(t, "/skill/plan?file=data.bin")
	if rec.Code != http.StatusUnsupportedMediaType || !strings.Contains(rec.Body.String(), "skill-file-not-text") {
		t.Fatalf("status = %d, want 415 skill-file-not-text; body: %s", rec.Code, rec.Body.String())
	}
}

func TestSkillGetHidesLinksToDotfiles(t *testing.T) {
	f := newSkillFixture(t)
	planDir := filepath.Join(f.root, "skills", "plan")
	if err := os.Symlink(".secret", filepath.Join(planDir, "visible.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".git", filepath.Join(planDir, "cfg")); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"visible.md", "cfg/config"} {
		rec := f.get(t, "/skill/plan?file="+file)
		if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "skill-file-not-found") {
			t.Errorf("file %q: status = %d, want 404 skill-file-not-found; body: %s", file, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "hidden") {
			t.Errorf("file %q: response leaks a dotfile", file)
		}
	}
	got := decodeSkillDetail(t, f.get(t, "/skill/plan"))
	if slices.Contains(got.Files, "visible.md") {
		t.Fatalf("files = %v, want the link to a dotfile left out", got.Files)
	}
}

func TestSkillGetRefusesTraversingName(t *testing.T) {
	f := newSkillFixture(t)
	// Escaped forms reach the handler as a name, which is no skill's.
	for _, name := range []string{"%2e%2e", "plan%2F..", "%2E%2E%2Fplan", "..%2Fplan"} {
		rec := f.get(t, "/skill/"+name)
		if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "skill-not-found") {
			t.Errorf("name %q: status = %d, want 404 skill-not-found; body: %s", name, rec.Code, rec.Body.String())
		}
		f.assertNoHostPath(t, rec)
	}
	// A literal ".." never reaches the skill route: the router redirects
	// to the cleaned path, which is the city itself.
	rec := f.get(t, "/skill/..")
	if loc := rec.Header().Get("Location"); rec.Code != http.StatusTemporaryRedirect || loc != cityURL(f.state, "") {
		t.Fatalf("name \"..\": status = %d location = %q, want a redirect to the city; body: %s", rec.Code, loc, rec.Body.String())
	}
}
