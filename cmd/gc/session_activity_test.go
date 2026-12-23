package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/config"
	"github.com/gastownhall/gascity/internal/runtime"
)

// repaintingActivityFixture is an Antigravity seat whose pane clock is always
// fresh (the TUI repaints continuously) while its transcript was last written
// at transcriptAt.
func repaintingActivityFixture(t *testing.T, provider string, now, transcriptAt time.Time) (*runtime.Fake, *config.City, beads.Bead) {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, "conv-1", ".system_generated", "logs")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "transcript.jsonl")
	if err := os.WriteFile(path, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, transcriptAt, transcriptAt); err != nil {
		t.Fatal(err)
	}
	sp := runtime.NewFake()
	sp.SetActivity("agy-seat", now) // repaint: always fresh
	cfg := &config.City{Daemon: config.DaemonConfig{ObservePaths: []string{root}}}
	bead := beads.Bead{ID: "s-1", Metadata: map[string]string{
		"provider": provider, "work_dir": t.TempDir(), "session_key": "conv-1", "session_name": "agy-seat",
	}}
	return sp, cfg, bead
}

func TestSessionQuietHoldRepaintingSeatQuietOnStaleTranscript(t *testing.T) {
	now := time.Date(2026, 12, 23, 13, 0, 0, 0, time.UTC)
	sp, cfg, s := repaintingActivityFixture(t, "antigravity", now, now.Add(-idleClaimNudgeGrace-time.Minute))
	if got := sessionQuietHold(sp, cfg, s, "agy-seat", now, func(runtime.Provider, string) string { return "" }); got != "" {
		t.Fatalf("idle repainting seat hold = %q, want quiet", got)
	}
}

func TestSessionQuietHoldRepaintingSeatBusyOnFreshTranscript(t *testing.T) {
	now := time.Date(2026, 12, 23, 13, 0, 0, 0, time.UTC)
	sp, cfg, s := repaintingActivityFixture(t, "antigravity", now, now.Add(-idleClaimNudgeGrace/2))
	if got := sessionQuietHold(sp, cfg, s, "agy-seat", now, func(runtime.Provider, string) string { return "" }); got != executionHoldNotQuiet {
		t.Fatalf("busy repainting seat hold = %q, want %q", got, executionHoldNotQuiet)
	}
}

func TestSessionQuietHoldRepaintingSeatWithoutTranscriptStaysNotQuiet(t *testing.T) {
	now := time.Date(2026, 12, 23, 13, 0, 0, 0, time.UTC)
	sp, cfg, s := repaintingActivityFixture(t, "antigravity", now, now.Add(-time.Hour))
	delete(s.Metadata, "session_key")
	if got := sessionQuietHold(sp, cfg, s, "agy-seat", now, func(runtime.Provider, string) string { return "" }); got != executionHoldNotQuiet {
		t.Fatalf("unresolvable transcript hold = %q, want %q (unknown is not idle)", got, executionHoldNotQuiet)
	}
}

func TestSessionQuietHoldOtherFamiliesKeepPaneClock(t *testing.T) {
	now := time.Date(2026, 12, 23, 13, 0, 0, 0, time.UTC)
	sp, cfg, s := repaintingActivityFixture(t, "claude", now, now.Add(-time.Hour))
	if got := sessionQuietHold(sp, cfg, s, "agy-seat", now, func(runtime.Provider, string) string { return "" }); got != executionHoldNotQuiet {
		t.Fatalf("claude seat with fresh pane clock hold = %q, want %q", got, executionHoldNotQuiet)
	}
}
