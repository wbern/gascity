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
