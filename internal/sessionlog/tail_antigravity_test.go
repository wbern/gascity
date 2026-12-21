package sessionlog

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestExtractAntigravityTailMetaActivity: Antigravity's tail activity is
// "idle" only when the trajectory's newest turn-bearing step is a recorded
// end. An open turn reads unknown, never in-turn: the transcript alone cannot
// tell a running agent from one killed mid-turn, and only the worker's idle
// overlay, which this read does not have, can (gcw-x0quw).
func TestExtractAntigravityTailMetaActivity(t *testing.T) {
	cases := []struct {
		name  string
		lines []string
		want  string
	}{
		{
			name:  "ended turn reads idle",
			lines: []string{agyUser(0, "2026-12-09T10:20:00Z"), agyToolUse(1, "2026-12-09T10:20:05Z"), agyToolResult(2, "2026-12-09T10:20:09Z"), agyReply(3, "2026-12-09T10:25:50Z")},
			want:  "idle",
		},
		{
			name:  "canceled turn reads idle",
			lines: []string{agyUser(0, "2026-12-09T10:20:00Z"), agyCanceled(1, "2026-12-09T10:20:05Z")},
			want:  "idle",
		},
		{
			name: "steps that start nothing after an end still read idle",
			lines: []string{
				agyUser(0, "2026-12-09T10:20:00Z"), agyReply(1, "2026-12-09T10:20:05Z"),
				agyToolResult(2, "2026-12-09T10:20:06Z"),
				agyStep(3, "SYSTEM_SDK", "EPHEMERAL_MESSAGE", "DONE", "2026-12-09T10:20:07Z", ""),
			},
			want: "idle",
		},
		{
			name:  "turn mid tool reads unknown",
			lines: []string{agyUser(0, "2026-12-09T10:20:00Z"), agyToolUse(1, "2026-12-09T10:20:05Z"), agyToolResult(2, "2026-12-09T10:20:09Z")},
			want:  "",
		},
		{
			name: "input after an end reads unknown",
			lines: []string{
				agyUser(0, "2026-12-09T10:20:00Z"), agyReply(1, "2026-12-09T10:20:05Z"),
				agyStep(2, "SYSTEM", "SYSTEM_MESSAGE", "DONE", "2026-12-09T10:30:00Z", `"content":"[Message] task finished"`),
			},
			want: "",
		},
		{
			name:  "opening messages with no model step yet read unknown",
			lines: []string{agySystem(0, "2026-12-09T10:20:00Z"), agySystem(1, "2026-12-09T10:20:01Z")},
			want:  "",
		},
		{
			name:  "no turn-bearing step reads unknown",
			lines: []string{agyStep(0, "SYSTEM_SDK", "EPHEMERAL_MESSAGE", "DONE", "2026-12-09T10:20:00Z", "")},
			want:  "",
		},
		{
			name: "undecodable newer user input reads unknown",
			lines: []string{
				agyUser(0, "2026-12-09T10:20:00Z"),
				agyReply(1, "2026-12-09T10:20:05Z"),
				`{"step_index":"2","source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-09T10:20:06Z"}`,
				agyStep(3, "SYSTEM_SDK", "EPHEMERAL_MESSAGE", "DONE", "2026-12-09T10:20:07Z", ""),
			},
			want: "",
		},
		{
			name:  "torn last record reads unknown",
			lines: []string{agyUser(0, "2026-12-09T10:20:00Z"), agyReply(1, "2026-12-09T10:20:05Z"), `{"step_index":2,"source":"MODEL","type":"PLANNER_RE`},
			want:  "",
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

func TestExtractAntigravityTailMetaEmptyFileReadsUnknown(t *testing.T) {
	path := filepath.Join(t.TempDir(), "transcript.jsonl")
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	meta, err := ExtractAntigravityTailMetaFromSearchPaths([]string{filepath.Dir(path)}, path)
	if err != nil {
		t.Fatalf("ExtractAntigravityTailMetaFromSearchPaths: %v", err)
	}
	if meta.Activity != "" {
		t.Fatalf("activity = %q, want unknown", meta.Activity)
	}
}

// TestAntigravityTailActivityReadsBackOnlyToTheNewestEnd: the activity read
// stops at the newest turn-bearing step, so a budget covering only the steps
// from the newest end on is enough, and one that covers no turn-bearing step
// reads unknown.
func TestAntigravityTailActivityReadsBackOnlyToTheNewestEnd(t *testing.T) {
	filler := agyToolResult(1, "2026-12-09T10:20:01Z")
	lines := []string{agyUser(0, "2026-12-09T10:20:00Z"), filler, filler, filler, agyReply(2, "2026-12-09T10:25:50Z"), agyStep(3, "SYSTEM_SDK", "EPHEMERAL_MESSAGE", "DONE", "2026-12-09T10:25:51Z", "")}
	path := writeTurnLines(t, "transcript.jsonl", lines...)
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close() //nolint:errcheck // read-only test file
	info, err := f.Stat()
	if err != nil {
		t.Fatal(err)
	}
	fromEnd := int64(len(strings.Join(lines[4:], "\n")) + 2)
	if got := antigravityTailActivity(f, info.Size(), fromEnd); got != "idle" {
		t.Fatalf("activity within the newest end's window = %q, want idle", got)
	}
	afterEnd := int64(len(lines[5]) + 2)
	if got := antigravityTailActivity(f, info.Size(), afterEnd); got != "" {
		t.Fatalf("activity with no turn-bearing step in the window = %q, want unknown", got)
	}
}

// TestExtractAntigravityTailMetaRejectsPathOutsideRoots: the tail read is
// confined to the Antigravity roots plus the configured search paths.
func TestExtractAntigravityTailMetaRejectsPathOutsideRoots(t *testing.T) {
	path := writeTurnLines(t, "transcript.jsonl", agyUser(0, "2026-12-09T10:20:00Z"))
	if _, err := ExtractAntigravityTailMetaFromSearchPaths([]string{t.TempDir()}, path); err == nil {
		t.Fatal("read a transcript outside every search root")
	}
}

func TestAntigravityReadersRequireStepType(t *testing.T) {
	for _, tc := range []struct {
		name      string
		record    string
		malformed bool
	}{
		{"null", "null", true},
		{"missing type", `{"step_index":2,"source":"SYSTEM_SDK"}`, true},
		{"empty type", `{"step_index":2,"source":"SYSTEM_SDK","type":""}`, true},
		{"blank type", `{"step_index":2,"source":"SYSTEM_SDK","type":" \t "}`, true},
		{"typed bookkeeping", agyStep(2, "SYSTEM_SDK", "EPHEMERAL_MESSAGE", "DONE", "2026-12-20T10:01:00Z", ""), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := writeTurnLines(t, "transcript.jsonl",
				agyUser(0, "2026-12-20T10:00:00Z"),
				agyReply(1, "2026-12-20T10:00:05Z"),
			)
			follower, err := NewTurnFollower("antigravity", path)
			if err != nil {
				t.Fatal(err)
			}
			before, err := follower.Read()
			if err != nil || before.Open || len(before.Recent) != 1 {
				t.Fatalf("seed scan = %+v, error = %v, want one completed turn", before, err)
			}
			appendTurnBytes(t, path, tc.record+"\n")

			t.Run("tail", func(t *testing.T) {
				meta, err := ExtractAntigravityTailMetaFromSearchPaths([]string{filepath.Dir(path)}, path)
				want := "idle"
				if tc.malformed {
					want = ""
				}
				if err != nil || meta.Activity != want {
					t.Fatalf("activity = %q, error = %v, want %q", meta.Activity, err, want)
				}
			})
			for _, read := range []struct {
				name string
				run  func() (TurnScan, error)
			}{
				{"snapshot", func() (TurnScan, error) { return ScanTurns("antigravity", path) }},
				{"follower", follower.Read},
			} {
				t.Run(read.name, func(t *testing.T) {
					got, err := read.run()
					if tc.malformed {
						if !errors.Is(err, errAmbiguousAntigravityTurn) {
							t.Fatalf("error = %v, want ambiguous turn error", err)
						}
						return
					}
					if err != nil {
						t.Fatal(err)
					}
					assertTurnScan(t, got, before)
				})
			}
		})
	}
}
