package main

import (
	"io"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/config"
	"github.com/gastownhall/gascity/internal/events"
	"github.com/gastownhall/gascity/internal/runtime"
	"github.com/gastownhall/gascity/internal/session"
)

// A named session whose canonical bead rotated to a later provider_pool entry
// must keep that provider in desired state. If desired state resolves the
// named template without the canonical row (provider_pool[0]),
// syncSessionBeads writes the provider back on the next tick and the rotation
// is reverted (Fable gate blocker 2 on #357).
func TestBuildDesiredStateNamedSessionKeepsRotatedPoolProvider(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("stub provider commands are POSIX shell scripts")
	}
	// Desired state drops agents whose provider command is not on PATH, so
	// the test must not depend on codex/claude/agy being installed on the
	// host (they are absent in the bazel sandbox).
	binDir := t.TempDir()
	for _, name := range []string{"codex", "claude", "agy"} {
		writeExecutable(t, filepath.Join(binDir, name), "#!/bin/sh\nexit 0\n")
	}
	t.Setenv("PATH", strings.Join([]string{binDir, os.Getenv("PATH")}, string(os.PathListSeparator)))

	cityPath := t.TempDir()
	cfg := testProviderPoolCityConfig()
	cfg.Agents = []config.Agent{{
		Name:         "mayor",
		ProviderPool: []string{"codex-crew", "claude-sonnet-polecat-kb", "gemini-helium-medium"},
	}}
	cfg.NamedSessions = []config.NamedSession{{Template: "mayor", Mode: "always"}}

	store := beads.NewMemStore()
	canonical, err := store.Create(beads.Bead{
		Title:  "mayor",
		Type:   session.BeadType,
		Status: "open",
		Metadata: map[string]string{
			session.NamedSessionMetadataKey:      "true",
			session.NamedSessionIdentityMetadata: "mayor",
			session.NamedSessionModeMetadata:     "always",
			"session_name":                       "mayor",
			"template":                           "mayor",
			"provider":                           "gemini-helium-medium",
			"state":                              "asleep",
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	result := buildDesiredStateWithSessionBeads(
		"test-city", cityPath, time.Now().UTC(), cfg, runtime.NewFake(),
		store, nil, newSessionBeadSnapshot([]beads.Bead{canonical}), nil, io.Discard,
	)

	var found bool
	for key, tp := range result.State {
		if tp.ResolvedProvider == nil {
			continue
		}
		found = true
		if got := tp.ResolvedProvider.Name; got != "gemini-helium-medium" {
			t.Fatalf("desired state %q provider = %q, want gemini-helium-medium (the canonical bead's rotated provider)", key, got)
		}
	}
	if !found {
		t.Fatalf("named session mayor missing from desired state: %v", result.State)
	}
}

// Legacy's drain finalize must rotate a kept provider_pool seat at a fresh
// cycle boundary (fresh-wake drain or consumed restart request), as v2's
// stopChoice does. A drain that just sleeps must keep its provider.
func TestLegacyDrainFinalizeRotatesProviderPoolAtFreshCycle(t *testing.T) {
	for _, c := range []struct {
		name          string
		fresh         bool
		restart       bool
		wantProvider  string
		wantKeyClears bool
	}{
		{name: "fresh-wake drain rotates", fresh: true, wantProvider: "claude-sonnet-polecat-kb", wantKeyClears: true},
		{name: "consumed restart request rotates", restart: true, wantProvider: "claude-sonnet-polecat-kb", wantKeyClears: true},
		{name: "plain drain keeps provider", wantProvider: "codex-crew"},
	} {
		t.Run(c.name, func(t *testing.T) {
			env := newReconcilerTestEnv(t)
			pool := testProviderPoolCityConfig()
			env.cfg = &config.City{
				Providers: pool.Providers,
				Agents: []config.Agent{{
					Name:         "worker",
					ProviderPool: []string{"codex-crew", "claude-sonnet-polecat-kb", "gemini-helium-medium"},
				}},
			}
			b := env.createSessionBead("worker", "worker")
			meta := map[string]string{"session_key": "k-1", "provider": "codex-crew"}
			if c.fresh {
				meta["wake_mode"] = "fresh"
			}
			if c.restart {
				meta["restart_requested"] = "true"
			}
			env.setSessionMetadata(&b, meta)
			env.setSessionMetadata(&b, session.DrainAckStopPendingPatch(env.clk.Now().UTC()))
			info := env.sessionInfo(b.ID)
			finalizeDrainAckStoppedSession(env.cfg, t.TempDir(), env.store, testSeatWork(env.city, env.cfg, env.store, nil), info, "worker", false, newFakeDrainOps(), env.dt, env.clk, events.Discard, io.Discard)
			got, err := env.store.Get(b.ID)
			if err != nil {
				t.Fatal(err)
			}
			if p := got.Metadata["provider"]; p != c.wantProvider {
				t.Fatalf("provider = %q, want %q", p, c.wantProvider)
			}
			if c.wantKeyClears && got.Metadata["session_key"] != "" {
				t.Fatalf("session_key = %q, want cleared on provider rotation", got.Metadata["session_key"])
			}
		})
	}
}

// Quota health is read once per build pass: every pooled resolution on one
// agentBuildParams sees the same demoted set, even if the file changes mid-pass.
func TestPoolBoundAgentReadsQuotaStateOncePerPass(t *testing.T) {
	dir := t.TempDir()
	cfg := testProviderPoolCityConfig()
	agent := &config.Agent{
		Name:         "mayor",
		ProviderPool: []string{"codex-crew", "claude-sonnet-polecat-kb", "gemini-helium-medium"},
	}
	cfg.Agents = []config.Agent{*agent}
	writeQuotaState(t, dir, map[string]string{"codex": "demoted", "claude": "healthy", "gemini": "healthy"})
	bp := baseAgentBuildParams("test-city", dir, cfg, runtime.NewFake(), time.Now().UTC(), nil, io.Discard)

	if got := poolBoundAgent(bp, agent, session.Info{}).Provider; got != "claude-sonnet-polecat-kb" {
		t.Fatalf("first resolution = %q, want claude-sonnet-polecat-kb", got)
	}
	writeQuotaState(t, dir, map[string]string{"codex": "healthy", "claude": "demoted", "gemini": "healthy"})
	if got := poolBoundAgent(bp, agent, session.Info{}).Provider; got != "claude-sonnet-polecat-kb" {
		t.Fatalf("second resolution in the same pass = %q, want the pass's first read (claude-sonnet-polecat-kb)", got)
	}
	fresh := baseAgentBuildParams("test-city", dir, cfg, runtime.NewFake(), time.Now().UTC(), nil, io.Discard)
	if got := poolBoundAgent(fresh, agent, session.Info{}).Provider; got != "codex-crew" {
		t.Fatalf("next pass = %q, want codex-crew from the updated file", got)
	}
}
