package materialize

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/gastownhall/gascity/internal/config"
)

func TestSharedCatalogInputsRigBeforeCity(t *testing.T) {
	t.Parallel()

	cfg := &config.City{
		PackSkills: []config.DiscoveredSkillCatalog{{SourceDir: "/city/a"}, {SourceDir: "/city/b"}},
		RigPackSkills: map[string][]config.DiscoveredSkillCatalog{
			"fe": {{SourceDir: "/rig/fe"}},
			"be": {{SourceDir: "/rig/be"}},
		},
	}
	sources := func(cats []config.DiscoveredSkillCatalog) []string {
		var out []string
		for _, c := range cats {
			out = append(out, c.SourceDir)
		}
		return out
	}
	cases := []struct {
		name string
		cfg  *config.City
		rig  string
		want []string
	}{
		{name: "nil config", cfg: nil, rig: "fe", want: nil},
		{name: "no rig is city only", cfg: cfg, rig: "", want: []string{"/city/a", "/city/b"}},
		{name: "rig catalogs precede city", cfg: cfg, rig: "fe", want: []string{"/rig/fe", "/city/a", "/city/b"}},
		{name: "unknown rig is city only", cfg: cfg, rig: "nope", want: []string{"/city/a", "/city/b"}},
		{name: "nil rig map is city only", cfg: &config.City{PackSkills: cfg.PackSkills}, rig: "fe", want: []string{"/city/a", "/city/b"}},
	}
	for _, c := range cases {
		c := c
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			if got := sources(SharedCatalogInputs(c.cfg, c.rig)); !reflect.DeepEqual(got, c.want) {
				t.Fatalf("SharedCatalogInputs(%q) = %v, want %v", c.rig, got, c.want)
			}
		})
	}
}

func TestLoadSharedCatalogNilConfigIsEmpty(t *testing.T) {
	cat, err := LoadSharedCatalog(nil, "fe")
	if err != nil {
		t.Fatal(err)
	}
	if len(cat.Entries) != 0 || len(cat.OwnedRoots) != 0 || len(cat.Shadowed) != 0 {
		t.Fatalf("nil config catalog = %+v, want empty", cat)
	}
}

func TestLoadSharedCatalogCityPackSkills(t *testing.T) {
	t.Setenv("GC_HOME", "")
	skillsDir := filepath.Join(t.TempDir(), "skills")
	mkSkill(t, skillsDir, "alpha")
	cat, err := LoadSharedCatalog(&config.City{PackSkillsDir: skillsDir}, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(cat.Entries) != 1 || cat.Entries[0].Name != "alpha" || cat.Entries[0].Origin != "city" {
		t.Fatalf("catalog = %+v", cat)
	}
}

func TestAgentRigScope(t *testing.T) {
	t.Parallel()

	rigs := []config.Rig{
		{Name: "fe", Path: "/rigs/fe"},
		{Name: "be", Path: "/rigs/be"},
	}
	cases := []struct {
		name  string
		agent *config.Agent
		want  string
	}{
		{name: "nil agent", agent: nil, want: ""},
		{name: "city-scoped matching dir stays city", agent: &config.Agent{Scope: "city", Dir: "fe"}, want: ""},
		{name: "rig-scoped matching dir uses rig", agent: &config.Agent{Scope: "rig", Dir: "fe"}, want: "fe"},
		{name: "empty scope matching dir defaults to rig", agent: &config.Agent{Dir: "be"}, want: "be"},
		{name: "plain dir not a rig", agent: &config.Agent{Dir: "workdir"}, want: ""},
	}
	for _, c := range cases {
		c := c
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			if got := AgentRigScope(c.agent, rigs); got != c.want {
				t.Fatalf("AgentRigScope(%+v) = %q, want %q", c.agent, got, c.want)
			}
		})
	}
}

// TestAgentProviderFamily_WrappedCodexResolvesToFamily verifies that a
// wrapped custom provider (base = "builtin:codex") resolves via
// BuiltinFamily to "codex" when consulting the vendor-sink lookup.
// Wrapped aliases previously missed VendorSink because the lookup used
// the raw name.
func TestAgentProviderFamily_WrappedCodexResolvesToFamily(t *testing.T) {
	base := "builtin:codex"
	providers := map[string]config.ProviderSpec{
		// codex uses subcommand-style resume, so a wrapper that overrides
		// Command must declare ResumeCommand (or omit Command to inherit).
		// We model a shell-wrapper alias: Command = "wrapper", resume via
		// the ancestor's binary.
		"codex-mini": {
			Base:          &base,
			Command:       "wrapper",
			ResumeCommand: "codex resume {{.SessionKey}}",
		},
	}
	agent := &config.Agent{Provider: "codex-mini"}
	if got := AgentProviderFamily(agent, "", providers); got != "codex" {
		t.Errorf("AgentProviderFamily(codex-mini) = %q, want %q", got, "codex")
	}
}

// TestAgentProviderFamily_WrappedGeminiResolvesToFamily mirrors the
// codex case for gemini.
func TestAgentProviderFamily_WrappedGeminiResolvesToFamily(t *testing.T) {
	base := "builtin:gemini"
	providers := map[string]config.ProviderSpec{
		"gemini-fast": {Base: &base, Command: "gemini-fast"},
	}
	agent := &config.Agent{Provider: "gemini-fast"}
	if got := AgentProviderFamily(agent, "", providers); got != "gemini" {
		t.Errorf("AgentProviderFamily(gemini-fast) = %q, want %q", got, "gemini")
	}
}

// TestAgentProviderFamily_BuiltinUnchanged confirms the identity
// branch: a literal built-in name returns itself.
func TestAgentProviderFamily_BuiltinUnchanged(t *testing.T) {
	agent := &config.Agent{Provider: "codex"}
	if got := AgentProviderFamily(agent, "", nil); got != "codex" {
		t.Errorf("AgentProviderFamily(codex, nil providers) = %q, want codex", got)
	}
}

// TestAgentProviderFamily_WorkspaceFallback verifies that an agent with
// no explicit provider inherits the workspace default, and that the
// family lookup applies to the workspace value too.
func TestAgentProviderFamily_WorkspaceFallback(t *testing.T) {
	base := "builtin:codex"
	providers := map[string]config.ProviderSpec{
		"codex-mini": {
			Base:          &base,
			Command:       "wrapper",
			ResumeCommand: "codex resume {{.SessionKey}}",
		},
	}
	agent := &config.Agent{} // no explicit provider
	if got := AgentProviderFamily(agent, "codex-mini", providers); got != "codex" {
		t.Errorf("AgentProviderFamily(workspace=codex-mini) = %q, want codex", got)
	}
}

// TestAgentProviderFamily_FullyCustomReturnsRawName confirms the
// fallback path: a custom provider with no built-in ancestor keeps its
// raw name so downstream lookups (VendorSink) fail closed rather than
// silently widening.
func TestAgentProviderFamily_FullyCustomReturnsRawName(t *testing.T) {
	providers := map[string]config.ProviderSpec{
		"bespoke": {Command: "my-bin"},
	}
	agent := &config.Agent{Provider: "bespoke"}
	if got := AgentProviderFamily(agent, "", providers); got != "bespoke" {
		t.Errorf("AgentProviderFamily(fully custom) = %q, want raw name %q", got, "bespoke")
	}
}

// TestAgentProviderFamily_NilAgentReturnsEmpty guards the nil-agent
// contract so skill-materialization callers can short-circuit without a
// nil-check at every call site.
func TestAgentProviderFamily_NilAgentReturnsEmpty(t *testing.T) {
	if got := AgentProviderFamily(nil, "claude", nil); got != "" {
		t.Errorf("AgentProviderFamily(nil agent) = %q, want empty", got)
	}
}

func TestResolveAgentSkillsBranches(t *testing.T) {
	t.Parallel()

	// Build a tiny catalog with one shared entry.
	tmp := t.TempDir()
	sharedRoot := filepath.Join(tmp, "shared")
	mkSkill(t, sharedRoot, "plan")
	sharedSkill := filepath.Join(sharedRoot, "plan")
	shared := CityCatalog{
		Entries:    []SkillEntry{{Name: "plan", Source: sharedSkill, Origin: "city"}},
		OwnedRoots: []string{sharedRoot},
	}

	// Branch 1: eligible + shared catalog.
	t.Run("claude eligible shared catalog", func(t *testing.T) {
		t.Parallel()
		a := &config.Agent{Provider: "claude"}
		desired := ResolveAgentSkills(&shared, a, "", nil, nil)
		if len(desired) != 1 || desired[0].Name != "plan" {
			t.Fatalf("desired = %+v", desired)
		}
	})

	// Branch 2: ineligible provider (copilot) returns nothing — no sink.
	t.Run("copilot provider has no sink", func(t *testing.T) {
		t.Parallel()
		a := &config.Agent{Provider: "copilot"}
		desired := ResolveAgentSkills(&shared, a, "", nil, nil)
		if desired != nil {
			t.Fatalf("want nil, got %+v", desired)
		}
	})

	// Branch 3: eligible provider + per-agent local skills overlay.
	t.Run("agent-local catalog overlay", func(t *testing.T) {
		t.Parallel()
		agentDir := filepath.Join(tmp, "agents", "worker-a", "skills")
		mkSkill(t, agentDir, "private")
		a := &config.Agent{Provider: "codex", SkillsDir: agentDir}
		desired := ResolveAgentSkills(&shared, a, "", nil, nil)
		if names := skillEntryNames(desired); !reflect.DeepEqual(names, []string{"plan", "private"}) {
			t.Fatalf("names = %v", names)
		}
	})

	// Agent-local entry wins over a same-name shared entry.
	t.Run("agent-local wins on collision", func(t *testing.T) {
		t.Parallel()
		agentDir := filepath.Join(tmp, "agents", "worker-c", "skills")
		mkSkill(t, agentDir, "plan")
		a := &config.Agent{Provider: "claude", SkillsDir: agentDir}
		desired := ResolveAgentSkills(&shared, a, "", nil, nil)
		if len(desired) != 1 || desired[0].Origin != "agent" {
			t.Fatalf("desired = %+v, want agent-local plan", desired)
		}
	})

	// Branch 4: city catalog nil (load failed) — agent-local skills still work.
	t.Run("nil city catalog + agent-local only", func(t *testing.T) {
		t.Parallel()
		agentDir := filepath.Join(tmp, "agents", "worker-b", "skills")
		mkSkill(t, agentDir, "only")
		a := &config.Agent{Provider: "gemini", SkillsDir: agentDir}
		desired := ResolveAgentSkills(nil, a, "", nil, nil)
		if len(desired) != 1 || desired[0].Name != "only" {
			t.Fatalf("desired = %+v", desired)
		}
	})

	// Empty catalog + no agent skills → nothing.
	t.Run("no skills anywhere", func(t *testing.T) {
		t.Parallel()
		a := &config.Agent{Provider: "claude"}
		empty := CityCatalog{}
		desired := ResolveAgentSkills(&empty, a, "", nil, nil)
		if desired != nil {
			t.Fatalf("want nil, got %+v", desired)
		}
	})

	t.Run("nil agent", func(t *testing.T) {
		t.Parallel()
		if desired := ResolveAgentSkills(&shared, nil, "claude", nil, nil); desired != nil {
			t.Fatalf("want nil, got %+v", desired)
		}
	})

	// Workspace-provider fallback: agent without explicit provider
	// inherits from workspace.
	t.Run("agent inherits workspace provider", func(t *testing.T) {
		t.Parallel()
		a := &config.Agent{Name: "worker"} // Provider="" — inherits.
		desired := ResolveAgentSkills(&shared, a, "claude", nil, nil)
		if len(desired) != 1 || desired[0].Name != "plan" {
			t.Fatalf("desired = %+v (workspace-provider fallback broken)", desired)
		}
	})

	// Agent-catalog load error surfaces on the warn writer. Use a
	// directory with no-read permissions so os.ReadDir fails with an
	// error that is NOT ErrNotExist (which readSkillDir handles
	// specially).
	t.Run("agent catalog load error logs to warn writer", func(t *testing.T) {
		t.Parallel()
		unreadable := filepath.Join(tmp, "unreadable-skills")
		if err := os.Mkdir(unreadable, 0o000); err != nil {
			t.Fatal(err)
		}
		// Restore perms at cleanup so t.TempDir can remove the tree.
		t.Cleanup(func() { _ = os.Chmod(unreadable, 0o755) })

		// Running as root would bypass the permissions check. Skip if
		// the unreadable dir is actually readable (e.g., in CI root).
		if _, err := os.ReadDir(unreadable); err == nil {
			t.Skip("environment ignores chmod 000 (likely running as root)")
		}

		a := &config.Agent{Name: "worker", Provider: "claude", SkillsDir: unreadable}
		var buf strings.Builder
		desired := ResolveAgentSkills(&shared, a, "", nil, &buf)
		if got := buf.String(); !strings.HasPrefix(got, "LoadAgentCatalog ") || !strings.Contains(got, "(agent-local skills omitted)") {
			t.Errorf("expected a caller-neutral LoadAgentCatalog warning, got %q", got)
		}
		if len(desired) != 1 || desired[0].Name != "plan" {
			t.Fatalf("shared skills must survive an agent catalog failure, got %+v", desired)
		}
	})
}

func TestResolveAgentSkillsFiltersCombinedCatalog(t *testing.T) {
	agentDir := t.TempDir()
	for _, name := range []string{"local-keep", "local-drop"} {
		mkSkill(t, agentDir, name)
	}
	shared := CityCatalog{Entries: []SkillEntry{
		{Name: "shared-keep"}, {Name: "shared-drop"}, {Name: "excluded"},
	}}
	agent := &config.Agent{
		Provider: "codex", SkillsDir: agentDir,
		SkillInclude: []string{"shared-keep", "local-keep", "excluded"},
		SkillExclude: []string{"excluded"},
	}
	if got := skillEntryNames(ResolveAgentSkills(&shared, agent, "", nil, nil)); !reflect.DeepEqual(got, []string{"local-keep", "shared-keep"}) {
		t.Fatalf("filtered names = %v", got)
	}
}

func TestFilterSkillEntries(t *testing.T) {
	t.Parallel()
	entries := []SkillEntry{{Name: "a"}, {Name: "b"}, {Name: "c"}}
	cases := []struct {
		name             string
		include, exclude []string
		want             []string
	}{
		{name: "no filter admits all", want: []string{"a", "b", "c"}},
		{name: "include narrows", include: []string{"a", "c"}, want: []string{"a", "c"}},
		{name: "exclude removes", exclude: []string{"b"}, want: []string{"a", "c"}},
		{name: "exclude wins over include", include: []string{"a", "b"}, exclude: []string{"b"}, want: []string{"a"}},
		{name: "names are trimmed", include: []string{" a "}, exclude: []string{" c"}, want: []string{"a"}},
		{name: "include of unknown admits none", include: []string{"z"}, want: []string{}},
	}
	for _, c := range cases {
		c := c
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			if got := skillEntryNames(FilterSkillEntries(entries, c.include, c.exclude)); !reflect.DeepEqual(got, c.want) {
				t.Fatalf("FilterSkillEntries(%v, %v) = %v, want %v", c.include, c.exclude, got, c.want)
			}
		})
	}
}

func skillEntryNames(entries []SkillEntry) []string {
	out := make([]string, len(entries))
	for i, e := range entries {
		out[i] = e.Name
	}
	return out
}
