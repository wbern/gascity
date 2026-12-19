package materialize

import (
	"fmt"
	"slices"
	"strings"
)

// mcpProviderKinds lists every provider family BuildMCPProjection accepts.
var mcpProviderKinds = []string{
	MCPProviderClaude,
	MCPProviderCodex,
	MCPProviderGemini,
	MCPProviderOpenCode,
	MCPProviderMimoCode,
	MCPProviderCursor,
	MCPProviderAntigravity,
}

// MCPProviderKinds returns the provider families gc can project MCP config
// for, in a fixed order.
func MCPProviderKinds() []string {
	return append([]string(nil), mcpProviderKinds...)
}

// MCPProviderSettings is what one MCP definition declares for a single
// provider family under [providers.<family>]. Model rules decide whether the
// server reaches a session of that family; the remaining fields are written
// into that family's native server entry and nowhere else.
type MCPProviderSettings struct {
	// IncludeModels, when set, limits the server to sessions whose configured
	// model is one of these values.
	IncludeModels []string
	// ExcludeModels leaves the server out of sessions whose configured model
	// is one of these values.
	ExcludeModels []string
	// AlwaysLoad is Claude Code's alwaysLoad server key. Nil leaves it unset.
	AlwaysLoad *bool
	// EnabledTools is Codex's enabled_tools server key.
	EnabledTools []string
	// StartupTimeoutSec is Codex's startup_timeout_sec server key. Zero
	// leaves it unset.
	StartupTimeoutSec int
}

// ProjectsTo reports whether the server's provider and model rules admit a
// session of providerKind configured with model. Both are compared verbatim
// with the values written in config. A session whose model is unknown ("")
// matches no include_models list and no exclude_models list.
func (s MCPServer) ProjectsTo(providerKind, model string) bool {
	if len(s.IncludeProviders) > 0 && !slices.Contains(s.IncludeProviders, providerKind) {
		return false
	}
	if slices.Contains(s.ExcludeProviders, providerKind) {
		return false
	}
	settings := s.Providers[providerKind]
	if len(settings.IncludeModels) > 0 && !slices.Contains(settings.IncludeModels, model) {
		return false
	}
	return !slices.Contains(settings.ExcludeModels, model)
}

// nativeSettings returns the provider-native server keys the server's
// settings for providerKind add to that provider's entry, or nil when there
// are none.
func (s MCPServer) nativeSettings(providerKind string) map[string]any {
	settings := s.Providers[providerKind]
	out := map[string]any{}
	switch providerKind {
	case MCPProviderClaude:
		if settings.AlwaysLoad != nil {
			out["alwaysLoad"] = *settings.AlwaysLoad
		}
	case MCPProviderCodex:
		if len(settings.EnabledTools) > 0 {
			out["enabled_tools"] = append([]string(nil), settings.EnabledTools...)
		}
		if settings.StartupTimeoutSec > 0 {
			out["startup_timeout_sec"] = settings.StartupTimeoutSec
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// withNativeSettings adds the server's native settings for providerKind to a
// rendered server entry.
func withNativeSettings(entry map[string]any, server MCPServer, providerKind string) map[string]any {
	for key, value := range server.nativeSettings(providerKind) {
		entry[key] = value
	}
	return entry
}

// rawMCPModelRules are the [providers.<family>] keys every family accepts.
type rawMCPModelRules struct {
	IncludeModels []string `toml:"include_models"`
	ExcludeModels []string `toml:"exclude_models"`
}

type rawMCPClaudeSettings struct {
	rawMCPModelRules
	AlwaysLoad *bool `toml:"always_load"`
}

type rawMCPCodexSettings struct {
	rawMCPModelRules
	EnabledTools      []string `toml:"enabled_tools"`
	StartupTimeoutSec *int     `toml:"startup_timeout_sec"`
}

// rawMCPProviders is the [providers] table. Each family has its own type, so
// a key another family owns is an unknown key in this one.
type rawMCPProviders struct {
	Claude      *rawMCPClaudeSettings `toml:"claude"`
	Codex       *rawMCPCodexSettings  `toml:"codex"`
	Gemini      *rawMCPModelRules     `toml:"gemini"`
	OpenCode    *rawMCPModelRules     `toml:"opencode"`
	MimoCode    *rawMCPModelRules     `toml:"mimocode"`
	Cursor      *rawMCPModelRules     `toml:"cursor"`
	Antigravity *rawMCPModelRules     `toml:"antigravity"`
}

// resolveMCPProviderRules validates and returns a definition's provider lists
// and per-family settings.
func resolveMCPProviderRules(raw rawMCPServer) (include, exclude []string, providers map[string]MCPProviderSettings, err error) {
	if len(raw.IncludeProviders) > 0 && len(raw.ExcludeProviders) > 0 {
		return nil, nil, nil, fmt.Errorf("set at most one of include_providers and exclude_providers")
	}
	if include, err = mcpProviderList("include_providers", raw.IncludeProviders); err != nil {
		return nil, nil, nil, err
	}
	if exclude, err = mcpProviderList("exclude_providers", raw.ExcludeProviders); err != nil {
		return nil, nil, nil, err
	}

	providers = map[string]MCPProviderSettings{}
	add := func(kind string, rules rawMCPModelRules, settings MCPProviderSettings) error {
		if len(rules.IncludeModels) > 0 && len(rules.ExcludeModels) > 0 {
			return fmt.Errorf("providers.%s: set at most one of include_models and exclude_models", kind)
		}
		var err error
		if settings.IncludeModels, err = nonBlankList("providers."+kind+".include_models", rules.IncludeModels); err != nil {
			return err
		}
		if settings.ExcludeModels, err = nonBlankList("providers."+kind+".exclude_models", rules.ExcludeModels); err != nil {
			return err
		}
		providers[kind] = settings
		return nil
	}
	p := raw.Providers
	if p.Claude != nil {
		if err := add(MCPProviderClaude, p.Claude.rawMCPModelRules, MCPProviderSettings{AlwaysLoad: p.Claude.AlwaysLoad}); err != nil {
			return nil, nil, nil, err
		}
	}
	if p.Codex != nil {
		settings, err := codexSettings(p.Codex)
		if err != nil {
			return nil, nil, nil, err
		}
		if err := add(MCPProviderCodex, p.Codex.rawMCPModelRules, settings); err != nil {
			return nil, nil, nil, err
		}
	}
	for _, rules := range []struct {
		kind  string
		rules *rawMCPModelRules
	}{
		{MCPProviderGemini, p.Gemini},
		{MCPProviderOpenCode, p.OpenCode},
		{MCPProviderMimoCode, p.MimoCode},
		{MCPProviderCursor, p.Cursor},
		{MCPProviderAntigravity, p.Antigravity},
	} {
		if rules.rules == nil {
			continue
		}
		if err := add(rules.kind, *rules.rules, MCPProviderSettings{}); err != nil {
			return nil, nil, nil, err
		}
	}
	if len(providers) == 0 {
		providers = nil
	}
	return include, exclude, providers, nil
}

func codexSettings(raw *rawMCPCodexSettings) (MCPProviderSettings, error) {
	var settings MCPProviderSettings
	if raw.EnabledTools != nil {
		if len(raw.EnabledTools) == 0 {
			return MCPProviderSettings{}, fmt.Errorf("providers.codex.enabled_tools: must list at least one tool; use exclude_providers to leave the server out")
		}
		tools, err := nonBlankList("providers.codex.enabled_tools", raw.EnabledTools)
		if err != nil {
			return MCPProviderSettings{}, err
		}
		settings.EnabledTools = tools
	}
	if raw.StartupTimeoutSec != nil {
		if *raw.StartupTimeoutSec <= 0 {
			return MCPProviderSettings{}, fmt.Errorf("providers.codex.startup_timeout_sec: must be positive, got %d", *raw.StartupTimeoutSec)
		}
		settings.StartupTimeoutSec = *raw.StartupTimeoutSec
	}
	return settings, nil
}

func mcpProviderList(field string, kinds []string) ([]string, error) {
	if len(kinds) == 0 {
		return nil, nil
	}
	for _, kind := range kinds {
		if !slices.Contains(mcpProviderKinds, kind) {
			return nil, fmt.Errorf("%s: unknown provider %q (want one of %s)", field, kind, strings.Join(mcpProviderKinds, ", "))
		}
	}
	return append([]string(nil), kinds...), nil
}

func nonBlankList(field string, values []string) ([]string, error) {
	if len(values) == 0 {
		return nil, nil
	}
	out := make([]string, 0, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" {
			return nil, fmt.Errorf("%s: empty entry", field)
		}
		out = append(out, value)
	}
	return out, nil
}
