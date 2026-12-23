package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/gastownhall/gascity/internal/config"
	"github.com/gastownhall/gascity/internal/session"
)

const quotaStateSchemaVersion = 1

type quotaStateFile struct {
	SchemaVersion int                       `json:"schema_version"`
	Engines       map[string]quotaEngineRow `json:"engines"`
}

type quotaEngineRow struct {
	State string `json:"state"`
}

// readDemotedQuotaEngines reads <cityPath>/.gc/quota/state.json and returns the
// set of quota engines currently marked "demoted". A missing state file is
// treated as no demotions (nil, nil); malformed or incompatible state files
// return a non-nil error so callers can log and degrade explicitly.
func readDemotedQuotaEngines(cityPath string) (map[string]bool, error) {
	cityPath = strings.TrimSpace(cityPath)
	if cityPath == "" {
		return nil, nil
	}
	path := filepath.Join(cityPath, ".gc", "quota", "state.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("read quota state %s: %w", path, err)
	}
	var state quotaStateFile
	if err := json.Unmarshal(raw, &state); err != nil {
		return nil, fmt.Errorf("parse quota state %s: %w", path, err)
	}
	if state.SchemaVersion != quotaStateSchemaVersion {
		return nil, fmt.Errorf("quota state %s: unsupported schema_version %d (want %d)", path, state.SchemaVersion, quotaStateSchemaVersion)
	}
	if len(state.Engines) == 0 {
		return nil, nil
	}
	demoted := make(map[string]bool, len(state.Engines))
	for engine, row := range state.Engines {
		switch strings.TrimSpace(row.State) {
		case "healthy":
			demoted[engine] = false
		case "demoted":
			demoted[engine] = true
		default:
			return nil, fmt.Errorf("quota state %s: engine %q has invalid state %q", path, engine, row.State)
		}
	}
	return demoted, nil
}

// providerQuotaEngine resolves a configured provider preset name to its quota
// engine family ("codex", "claude", "gemini", or the underlying builtin name)
// by walking the provider inheritance chain in cfg.Providers.
func providerQuotaEngine(providerName string, cfg *config.City) string {
	cur := strings.TrimSpace(providerName)
	if cur == "" {
		return ""
	}
	var providers map[string]config.ProviderSpec
	if cfg != nil {
		providers = cfg.Providers
	}
	seen := make(map[string]bool, 8)
	for cur != "" && !seen[cur] {
		seen[cur] = true
		if strings.HasPrefix(cur, config.BasePrefixBuiltin) {
			cur = strings.TrimPrefix(cur, config.BasePrefixBuiltin)
			break
		}
		if spec, ok := providers[cur]; ok && spec.Base != nil {
			base := strings.TrimSpace(*spec.Base)
			if base != "" {
				cur = base
				continue
			}
		}
		break
	}
	switch strings.ToLower(strings.TrimSpace(cur)) {
	case "antigravity", "gemini":
		return "gemini"
	case "claude":
		return "claude"
	case "codex":
		return "codex"
	default:
		return strings.ToLower(strings.TrimSpace(cur))
	}
}

// loadDemotedQuotaEnginesBestEffort fails open: an unreadable, malformed or
// incompatible quota state file is logged and treated as no engine demoted,
// so a broken monitor file never changes routing. Pools then rotate and start
// as if every engine were healthy.
func loadDemotedQuotaEnginesBestEffort(cityPath string, stderr io.Writer) map[string]bool {
	demoted, err := readDemotedQuotaEngines(cityPath)
	if err != nil {
		if stderr != nil {
			fmt.Fprintf(stderr, "provider pool: ignoring unreadable quota state: %v\n", err) //nolint:errcheck
		}
		return nil
	}
	return demoted
}

// cityHasProviderPool reports whether any configured agent declares
// provider_pool, so cities without one never read the quota state file.
func cityHasProviderPool(cfg *config.City) bool {
	if cfg == nil {
		return false
	}
	for i := range cfg.Agents {
		if len(cfg.Agents[i].ProviderPool) > 0 {
			return true
		}
	}
	return false
}

func poolProviderIndex(pool []string, provider string) int {
	target := strings.TrimSpace(provider)
	if target == "" {
		return -1
	}
	for i, entry := range pool {
		if strings.TrimSpace(entry) == target {
			return i
		}
	}
	return -1
}

// selectInitialPoolProvider returns the sticky provider for a session whose
// agent declares provider_pool. If the session already carries a provider in
// pool, that provider is preserved so live sessions never suffer spurious
// config-drift restarts and wake_mode=resume sessions always resume on the
// provider that owns their transcript. Otherwise, it selects the first healthy
// provider in pool (falling back to pool[0] if all engines are demoted).
func selectInitialPoolProvider(demoted map[string]bool, cfg *config.City, pool []string, current string) string {
	if len(pool) == 0 {
		return ""
	}
	if idx := poolProviderIndex(pool, current); idx >= 0 {
		return strings.TrimSpace(pool[idx])
	}
	for _, raw := range pool {
		candidate := strings.TrimSpace(raw)
		if candidate == "" {
			continue
		}
		engine := providerQuotaEngine(candidate, cfg)
		if engine == "" || !demoted[engine] {
			return candidate
		}
	}
	return strings.TrimSpace(pool[0])
}

// selectNextPoolProvider advances past current in pool in round-robin order,
// skipping any provider whose quota engine is in demoted (read from
// .gc/quota/state.json by the caller). If every provider in pool is demoted, it
// still advances to the next slot (degraded rotation) rather than stalling. It
// does no I/O, so the reconciler's pure decide path may call it.
func selectNextPoolProvider(demoted map[string]bool, cfg *config.City, pool []string, current string) string {
	if len(pool) == 0 {
		return ""
	}
	n := len(pool)
	idx := poolProviderIndex(pool, current)
	start := 0
	if idx >= 0 {
		start = (idx + 1) % n
	}
	for offset := 0; offset < n; offset++ {
		candidate := strings.TrimSpace(pool[(start+offset)%n])
		if candidate == "" {
			continue
		}
		engine := providerQuotaEngine(candidate, cfg)
		if engine == "" || !demoted[engine] {
			return candidate
		}
	}
	return strings.TrimSpace(pool[start])
}

// applyProviderPoolRotationPatch rotates a session row's recorded provider to
// the next healthy provider in agent.ProviderPool at a fresh-cycle boundary
// (handoff --recycle, explicit restart request, or fresh-wake drain). When the
// provider changes, it clears session_key and stale provider projection keys so
// the next start never reuses the previous engine's resume metadata.
func applyProviderPoolRotationPatch(
	patch session.MetadataPatch,
	demoted map[string]bool,
	cfg *config.City,
	agent *config.Agent,
	info session.Info,
) {
	if patch == nil || agent == nil || len(agent.ProviderPool) == 0 {
		return
	}
	next := selectNextPoolProvider(demoted, cfg, agent.ProviderPool, info.Provider)
	if next == "" {
		return
	}
	prev := strings.TrimSpace(info.Provider)
	patch["provider"] = next
	if next != prev {
		patch["session_key"] = ""
		patch["provider_kind"] = ""
		patch["builtin_ancestor"] = ""
		patch["resume_flag"] = ""
		patch["resume_style"] = ""
		patch["resume_command"] = ""
		patch["session_id_flag"] = ""
	}
}

// configuredAgentForSessionInfo finds the configured Agent backing a session
// row (named session or regular/pool template), or nil if unconfigured.
func configuredAgentForSessionInfo(cfg *config.City, info session.Info) *config.Agent {
	if cfg == nil {
		return nil
	}
	if isNamedSessionInfo(info) {
		identity := namedSessionIdentityInfo(info)
		if spec, ok := findNamedSessionSpec(cfg, cfg.EffectiveCityName(), identity); ok && spec.Agent != nil {
			return spec.Agent
		}
	}
	return findAgentByTemplate(cfg, resolvedSessionTemplateInfo(info, cfg))
}

// poolBoundAgent returns cfgAgent pinned to the provider_pool entry that the
// session row info runs on: the row's provider when it is a pool member, else
// the first healthy entry (selectInitialPoolProvider). It returns cfgAgent
// unchanged when the agent declares no pool or no change is needed. Every
// desired-state resolution of a pooled template (pool seats and named
// sessions) goes through it, so the provider desired state carries always
// matches the row's.
func poolBoundAgent(bp *agentBuildParams, cfgAgent *config.Agent, info session.Info) *config.Agent {
	if cfgAgent == nil || len(cfgAgent.ProviderPool) == 0 {
		return cfgAgent
	}
	selected := selectInitialPoolProvider(bp.demotedQuotaEngines(), bp.city, cfgAgent.ProviderPool, info.Provider)
	if selected == "" || selected == cfgAgent.Provider {
		return cfgAgent
	}
	cloned := *cfgAgent
	cloned.Provider = selected
	return &cloned
}

// quotaDemotedCache memoizes one build pass's quota-health read.
type quotaDemotedCache struct {
	once    sync.Once
	demoted map[string]bool
}

// demotedQuotaEngines returns the pass's demoted quota engines, reading
// .gc/quota/state.json at most once per agentBuildParams. Without a cache it
// reads per call.
func (bp *agentBuildParams) demotedQuotaEngines() map[string]bool {
	if bp.quotaDemoted == nil {
		return loadDemotedQuotaEnginesBestEffort(bp.cityPath, bp.stderr)
	}
	bp.quotaDemoted.once.Do(func() {
		bp.quotaDemoted.demoted = loadDemotedQuotaEnginesBestEffort(bp.cityPath, bp.stderr)
	})
	return bp.quotaDemoted.demoted
}
