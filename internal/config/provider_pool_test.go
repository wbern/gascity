package config

import (
	"slices"
	"strings"
	"testing"
)

func TestValidateAgents_ProviderPool(t *testing.T) {
	t.Run("valid pool", func(t *testing.T) {
		err := ValidateAgents([]Agent{{
			Name:         "mayor",
			ProviderPool: []string{"codex-crew", "claude-sonnet", "gemini-helium"},
		}})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
	})

	t.Run("rejects empty entry", func(t *testing.T) {
		err := ValidateAgents([]Agent{{
			Name:         "mayor",
			ProviderPool: []string{"codex-crew", "  "},
		}})
		if err == nil || !strings.Contains(err.Error(), "provider_pool[1]") {
			t.Fatalf("err = %v, want provider_pool[1] validation error", err)
		}
	})

	t.Run("rejects provider outside the pool", func(t *testing.T) {
		err := ValidateAgents([]Agent{{
			Name:         "mayor",
			Provider:     "claude-x",
			ProviderPool: []string{"codex-crew", "gemini-helium"},
		}})
		if err == nil || !strings.Contains(err.Error(), "not one of its provider_pool") {
			t.Fatalf("err = %v, want provider-not-in-pool validation error", err)
		}
	})

	t.Run("accepts provider inside the pool", func(t *testing.T) {
		if err := ValidateAgents([]Agent{{
			Name:         "mayor",
			Provider:     "gemini-helium",
			ProviderPool: []string{"codex-crew", "gemini-helium"},
		}}); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
	})

	t.Run("rejects provider_pool with start_command", func(t *testing.T) {
		err := ValidateAgents([]Agent{{
			Name:         "mayor",
			StartCommand: "my-agent --run",
			ProviderPool: []string{"codex-crew", "gemini-helium"},
		}})
		if err == nil || !strings.Contains(err.Error(), "start_command") {
			t.Fatalf("err = %v, want provider_pool + start_command validation error", err)
		}
	})

	t.Run("rejects duplicate entry", func(t *testing.T) {
		err := ValidateAgents([]Agent{{
			Name:         "mayor",
			ProviderPool: []string{"codex-crew", "claude-sonnet", "codex-crew"},
		}})
		if err == nil || !strings.Contains(err.Error(), "duplicate provider_pool") {
			t.Fatalf("err = %v, want duplicate provider_pool error", err)
		}
	})
}

func TestMissingProviderReferences_ChecksProviderPool(t *testing.T) {
	cfg := &City{
		Providers: map[string]ProviderSpec{
			"codex":  {Command: "codex"},
			"claude": {Command: "claude"},
		},
		Agents: []Agent{{
			Name:         "mayor",
			Provider:     "codex",
			ProviderPool: []string{"codex", "claude", "missing-gemini"},
		}},
	}
	refs := MissingProviderReferences(cfg)
	if len(refs) != 1 || refs[0].Provider != "missing-gemini" {
		t.Fatalf("MissingProviderReferences = %+v, want single missing-gemini ref", refs)
	}
}

func TestResolveProvider_FallsBackToFirstProviderPoolEntry(t *testing.T) {
	providers := map[string]ProviderSpec{
		"codex-crew": {Command: "codex"},
		"claude":     {Command: "claude"},
	}
	agent := &Agent{
		Name:         "mayor",
		ProviderPool: []string{"codex-crew", "claude"},
	}
	resolved, err := ResolveProvider(agent, &Workspace{}, providers, func(file string) (string, error) {
		return "/usr/bin/" + file, nil
	})
	if err != nil {
		t.Fatalf("ResolveProvider: %v", err)
	}
	if resolved.Name != "codex-crew" {
		t.Fatalf("resolved.Name = %q, want codex-crew", resolved.Name)
	}
}

func TestAgentPatchAndClone_ProviderPool(t *testing.T) {
	base := Agent{
		Name:         "mayor",
		ProviderPool: []string{"codex", "claude"},
	}
	cloned := base.Clone()
	cloned.ProviderPool[0] = "mutated"
	if base.ProviderPool[0] != "codex" {
		t.Fatalf("Clone aliased ProviderPool slice")
	}

	replacement := []string{"gemini", "codex"}
	applyAgentPatchFields(&base, &AgentPatch{ProviderPool: &replacement})
	if !slices.Equal(base.ProviderPool, []string{"gemini", "codex"}) {
		t.Fatalf("patched ProviderPool = %v, want [gemini codex]", base.ProviderPool)
	}

	empty := []string{}
	applyAgentPatchFields(&base, &AgentPatch{ProviderPool: &empty})
	if len(base.ProviderPool) != 0 {
		t.Fatalf("cleared ProviderPool = %v, want empty", base.ProviderPool)
	}
}

func TestAgentBindPoolSessionProvider(t *testing.T) {
	pooled := Agent{Name: "crew", ProviderPool: []string{"codex-crew", "claude-x"}}

	if got := pooled.BindPoolSessionProvider("claude-x").Provider; got != "claude-x" {
		t.Fatalf("row provider in pool: Provider = %q, want claude-x", got)
	}
	if got := pooled.BindPoolSessionProvider(" claude-x ").Provider; got != "claude-x" {
		t.Fatalf("row provider with whitespace: Provider = %q, want claude-x", got)
	}
	if got := pooled.BindPoolSessionProvider("other").Provider; got != "" {
		t.Fatalf("row provider outside pool: Provider = %q, want unchanged empty", got)
	}
	if got := pooled.BindPoolSessionProvider("").Provider; got != "" {
		t.Fatalf("empty row provider: Provider = %q, want unchanged empty", got)
	}
	if pooled.Provider != "" {
		t.Fatalf("receiver mutated: Provider = %q", pooled.Provider)
	}

	explicit := Agent{Name: "crew", Provider: "codex-crew", ProviderPool: []string{"codex-crew", "claude-x"}}
	if got := explicit.BindPoolSessionProvider("claude-x").Provider; got != "claude-x" {
		t.Fatalf("explicit provider + pool: Provider = %q, want row provider claude-x", got)
	}

	plain := Agent{Name: "solo", Provider: "codex-crew"}
	if got := plain.BindPoolSessionProvider("claude-x").Provider; got != "codex-crew" {
		t.Fatalf("no pool: Provider = %q, want codex-crew unchanged", got)
	}
}
