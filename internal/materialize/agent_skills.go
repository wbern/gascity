package materialize

import (
	"fmt"
	"io"
	"strings"

	"github.com/gastownhall/gascity/internal/config"
)

// SharedCatalogInputs returns the imported shared-skill catalogs visible
// to an agent in rigName, in precedence order: the rig's pack catalogs
// first, then the city's. An empty rigName yields only the city's
// catalogs; a nil cfg yields nil.
func SharedCatalogInputs(cfg *config.City, rigName string) []config.DiscoveredSkillCatalog {
	if cfg == nil {
		return nil
	}
	var catalogs []config.DiscoveredSkillCatalog
	if rigName != "" && cfg.RigPackSkills != nil {
		catalogs = append(catalogs, cfg.RigPackSkills[rigName]...)
	}
	catalogs = append(catalogs, cfg.PackSkills...)
	return catalogs
}

// LoadSharedCatalog loads the shared skill catalog for an agent in
// rigName: the city pack's skills directory plus SharedCatalogInputs.
// A nil cfg yields an empty catalog. It reads the filesystem on every
// call; callers that need caching own it.
func LoadSharedCatalog(cfg *config.City, rigName string) (CityCatalog, error) {
	if cfg == nil {
		return CityCatalog{}, nil
	}
	return LoadCityCatalog(cfg.PackSkillsDir, SharedCatalogInputs(cfg, rigName)...)
}

// AgentRigScope returns the configured rig name that should
// contribute rig-local shared skills for this agent. Only actual
// rig-scoped agents attached to a declared rig get a non-empty name.
// City-scoped agents, and inline agents whose Dir is just a working
// directory hint, must not pull in rig catalogs solely because
// agent.Dir happens to match a rig name.
func AgentRigScope(agent *config.Agent, rigs []config.Rig) string {
	if agent == nil {
		return ""
	}
	if strings.TrimSpace(agent.Scope) == "city" {
		return ""
	}
	dir := strings.TrimSpace(agent.Dir)
	if dir == "" {
		return ""
	}
	for _, rig := range rigs {
		if rig.Name == dir {
			return rig.Name
		}
	}
	return ""
}

// effectiveAgentProvider returns the vendor/provider name used for
// skill materialization, falling back from the per-agent `provider`
// field, then the first `provider_pool` entry, to `workspace.provider`
// when the agent didn't override. Matches how Gas City resolves the
// effective provider throughout the binary (config.ResolveProvider's
// input chain), so a pooled agent's skills and MCP agree. Returns ""
// when both are empty.
//
// Empty string from this helper means "no provider configured" —
// the materializer treats it as no vendor sink, skipping the agent.
// A non-empty return value is still subject to VendorSink for the
// actual sink-directory lookup.
func effectiveAgentProvider(agent *config.Agent, workspaceProvider string) string {
	if agent == nil {
		return ""
	}
	if strings.TrimSpace(agent.Provider) != "" {
		return agent.Provider
	}
	if len(agent.ProviderPool) > 0 {
		if first := strings.TrimSpace(agent.ProviderPool[0]); first != "" {
			return first
		}
	}
	return workspaceProvider
}

// AgentProviderFamily resolves the agent's effective provider to its
// built-in family name (e.g. a wrapped custom "my-fast-claude" with
// base = "builtin:claude" resolves to "claude"). When the effective
// provider is already a built-in, its name is returned unchanged. When it
// has no built-in ancestor, the raw name is returned so downstream lookups
// (e.g. VendorSink) fail closed on truly-unknown providers rather than
// silently widening the match.
//
// Vendor-sink and hook-family lookups use this helper so wrapped providers
// behave like their ancestor. providers may be nil (tests, legacy paths
// with no custom providers) — the helper degrades to identity resolution.
func AgentProviderFamily(agent *config.Agent, workspaceProvider string, providers map[string]config.ProviderSpec) string {
	raw := effectiveAgentProvider(agent, workspaceProvider)
	if raw == "" {
		return ""
	}
	if family := config.BuiltinFamily(raw, providers); family != "" {
		return family
	}
	return raw
}

// ResolveAgentSkills returns the post-precedence desired skill set for
// one agent: the shared city catalog overlaid by the agent's local
// skills_dir (agent-local wins on collision), then narrowed by the
// agent's skill include/exclude filter. Returns nil when the agent's
// effective provider family has no vendor sink, when no catalog
// produced any entries, or when the agent is nil. A nil city catalog is
// treated as empty.
//
// Agent-catalog load failures are written to warn (when non-nil) as one
// line, so a permissions glitch on an agent's skills_dir is observable
// rather than silently dropping agent-local skills. The line names no
// caller; callers that want their own context add it.
func ResolveAgentSkills(city *CityCatalog, agent *config.Agent, workspaceProvider string, providers map[string]config.ProviderSpec, warn io.Writer) []SkillEntry {
	if agent == nil {
		return nil
	}
	provider := AgentProviderFamily(agent, workspaceProvider, providers)
	if _, ok := VendorSink(provider); !ok {
		return nil
	}

	var agentCat AgentCatalog
	if agent.SkillsDir != "" {
		c, err := LoadAgentCatalog(agent.SkillsDir)
		switch {
		case err != nil:
			if warn != nil {
				fmt.Fprintf(warn, "LoadAgentCatalog %q for agent %q: %v (agent-local skills omitted)\n", //nolint:errcheck // best-effort warning
					agent.SkillsDir, agent.QualifiedName(), err)
			}
		default:
			agentCat = c
		}
	}

	sharedCatalog := CityCatalog{}
	if city != nil {
		sharedCatalog = *city
	}
	desired := FilterSkillEntries(EffectiveSet(sharedCatalog, agentCat), agent.SkillInclude, agent.SkillExclude)
	if len(desired) == 0 {
		return nil
	}
	return desired
}

// FilterSkillEntries applies the supported per-agent filter to a combined,
// post-precedence catalog. Empty include admits all; exclude always wins.
// Names in include and exclude are trimmed of surrounding whitespace.
func FilterSkillEntries(entries []SkillEntry, include, exclude []string) []SkillEntry {
	inc := make(map[string]struct{}, len(include))
	exc := make(map[string]struct{}, len(exclude))
	for _, name := range include {
		inc[strings.TrimSpace(name)] = struct{}{}
	}
	for _, name := range exclude {
		exc[strings.TrimSpace(name)] = struct{}{}
	}
	out := make([]SkillEntry, 0, len(entries))
	for _, entry := range entries {
		if len(inc) > 0 {
			if _, ok := inc[entry.Name]; !ok {
				continue
			}
		}
		if _, ok := exc[entry.Name]; ok {
			continue
		}
		out = append(out, entry)
	}
	return out
}
