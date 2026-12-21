package sessionlog

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// agyStep is one Antigravity trajectory step line for a test transcript.
func agyStep(step int, source, typ, status, at, extra string) string {
	line := fmt.Sprintf(`{"step_index":%d,"source":%q,"type":%q,"status":%q,"created_at":%q`, step, source, typ, status, at)
	if extra != "" {
		line += "," + extra
	}
	return line + "}"
}

func agyUser(step int, at string) string {
	return agyStep(step, "USER_EXPLICIT", "USER_INPUT", "DONE", at, `"content":"<USER_REQUEST>prompt</USER_REQUEST>"`)
}

func agySystem(step int, at string) string {
	return agyStep(step, "SYSTEM_SDK", "SYSTEM_MESSAGE", "DONE", at, `"content":"injected"`)
}

func agyToolUse(step int, at string) string {
	return agyStep(step, "MODEL", "PLANNER_RESPONSE", "DONE", at, `"tool_calls":[{"id":"c","name":"run_command","args":{}}]`)
}

func agyToolResult(step int, at string) string {
	return agyStep(step, "MODEL", "GENERIC", "DONE", at, `"content":"ok"`)
}

func agyReply(step int, at string) string {
	return agyStep(step, "MODEL", "PLANNER_RESPONSE", "DONE", at, `"content":"done"`)
}

func agyCanceled(step int, at string) string {
	return agyStep(step, "MODEL", "PLANNER_RESPONSE", "CANCELED", at, "")
}

// TestScanTurnsAntigravityFixture: a turn opened by system messages, as a
// session's first turn is, ends at the reply without tool calls; the next
// opens at the user input under its step_index and is still running.
func TestScanTurnsAntigravityFixture(t *testing.T) {
	got, err := ScanTurns("antigravity", turnFixture("antigravity", "conversation.jsonl"))
	if err != nil {
		t.Fatalf("ScanTurns: %v", err)
	}
	assertTurnScan(t, got, TurnScan{
		Open:    true,
		Current: ScannedTurn{ID: "7", StartedAt: turnTime(t, "2026-12-20T10:05:00Z")},
		Recent: []ScannedTurn{{
			ID:        "0",
			StartedAt: turnTime(t, "2026-12-20T10:00:00Z"),
			EndedAt:   turnTime(t, "2026-12-20T10:00:09Z"),
			Status:    TurnStatusCompleted,
		}},
	})
}

// TestScanTurnsAntigravityResolvesProviderSpellings: a configured provider
// name such as agy-flash resolves through its provider_kind, but the family
// name itself and a spelling that contains it scan as antigravity.
func TestScanTurnsAntigravityResolvesProviderSpellings(t *testing.T) {
	path := turnFixture("antigravity", "conversation.jsonl")
	want, err := ScanTurns("antigravity", path)
	if err != nil {
		t.Fatal(err)
	}
	got, err := ScanTurns("antigravity/tmux-cli", path)
	if err != nil || !equalTurnScans(got, want) {
		t.Fatalf("ScanTurns(antigravity/tmux-cli): error = %v\n got: %+v\nwant: %+v", err, got, want)
	}
}

func TestScanTurnsAntigravityTurns(t *testing.T) {
	tests := []struct {
		name  string
		lines []string
		want  func(t *testing.T) TurnScan
	}{
		{
			name: "a canceled reply ends the turn as canceled",
			lines: []string{
				agyUser(0, "2026-12-20T10:00:00Z"),
				agyToolUse(1, "2026-12-20T10:00:02Z"),
				agyCanceled(2, "2026-12-20T10:00:03Z"),
			},
			want: func(t *testing.T) TurnScan {
				return TurnScan{Recent: []ScannedTurn{{
					ID: "0", StartedAt: turnTime(t, "2026-12-20T10:00:00Z"),
					EndedAt: turnTime(t, "2026-12-20T10:00:03Z"), Status: TurnStatusCancelled,
				}}}
			},
		},
		{
			name: "inputs before any model output join one turn",
			lines: []string{
				agyUser(0, "2026-12-20T10:00:00Z"),
				agySystem(1, "2026-12-20T10:00:01Z"),
				agyUser(2, "2026-12-20T10:00:02Z"),
				agyReply(3, "2026-12-20T10:00:05Z"),
			},
			want: func(t *testing.T) TurnScan {
				return TurnScan{Recent: []ScannedTurn{{
					ID: "0", StartedAt: turnTime(t, "2026-12-20T10:00:00Z"),
					EndedAt: turnTime(t, "2026-12-20T10:00:05Z"), Status: TurnStatusCompleted,
				}}}
			},
		},
		{
			name: "a system message after an end opens the next turn",
			lines: []string{
				agyUser(0, "2026-12-20T10:00:00Z"),
				agyReply(1, "2026-12-20T10:00:05Z"),
				agySystem(2, "2026-12-20T10:03:00Z"),
				agyToolUse(3, "2026-12-20T10:03:04Z"),
			},
			want: func(t *testing.T) TurnScan {
				return TurnScan{
					Open:    true,
					Current: ScannedTurn{ID: "2", StartedAt: turnTime(t, "2026-12-20T10:03:00Z")},
					Recent: []ScannedTurn{{
						ID: "0", StartedAt: turnTime(t, "2026-12-20T10:00:00Z"),
						EndedAt: turnTime(t, "2026-12-20T10:00:05Z"), Status: TurnStatusCompleted,
					}},
				}
			},
		},
		{
			name: "a system message after model output continues the turn",
			lines: []string{
				agyUser(0, "2026-12-20T10:00:00Z"),
				agyToolUse(1, "2026-12-20T10:00:02Z"),
				agyToolResult(2, "2026-12-20T10:00:03Z"),
				agySystem(3, "2026-12-20T10:00:04Z"),
				agyToolUse(4, "2026-12-20T10:00:06Z"),
			},
			want: func(t *testing.T) TurnScan {
				return TurnScan{Open: true, Current: ScannedTurn{ID: "0", StartedAt: turnTime(t, "2026-12-20T10:00:00Z")}}
			},
		},
		{
			name: "user input after model output of an unended turn starts a new one",
			lines: []string{
				agyUser(0, "2026-12-20T10:00:00Z"),
				agyToolUse(1, "2026-12-20T10:00:02Z"),
				agyToolResult(2, "2026-12-20T10:00:03Z"),
				agyUser(4, "2026-12-20T10:20:00Z"),
			},
			want: func(t *testing.T) TurnScan {
				return TurnScan{
					Open:    true,
					Current: ScannedTurn{ID: "4", StartedAt: turnTime(t, "2026-12-20T10:20:00Z")},
					Recent: []ScannedTurn{{
						ID: "0", StartedAt: turnTime(t, "2026-12-20T10:00:00Z"),
						EndedAt: turnTime(t, "2026-12-20T10:20:00Z"),
					}},
				}
			},
		},
		{
			name: "model steps with no turn open start nothing",
			lines: []string{
				agyUser(0, "2026-12-20T10:00:00Z"),
				agyReply(1, "2026-12-20T10:00:05Z"),
				agyToolResult(2, "2026-12-20T10:01:00Z"),
				agyReply(3, "2026-12-20T10:01:01Z"),
			},
			want: func(t *testing.T) TurnScan {
				return TurnScan{Recent: []ScannedTurn{{
					ID: "0", StartedAt: turnTime(t, "2026-12-20T10:00:00Z"),
					EndedAt: turnTime(t, "2026-12-20T10:00:05Z"), Status: TurnStatusCompleted,
				}}}
			},
		},
		{
			name: "steps trailing a cancel start nothing",
			lines: []string{
				agyUser(0, "2026-12-20T10:00:00Z"),
				agyToolUse(1, "2026-12-20T10:00:02Z"),
				agyCanceled(2, "2026-12-20T10:00:03Z"),
				agyToolResult(3, "2026-12-20T10:00:04Z"),
				agyStep(4, "SYSTEM_SDK", "EPHEMERAL_MESSAGE", "DONE", "2026-12-20T10:00:05Z", ""),
			},
			want: func(t *testing.T) TurnScan {
				return TurnScan{Recent: []ScannedTurn{{
					ID: "0", StartedAt: turnTime(t, "2026-12-20T10:00:00Z"),
					EndedAt: turnTime(t, "2026-12-20T10:00:03Z"), Status: TurnStatusCancelled,
				}}}
			},
		},
		{
			name: "bookkeeping, checkpoint and retried provider errors bear on no turn",
			lines: []string{
				agyStep(0, "SYSTEM_SDK", "EPHEMERAL_MESSAGE", "DONE", "2026-12-20T09:59:00Z", ""),
				agyStep(1, "SYSTEM", "CHECKPOINT", "DONE", "2026-12-20T09:59:30Z", ""),
				agyUser(2, "2026-12-20T10:00:00Z"),
				agyStep(3, "SYSTEM", "ERROR_MESSAGE", "DONE", "2026-12-20T10:00:01Z", `"content":"API error (attempt 1): HTTP 503"`),
				agyToolUse(4, "2026-12-20T10:00:04Z"),
				agyStep(5, "SYSTEM_SDK", "EPHEMERAL_MESSAGE", "DONE", "2026-12-20T10:00:05Z", ""),
			},
			want: func(t *testing.T) TurnScan {
				return TurnScan{Open: true, Current: ScannedTurn{ID: "2", StartedAt: turnTime(t, "2026-12-20T10:00:00Z")}}
			},
		},
		{
			name: "a turn's id is its opening step_index, whatever the order or repeats",
			lines: []string{
				agyUser(7, "2026-12-20T10:00:00Z"),
				agyReply(3, "2026-12-20T10:00:05Z"),
				agyUser(7, "2026-12-20T10:01:00Z"),
				agyReply(8, "2026-12-20T10:01:05Z"),
				agyUser(2, "2026-12-20T10:02:00Z"),
			},
			want: func(t *testing.T) TurnScan {
				return TurnScan{
					Open:    true,
					Current: ScannedTurn{ID: "2", StartedAt: turnTime(t, "2026-12-20T10:02:00Z")},
					Recent: []ScannedTurn{
						{ID: "7", StartedAt: turnTime(t, "2026-12-20T10:01:00Z"), EndedAt: turnTime(t, "2026-12-20T10:01:05Z"), Status: TurnStatusCompleted},
						{ID: "7", StartedAt: turnTime(t, "2026-12-20T10:00:00Z"), EndedAt: turnTime(t, "2026-12-20T10:00:05Z"), Status: TurnStatusCompleted},
					},
				}
			},
		},
		{
			name: "a tool step error does not end the turn",
			lines: []string{
				agyUser(0, "2026-12-20T10:00:00Z"),
				agyToolUse(1, "2026-12-20T10:00:02Z"),
				agyStep(2, "MODEL", "GENERIC", "ERROR", "2026-12-20T10:00:03Z", `"error":"Navigation timeout"`),
			},
			want: func(t *testing.T) TurnScan {
				return TurnScan{Open: true, Current: ScannedTurn{ID: "0", StartedAt: turnTime(t, "2026-12-20T10:00:00Z")}}
			},
		},
		{
			name: "an input without a step_index has no identity",
			lines: []string{
				`{"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-20T10:00:00Z"}`,
				agyToolUse(1, "2026-12-20T10:00:02Z"),
			},
			want: func(t *testing.T) TurnScan {
				return TurnScan{Open: true, MissingIDs: true, Current: ScannedTurn{StartedAt: turnTime(t, "2026-12-20T10:00:00Z")}}
			},
		},
		{
			name: "system messages alone, before any model output, read as a starting turn",
			lines: []string{
				agySystem(0, "2026-12-20T10:00:00Z"),
				agySystem(1, "2026-12-20T10:00:01Z"),
			},
			want: func(t *testing.T) TurnScan {
				return TurnScan{Open: true, Current: ScannedTurn{ID: "0", StartedAt: turnTime(t, "2026-12-20T10:00:00Z")}}
			},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			path := writeTurnLines(t, "transcript.jsonl", tt.lines...)
			got, err := ScanTurns("antigravity", path)
			if err != nil {
				t.Fatalf("ScanTurns: %v", err)
			}
			assertTurnScan(t, got, tt.want(t))

			followed := filepath.Join(t.TempDir(), "followed.jsonl")
			if err := os.WriteFile(followed, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			f, err := NewTurnFollower("antigravity", followed)
			if err != nil {
				t.Fatal(err)
			}
			for i, line := range tt.lines {
				appendTurnBytes(t, followed, line+"\n")
				assertFollowerMatchesScan(t, fmt.Sprintf("line %d", i), f, "antigravity", followed)
			}
		})
	}
}

func TestScanTurnsAntigravityTornIsAnError(t *testing.T) {
	data, err := os.ReadFile(turnFixture("antigravity", "conversation.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "transcript.jsonl")
	if err := os.WriteFile(path, append(data, []byte(`{"step_index":11,"source":"MO`)...), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ScanTurns("antigravity", path); !errors.Is(err, ErrTornTurnRecord) {
		t.Fatalf("error = %v, want ErrTornTurnRecord", err)
	}
}

// TestScanTurnsAntigravityWindowStartsAtAnEnd: a window the budget cuts off
// is folded from its oldest recorded end, the one boundary the format knows
// no turn is open at; a cut-off window with no end in it cannot say which
// turn is open.
func TestScanTurnsAntigravityWindowStartsAtAnEnd(t *testing.T) {
	filler := agyToolResult(1, "2026-12-20T10:00:01Z")
	lines := []string{
		agyUser(0, "2026-12-20T10:00:00Z"),
		filler, filler, filler, filler,
		agyReply(2, "2026-12-20T10:00:05Z"),
		agyUser(3, "2026-12-20T10:01:00Z"),
		agyToolUse(4, "2026-12-20T10:01:02Z"),
	}
	path := writeTurnLines(t, "transcript.jsonl", lines...)
	tail := int64(len(strings.Join(lines[5:], "\n")) + 2)

	got, err := scanTurnsWithBudget(t, "antigravity", path, tail)
	if err != nil {
		t.Fatalf("scan with the end in the window: %v", err)
	}
	assertTurnScan(t, got, TurnScan{Open: true, Current: ScannedTurn{ID: "3", StartedAt: turnTime(t, "2026-12-20T10:01:00Z")}})

	noEnd := int64(len(strings.Join(lines[6:], "\n")) + 2)
	if _, err := scanTurnsWithBudget(t, "antigravity", path, noEnd); !errors.Is(err, ErrTurnStartBeyondBudget) {
		t.Fatalf("scan with no end in the window: error = %v, want ErrTurnStartBeyondBudget", err)
	}
}

// TestScanTurnsAntigravityKeepsRecentBounded: more ended turns than
// MaxRecentTurns report only the newest ones, and the follower agrees.
func TestScanTurnsAntigravityKeepsRecentBounded(t *testing.T) {
	var lines []string
	for i := range MaxRecentTurns + 3 {
		at := fmt.Sprintf("2026-12-20T10:%02d:00Z", i)
		end := fmt.Sprintf("2026-12-20T10:%02d:30Z", i)
		lines = append(lines, agyUser(2*i, at), agyReply(2*i+1, end))
	}
	path := writeTurnLines(t, "transcript.jsonl", lines...)
	got, err := ScanTurns("antigravity", path)
	if err != nil {
		t.Fatal(err)
	}
	if got.Open || len(got.Recent) != MaxRecentTurns || got.Recent[0].ID != fmt.Sprint(2*(MaxRecentTurns+2)) {
		t.Fatalf("scan = %+v, want %d ended turns, newest first", got, MaxRecentTurns)
	}
	f, err := NewTurnFollower("antigravity", path)
	if err != nil {
		t.Fatal(err)
	}
	assertFollowerMatchesScan(t, "whole file", f, "antigravity", path)
}

func TestScanTurnsAntigravityUndecodableNewerInput(t *testing.T) {
	path := writeTurnLines(t, "transcript.jsonl",
		agyUser(0, "2026-12-20T10:00:00Z"),
		agyReply(1, "2026-12-20T10:00:05Z"),
	)
	follower, err := NewTurnFollower("antigravity", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := follower.Read(); err != nil {
		t.Fatal(err)
	}
	appendTurnBytes(t, path, `{"step_index":"2","source":"USER_EXPLICIT","type":"USER_INPUT","created_at":"2026-12-20T10:01:00Z"}`+"\n")

	for _, read := range []struct {
		name string
		run  func() (TurnScan, error)
	}{
		{"snapshot", func() (TurnScan, error) { return ScanTurns("antigravity", path) }},
		{"follower", follower.Read},
	} {
		t.Run(read.name, func(t *testing.T) {
			got, err := read.run()
			if err != nil {
				t.Fatal(err)
			}
			if !got.Open || !got.MissingIDs || got.Current.ID != "" {
				t.Fatalf("scan = %+v, want an open turn with missing identity", got)
			}
		})
	}
}

func TestScanTurnsAntigravityStrayEndKeepsEightCompletions(t *testing.T) {
	var lines []string
	for i := range MaxRecentTurns {
		lines = append(lines, agyUser(2*i, fmt.Sprintf("2026-12-20T10:%02d:00Z", i)),
			agyReply(2*i+1, fmt.Sprintf("2026-12-20T10:%02d:30Z", i)))
	}
	path := writeTurnLines(t, "transcript.jsonl", lines...)
	follower, err := NewTurnFollower("antigravity", path)
	if err != nil {
		t.Fatal(err)
	}
	before, err := follower.Read()
	if err != nil {
		t.Fatal(err)
	}
	if len(before.Recent) != MaxRecentTurns {
		t.Fatalf("seed has %d completions, want %d", len(before.Recent), MaxRecentTurns)
	}
	appendTurnBytes(t, path, agyReply(2*MaxRecentTurns, "2026-12-20T10:09:00Z")+"\n")
	assertFollowerMatchesScan(t, "after stray end", follower, "antigravity", path)
	got, err := ScanTurns("antigravity", path)
	if err != nil {
		t.Fatal(err)
	}
	assertTurnScan(t, got, before)
}

func TestScanTurnsAntigravityAmbiguousRecord(t *testing.T) {
	path := writeTurnLines(t, "transcript.jsonl",
		agyUser(0, "2026-12-20T10:00:00Z"),
		agyReply(1, "2026-12-20T10:00:05Z"),
		agyUser(2, "2026-12-20T10:01:00Z"),
		agyToolUse(3, "2026-12-20T10:01:02Z"),
	)
	follower, err := NewTurnFollower("antigravity", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := follower.Read(); err != nil {
		t.Fatal(err)
	}
	appendTurnBytes(t, path, `{"step_index":4,"type":57}`+"\n"+
		agyUser(5, "2026-12-20T10:02:00Z")+"\n")
	if _, err := ScanTurns("antigravity", path); !errors.Is(err, errAmbiguousAntigravityTurn) {
		t.Fatalf("snapshot: got %v, want an ambiguous turn error", err)
	}
	if _, err := follower.Read(); !errors.Is(err, errAmbiguousAntigravityTurn) {
		t.Fatalf("follower: got %v, want an ambiguous turn error", err)
	}
	appendTurnBytes(t, path, agyReply(6, "2026-12-20T10:02:05Z")+"\n")
	assertFollowerMatchesScan(t, "after recorded end", follower, "antigravity", path)
	for _, read := range []struct {
		name string
		run  func() (TurnScan, error)
	}{
		{"snapshot", func() (TurnScan, error) { return ScanTurns("antigravity", path) }},
		{"follower", follower.Read},
	} {
		t.Run(read.name, func(t *testing.T) {
			got, err := read.run()
			if err != nil {
				t.Fatal(err)
			}
			assertTurnScan(t, got, TurnScan{
				MalformedRecords: 1,
				Recent: []ScannedTurn{{
					ID: "0", StartedAt: turnTime(t, "2026-12-20T10:00:00Z"),
					EndedAt: turnTime(t, "2026-12-20T10:00:05Z"), Status: TurnStatusCompleted,
				}},
			})
		})
	}
}
