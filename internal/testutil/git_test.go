package testutil

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestPoisonIndexEntryLeavesStaleBlobBehindTrustedStat(t *testing.T) {
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_SYSTEM", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	dir, _ := InitGitRepo(t)
	if err := os.MkdirAll(filepath.Join(dir, "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(dir, "nested", "source.txt")
	if err := os.WriteFile(source, []byte("committed\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	RunGit(t, dir, "add", "nested/source.txt")
	RunGit(t, dir, "-c", "commit.gpgsign=false", "commit", "-m", "fixture")

	PoisonIndexEntry(t, dir, "nested/source.txt", []byte("Committed\n"))
	// A second boundary after poisoning must not expose the edit: the stat data
	// the index trusts was recorded after the last content write.
	time.Sleep(1100 * time.Millisecond)

	if raw := RunGit(t, dir, "status", "--porcelain=v1"); raw != "" {
		t.Fatalf("default status saw the poisoned entry: %q", raw)
	}
	if raw := RunGit(t, dir, "ls-files", "-v"); raw != "H nested/source.txt" {
		t.Fatalf("poison relies on hidden index flags: %q", raw)
	}
	if got := RunGit(t, dir, "cat-file", "blob", ":nested/source.txt"); got != "committed" {
		t.Fatalf("index blob = %q, want HEAD's content", got)
	}
	data, err := os.ReadFile(source)
	if err != nil || string(data) != "Committed\n" {
		t.Fatalf("working file = %q %v, want the poisoned content", data, err)
	}
	if raw := RunGit(t, dir, "hash-object", "nested/source.txt"); raw == RunGit(t, dir, "rev-parse", ":nested/source.txt") {
		t.Fatal("working content matches the index blob; nothing is poisoned")
	}
}
