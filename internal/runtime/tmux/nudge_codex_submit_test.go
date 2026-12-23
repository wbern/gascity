package tmux

import (
	"context"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestCodexComposerReadsExactInjection(t *testing.T) {
	for _, tc := range []struct {
		name    string
		lines   []string
		message string
		state   codexComposerState
		queue   bool
	}{
		{"busy queue with dot-separated plan mode", []string{"› reminder", "", "tab to queue message · Plan mode"}, "reminder", codexComposerOwned, true},
		{"compact queue with dot-separated plan mode", []string{"› reminder", "", "tab to queue · Plan mode"}, "reminder", codexComposerOwned, true},
		{"navigation with dot-separated plan mode", []string{"› reminder", "", "← for agents · Plan mode (shift+tab to cycle)"}, "reminder", codexComposerOwned, false},
		{"busy queue with plan mode", []string{"› reminder", "", "tab to queue message   Plan mode · ⚠ 2 warnings · f2 to view"}, "reminder", codexComposerOwned, true},
		{"compact busy queue footer", []string{"› reminder", "", "tab to queue"}, "reminder", codexComposerOwned, true},
		{"compact queue with goal and warning", []string{"› reminder", "", "tab to queue          Goal stalled (/goal resume) · ⚠ 2 warnings · f2 to view"}, "reminder", codexComposerOwned, true},
		{"compact queue with context", []string{"› reminder", "", "tab to queue   75% context left"}, "reminder", codexComposerOwned, true},
		{"queue-like human suffix", []string{"› reminder", "", "  tab to queue message for human"}, "reminder", codexComposerOther, false},
		{"compact goal navigation footer", []string{"› reminder", "", "GPT-6.1-Sol low", "← for agents          Goal stalled (/goal resume) · ⚠ 2 · f2"}, "reminder", codexComposerOwned, false},
		{"compact warning footer", []string{"› reminder", "", "GPT-6.1-Sol low", "⚠ 2 · f2"}, "reminder", codexComposerOwned, false},
		{"styled empty compact goal footer", []string{"\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything", "\x1b[0m ", "  GPT-6.1-Sol low · workspace", "\x1b[39m  \x1b[1m←\x1b[0m for agents          \x1b[38;5;5mGoal stalled (/goal resume)\x1b[39m · ⚠ \x1b[38;2;196;167;103m2\x1b[39m · \x1b[1mf2"}, "reminder", codexComposerEmpty, false},
		{"compact footer-like human suffix without separator", []string{"› reminder", "  ← for agents          Goal stalled (/goal resume) · ⚠ 2 · f2"}, "reminder", codexComposerUnknown, false},
		{"compact footer inside human draft", []string{"› reminder", "  ← for agents          Goal stalled (/goal resume) · ⚠ 2 · f2", "  human addition", "", "GPT-6.1-Sol low"}, "reminder", codexComposerOther, false},
		{"compact-like human suffix", []string{"› reminder", "", "  ← for agents please review · ⚠ 2 · f2"}, "reminder", codexComposerOther, false},
		{"agent navigation with warning footer", []string{"› reminder", "", "GPT-6.1-Sol low", "← for agents · ? for shortcuts     ⚠ 3 warnings · f2 to view"}, "reminder", codexComposerOwned, false},
		{"inline warning footer", []string{"› reminder", "", "GPT-6.1-Sol low · ⚠ 2 warnings · f2 to view"}, "reminder", codexComposerOwned, false},
		{"styled wrapped warning footer", []string{"› reminder", "", "  \x1b[38;2;246;226;183mGPT-6.1-Sol low\x1b[39m · workspace", "\x1b[39m    ⚠ \x1b[38;2;196;167;103m2 warnings\x1b[39m · \x1b[1mf2\x1b[0m to view"}, "reminder", codexComposerOwned, false},
		{"warning footer", []string{"› reminder", "", "GPT-6.1-Sol low", "⚠ 2 warnings · f2 to view"}, "reminder", codexComposerOwned, false},
		{"singular warning footer", []string{"› reminder", "", "⚠ 1 warning · f2 to view"}, "reminder", codexComposerOwned, false},
		{"warning-like human suffix without separator", []string{"› reminder", "  ⚠ 2 warnings · f2 to view"}, "reminder", codexComposerUnknown, false},
		{"warning text inside human draft", []string{"› reminder", "  ⚠ 2 warnings · f2 to view", "  human addition", "", "GPT-6.1-Sol low"}, "reminder", codexComposerOther, false},
		{"warning text alone is human draft", []string{"› ⚠ 2 warnings · f2 to view", "", "GPT-6.1-Sol low"}, "reminder", codexComposerOther, false},
		{"unrecognized warning-like human suffix", []string{"› reminder", "", "  ⚠ please review · f2 to view"}, "reminder", codexComposerOther, false},
		{"raw multiline busy", []string{"• Working (esc to interrupt)", "› <system-reminder>", "  do work", "  </system-reminder>", "", "  tab to queue message   75% context left"}, "<system-reminder>\ndo work\n</system-reminder>", codexComposerOwned, true},
		{"placeholder with terminal padding", []string{"› [Pasted Content 4414 chars]                                                        ", "", "tab to queue message"}, "message", codexComposerPaste, true},
		{"anonymous marker collides with payload", []string{"› [Pasted Content 12 chars]", "", "GPT-6 low"}, "[Pasted Content 12 chars]", codexComposerPaste, false},
		{"placeholder busy", []string{"› [Pasted Content 2048 chars]", "", "tab to queue message"}, "message", codexComposerPaste, true},
		{"hard newline is not soft wrap", []string{"› first line with", "  wrapping", "", "gpt-6 low"}, "first line with wrapping", codexComposerWrapped, false},
		{"TUI wraps after slash without whitespace", []string{"› Delivery diagnostic. Mail gas-city-wbern/", "  architect now.", "", "GPT-6.1-Sol low"}, "Delivery diagnostic. Mail gas-city-wbern/architect now.", codexComposerWrapped, false},
		{"TUI wraps inside long token", []string{"› nonce_abcdef", "  ghijkl", "", "GPT-6.1-Sol low"}, "nonce_abcdefghijkl", codexComposerWrapped, false},
		{"inserted blank line is not token wrap", []string{"› nonce_abcdef", "  ", "  ghijkl", "", "GPT-6.1-Sol low"}, "nonce_abcdefghijkl", codexComposerOther, false},
		{"wrapped token changed", []string{"› nonce_abcdef", "  ghijXl", "", "GPT-6.1-Sol low"}, "nonce_abcdefghijkl", codexComposerOther, false},
		{"joined soft wrap", []string{"› first line with wrapping", "", "gpt-6 low"}, "first line with wrapping", codexComposerOwned, false},
		{"unexpected trailing newline", []string{"› hello", "  ", "", "gpt-6 low"}, "hello", codexComposerOther, false},
		{"trailing newline", []string{"› hello", "  ", "", "gpt-6 low"}, "hello\n", codexComposerOwned, false},
		{"exact input spaces", []string{"› hello  world", "", "gpt-6 low"}, "hello world", codexComposerOther, false},
		{"padded blank paragraph", []string{"› first", " ", "  last", "", "GPT-6 low"}, "first\n\nlast", codexComposerWrapped, false},
		{"literal space-only input row", []string{"› first", "   ", "  last", "", "GPT-6 low"}, "first\n \nlast", codexComposerOwned, false},
		{"literal input space is not blank padding", []string{"› first", "   ", "  last", "", "GPT-6 low"}, "first\n\nlast", codexComposerOther, false},
		{"human prefix collision", []string{"› same prefix but human text", "", "gpt-6 low"}, "same prefix", codexComposerOther, false},
		{"placeholder with human suffix", []string{"› [Pasted Content 12 chars] human addition"}, "message", codexComposerOther, false},
		{"empty busy", []string{"• Working (esc to interrupt)", "› ", "", "tab to queue message"}, "message", codexComposerEmpty, true},
		{"idle hint with terminal padding", []string{"› \x1b[2mAsk Codex to do anything\x1b[0m                                                       ", "", "GPT-6 low"}, "message", codexComposerEmpty, false},
		{"idle hint", []string{"› \x1b[2mAsk Codex to do anything\x1b[0m", "", "GPT-6.1-Sol low"}, "message", codexComposerEmpty, false},
		{"dim reset deferred to next line", []string{"› \x1b[2mExplain this codebase", "", "\x1b[0m  tab to queue message", "gpt-5.5 low"}, "message", codexComposerEmpty, true},
		{"human types placeholder words", []string{"› Ask Codex to do anything", "", "GPT-6 low"}, "message", codexComposerOther, false},
		{"malformed placeholder", []string{"› [Pasted Content 12 chars] plus [human]"}, "message", codexComposerOther, false},
		{"cropped", []string{"• Working (esc to interrupt)"}, "message", codexComposerUnknown, false},
		{"last composer only", []string{"› message", "• completed", "› human draft"}, "message", codexComposerOther, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			obs := readCodexComposer(tc.lines, tc.message)
			if obs.composer != tc.state || obs.queue != tc.queue {
				t.Fatalf("observation=%+v want state=%v queue=%v", obs, tc.state, tc.queue)
			}
		})
	}
}

func TestCodexFramedComposer(t *testing.T) {
	rule := strings.Repeat("─", 80)
	for _, tc := range []struct {
		name, input, upper, lower string
		want                      codexComposerState
		busy                      bool
	}{
		{"empty styled prompt", "› \x1b[2mAsk Codex to do anything", rule, rule, codexComposerEmpty, true},
		{"owned draft", "› reminder", rule, rule, codexComposerOwned, true},
		{"human draft", "› human draft", rule, rule, codexComposerOther, true},
		{"unmatched rule", "› reminder", rule, rule + "─", codexComposerUnknown, false},
		{"indented rule is input", "› reminder", rule, "  " + rule, codexComposerUnknown, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			lines := []string{
				"• Working (esc to interrupt)", "\x1b[38;2;128;128;128m" + tc.upper,
				tc.input, "\x1b[0m\x1b[38;2;128;128;128m" + tc.lower, "  ? for shortcuts",
			}
			got := readCodexComposer(lines, "reminder")
			if got.composer != tc.want || got.busy != tc.busy {
				t.Fatalf("observation=%+v want state=%v busy=%v", got, tc.want, tc.busy)
			}
		})
	}
}

// Codex 0.170 composes the goal and warning labels independently and changes
// their widths after input. Exercise the source-defined labels in each layout.
func TestCodexComposerStatusFooterVariants(t *testing.T) {
	goals := []string{"", "Pursuing goal", "Pursuing goal (10% used)", "Goal paused (/goal resume)", "Goal stalled (/goal resume)", "Goal hit usage limits (/goal resume)", "Goal unmet (10% used)", "Goal abandoned", "Goal achieved", "Goal achieved (10% used)"}
	warnings := []string{"", "⚠ 2 warnings · f2 to view", "⚠ 1 warning · f2 to view", "⚠ 2 · f2", "⚠ 2"}
	for _, goal := range goals {
		for _, warning := range warnings {
			for _, navigation := range []string{"", "← for agents"} {
				var indicators []string
				if goal != "" {
					indicators = append(indicators, goal)
				}
				if warning != "" {
					indicators = append(indicators, warning)
				}
				footer := strings.Join(indicators, " · ")
				if navigation != "" {
					if footer == "" {
						footer = navigation
					} else {
						footer = navigation + "          " + footer
					}
				}
				if footer == "" {
					continue
				}
				t.Run(footer, func(t *testing.T) {
					obs := readCodexComposer([]string{"› reminder", "", "GPT-6.1-Sol low", footer}, "reminder")
					if obs.composer != codexComposerOwned {
						t.Fatalf("footer rejected: %+v", obs)
					}
					foreign := readCodexComposer([]string{"› reminder", "  " + footer, "  human addition", "", "GPT-6.1-Sol low"}, "reminder")
					if foreign.composer != codexComposerOther {
						t.Fatalf("human addition lost: %+v", foreign)
					}
				})
			}
		}
	}
}

func TestCodexSubmitRequiresDraftConsumption(t *testing.T) {
	for _, tc := range []struct {
		name         string
		ownPaste     bool
		observations []codexSubmitObservation
		wantKey      string
		wantSuccess  bool
		wantSends    int
		probeErr     bool
	}{
		{"already busy raw remains", false, []codexSubmitObservation{{composer: codexComposerOwned, busy: true, queue: true}}, "Tab", false, submitDraftRecoverySends, false},
		{"already busy placeholder remains", true, []codexSubmitObservation{{composer: codexComposerPaste, busy: true, queue: true}}, "Tab", false, submitDraftRecoverySends, false},
		{"busy queued and consumed", false, []codexSubmitObservation{{composer: codexComposerOwned, busy: true, queue: true}, {composer: codexComposerEmpty, busy: true, queue: true}}, "Tab", true, 1, false},
		{"idle consumed before busy renders", false, []codexSubmitObservation{{composer: codexComposerOwned}, {composer: codexComposerEmpty}}, "Enter", true, 1, false},
		{"own placeholder consumed", true, []codexSubmitObservation{{composer: codexComposerPaste}, {composer: codexComposerEmpty}}, "Enter", true, 1, false},
		{"unowned placeholder", false, []codexSubmitObservation{{composer: codexComposerPaste, busy: true, queue: true}}, "", false, 0, false},
		{"busy without queue hint", true, []codexSubmitObservation{{composer: codexComposerOwned, busy: true}}, "", false, 0, false},
		{"unknown", true, []codexSubmitObservation{{composer: codexComposerUnknown, busy: true}}, "", false, 0, false},
		{"empty before own draft observed", true, []codexSubmitObservation{{composer: codexComposerEmpty, busy: true}}, "", false, 0, false},
		{"human replaces own draft", true, []codexSubmitObservation{{composer: codexComposerOwned}, {composer: codexComposerOther, busy: true}}, "Enter", false, 1, false},
		{"probe failure", true, nil, "", false, 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reads := 0
			var keys []string
			err := submitCodexDraft(tc.ownPaste, func() (codexSubmitObservation, error) {
				if tc.probeErr {
					return codexSubmitObservation{}, errors.New("capture failed")
				}
				i := reads
				reads++
				if i >= len(tc.observations) {
					i = len(tc.observations) - 1
				}
				return tc.observations[i], nil
			}, func(key string) error { keys = append(keys, key); return nil }, noSleep)
			if (err == nil) != tc.wantSuccess || len(keys) != tc.wantSends {
				t.Fatalf("err=%v keys=%v", err, keys)
			}
			for _, key := range keys {
				if key != tc.wantKey || key == "Escape" {
					t.Fatalf("unsafe submit key %q", key)
				}
			}
		})
	}
}

// A transport failure must distinguish refusal before a key from an attempted
// or delivered key without exposing the message or a captured composer frame.
func TestCodexSubmitFailureReportsKeyBoundary(t *testing.T) {
	for _, tc := range []struct {
		name        string
		observation codexSubmitObservation
		sendErr     error
		want        []string
	}{
		{"unreadable before key", codexSubmitObservation{}, nil, []string{"adapter=codex_draft", "phase=ownership", "composer=unknown", "keys_attempted=0", "keys_delivered=0", "last_key=none"}},
		{"foreign before key", codexSubmitObservation{composer: codexComposerOther}, nil, []string{"phase=ownership", "composer=other", "keys_attempted=0", "keys_delivered=0"}},
		{"send failed", codexSubmitObservation{composer: codexComposerOwned}, errors.New("key transport failed"), []string{"phase=submit", "keys_attempted=1", "keys_delivered=0", "last_key=Enter"}},
		{"draft retained", codexSubmitObservation{composer: codexComposerOwned}, nil, []string{"phase=budget", "keys_attempted=8", "keys_delivered=8", "last_key=Enter"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := submitCodexDraft(true, func() (codexSubmitObservation, error) { return tc.observation, nil }, func(string) error { return tc.sendErr }, noSleep)
			if !errors.Is(err, ErrNudgeSubmitUnconfirmed) {
				t.Fatalf("lost unconfirmed classification: %v", err)
			}
			for _, part := range tc.want {
				if !strings.Contains(err.Error(), part) {
					t.Errorf("error %q lacks %q", err, part)
				}
			}
			if tc.sendErr != nil && !errors.Is(err, tc.sendErr) {
				t.Errorf("lost transport cause: %v", err)
			}
			if strings.Contains(err.Error(), "Enter delivered") {
				t.Errorf("ambiguous delivery claim: %v", err)
			}
		})
	}
}

func TestCodexSubmitFailureKeepsCapturePrivate(t *testing.T) {
	cause := errors.New("capture contains private draft: SECRET_NONCE")
	sends := 0
	err := submitCodexDraft(true, func() (codexSubmitObservation, error) {
		return codexSubmitObservation{}, cause
	}, func(string) error { sends++; return nil }, noSleep)
	if sends != 0 || !errors.Is(err, ErrNudgeSubmitUnconfirmed) || !errors.Is(err, cause) {
		t.Fatalf("capture failure changed delivery or error identity: sends=%d err=%v", sends, err)
	}
	for _, part := range []string{"phase=observe", "keys_attempted=0", "keys_delivered=0", "key_transport=tmux"} {
		if !strings.Contains(err.Error(), part) {
			t.Errorf("missing %q: %v", part, err)
		}
	}
	if strings.Contains(err.Error(), "SECRET_NONCE") {
		t.Fatalf("capture leaked: %v", err)
	}
}

func TestCodexNudgeQueuesOwnDraftWithoutEscape(t *testing.T) {
	for _, attached := range []string{"0", "1"} {
		for _, placeholder := range []bool{false, true} {
			t.Run(fmt.Sprintf("attached=%s/placeholder=%v", attached, placeholder), func(t *testing.T) {
				fe := &nudgeRoutingExecutor{inMode: "0", provider: "codex", attached: attached, pane: "• Working (esc to interrupt)\n› \x1b[2mAsk Codex to do anything\x1b[0m\n\ntab to queue message"}
				fe.errFor = func(args []string) error {
					if callHasTokens(args, "send-keys", "Tab") {
						fe.pane = "• Working (esc to interrupt)\n› \x1b[2mAsk Codex to do anything\x1b[0m\n\ntab to queue message"
					}
					return nil
				}
				tm := &Tmux{cfg: nudgeTestConfig(), exec: fe}
				message := "<system-reminder>\nwork the exact bead\n</system-reminder>"
				pastes := 0
				err := tm.nudgeSession(context.Background(), "sess", message, func(_ context.Context, _ string, text string, _ time.Duration) error {
					pastes++
					if text != message {
						t.Fatal("payload changed")
					}
					if placeholder {
						fe.pane = "• Working (esc to interrupt)\n› [Pasted Content 80 chars]\n\ntab to queue message"
					} else {
						fe.pane = "• Working (esc to interrupt)\n› " + strings.ReplaceAll(message, "\n", "\n  ") + "\n\ntab to queue message"
					}
					return nil
				}, func(string) bool { return true }, func(string) []string { return []string{"Escape", "Enter"} }, func(string) error { return nil }, false)
				if err != nil || pastes != 1 {
					t.Fatalf("err=%v pastes=%d", err, pastes)
				}
				if got := countCallsWithTokens(fe.calls, "send-keys", "Tab"); got != 1 {
					t.Fatalf("Tab sends=%d", got)
				}
				for _, key := range []string{"Escape", "C-u", "Enter"} {
					if countCallsWithTokens(fe.calls, "send-keys", key) != 0 {
						t.Fatalf("unexpected %s", key)
					}
				}
			})
		}
	}
}

func TestCodexNudgePreservesAttachedHumanDraft(t *testing.T) {
	fe := &nudgeRoutingExecutor{inMode: "0", provider: "codex", attached: "1", pane: "› human draft\n\nGPT-6 low"}
	tm := &Tmux{cfg: nudgeTestConfig(), exec: fe}
	pasted := false
	err := tm.nudgeSession(context.Background(), "sess", "injected reminder", func(context.Context, string, string, time.Duration) error { pasted = true; return nil }, func(string) bool { return false }, func(string) []string { return []string{"Escape", "Enter"} }, func(string) error { return nil }, false)
	if !preInjectionRefusal(err) || pasted {
		t.Fatalf("err=%v pasted=%v", err, pasted)
	}
	if got := countCallsWithTokens(fe.calls, "send-keys"); got != 0 {
		t.Fatalf("human draft received keys: %v", fe.calls)
	}
}

func TestCodexSubmitStopsAfterSingleConsumption(t *testing.T) {
	keys := []string{}
	err := submitCodexDraft(true, func() (codexSubmitObservation, error) {
		if len(keys) > 0 {
			return codexSubmitObservation{composer: codexComposerEmpty, busy: true}, nil
		}
		return codexSubmitObservation{composer: codexComposerOwned, busy: true, queue: true}, nil
	}, func(key string) error { keys = append(keys, key); return nil }, noSleep)
	if err != nil || !reflect.DeepEqual(keys, []string{"Tab"}) {
		t.Fatalf("err=%v keys=%v", err, keys)
	}
}

func TestCodexComposerRejectsFooterLikeHumanDraft(t *testing.T) {
	for _, body := range [][]string{
		{"› hello", "  gpt-human addition", "", "GPT-6 low"},
		{"› human draft", "  › hello", "", "GPT-6 low"},
		{"› ›", "", "GPT-6 low"},
		{"› hello", "", "  gpt-human addition", "", "GPT-6 low"},
		{"› ", "  tab to queue message", "  private addition", "", "GPT-6 low"},
		{"› hello", "  75% context left", "  private addition", "", "GPT-6 low"},
		{"› hello", "  ? for shortcuts", "  private addition", "", "GPT-6 low"},
		{"› delete", "  everything", "", "GPT-6 low"},
	} {
		message := "hello"
		if strings.HasPrefix(body[0], "› delete") {
			message = "delete everything"
		}
		obs := readCodexComposer(body, message)
		if obs.composer == codexComposerOwned || obs.composer == codexComposerEmpty {
			t.Errorf("foreign input classified as owned/empty: %q %+v", body, obs)
		}
		fe := &nudgeRoutingExecutor{inMode: "0", provider: "codex", attached: "1", pane: strings.Join(body, "\n")}
		tm := &Tmux{cfg: nudgeTestConfig(), exec: fe}
		pasted := false
		err := tm.nudgeSession(context.Background(), "sess", message, func(context.Context, string, string, time.Duration) error {
			pasted = true
			return nil
		}, func(string) bool { return false }, func(string) []string { return []string{"Escape", "Enter"} }, func(string) error { return nil }, false)
		if !preInjectionRefusal(err) || pasted || countCallsWithTokens(fe.calls, "send-keys") != 0 {
			t.Errorf("foreign draft received input: err=%v pasted=%v calls=%v", err, pasted, fe.calls)
		}
	}
}

func TestCodexComposerDoesNotReadDraftAsBusy(t *testing.T) {
	message := "explain esc to interrupt"
	obs := readCodexComposer([]string{"› " + message, "", "gpt-6 low"}, message)
	if obs.busy || obs.composer != codexComposerOwned {
		t.Fatalf("draft was interpreted as live status: %+v", obs)
	}
}

func TestCodexComposerRecognizesLivePlainBusyStatus(t *testing.T) {
	obs := readCodexComposer([]string{"Working (3m 41s • esc to interrupt) · 1 background terminal running", "", "› reminder", "", "GPT-6.1-Sol low"}, "reminder")
	if !obs.busy || obs.queue || obs.composer != codexComposerOwned {
		t.Fatalf("live busy status lost before queue hint renders: %+v", obs)
	}
}

func TestCodexNudgeHandlesOnlyFreshlyPastedRenderedWraps(t *testing.T) {
	for _, tc := range []struct{ message, rendered string }{
		{"first line with wrapping", "first line with\n  wrapping"},
		{"mail gas-city-wbern/architect", "mail gas-city-wbern/\n  architect"},
		{"nonce_abcdefghijkl", "nonce_abcdef\n  ghijkl"},
	} {
		for _, existing := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/existing=%v", tc.message, existing), func(t *testing.T) {
				empty := "Working (1s • esc to interrupt)\n› \x1b[2mAsk Codex to do anything\x1b[0m\n\ntab to queue message"
				wrapped := "Working (1s • esc to interrupt)\n› " + tc.rendered + "\n\ntab to queue message"
				fe := &nudgeRoutingExecutor{inMode: "0", provider: "codex", attached: "1", pane: empty}
				if existing {
					fe.pane = wrapped
				}
				fe.errFor = func(args []string) error {
					if callHasTokens(args, "send-keys", "Tab") {
						fe.pane = empty
					}
					return nil
				}
				tm := &Tmux{cfg: nudgeTestConfig(), exec: fe}
				pastes := 0
				err := tm.nudgeSession(context.Background(), "sess", tc.message, func(context.Context, string, string, time.Duration) error {
					pastes++
					fe.pane = wrapped
					return nil
				}, func(string) bool { return false }, func(string) []string { return []string{"Enter"} }, func(string) error { return nil }, false)
				if existing {
					if !preInjectionRefusal(err) || pastes != 0 || countCallsWithTokens(fe.calls, "send-keys") != 0 {
						t.Fatalf("existing ambiguous input received keys: err=%v pastes=%d calls=%v", err, pastes, fe.calls)
					}
				} else if err != nil || pastes != 1 || countCallsWithTokens(fe.calls, "send-keys", "Tab") != 1 {
					t.Fatalf("own rendered draft not queued: err=%v pastes=%d calls=%v", err, pastes, fe.calls)
				}
			})
		}
	}
}

func TestCodexBusyWithoutQueueActionDoesNotStageReminder(t *testing.T) {
	fe := &nudgeRoutingExecutor{inMode: "0", provider: "codex", attached: "1", pane: "Working (18s • esc to interrupt)\n\n› \x1b[2mAsk Codex to do anything\x1b[0m\n\nGPT-6.1-Sol … Goal achieved (2m)    ⚠ 1 warning · f2 to view"}
	tm := &Tmux{cfg: nudgeTestConfig(), exec: fe}
	message := "<system-reminder>\nYou have a deferred reminder that was queued until a safe boundary:\n\n- [session] narrow reminder\n\nHandle them after this turn.\n</system-reminder>\n"
	pastes := 0
	err := tm.nudgeSession(context.Background(), "sess", message, func(_ context.Context, _ string, text string, _ time.Duration) error {
		pastes++
		fe.pane = "Working (18s • esc to interrupt)\n\n› " + strings.ReplaceAll(text, "\n", "\n  ") + "\n\nGPT-6.1-Sol … Goal achieved (2m)    ⚠ 1 warning · f2 to view"
		return nil
	}, func(string) bool { return false }, func(string) []string { return []string{"Enter"} }, func(string) error { return nil }, false)
	if !errors.Is(err, ErrNudgeInputNotReady) || pastes != 0 || countCallsWithTokens(fe.calls, "send-keys", "Enter") != 0 || countCallsWithTokens(fe.calls, "send-keys", "Tab") != 0 {
		t.Fatalf("busy unsafe boundary mutated input: err=%v pastes=%d calls=%v", err, pastes, fe.calls)
	}
}

// The live reminder capture used one-space rows for blank input paragraphs.
// Keep the actual styled/joined frame so a plain-text capture cannot hide it.
func TestCodexLiveReminderPaddedBlankRows(t *testing.T) {
	message := "<system-reminder>\nYou have a deferred reminder that was queued until a safe boundary:\n\n- [session] v0qiqz actual finite SOURCE availability ACK gc2-wisp-d03gyo through05:50Z for existing Enter regression reproduction/tests/hooks. No runtime/restart/manualkeys/holds. Read durable ACK; actual release required.\n\nHandle them after this turn.\n</system-reminder>\n"
	lines := strings.Split("Working \u001b[2m(23m 28s • \u001b[0;1mesc\u001b[0;2m to interrupt) · 1 background terminal r…\n\u001b[0m \n \n\u001b[1m›\u001b[0m <system-reminder>\n  You have a deferred reminder that was queued until a safe\n  boundary:\n \n  - [session] v0qiqz actual finite SOURCE availability ACK\n  gc2-wisp-d03gyo through05:50Z for existing Enter regression\n  reproduction/tests/hooks. No runtime/restart/manualkeys/\n  holds. Read durable ACK; actual release required.\n \n  Handle them after this turn.\n  </system-reminder>\n \n \n  \u001b[1mtab\u001b[0m to queue message                       34% context left\n", "\n")
	obs := readCodexComposer(lines, message)
	if obs.composer != codexComposerWrapped || !obs.busy || !obs.queue {
		t.Fatalf("live reminder unreadable: %+v", obs)
	}
	for _, ownPaste := range []bool{false, true} {
		reads, sends := 0, 0
		err := submitCodexDraft(ownPaste, func() (codexSubmitObservation, error) {
			reads++
			if reads == 1 {
				return obs, nil
			}
			return codexSubmitObservation{composer: codexComposerEmpty, busy: true, queue: true}, nil
		}, func(key string) error {
			if key != "Tab" {
				t.Fatalf("key=%q, want Tab", key)
			}
			sends++
			return nil
		}, noSleep)
		if ownPaste && (err != nil || sends != 1) {
			t.Fatalf("own reminder not queued: err=%v sends=%d", err, sends)
		}
		if !ownPaste && (!errors.Is(err, ErrNudgeSubmitUnconfirmed) || sends != 0) {
			t.Fatalf("unowned rendered draft submitted: err=%v sends=%d", err, sends)
		}
	}
}

// The post-deploy qualification reminder stayed staged in this exact busy
// frame. The parser must own it as this paste and choose the queue action.
func TestCodexLiveBusyQueueReminderFrame(t *testing.T) {
	pane, err := os.ReadFile("testdata/codex_busy_queue_reminder.pane")
	if err != nil {
		t.Fatal(err)
	}
	message, err := os.ReadFile("testdata/codex_busy_queue_reminder.msg")
	if err != nil {
		t.Fatal(err)
	}
	obs := readCodexComposer(strings.Split(string(pane), "\n"), string(message))
	if obs.composer != codexComposerWrapped || !obs.busy || !obs.queue {
		t.Fatalf("live busy reminder frame unreadable: %+v", obs)
	}
}

// preInjectionRefusal reports a refusal made before any input reached the
// composer: the queue may retry it later, and it must not read as a lost submit.
func preInjectionRefusal(err error) bool {
	return errors.Is(err, ErrNudgeInputNotReady) && !errors.Is(err, ErrNudgeSubmitUnconfirmed)
}

func TestCodexNudgeUnreadableComposerIsNotReady(t *testing.T) {
	for name, tc := range map[string]struct {
		pane       string
		captureErr bool
	}{
		"no composer":     {pane: "Folder access\n  Trust this folder?\n  1. Trust and continue\n  2. Quit"},
		"capture failure": {pane: "› \x1b[2mAsk Codex to do anything\x1b[0m\n\nGPT-6 low", captureErr: true},
	} {
		t.Run(name, func(t *testing.T) {
			fe := &nudgeRoutingExecutor{inMode: "0", provider: "codex", attached: "0", pane: tc.pane}
			if tc.captureErr {
				fe.errFor = func(args []string) error {
					if callHasTokens(args, "capture-pane", "-e", "-J") {
						return errors.New("capture failed")
					}
					return nil
				}
			}
			tm := &Tmux{cfg: nudgeTestConfig(), exec: fe}
			pasted := false
			err := tm.nudgeSession(context.Background(), "sess", "injected reminder", func(context.Context, string, string, time.Duration) error { pasted = true; return nil }, func(string) bool { return false }, func(string) []string { return []string{"Enter"} }, func(string) error { return nil }, false)
			if !preInjectionRefusal(err) || pasted || countCallsWithTokens(fe.calls, "send-keys") != 0 {
				t.Fatalf("unreadable composer mutated input: err=%v pasted=%v calls=%v", err, pasted, fe.calls)
			}
		})
	}
}
