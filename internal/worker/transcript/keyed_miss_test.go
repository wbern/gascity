package transcript

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/gastownhall/gascity/internal/sessionlog"
)

// A session key names one conversation. When its transcript cannot be found,
// every resolver leaves the transcript unresolved instead of returning the
// work dir's newest file, which belongs to another conversation (gcw-etnyx).
func TestKeyedMissNeverFallsBackToAnotherConversation(t *testing.T) {
	base := t.TempDir()
	workDir := filepath.Join(t.TempDir(), "designer")
	slugDir := filepath.Join(base, sessionlog.ProjectSlug(workDir))
	if err := os.MkdirAll(slugDir, 0o755); err != nil {
		t.Fatal(err)
	}
	unrelated := filepath.Join(slugDir, "11111111-0000-4000-8000-000000000000.jsonl")
	if err := os.WriteFile(unrelated, []byte(`{}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	const key = "2a7799d0-1111-4222-8333-444444444444"

	for name, got := range map[string]string{
		"DiscoverPath":         DiscoverPath([]string{base}, "claude/tmux-cli", workDir, key),
		"DiscoverFallbackPath": DiscoverFallbackPath([]string{base}, "claude/tmux-cli", workDir, key),
	} {
		if got != "" {
			t.Fatalf("%s(keyed miss) = %q, want no file (the unrelated %q must not be returned)", name, got, unrelated)
		}
	}
	if !KeyedMissIsFinal("claude/tmux-cli", key) {
		t.Fatal("KeyedMissIsFinal(claude, key) = false, want true")
	}
	if KeyedMissIsFinal("claude/tmux-cli", "") {
		t.Fatal("KeyedMissIsFinal(claude, no key) = true, want false")
	}
}

// Codex has a family-specific keyed lookup; a keyed miss must not fall back to
// the newest rollout recorded for the work dir either.
func TestKeyedMissNeverFallsBackForCodex(t *testing.T) {
	codexRoot := t.TempDir()
	workDir := filepath.Join(t.TempDir(), "codex-project")
	payload, err := json.Marshal(map[string]any{"type": "session_meta", "payload": map[string]string{"cwd": workDir}})
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(codexRoot, "2026", "12", "19")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	unrelated := filepath.Join(dir, "rollout-2026-12-19T00-00-00-0199aaaa-0000-7000-8000-000000000000.jsonl")
	if err := os.WriteFile(unrelated, append(payload, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := DiscoverPath([]string{codexRoot}, "codex/tmux-cli", workDir, ""); got != unrelated {
		t.Fatalf("DiscoverPath(no key) = %q, want the work dir's rollout %q", got, unrelated)
	}
	const key = "0199bbbb-0000-7000-8000-000000000000"
	for name, got := range map[string]string{
		"DiscoverPath":         DiscoverPath([]string{codexRoot}, "codex/tmux-cli", workDir, key),
		"DiscoverFallbackPath": DiscoverFallbackPath([]string{codexRoot}, "codex/tmux-cli", workDir, key),
	} {
		if got != "" {
			t.Fatalf("%s(codex keyed miss) = %q, want no file", name, got)
		}
	}
}

// The keyed lookup finds the transcript under another project dir than the
// work_dir's, where a provider that ran from a moved pane cwd writes it.
func TestDiscoverPathFindsKeyedTranscriptOutsideWorkDirProject(t *testing.T) {
	base := t.TempDir()
	workDir := filepath.Join(t.TempDir(), "designer")
	elsewhere := filepath.Join(base, sessionlog.ProjectSlug(filepath.Join(t.TempDir(), "tasks", "crm-4j7or1.1")))
	if err := os.MkdirAll(elsewhere, 0o755); err != nil {
		t.Fatal(err)
	}
	const key = "2a7799d0-1111-4222-8333-444444444444"
	want := filepath.Join(elsewhere, key+".jsonl")
	if err := os.WriteFile(want, []byte(`{}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := DiscoverPath([]string{base}, "claude/tmux-cli", workDir, key); got != want {
		t.Fatalf("DiscoverPath = %q, want %q", got, want)
	}
}
