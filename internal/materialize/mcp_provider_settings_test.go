package materialize

import (
	"encoding/json"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/BurntSushi/toml"
	"github.com/gastownhall/gascity/internal/fsys"
)

const providerSettingsServerTOML = `name = "sentry"
command = "uvx"
args = ["sentry-mcp"]
exclude_providers = ["gemini"]

[providers.claude]
always_load = false

[providers.codex]
include_models = ["gpt-5.4"]
enabled_tools = ["search_issues", "get_issue_details"]
startup_timeout_sec = 30

[providers.antigravity]
exclude_models = ["gemini-3-flash"]
`

func loadOneMCPServer(t *testing.T, body string) MCPServer {
	t.Helper()
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "sentry.toml"), body)
	servers, err := LoadMCPDir(dir, "city", nil)
	if err != nil {
		t.Fatalf("LoadMCPDir: %v", err)
	}
	if len(servers) != 1 {
		t.Fatalf("LoadMCPDir returned %d servers, want 1", len(servers))
	}
	return servers[0]
}

func TestLoadMCPDirParsesProviderSettings(t *testing.T) {
	t.Parallel()

	server := loadOneMCPServer(t, providerSettingsServerTOML)

	if got, want := server.ExcludeProviders, []string{"gemini"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("ExcludeProviders = %v, want %v", got, want)
	}
	if len(server.IncludeProviders) != 0 {
		t.Fatalf("IncludeProviders = %v, want none", server.IncludeProviders)
	}
	alwaysLoad := false
	want := map[string]MCPProviderSettings{
		MCPProviderClaude: {AlwaysLoad: &alwaysLoad},
		MCPProviderCodex: {
			IncludeModels:     []string{"gpt-5.4"},
			EnabledTools:      []string{"search_issues", "get_issue_details"},
			StartupTimeoutSec: 30,
		},
		MCPProviderAntigravity: {ExcludeModels: []string{"gemini-3-flash"}},
	}
	if !reflect.DeepEqual(server.Providers, want) {
		t.Fatalf("Providers = %#v, want %#v", server.Providers, want)
	}
}

func TestLoadMCPDirWithoutProviderSettingsLeavesThemUnset(t *testing.T) {
	t.Parallel()

	server := loadOneMCPServer(t, "name = \"sentry\"\ncommand = \"uvx\"\n")
	if server.IncludeProviders != nil || server.ExcludeProviders != nil || server.Providers != nil {
		t.Fatalf("server = %#v, want no provider rules or settings", server)
	}
}

func TestLoadMCPDirRejectsInvalidProviderSettings(t *testing.T) {
	t.Parallel()

	const base = "name = \"sentry\"\ncommand = \"uvx\"\n"
	tests := []struct {
		name    string
		body    string
		wantErr string
	}{
		{
			name:    "unknown top-level key",
			body:    base + "always_load = true\n",
			wantErr: `unknown key(s) always_load`,
		},
		{
			name:    "unknown provider block",
			body:    base + "[providers.vscode]\ninclude_models = [\"x\"]\n",
			wantErr: `unknown key(s) providers.vscode`,
		},
		{
			name:    "codex key in claude block",
			body:    base + "[providers.claude]\nenabled_tools = [\"x\"]\n",
			wantErr: `unknown key(s) providers.claude.enabled_tools`,
		},
		{
			name:    "claude key in gemini block",
			body:    base + "[providers.gemini]\nalways_load = true\n",
			wantErr: `unknown key(s) providers.gemini.always_load`,
		},
		{
			name:    "misspelled codex key",
			body:    base + "[providers.codex]\nstartup_timeout = 10\n",
			wantErr: `unknown key(s) providers.codex.startup_timeout`,
		},
		{
			name:    "unknown provider in include list",
			body:    base + "include_providers = [\"claude\", \"vscode\"]\n",
			wantErr: `include_providers: unknown provider "vscode"`,
		},
		{
			name:    "unknown provider in exclude list",
			body:    base + "exclude_providers = [\"Claude\"]\n",
			wantErr: `exclude_providers: unknown provider "Claude"`,
		},
		{
			name:    "both provider lists",
			body:    base + "include_providers = [\"claude\"]\nexclude_providers = [\"codex\"]\n",
			wantErr: `set at most one of include_providers and exclude_providers`,
		},
		{
			name:    "both model lists",
			body:    base + "[providers.codex]\ninclude_models = [\"a\"]\nexclude_models = [\"b\"]\n",
			wantErr: `providers.codex: set at most one of include_models and exclude_models`,
		},
		{
			name:    "blank model",
			body:    base + "[providers.codex]\ninclude_models = [\" \"]\n",
			wantErr: `providers.codex.include_models: empty entry`,
		},
		{
			name:    "empty enabled_tools",
			body:    base + "[providers.codex]\nenabled_tools = []\n",
			wantErr: `providers.codex.enabled_tools: must list at least one tool`,
		},
		{
			name:    "blank enabled tool",
			body:    base + "[providers.codex]\nenabled_tools = [\"\"]\n",
			wantErr: `providers.codex.enabled_tools: empty entry`,
		},
		{
			name:    "non-positive startup timeout",
			body:    base + "[providers.codex]\nstartup_timeout_sec = 0\n",
			wantErr: `providers.codex.startup_timeout_sec: must be positive`,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			dir := t.TempDir()
			mustWriteFile(t, filepath.Join(dir, "sentry.toml"), tt.body)
			_, err := LoadMCPDir(dir, "city", nil)
			if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
				t.Fatalf("LoadMCPDir error = %v, want substring %q", err, tt.wantErr)
			}
		})
	}
}

func TestMCPServerProjectsTo(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name     string
		server   MCPServer
		provider string
		model    string
		want     bool
	}{
		{name: "no rules", server: MCPServer{}, provider: MCPProviderGemini, want: true},
		{name: "included provider", server: MCPServer{IncludeProviders: []string{"claude", "codex"}}, provider: MCPProviderCodex, want: true},
		{name: "provider not included", server: MCPServer{IncludeProviders: []string{"claude"}}, provider: MCPProviderCodex, want: false},
		{name: "excluded provider", server: MCPServer{ExcludeProviders: []string{"gemini"}}, provider: MCPProviderGemini, want: false},
		{name: "provider not excluded", server: MCPServer{ExcludeProviders: []string{"gemini"}}, provider: MCPProviderAntigravity, want: true},
		{
			name:     "included model",
			server:   MCPServer{Providers: map[string]MCPProviderSettings{MCPProviderCodex: {IncludeModels: []string{"gpt-5.4"}}}},
			provider: MCPProviderCodex, model: "gpt-5.4", want: true,
		},
		{
			name:     "model not included",
			server:   MCPServer{Providers: map[string]MCPProviderSettings{MCPProviderCodex: {IncludeModels: []string{"gpt-5.4"}}}},
			provider: MCPProviderCodex, model: "gpt-5.4-mini", want: false,
		},
		{
			name:     "unknown model is never included",
			server:   MCPServer{Providers: map[string]MCPProviderSettings{MCPProviderCodex: {IncludeModels: []string{"gpt-5.4"}}}},
			provider: MCPProviderCodex, model: "", want: false,
		},
		{
			name:     "excluded model",
			server:   MCPServer{Providers: map[string]MCPProviderSettings{MCPProviderAntigravity: {ExcludeModels: []string{"gemini-3-flash"}}}},
			provider: MCPProviderAntigravity, model: "gemini-3-flash", want: false,
		},
		{
			name:     "unknown model is never excluded",
			server:   MCPServer{Providers: map[string]MCPProviderSettings{MCPProviderAntigravity: {ExcludeModels: []string{"gemini-3-flash"}}}},
			provider: MCPProviderAntigravity, model: "", want: true,
		},
		{
			name:     "model rules of another provider do not apply",
			server:   MCPServer{Providers: map[string]MCPProviderSettings{MCPProviderCodex: {IncludeModels: []string{"gpt-5.4"}}}},
			provider: MCPProviderClaude, model: "opus", want: true,
		},
		{
			name: "provider rule wins over model rule",
			server: MCPServer{
				ExcludeProviders: []string{"codex"},
				Providers:        map[string]MCPProviderSettings{MCPProviderCodex: {IncludeModels: []string{"gpt-5.4"}}},
			},
			provider: MCPProviderCodex, model: "gpt-5.4", want: false,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			if got := tt.server.ProjectsTo(tt.provider, tt.model); got != tt.want {
				t.Fatalf("ProjectsTo(%q, %q) = %v, want %v", tt.provider, tt.model, got, tt.want)
			}
		})
	}
}

// projectSettingsGolden loads providerSettingsServerTOML, keeps it only when
// it projects to provider running model, and returns the target file the
// projection writes ("" when nothing is written).
func projectSettingsGolden(t *testing.T, provider, model string) (MCPProjection, string) {
	t.Helper()
	server := loadOneMCPServer(t, providerSettingsServerTOML)
	var servers []MCPServer
	if server.ProjectsTo(provider, model) {
		servers = append(servers, server)
	}
	workdir := t.TempDir()
	projection, err := BuildMCPProjection(provider, workdir, servers)
	if err != nil {
		t.Fatalf("BuildMCPProjection(%s): %v", provider, err)
	}
	fs := fsys.OSFS{}
	if err := projection.Apply(fs); err != nil {
		t.Fatalf("Apply(%s): %v", provider, err)
	}
	data, err := fs.ReadFile(projection.Target)
	if err != nil {
		if errorsIsNotExist(err) {
			return projection, ""
		}
		t.Fatalf("reading %s: %v", projection.Target, err)
	}
	return projection, strings.ReplaceAll(string(data), server.Command, "<command>")
}

func TestMCPProviderSettingsProjectionGolden(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name     string
		provider string
		model    string
		want     string
	}{
		{
			name:     "claude gets alwaysLoad",
			provider: MCPProviderClaude,
			model:    "opus",
			want: `{
  "mcpServers": {
    "sentry": {
      "alwaysLoad": false,
      "args": [
        "sentry-mcp"
      ],
      "command": "<command>"
    }
  }
}
`,
		},
		{
			name:     "codex on an included model gets its tool list and timeout",
			provider: MCPProviderCodex,
			model:    "gpt-5.4",
			want: `[mcp_servers]
  [mcp_servers.sentry]
    args = ["sentry-mcp"]
    command = "<command>"
    enabled_tools = ["search_issues", "get_issue_details"]
    startup_timeout_sec = 30
`,
		},
		{
			name:     "codex on another model skips the server",
			provider: MCPProviderCodex,
			model:    "gpt-5.4-mini",
			want:     "",
		},
		{
			name:     "excluded gemini skips the server",
			provider: MCPProviderGemini,
			model:    "gemini-3-pro",
			want:     "",
		},
		{
			name:     "antigravity gets no other provider's settings",
			provider: MCPProviderAntigravity,
			model:    "gemini-3-pro",
			want: `{
  "mcpServers": {
    "sentry": {
      "args": [
        "sentry-mcp"
      ],
      "command": "<command>"
    }
  }
}
`,
		},
		{
			name:     "antigravity on an excluded model skips the server",
			provider: MCPProviderAntigravity,
			model:    "gemini-3-flash",
			want:     "",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			_, got := projectSettingsGolden(t, tt.provider, tt.model)
			if got != tt.want {
				t.Fatalf("%s projection:\n%s\nwant:\n%s", tt.provider, got, tt.want)
			}
		})
	}
}

func TestMCPProviderSettingsCodexProjectionIsValidCodexTOML(t *testing.T) {
	t.Parallel()

	projection, _ := projectSettingsGolden(t, MCPProviderCodex, "gpt-5.4")
	data, err := fsys.OSFS{}.ReadFile(projection.Target)
	if err != nil {
		t.Fatalf("reading %s: %v", projection.Target, err)
	}
	var doc struct {
		MCPServers map[string]struct {
			EnabledTools      []string `toml:"enabled_tools"`
			StartupTimeoutSec int      `toml:"startup_timeout_sec"`
		} `toml:"mcp_servers"`
	}
	if _, err := toml.Decode(string(data), &doc); err != nil {
		t.Fatalf("decoding codex config: %v", err)
	}
	got := doc.MCPServers["sentry"]
	if !reflect.DeepEqual(got.EnabledTools, []string{"search_issues", "get_issue_details"}) || got.StartupTimeoutSec != 30 {
		t.Fatalf("codex sentry entry = %+v", got)
	}
}

func TestMCPProviderSettingsClaudeProjectionIsTypedJSON(t *testing.T) {
	t.Parallel()

	projection, _ := projectSettingsGolden(t, MCPProviderClaude, "opus")
	data, err := fsys.OSFS{}.ReadFile(projection.Target)
	if err != nil {
		t.Fatalf("reading %s: %v", projection.Target, err)
	}
	var doc struct {
		MCPServers map[string]struct {
			AlwaysLoad *bool `json:"alwaysLoad"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatalf("decoding claude config: %v", err)
	}
	if got := doc.MCPServers["sentry"].AlwaysLoad; got == nil || *got {
		t.Fatalf("claude alwaysLoad = %v, want explicit false", got)
	}
}

// TestMCPProjectionHashUnchangedWithoutProviderSettings pins the projection
// hash of servers that set no provider settings to the value it had before
// provider settings existed, so upgrading does not change any existing
// session's config fingerprint.
func TestMCPProjectionHashUnchangedWithoutProviderSettings(t *testing.T) {
	t.Parallel()

	servers := []MCPServer{
		{Name: "alpha", Transport: MCPTransportStdio, Command: "uvx", Args: []string{"pkg"}, Env: map[string]string{"X": "1"}},
		{Name: "zeta", Transport: MCPTransportHTTP, URL: "https://example.com/mcp", Headers: map[string]string{"A": "1"}},
	}
	want := map[string]string{
		MCPProviderClaude: "d0aed6bbba4b87db5b34fd8f749e7fefad307ce027ea9768347ee52ab1846541",
		MCPProviderCodex:  "4a524e8dfab7c1ebd3cbba62c3d4b13a4d81599ae5df272774e10ed42b7f83c6",
		MCPProviderGemini: "4f515960207935198555be0644db1d8a18d833b588f82aaac3590343aa93de52",
	}
	for provider, wantHash := range want {
		projection, err := BuildMCPProjection(provider, "/work", servers)
		if err != nil {
			t.Fatalf("BuildMCPProjection(%s): %v", provider, err)
		}
		if got := projection.Hash(); got != wantHash {
			t.Fatalf("%s hash = %s, want %s", provider, got, wantHash)
		}
	}
}

func TestMCPProjectionHashTracksOnlyItsProvidersSettings(t *testing.T) {
	t.Parallel()

	base := MCPServer{Name: "sentry", Transport: MCPTransportStdio, Command: "uvx"}
	alwaysLoad := true
	withClaude := base
	withClaude.Providers = map[string]MCPProviderSettings{MCPProviderClaude: {AlwaysLoad: &alwaysLoad}}
	withCodex := base
	withCodex.Providers = map[string]MCPProviderSettings{MCPProviderCodex: {StartupTimeoutSec: 30}}

	hash := func(provider string, server MCPServer) string {
		t.Helper()
		projection, err := BuildMCPProjection(provider, "/work", []MCPServer{server})
		if err != nil {
			t.Fatalf("BuildMCPProjection(%s): %v", provider, err)
		}
		return projection.Hash()
	}
	if hash(MCPProviderClaude, base) == hash(MCPProviderClaude, withClaude) {
		t.Fatalf("claude hash must change when claude settings change")
	}
	if hash(MCPProviderClaude, base) != hash(MCPProviderClaude, withCodex) {
		t.Fatalf("claude hash must not change when only codex settings change")
	}
	if hash(MCPProviderCodex, base) == hash(MCPProviderCodex, withCodex) {
		t.Fatalf("codex hash must change when codex settings change")
	}
}
