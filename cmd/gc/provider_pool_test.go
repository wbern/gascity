package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/config"
	"github.com/gastownhall/gascity/internal/session"
)

func testProviderPoolCityConfig() *config.City {
	codexBase := "builtin:codex"
	claudeBase := "builtin:claude"
	agyBase := "builtin:antigravity"
	codexCrewBase := "codex-gas-city"
	return &config.City{
		Workspace: config.Workspace{Name: "test-city"},
		Providers: map[string]config.ProviderSpec{
			"codex-gas-city":           {Base: &codexBase, Command: "codex"},
			"codex-crew":               {Base: &codexCrewBase, Command: "codex"},
			"claude-sonnet-polecat-kb": {Base: &claudeBase, Command: "claude"},
			"gemini-helium-medium":     {Base: &agyBase, Command: "agy"},
		},
	}
}

func writeQuotaState(t *testing.T, cityDir string, engines map[string]string) {
	t.Helper()
	qdir := filepath.Join(cityDir, ".gc", "quota")
	if err := os.MkdirAll(qdir, 0o755); err != nil {
		t.Fatalf("mkdir quota dir: %v", err)
	}
	payload := map[string]any{
		"schema_version": 1,
		"engines":        map[string]any{},
	}
	engMap := payload["engines"].(map[string]any)
	for k, v := range engines {
		engMap[k] = map[string]any{"state": v}
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal quota state: %v", err)
	}
	if err := os.WriteFile(filepath.Join(qdir, "state.json"), raw, 0o644); err != nil {
		t.Fatalf("write quota state: %v", err)
	}
}

func TestReadDemotedQuotaEngines(t *testing.T) {
	t.Run("missing file returns nil without error", func(t *testing.T) {
		demoted, err := readDemotedQuotaEngines(t.TempDir())
		if err != nil || demoted != nil {
			t.Fatalf("got (%v, %v), want (nil, nil)", demoted, err)
		}
	})

	t.Run("valid healthy and demoted engines", func(t *testing.T) {
		dir := t.TempDir()
		writeQuotaState(t, dir, map[string]string{
			"codex":  "healthy",
			"claude": "demoted",
			"gemini": "healthy",
		})
		demoted, err := readDemotedQuotaEngines(dir)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if demoted["codex"] || !demoted["claude"] || demoted["gemini"] {
			t.Fatalf("unexpected demoted map: %+v", demoted)
		}
	})

	t.Run("malformed json returns error", func(t *testing.T) {
		dir := t.TempDir()
		qdir := filepath.Join(dir, ".gc", "quota")
		if err := os.MkdirAll(qdir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(qdir, "state.json"), []byte("{bad"), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := readDemotedQuotaEngines(dir); err == nil {
			t.Fatalf("expected parse error for malformed state.json")
		}
	})

	t.Run("unsupported schema and invalid state return error", func(t *testing.T) {
		dir := t.TempDir()
		qdir := filepath.Join(dir, ".gc", "quota")
		if err := os.MkdirAll(qdir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(qdir, "state.json"), []byte(`{"schema_version":99,"engines":{}}`), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := readDemotedQuotaEngines(dir); err == nil {
			t.Fatalf("expected error for schema_version=99")
		}
		writeQuotaState(t, dir, map[string]string{"claude": "maybe"})
		if _, err := readDemotedQuotaEngines(dir); err == nil {
			t.Fatalf("expected error for invalid engine state")
		}
	})
}

func TestProviderQuotaEngine_FollowsInheritanceChain(t *testing.T) {
	cfg := testProviderPoolCityConfig()
	cases := map[string]string{
		"codex-crew":               "codex",
		"claude-sonnet-polecat-kb": "claude",
		"gemini-helium-medium":     "gemini",
	}
	for provider, want := range cases {
		if got := providerQuotaEngine(provider, cfg); got != want {
			t.Errorf("providerQuotaEngine(%q) = %q, want %q", provider, got, want)
		}
	}
}

func TestSelectInitialPoolProvider_StickyAndQuotaAware(t *testing.T) {
	cfg := testProviderPoolCityConfig()
	pool := []string{"codex-crew", "claude-sonnet-polecat-kb", "gemini-helium-medium"}

	dir := t.TempDir()
	writeQuotaState(t, dir, map[string]string{
		"codex":  "demoted",
		"claude": "healthy",
		"gemini": "healthy",
	})

	// Brand-new session skips demoted codex and starts on claude.
	if got := selectInitialPoolProvider(loadDemotedQuotaEnginesBestEffort(dir, nil), cfg, pool, ""); got != "claude-sonnet-polecat-kb" {
		t.Fatalf("initial pick = %q, want claude-sonnet-polecat-kb", got)
	}

	// Already-active session on codex-crew stays pinned (no spurious config drift
	// and wake_mode=resume keeps its own provider/transcript).
	if got := selectInitialPoolProvider(loadDemotedQuotaEnginesBestEffort(dir, nil), cfg, pool, "codex-crew"); got != "codex-crew" {
		t.Fatalf("sticky pick = %q, want codex-crew", got)
	}

	// Recorded provider no longer in pool selects first healthy pool entry.
	if got := selectInitialPoolProvider(loadDemotedQuotaEnginesBestEffort(dir, nil), cfg, pool, "retired-provider"); got != "claude-sonnet-polecat-kb" {
		t.Fatalf("removed-provider pick = %q, want claude-sonnet-polecat-kb", got)
	}
}

func TestSelectNextPoolProvider_RoundRobinAndQuotaSkip(t *testing.T) {
	cfg := testProviderPoolCityConfig()
	pool := []string{"codex-crew", "claude-sonnet-polecat-kb", "gemini-helium-medium"}
	dir := t.TempDir()

	// All healthy: codex -> claude -> gemini -> codex.
	writeQuotaState(t, dir, map[string]string{"codex": "healthy", "claude": "healthy", "gemini": "healthy"})
	cur := "codex-crew"
	wantAll := []string{"claude-sonnet-polecat-kb", "gemini-helium-medium", "codex-crew", "claude-sonnet-polecat-kb"}
	for i, want := range wantAll {
		got := selectNextPoolProvider(loadDemotedQuotaEnginesBestEffort(dir, nil), cfg, pool, cur)
		if got != want {
			t.Fatalf("step %d from %q = %q, want %q", i, cur, got, want)
		}
		cur = got
	}

	// Gemini demoted: rotates strictly between codex <-> claude.
	writeQuotaState(t, dir, map[string]string{"codex": "healthy", "claude": "healthy", "gemini": "demoted"})
	cur = "codex-crew"
	wantTwo := []string{"claude-sonnet-polecat-kb", "codex-crew", "claude-sonnet-polecat-kb"}
	for i, want := range wantTwo {
		got := selectNextPoolProvider(loadDemotedQuotaEnginesBestEffort(dir, nil), cfg, pool, cur)
		if got != want {
			t.Fatalf("gemini-demoted step %d from %q = %q, want %q", i, cur, got, want)
		}
		cur = got
	}

	// All demoted: still advances round-robin rather than stalling.
	writeQuotaState(t, dir, map[string]string{"codex": "demoted", "claude": "demoted", "gemini": "demoted"})
	if got := selectNextPoolProvider(loadDemotedQuotaEnginesBestEffort(dir, nil), cfg, pool, "codex-crew"); got != "claude-sonnet-polecat-kb" {
		t.Fatalf("all-demoted from codex-crew = %q, want claude-sonnet-polecat-kb", got)
	}

	// Corrupt state.json logs a warning and degrades to pure round-robin.
	if err := os.WriteFile(filepath.Join(dir, ".gc", "quota", "state.json"), []byte("not-json"), 0o644); err != nil {
		t.Fatal(err)
	}
	var errBuf bytes.Buffer
	if got := selectNextPoolProvider(loadDemotedQuotaEnginesBestEffort(dir, &errBuf), cfg, pool, "codex-crew"); got != "claude-sonnet-polecat-kb" {
		t.Fatalf("corrupt-state fallback = %q, want claude-sonnet-polecat-kb", got)
	}
	if !strings.Contains(errBuf.String(), "ignoring unreadable quota state") {
		t.Fatalf("expected warning in stderr, got %q", errBuf.String())
	}
}

func TestApplyProviderPoolRotationPatch_ClearsStaleProviderMetadata(t *testing.T) {
	cfg := testProviderPoolCityConfig()
	dir := t.TempDir()
	writeQuotaState(t, dir, map[string]string{"codex": "healthy", "claude": "healthy", "gemini": "healthy"})

	agent := &config.Agent{
		Name:         "mayor",
		ProviderPool: []string{"codex-crew", "claude-sonnet-polecat-kb", "gemini-helium-medium"},
	}
	patch := session.MetadataPatch{"session_key": "old-key-123"}
	applyProviderPoolRotationPatch(patch, loadDemotedQuotaEnginesBestEffort(dir, nil), cfg, agent, session.Info{
		Provider: "codex-crew",
	})

	if patch["provider"] != "claude-sonnet-polecat-kb" {
		t.Fatalf("patch[provider] = %q, want claude-sonnet-polecat-kb", patch["provider"])
	}
	for _, key := range []string{"session_key", "provider_kind", "builtin_ancestor", "resume_flag", "resume_style", "resume_command", "session_id_flag"} {
		if v, ok := patch[key]; !ok || v != "" {
			t.Fatalf("patch[%q] = (%q, %v), want cleared", key, v, ok)
		}
	}
}

func TestStopChoice_ProviderPoolRotatesOnRecycleNotResumeSleep(t *testing.T) {
	cfg := testProviderPoolCityConfig()
	dir := t.TempDir()
	writeQuotaState(t, dir, map[string]string{"codex": "healthy", "claude": "demoted", "gemini": "healthy"})

	agent := &config.Agent{
		Name:         "mayor",
		Provider:     "codex-crew",
		ProviderPool: []string{"codex-crew", "claude-sonnet-polecat-kb", "gemini-helium-medium"},
	}
	cfg.Agents = []config.Agent{*agent}

	row := session.Info{
		ID:       "sess-1",
		Template: "mayor",
		Provider: "codex-crew",
		WakeMode: "resume",
	}
	world := &World{
		CityPath:            dir,
		Env:                 &reconcileEnv{Cfg: cfg},
		DemotedQuotaEngines: map[string]bool{"codex": false, "claude": true, "gemini": false},
		Templates: &templateMemo{
			entries: map[templateMemoKey]templateResolution{
				templateMemoKeyOf(row): {Agent: agent},
			},
		},
	}

	// 1. gc handoff --recycle (decideRestartRequested) rotates past demoted claude -> gemini.
	recycleView := txView{
		Now:   time.Now().UTC(),
		World: world,
		Row:   row,
		It: intent{
			Reason: decideRestartRequested,
			Finish: restartHandoffClearKey,
		},
	}
	gotRecycle := stopChoice(recycleView, finalizeWork{free: true}, nil)
	if gotRecycle.Patch["provider"] != "gemini-helium-medium" {
		t.Fatalf("recycle provider = %q, want gemini-helium-medium (skipping demoted claude)", gotRecycle.Patch["provider"])
	}
	if gotRecycle.Patch["session_key"] != "" {
		t.Fatalf("recycle session_key = %q, want cleared", gotRecycle.Patch["session_key"])
	}

	// 2. Ordinary idle sleep on wake_mode=resume does NOT rotate provider so transcript resumes cleanly.
	resumeSleepView := txView{
		Now:   time.Now().UTC(),
		World: world,
		Row:   row,
		It: intent{
			Reason: drainIdle,
		},
	}
	gotSleep := stopChoice(resumeSleepView, finalizeWork{free: false}, nil)
	if _, rotated := gotSleep.Patch["provider"]; rotated {
		t.Fatalf("resume idle sleep unexpectedly rotated provider: %+v", gotSleep.Patch)
	}

	// 3. wake_mode=fresh drain DOES rotate provider for the next fresh start.
	freshRow := row
	freshRow.WakeMode = "fresh"
	world.Templates.entries[templateMemoKeyOf(freshRow)] = templateResolution{Agent: agent}
	freshSleepView := txView{
		Now:   time.Now().UTC(),
		World: world,
		Row:   freshRow,
		It: intent{
			Reason: drainIdle,
		},
	}
	gotFresh := stopChoice(freshSleepView, finalizeWork{free: false}, nil)
	if gotFresh.Patch["provider"] != "gemini-helium-medium" {
		t.Fatalf("fresh-wake drain provider = %q, want gemini-helium-medium", gotFresh.Patch["provider"])
	}
}

func TestResolveTemplateForSessionBeadInfo_ProviderPoolEndToEnd(t *testing.T) {
	dir := t.TempDir()
	cfg := testProviderPoolCityConfig()
	agent := &config.Agent{
		Name:         "mayor",
		Provider:     "codex-crew",
		ProviderPool: []string{"codex-crew", "claude-sonnet-polecat-kb", "gemini-helium-medium"},
	}
	cfg.Agents = []config.Agent{*agent}
	writeQuotaState(t, dir, map[string]string{
		"codex":  "demoted",
		"claude": "healthy",
		"gemini": "healthy",
	})

	bp := &agentBuildParams{
		cityName:  "test-city",
		cityPath:  dir,
		city:      cfg,
		workspace: &cfg.Workspace,
		providers: cfg.Providers,
		lookPath:  func(file string) (string, error) { return "/usr/bin/" + file, nil },
		readOnly:  true,
	}

	// 1. Fresh bead with no recorded provider skips demoted codex -> claude.
	tp1, err := resolveTemplateForSessionBeadInfo(bp, agent, "mayor", nil, session.Info{
		ID:                  "sess-1",
		SessionNameMetadata: "mayor",
	})
	if err != nil {
		t.Fatalf("initial resolveTemplateForSessionBeadInfo: %v", err)
	}
	if tp1.ResolvedProvider == nil || tp1.ResolvedProvider.Name != "claude-sonnet-polecat-kb" {
		t.Fatalf("initial resolved provider = %v, want claude-sonnet-polecat-kb", tp1.ResolvedProvider)
	}

	// 2. Existing session pinned to codex-crew stays on codex-crew (no config drift).
	tp2, err := resolveTemplateForSessionBeadInfo(bp, agent, "mayor", nil, session.Info{
		ID:                  "sess-1",
		SessionNameMetadata: "mayor",
		Provider:            "codex-crew",
	})
	if err != nil {
		t.Fatalf("sticky resolveTemplateForSessionBeadInfo: %v", err)
	}
	if tp2.ResolvedProvider == nil || tp2.ResolvedProvider.Name != "codex-crew" {
		t.Fatalf("sticky resolved provider = %v, want codex-crew", tp2.ResolvedProvider)
	}

	// 3. After handoff recycle stamps gemini-helium-medium, next resolve uses gemini-helium-medium.
	tp3, err := resolveTemplateForSessionBeadInfo(bp, agent, "mayor", nil, session.Info{
		ID:                  "sess-1",
		SessionNameMetadata: "mayor",
		Provider:            "gemini-helium-medium",
	})
	if err != nil {
		t.Fatalf("rotated resolveTemplateForSessionBeadInfo: %v", err)
	}
	if tp3.ResolvedProvider == nil || tp3.ResolvedProvider.Name != "gemini-helium-medium" {
		t.Fatalf("rotated resolved provider = %v, want gemini-helium-medium", tp3.ResolvedProvider)
	}
}

func TestCityHasProviderPool(t *testing.T) {
	if cityHasProviderPool(nil) {
		t.Fatal("nil config reported a provider pool")
	}
	cfg := testProviderPoolCityConfig()
	cfg.Agents = []config.Agent{{Name: "plain", Provider: "codex-crew"}}
	if cityHasProviderPool(cfg) {
		t.Fatal("city without provider_pool reported one; gather would read quota state needlessly")
	}
	cfg.Agents = append(cfg.Agents, config.Agent{Name: "mayor", ProviderPool: []string{"codex-crew"}})
	if !cityHasProviderPool(cfg) {
		t.Fatal("city with provider_pool not detected; gather would skip the quota state read")
	}
}
