package sessionlog

import (
	"path/filepath"
	"testing"
)

// TestExtractAntigravityTailMetaActivity: Antigravity's tail activity is its
// trajectory's turn state, not the Claude-shaped trailing record, so a session
// whose TUI keeps repainting still reads idle once its last turn ended and
// in-turn while one runs (gcw-x0quw).
func TestExtractAntigravityTailMetaActivity(t *testing.T) {
	cases := []struct {
		name  string
		lines []string
		want  string
	}{
		{
			name: "ended turn reads idle",
			lines: []string{
				agyUser(0, "2026-12-09T10:20:00Z"),
				agyToolUse(1, "2026-12-09T10:20:05Z"),
				agyToolResult(2, "2026-12-09T10:20:09Z"),
				agyReply(3, "2026-12-09T10:25:50Z"),
			},
			want: "idle",
		},
		{
			name: "canceled turn reads idle",
			lines: []string{
				agyUser(0, "2026-12-09T10:20:00Z"),
				agyCanceled(1, "2026-12-09T10:20:05Z"),
			},
			want: "idle",
		},
		{
			name: "turn mid tool reads in-turn",
			lines: []string{
				agyUser(0, "2026-12-09T10:20:00Z"),
				agyToolUse(1, "2026-12-09T10:20:05Z"),
				agyToolResult(2, "2026-12-09T10:20:09Z"),
			},
			want: "in-turn",
		},
		{
			name: "sub-agent message after an ended turn reads in-turn",
			lines: []string{
				agyUser(0, "2026-12-09T10:20:00Z"),
				agyReply(1, "2026-12-09T10:20:05Z"),
				agyStep(2, "SYSTEM", "SYSTEM_MESSAGE", "DONE", "2026-12-09T10:30:00Z", `"content":"[Message] task finished"`),
			},
			want: "in-turn",
		},
		{
			name: "torn last record reads unknown",
			lines: []string{
				agyUser(0, "2026-12-09T10:20:00Z"),
				`{"step_index":1,"source":"MODEL","type":"PLANNER_RE`,
			},
			want: "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := writeTurnLines(t, "transcript.jsonl", tc.lines...)
			meta, err := ExtractAntigravityTailMetaFromSearchPaths([]string{filepath.Dir(path)}, path)
			if err != nil {
				t.Fatalf("ExtractAntigravityTailMetaFromSearchPaths: %v", err)
			}
			if meta.Activity != tc.want {
				t.Fatalf("activity = %q, want %q", meta.Activity, tc.want)
			}
		})
	}
}

// TestExtractAntigravityTailMetaRejectsPathOutsideRoots: the tail read is
// confined to the Antigravity roots plus the configured search paths.
func TestExtractAntigravityTailMetaRejectsPathOutsideRoots(t *testing.T) {
	path := writeTurnLines(t, "transcript.jsonl",
		agyUser(0, "2026-12-09T10:20:00Z"),
	)
	if _, err := ExtractAntigravityTailMetaFromSearchPaths([]string{t.TempDir()}, path); err == nil {
		t.Fatal("read a transcript outside every search root")
	}
}
