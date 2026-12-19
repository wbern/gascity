package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/BurntSushi/toml"
	"github.com/gastownhall/gascity/internal/config"
)

// writeProviderSettingsCity writes a city with one agent per entry of agents
// (name -> agent.toml body) and two city MCP servers: "notes", which every
// session receives, and "sentry", which is limited to Codex on gpt-5.4 and
// carries Codex-native settings.
func writeProviderSettingsCity(t *testing.T, agents map[string]string) string {
	t.Helper()
	clearGCEnv(t)
	cityDir := t.TempDir()
	t.Setenv("GC_CITY", cityDir)
	t.Setenv("GC_HOME", t.TempDir())

	write := func(rel, body string) {
		t.Helper()
		path := filepath.Join(cityDir, rel)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatalf("MkdirAll(%s): %v", filepath.Dir(rel), err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatalf("WriteFile(%s): %v", rel, err)
		}
	}
	write("city.toml", `[workspace]
provider = "codex"

[beads]
provider = "file"

[providers.codex]
command = "echo"
prompt_mode = "none"

[providers.gemini]
command = "echo"
prompt_mode = "none"
`)
	write("pack.toml", "[pack]\nname = \"test\"\nversion = \"0.1.0\"\nschema = 2\n")
	write(filepath.Join(".gc", "site.toml"), "workspace_name = \"test-city\"\n")
	for name, body := range agents {
		write(filepath.Join("agents", name, "agent.toml"), body)
	}
	write(filepath.Join("mcp", "notes.toml"), "name = \"notes\"\ncommand = \"uvx\"\nargs = [\"notes-mcp\"]\n")
	write(filepath.Join("mcp", "sentry.toml"), `name = "sentry"
command = "uvx"
args = ["sentry-mcp"]
include_providers = ["claude", "codex"]

[providers.codex]
include_models = ["gpt-5.4"]
enabled_tools = ["search_issues"]
startup_timeout_sec = 30
`)
	return cityDir
}

type codexMCPEntry struct {
	Command           string   `toml:"command"`
	EnabledTools      []string `toml:"enabled_tools"`
	StartupTimeoutSec int      `toml:"startup_timeout_sec"`
}

func projectMCPForAgent(t *testing.T, agent string) string {
	t.Helper()
	workdir := t.TempDir()
	var stdout, stderr bytes.Buffer
	code := run([]string{
		"internal", "project-mcp",
		"--agent", agent,
		"--identity", agent,
		"--workdir", workdir,
	}, &stdout, &stderr)
	if code != 0 {
		t.Fatalf("project-mcp %s: exit %d: stderr=%q stdout=%q", agent, code, stderr.String(), stdout.String())
	}
	return workdir
}

func readCodexMCPServers(t *testing.T, workdir string) map[string]codexMCPEntry {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(workdir, ".codex", "config.toml"))
	if err != nil {
		t.Fatalf("ReadFile(.codex/config.toml): %v", err)
	}
	var doc struct {
		MCPServers map[string]codexMCPEntry `toml:"mcp_servers"`
	}
	if _, err := toml.Decode(string(data), &doc); err != nil {
		t.Fatalf("decoding .codex/config.toml: %v", err)
	}
	return doc.MCPServers
}

func TestInternalProjectMCPAppliesProviderSettingsForConfiguredModel(t *testing.T) {
	writeProviderSettingsCity(t, map[string]string{
		"full": "provider = \"codex\"\n\n[option_defaults]\nmodel = \"gpt-5.4\"\n",
		"mini": "provider = \"codex\"\n\n[option_defaults]\nmodel = \"gpt-5.4-mini\"\n",
	})

	full := readCodexMCPServers(t, projectMCPForAgent(t, "full"))
	sentry, ok := full["sentry"]
	if !ok {
		t.Fatalf("gpt-5.4 agent: sentry missing from %v", full)
	}
	if len(sentry.EnabledTools) != 1 || sentry.EnabledTools[0] != "search_issues" || sentry.StartupTimeoutSec != 30 {
		t.Fatalf("gpt-5.4 agent: sentry = %+v, want codex settings projected", sentry)
	}
	if notes := full["notes"]; len(notes.EnabledTools) != 0 || notes.StartupTimeoutSec != 0 {
		t.Fatalf("gpt-5.4 agent: notes = %+v, want no settings", notes)
	}

	mini := readCodexMCPServers(t, projectMCPForAgent(t, "mini"))
	if _, ok := mini["sentry"]; ok {
		t.Fatalf("gpt-5.4-mini agent: sentry projected, want it skipped: %v", mini)
	}
	if _, ok := mini["notes"]; !ok {
		t.Fatalf("gpt-5.4-mini agent: notes missing from %v", mini)
	}
}

func TestInternalProjectMCPSkipsServerForExcludedProvider(t *testing.T) {
	writeProviderSettingsCity(t, map[string]string{
		"scout": "provider = \"gemini\"\n",
	})

	workdir := projectMCPForAgent(t, "scout")
	data, err := os.ReadFile(filepath.Join(workdir, ".gemini", "settings.json"))
	if err != nil {
		t.Fatalf("ReadFile(.gemini/settings.json): %v", err)
	}
	if bytes.Contains(data, []byte(`"sentry"`)) {
		t.Fatalf("gemini agent: sentry projected, want it skipped:\n%s", data)
	}
	if !bytes.Contains(data, []byte(`"notes"`)) {
		t.Fatalf("gemini agent: notes missing:\n%s", data)
	}
}

func TestMCPConfiguredModel(t *testing.T) {
	t.Parallel()

	if got := mcpConfiguredModel(nil); got != "" {
		t.Fatalf("mcpConfiguredModel(nil) = %q, want empty", got)
	}
	resolved := &config.ResolvedProvider{EffectiveDefaults: map[string]string{"model": " gpt-5.4 "}}
	if got := mcpConfiguredModel(resolved); got != "gpt-5.4" {
		t.Fatalf("mcpConfiguredModel = %q, want gpt-5.4", got)
	}
	if got := mcpConfiguredModel(&config.ResolvedProvider{}); got != "" {
		t.Fatalf("mcpConfiguredModel(no model) = %q, want empty", got)
	}
}

func TestResolveAgentMCPProjectionAppliesProviderRulesInBand(t *testing.T) {
	cityPath := t.TempDir()
	agentMCP := filepath.Join(cityPath, "agents", "scout", "mcp")
	writeMCPSource(t, filepath.Join(agentMCP, "notes.toml"), `
name = "notes"
command = "uvx"
args = ["notes-mcp"]
`)
	writeMCPSource(t, filepath.Join(agentMCP, "sentry.toml"), `
name = "sentry"
command = "uvx"
args = ["sentry-mcp"]
exclude_providers = ["gemini"]
`)
	cfg := &config.City{
		Workspace: config.Workspace{Provider: "gemini"},
		Providers: map[string]config.ProviderSpec{
			"gemini": {Command: "echo", PromptMode: "none"},
		},
		Agents: []config.Agent{
			{Name: "scout", Scope: "city", Provider: "gemini", MCPDir: agentMCP},
		},
	}

	mcp, err := resolveAgentMCPProjection(cityPath, cfg, &cfg.Agents[0], "scout", cityPath, "gemini", "", true)
	if err != nil {
		t.Fatalf("resolveAgentMCPProjection: %v", err)
	}
	var names []string
	for _, server := range mcp.Catalog.Servers {
		names = append(names, server.Name)
	}
	if len(names) != 1 || names[0] != "notes" {
		t.Fatalf("in-band catalog = %v, want [notes]: an excluded provider must not receive the server over ACP either", names)
	}
}
