package hooks

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/gastownhall/gascity/internal/fsys"
)

const claudeKeyRotationFlag = "GC_HOOK_ROTATE_KEY=1 "

// claudePromptCommands returns the UserPromptSubmit commands of a Claude
// settings document, in order.
func claudePromptCommands(t *testing.T, data []byte) []string {
	t.Helper()
	var doc struct {
		Hooks map[string][]struct {
			Hooks []struct {
				Command string `json:"command"`
			} `json:"hooks"`
		} `json:"hooks"`
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatalf("decode claude settings: %v\n%s", err, data)
	}
	var out []string
	for _, entry := range doc.Hooks["UserPromptSubmit"] {
		for _, h := range entry.Hooks {
			out = append(out, h.Command)
		}
	}
	return out
}

// assertKeyRotationOnNudgeDrainOnly checks that the nudge-drain prompt hook,
// whose payload's session_id is Claude's live conversation id, opts into
// session_key rotation once, and no other prompt hook does (gcw-etnyx A).
func assertKeyRotationOnNudgeDrainOnly(t *testing.T, data []byte) {
	t.Helper()
	commands := claudePromptCommands(t, data)
	sawNudge := false
	for _, cmd := range commands {
		n := strings.Count(cmd, claudeKeyRotationFlag)
		if strings.HasSuffix(cmd, "-- nudge drain --inject") {
			sawNudge = true
			if n != 1 || !strings.Contains(cmd, claudeKeyRotationFlag+"gc hook run") {
				t.Fatalf("nudge drain prompt hook = %q, want exactly one %q before gc hook run", cmd, claudeKeyRotationFlag)
			}
			continue
		}
		if n != 0 {
			t.Fatalf("prompt hook %q opts into key rotation; only nudge drain should", cmd)
		}
	}
	if !sawNudge {
		t.Fatalf("no nudge drain prompt hook in %q", commands)
	}
}

func TestClaudeTemplateOptsNudgeDrainIntoKeyRotation(t *testing.T) {
	current, err := readEmbedded("config/claude.json")
	if err != nil {
		t.Fatalf("readEmbedded: %v", err)
	}
	assertKeyRotationOnNudgeDrainOnly(t, current)
}

// A city installed before the flag existed has a .gc/settings.json whose
// nudge-drain command lacks it; that file is the override the merge keeps, so
// the upgrade must add the flag or existing cities never get rotation.
func TestInstallClaudeAddsKeyRotationToAStaleNudgeDrainHook(t *testing.T) {
	fs := fsys.NewFake()
	current, err := readEmbedded("config/claude.json")
	if err != nil {
		t.Fatalf("readEmbedded: %v", err)
	}
	stale := strings.Replace(string(current), claudeKeyRotationFlag, "", 1)
	if stale == string(current) {
		t.Fatal("stale fixture did not diverge: the template has no key rotation flag")
	}
	fs.Files["/city/hooks/claude.json"] = []byte(stale)
	fs.Files["/city/.gc/settings.json"] = []byte(stale)

	for pass := 1; pass <= 2; pass++ {
		if err := Install(fs, "/city", "/work", []string{"claude"}); err != nil {
			t.Fatalf("Install pass %d: %v", pass, err)
		}
		runtimeData := fs.Files["/city/.gc/settings.json"]
		assertKeyRotationOnNudgeDrainOnly(t, runtimeData)
		if string(runtimeData) != string(fs.Files["/city/hooks/claude.json"]) {
			t.Fatalf("pass %d: runtime settings should mirror the upgraded hook file", pass)
		}
	}
}
