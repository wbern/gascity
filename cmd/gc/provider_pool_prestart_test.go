package main

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/config"
	"github.com/gastownhall/gascity/internal/fsys"
	"github.com/gastownhall/gascity/internal/materialize"
	"github.com/gastownhall/gascity/internal/session"
	"github.com/gastownhall/gascity/internal/shellquote"
)

// prestartPoolProviders is a two-engine pool whose entries differ in both
// skill sink (claude: .claude/skills, codex: .agents/skills) and MCP target
// (claude: .mcp.json, codex: .codex/...), so a pre-start that ignores the
// bound provider writes the wrong engine's files.
func prestartPoolProviders() map[string]config.ProviderSpec {
	claudeBase := "builtin:claude"
	codexBase := "builtin:codex"
	return map[string]config.ProviderSpec{
		"claude-pool": {Base: &claudeBase, Command: "echo", PromptMode: "none"},
		"codex-pool":  {Base: &codexBase, Command: "echo", PromptMode: "none", ResumeCommand: "echo resume {{.SessionKey}}"},
	}
}

func preStartEntry(t *testing.T, preStart []string, marker string) string {
	t.Helper()
	for _, entry := range preStart {
		if strings.Contains(entry, marker) {
			return entry
		}
	}
	t.Fatalf("no %q PreStart entry in %v", marker, preStart)
	return ""
}

// gcw-9gs8w (Fable r2 blocker on #357): a pooled session rotated off
// provider_pool[0] must hand its bound provider to the stage-2 skills and
// MCP pre-starts, which otherwise re-resolve the template by name and
// write provider_pool[0]'s skill sink and MCP file. An agent without a pool
// keeps the command it had, so its runtime fingerprint does not drift.
func TestResolveTemplatePooledStage2PreStartCarriesBoundProvider(t *testing.T) {
	cityPath := t.TempDir()
	if err := os.MkdirAll(filepath.Join(cityPath, ".gc"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeMCPSource(t, filepath.Join(cityPath, "mcp", "notes.toml"), `
name = "notes"
command = "uvx"
`)
	skillDir := filepath.Join(cityPath, "skills", "plan")
	writeSkillSource(t, skillDir)
	sharedCat := materialize.CityCatalog{
		OwnedRoots: []string{filepath.Join(cityPath, "skills")},
		Entries:    []materialize.SkillEntry{{Name: "plan", Source: skillDir, Origin: "city"}},
	}
	cityCfg := &config.City{
		Workspace:  config.Workspace{Name: "test-city"},
		Providers:  prestartPoolProviders(),
		PackMCPDir: filepath.Join(cityPath, "mcp"),
	}
	pooled := &config.Agent{
		Name:         "worker",
		Scope:        "city",
		ProviderPool: []string{"claude-pool", "codex-pool"},
		WorkDir:      ".gc/worktrees/worker-1",
	}
	plain := &config.Agent{
		Name:     "plain",
		Scope:    "city",
		Provider: "claude-pool",
		WorkDir:  ".gc/worktrees/plain-1",
	}
	cityCfg.Agents = []config.Agent{*pooled, *plain}
	bp := &agentBuildParams{
		city:            cityCfg,
		cityName:        "test-city",
		cityPath:        cityPath,
		workspace:       &cityCfg.Workspace,
		providers:       cityCfg.Providers,
		lookPath:        stubLookPath,
		fs:              fsys.OSFS{},
		beaconTime:      time.Unix(0, 0),
		beadNames:       make(map[string]string),
		stderr:          io.Discard,
		skillCatalog:    &sharedCat,
		sessionProvider: "tmux",
		readOnly:        true,
	}

	for _, tc := range []struct {
		name     string
		provider string
		wantMCP  string
	}{
		{name: "fresh row binds provider_pool[0]", provider: "", wantMCP: "mcp:claude"},
		{name: "rotated row binds its recorded entry", provider: "codex-pool", wantMCP: "mcp:codex"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tp, err := resolveTemplateForSessionBeadInfo(bp, pooled, "worker", nil, session.Info{
				ID:                  "sess-1",
				SessionNameMetadata: "worker",
				Provider:            tc.provider,
			})
			if err != nil {
				t.Fatalf("resolveTemplateForSessionBeadInfo: %v", err)
			}
			bound := tp.ResolvedProvider.Name
			if tc.provider != "" && bound != tc.provider {
				t.Fatalf("resolved provider = %q, want %q", bound, tc.provider)
			}
			wantFlag := " --provider " + shellquote.Join([]string{bound})
			for _, marker := range []string{"internal materialize-skills", "internal project-mcp"} {
				if entry := preStartEntry(t, tp.Hints.PreStart, marker); !strings.HasSuffix(entry, wantFlag) {
					t.Errorf("%s PreStart = %q, want it to end with %q", marker, entry, wantFlag)
				}
			}
			if tp.FPExtra[tc.wantMCP] == "" {
				t.Errorf("FPExtra has no %s entry for the bound provider: %+v", tc.wantMCP, tp.FPExtra)
			}
		})
	}

	t.Run("agent without provider_pool keeps its command", func(t *testing.T) {
		tp, err := resolveTemplate(bp, plain, "plain", nil)
		if err != nil {
			t.Fatalf("resolveTemplate: %v", err)
		}
		for _, marker := range []string{"internal materialize-skills", "internal project-mcp"} {
			if entry := preStartEntry(t, tp.Hints.PreStart, marker); strings.Contains(entry, "--provider") {
				t.Errorf("unpooled %s PreStart = %q, want no --provider", marker, entry)
			}
		}
	})
}

// writePooledPreStartCity writes a city whose mayor declares
// provider_pool = [claude-pool, codex-pool] with no provider, a workspace
// default of codex-pool (which an unbound skill lookup used to fall back
// to), one city skill and one MCP server.
func writePooledPreStartCity(t *testing.T) {
	t.Helper()
	clearGCEnv(t)
	cityDir := t.TempDir()
	t.Setenv("GC_CITY", cityDir)
	t.Setenv("GC_HOME", t.TempDir())
	writeProjectedMCPCity(t, cityDir, `[workspace]
name = "test-city"
provider = "codex-pool"

[beads]
provider = "file"

[providers.claude-pool]
base = "builtin:claude"
command = "echo"
prompt_mode = "none"

[providers.codex-pool]
base = "builtin:codex"
command = "echo"
prompt_mode = "none"
resume_command = "echo resume {{.SessionKey}}"
`, `
provider_pool = ["claude-pool", "codex-pool"]
scope = "city"
`)
	writeCatalogFile(t, cityDir, "mcp/notes.toml", `
name = "notes"
command = "uvx"
`)
	writeSkillSource(t, filepath.Join(cityDir, "skills", "plan"))
}

func pathExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

// The pre-start commands bind before resolving: --provider codex-pool
// materializes into codex's sink and projects codex's MCP file, and writes
// nothing for claude. Without --provider both follow provider_pool[0], so
// skills and MCP agree (skills used to fall back to workspace.provider).
func TestInternalPreStartCommandsBindPoolProvider(t *testing.T) {
	claudeSink, _ := materialize.VendorSink("claude")
	codexSink, _ := materialize.VendorSink("codex")

	for _, tc := range []struct {
		name      string
		provider  []string
		wantSink  string
		otherSink string
		wantMCP   func(string) bool
	}{
		{
			name:      "rotated to codex-pool",
			provider:  []string{"--provider", "codex-pool"},
			wantSink:  codexSink,
			otherSink: claudeSink,
			wantMCP: func(workdir string) bool {
				return !pathExists(filepath.Join(workdir, ".mcp.json")) && pathExists(filepath.Join(workdir, ".codex"))
			},
		},
		{
			name:      "unbound follows provider_pool[0]",
			wantSink:  claudeSink,
			otherSink: codexSink,
			wantMCP: func(workdir string) bool {
				return pathExists(filepath.Join(workdir, ".mcp.json")) && !pathExists(filepath.Join(workdir, ".codex"))
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			writePooledPreStartCity(t)
			workdir := t.TempDir()

			var stdout, stderr bytes.Buffer
			args := append([]string{"internal", "materialize-skills", "--best-effort", "--agent", "mayor", "--workdir", workdir}, tc.provider...)
			if code := run(args, &stdout, &stderr); code != 0 {
				t.Fatalf("materialize-skills exit %d: stderr=%q", code, stderr.String())
			}
			if !pathExists(filepath.Join(workdir, tc.wantSink, "plan")) {
				t.Errorf("skill plan not materialized into %s; stdout=%q stderr=%q", tc.wantSink, stdout.String(), stderr.String())
			}
			if pathExists(filepath.Join(workdir, tc.otherSink)) {
				t.Errorf("skills materialized into the other engine's sink %s", tc.otherSink)
			}

			stdout.Reset()
			stderr.Reset()
			args = append([]string{"internal", "project-mcp", "--agent", "mayor", "--workdir", workdir}, tc.provider...)
			if code := run(args, &stdout, &stderr); code != 0 {
				t.Fatalf("project-mcp exit %d: stderr=%q", code, stderr.String())
			}
			if !tc.wantMCP(workdir) {
				t.Errorf("MCP projected for the wrong engine; stdout=%q", stdout.String())
			}
		})
	}
}

// A --provider that is no longer in the pool (the pool changed after the
// command was rendered) writes nothing rather than the default engine's
// files: project-mcp fails, best-effort materialize-skills skips.
func TestInternalPreStartCommandsRefuseProviderOutsidePool(t *testing.T) {
	writePooledPreStartCity(t)
	workdir := t.TempDir()

	var stdout, stderr bytes.Buffer
	if code := run([]string{"internal", "materialize-skills", "--best-effort", "--agent", "mayor", "--workdir", workdir, "--provider", "gone"}, &stdout, &stderr); code != 0 {
		t.Fatalf("best-effort materialize-skills exit %d, want 0: stderr=%q", code, stderr.String())
	}
	if !strings.Contains(stderr.String(), `provider "gone" is not in agent "mayor" provider_pool`) {
		t.Errorf("materialize-skills stderr = %q, want the pool refusal", stderr.String())
	}

	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"internal", "project-mcp", "--agent", "mayor", "--workdir", workdir, "--provider", "gone"}, &stdout, &stderr); code == 0 {
		t.Fatalf("project-mcp with a provider outside the pool exited 0")
	}
	entries, err := os.ReadDir(workdir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("refused pre-starts wrote into the workdir: %v", entries)
	}
}

func TestBindPreStartProvider(t *testing.T) {
	agent := config.Agent{Name: "worker", Provider: "claude-pool", ProviderPool: []string{"claude-pool", "codex-pool"}}
	if got, err := bindPreStartProvider(agent, ""); err != nil || !reflect.DeepEqual(got, agent) {
		t.Fatalf("empty flag = %+v, %v; want agent unchanged", got, err)
	}
	if got, err := bindPreStartProvider(agent, " codex-pool "); err != nil || got.Provider != "codex-pool" {
		t.Fatalf("pool entry = %q, %v; want codex-pool", got.Provider, err)
	}
	if _, err := bindPreStartProvider(agent, "gemini"); err == nil {
		t.Fatal("provider outside the pool bound without error")
	}
	plain := config.Agent{Name: "plain", Provider: "claude-pool"}
	if got, err := bindPreStartProvider(plain, "claude-pool"); err != nil || !reflect.DeepEqual(got, plain) {
		t.Fatalf("--provider naming an unpooled agent's own provider = %+v, %v; want agent unchanged", got, err)
	}
	if _, err := bindPreStartProvider(plain, "codex-pool"); err == nil {
		t.Fatal("--provider naming another engine on an unpooled agent bound without error")
	}
}

// A live seat rotated to a later pool entry is probed for that engine's
// processes, not provider_pool[0]'s.
func TestPoolSeatProcessNamesUsesTheSeatsBoundProvider(t *testing.T) {
	providers := prestartPoolProviders()
	bp := &agentBuildParams{workspace: &config.Workspace{}, providers: providers, lookPath: stubLookPath}
	agent := &config.Agent{Name: "worker", ProviderPool: []string{"claude-pool", "codex-pool"}}

	want := func(name string) []string {
		bound := agent.BindPoolSessionProvider(name)
		resolved, err := config.ResolveProvider(&bound, bp.workspace, providers, stubLookPath)
		if err != nil {
			t.Fatalf("ResolveProvider(%s): %v", name, err)
		}
		return resolved.ProcessNames
	}
	claudeNames, codexNames := want("claude-pool"), want("codex-pool")
	if reflect.DeepEqual(claudeNames, codexNames) {
		t.Fatalf("fixture engines share process names %v; the test cannot tell them apart", claudeNames)
	}
	if got := poolSeatProcessNames(bp, agent, session.Info{Provider: "codex-pool"}); !reflect.DeepEqual(got, codexNames) {
		t.Errorf("rotated seat process names = %v, want codex's %v", got, codexNames)
	}
	if got := poolSeatProcessNames(bp, agent, session.Info{}); !reflect.DeepEqual(got, claudeNames) {
		t.Errorf("fresh seat process names = %v, want provider_pool[0]'s %v", got, claudeNames)
	}
}

// The rotation writes a private copy of the finalize patch: a builder may
// hand back a shared map, which must not gain the rotated provider.
func TestStopChoiceRotationDoesNotMutateTheBuildersPatch(t *testing.T) {
	cfg := testProviderPoolCityConfig()
	agent := &config.Agent{
		Name:         "mayor",
		Provider:     "codex-crew",
		ProviderPool: []string{"codex-crew", "claude-sonnet-polecat-kb"},
	}
	cfg.Agents = []config.Agent{*agent}
	row := session.Info{ID: "sess-1", Template: "mayor", Provider: "codex-crew", WakeMode: "resume"}
	world := &World{
		CityPath: t.TempDir(),
		Env:      &reconcileEnv{Cfg: cfg},
		Templates: &templateMemo{
			entries: map[templateMemoKey]templateResolution{templateMemoKeyOf(row): {Agent: agent}},
		},
	}
	shared := session.MetadataPatch{"state": "asleep"}
	got := stopChoice(txView{
		Now:   time.Now().UTC(),
		World: world,
		Row:   row,
		It: intent{
			Reason: decideRestartRequested,
			Finish: func(finalizeFacts) finalizeChoice { return finalizeChoice{Patch: shared} },
		},
	}, finalizeWork{free: true}, nil)
	if got.Patch["provider"] != "claude-sonnet-polecat-kb" {
		t.Fatalf("rotated provider = %q, want claude-sonnet-polecat-kb", got.Patch["provider"])
	}
	if want := (session.MetadataPatch{"state": "asleep"}); !reflect.DeepEqual(shared, want) {
		t.Fatalf("builder's shared patch mutated to %v, want %v", shared, want)
	}
}
