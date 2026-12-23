package session

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestRepaintsContinuously(t *testing.T) {
	for family, want := range map[string]bool{
		"antigravity": true,
		"claude":      false,
		"codex":       false,
		"":            false,
	} {
		if got := RepaintsContinuously(family); got != want {
			t.Errorf("RepaintsContinuously(%q) = %v, want %v", family, got, want)
		}
	}
}

func writeAgyTranscript(t *testing.T, root, sessionKey string, mtime time.Time) {
	t.Helper()
	dir := filepath.Join(root, sessionKey, ".system_generated", "logs")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "transcript.jsonl")
	if err := os.WriteFile(path, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatal(err)
	}
}

func TestTranscriptActivityReadsKeyedTranscriptMtime(t *testing.T) {
	root := t.TempDir()
	mtime := time.Date(2026, 12, 23, 11, 0, 0, 0, time.UTC)
	writeAgyTranscript(t, root, "conv-1", mtime)
	meta := map[string]string{"provider": "antigravity", "work_dir": t.TempDir(), "session_key": "conv-1"}

	got, ok := TranscriptActivity(meta, []string{root})
	if !ok || !got.Equal(mtime) {
		t.Fatalf("TranscriptActivity = %v, %v; want %v, true", got, ok, mtime)
	}
}

func TestTranscriptActivityUnresolvedIsNotKnown(t *testing.T) {
	root := t.TempDir()
	workDir := t.TempDir()
	cases := map[string]map[string]string{
		"no session key":     {"provider": "antigravity", "work_dir": workDir},
		"no transcript file": {"provider": "antigravity", "work_dir": workDir, "session_key": "missing"},
		"no work dir":        {"provider": "antigravity", "session_key": "conv-1"},
	}
	writeAgyTranscript(t, root, "conv-1", time.Now())
	for name, meta := range cases {
		if got, ok := TranscriptActivity(meta, []string{root}); ok {
			t.Errorf("%s: TranscriptActivity = %v, true; want not known", name, got)
		}
	}
}
