package api

import (
	"testing"

	"github.com/gastownhall/gascity/internal/config"
	"github.com/gastownhall/gascity/internal/session"
)

// A provider_pool session rotated to a later pool entry must resolve that
// entry's provider through the API (wake/submit/options), not
// provider_pool[0]: a transcript never crosses engines.
func TestResolveProviderForSessionOptionsHonorsRotatedPoolProvider(t *testing.T) {
	cfg := &config.City{
		Workspace: config.Workspace{Name: "test-city"},
		Agents: []config.Agent{
			{Name: "crew", ProviderPool: []string{"codex-crew", "claude-x"}},
		},
		Providers: map[string]config.ProviderSpec{
			"codex-crew": {Command: "true", Args: []string{"codex"}},
			"claude-x":   {Command: "true", Args: []string{"claude"}},
		},
	}
	info := session.Info{Template: "crew", Provider: "claude-x"}

	resolved, err := resolveProviderForSessionOptions(info, map[string]string{"agent_name": "crew"}, cfg)
	if err != nil {
		t.Fatalf("resolveProviderForSessionOptions: %v", err)
	}
	if got := resolved.Name; got != "claude-x" {
		t.Fatalf("resolved.Name = %q, want claude-x (the row's rotated pool provider)", got)
	}
}
