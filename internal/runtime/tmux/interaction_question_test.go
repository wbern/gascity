package tmux

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/gastownhall/gascity/internal/runtime"
)

// readQuestionFixture reads one of the real pane captures under
// testdata/claude-question.
func readQuestionFixture(t *testing.T, name string) []string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "claude-question", name))
	if err != nil {
		t.Fatalf("reading fixture %s: %v", name, err)
	}
	return strings.Split(strings.ReplaceAll(string(data), "\r", ""), "\n")
}

// askUserQuestionPane is a live capture (Claude Code v2.1.280, fullscreen TUI)
// of an open AskUserQuestion dialog; header lines sanitized. The select footer
// is the last row on screen.
const askUserQuestionPane = ` ▐▛███▛█   Claude Code v2.1.280
▝▜██████▀  Sonnet 5 · Claude Max
  ▝▝ ▝▝    /home/user/projects/gc-management/.gc/worktrees/beads/deployer
❯ Check your hook and continue the deploy.
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 ☐ be-tx30v
│ Push deploy/be-tx30v-gate to headfork and open the PR against gastownhall/beads. How do you want to proceed?
❯ 1. Run gates, then ship if clean (Recommended)
     Run gates, then ship if clean
  2. Run gates, ask again before push
     Run gates, ask again before push
  3. Keep holding
     Keep holding
  4. Type something.
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  5. Chat about this
Enter to select · ↑/↓ to navigate · Esc to cancel
`

// answeredAskUserQuestionTail is what a pane shows once the dialog above it
// was answered: the frame stays in scrollback, the agent reports the answer,
// works, and the idle composer returns underneath.
const answeredAskUserQuestionTail = `
● User answered Claude's questions:
  · Push deploy/be-tx30v-gate ... → Run gates, then ship if clean (Recommended)

● Running the gates now.

────────────────────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────────────────────
  ? for shortcuts
`

// answeredAskUserQuestionPane is the dialog frame scrolled above an idle
// composer.
const answeredAskUserQuestionPane = askUserQuestionPane + answeredAskUserQuestionTail

// answeredAskUserQuestionWorkingPane is the same frame while the agent is still
// working on the answer: no composer yet, only output below the footer.
const answeredAskUserQuestionWorkingPane = askUserQuestionPane + `
● User answered Claude's questions:
  · Push deploy/be-tx30v-gate ... → Run gates, then ship if clean (Recommended)

● Running the gates now.
  ⎿  make check (esc to interrupt)
`

// Pane fragments for the matcher's negative space. The folder-trust pane is a
// reconstruction from the dialog's known footer, not a live capture.
const (
	askUserQuestionFooterSelect  = "Enter to select · ↑/↓ to navigate · Esc to cancel\n"
	askUserQuestionFooterConfirm = "Enter to confirm · Esc to cancel\n"
	askUserQuestionOptionRows    = "❯ 1. Yes, proceed\n  2. No, exit\n"
	askUserQuestionHeaderRows    = " ☐ be-tx30v\n│ Which approach?\n"
)

// paneExecutor answers capture-pane with pane, the #{pane_in_mode} probe with
// inMode and agent-pane lookups with the fake agent pane, and every other tmux
// call with "". It records every call.
type paneExecutor struct {
	calls  [][]string
	pane   string
	inMode string
}

func (e *paneExecutor) execute(args []string) (string, error) {
	e.calls = append(e.calls, slices.Clone(args))
	if row, ok := fakeAgentPaneRow(args); ok {
		return row, nil
	}
	if slices.Contains(args, "#{pane_in_mode}") {
		return e.inMode, nil
	}
	if slices.Contains(args, "capture-pane") {
		return e.pane, nil
	}
	return "", nil
}

func (e *paneExecutor) executeCtx(_ context.Context, args []string) (string, error) {
	return e.execute(args)
}

// captures counts the pane captures the executor served.
func (e *paneExecutor) captures() int {
	n := 0
	for _, call := range e.calls {
		if slices.Contains(call, "capture-pane") {
			n++
		}
	}
	return n
}

// requireNoKeys fails when calls hold a send-keys, other than the copy-mode
// exit (send-keys -X cancel) when allowCancel is set. That exit types nothing.
func requireNoKeys(t *testing.T, calls [][]string, allowCancel bool) {
	t.Helper()
	for _, call := range calls {
		if !sendsKeys(call) {
			continue
		}
		if allowCancel && slices.Contains(call, "-X") && slices.Contains(call, "cancel") {
			continue
		}
		t.Fatalf("sent keys while an AskUserQuestion dialog owned the pane: %q", call)
	}
}

func questionTmux(pane string) (*Tmux, *paneExecutor) {
	ex := &paneExecutor{pane: pane, inMode: "0"}
	return &Tmux{cfg: DefaultConfig(), exec: ex}, ex
}

// The captures under testdata/claude-question parse to the dialog fields a
// client is shown. Provenance, per file:
//   - question-page-ga-ngrme8.txt, question-after-enter-ga-ngrme8.txt: real
//     multi-question captures taken for ga-ngrme8 (commit 7ffbed8d04,
//     nudge_human_prompt_test.go) — the page before the first key, and the
//     page after one Enter (Q1 answered, ☒ chip).
//   - question-single-2.1.280.txt: the live single-question frame captured for
//     ga-61fduec (Claude Code v2.1.280, fullscreen TUI).
//   - question-multi-2.1.304-c1.txt: the #8150 report's pane lines (Claude
//     Code 2.1.304, macOS, tmux runtime).
//   - question-multi-wrapped-footer-40x18.txt: a reconstruction of the C1 page
//     at a width that wraps the select footer onto two rows.
//   - review-page-blank-rows.txt: a reconstruction of the review page spaced
//     the way the C1 page is, with blank rows between its prompt and its menu.
//   - question-multiselect-2.1.314.txt, question-multiselect-ticked-2.1.314.txt:
//     live Claude Code 2.1.314 captures of a multiSelect page taken for commit
//     0e971e5d44 (claude-question-menu/multiselect.txt and
//     multiselect-submit.txt there), less the blank rows below the footer:
//     the page as it opens, and after Cheese was ticked and the cursor moved
//     to the unnumbered Submit row.
func TestParseQuestionDialog_Fixtures(t *testing.T) {
	cases := []struct {
		fixture string
		// wantQuestion and wantFocused may be empty when the capture's
		// rendering leaves them blank.
		wantQuestion string
		wantChoices  []string
		wantFocused  string
	}{
		{
			fixture:      "question-page-ga-ngrme8.txt",
			wantQuestion: "Which approach would you prefer for this feature?",
			wantChoices: []string{
				"Alpha approach (Recommended)",
				"Beta variant",
				"Gamma variant",
				"Type something.",
				"Chat about this",
			},
			wantFocused: "Alpha approach (Recommended)",
		},
		{
			fixture:      "question-after-enter-ga-ngrme8.txt",
			wantQuestion: "How should we handle configuration?",
			wantChoices: []string{
				"Environment variables (Recommended)",
				"Config file Beta",
				"Command-line Gamma",
				"Type something.",
				"Chat about this",
			},
			wantFocused: "Environment variables (Recommended)",
		},
		{
			fixture:      "question-single-2.1.280.txt",
			wantQuestion: "Push deploy/be-tx30v-gate to headfork and open the PR against gastownhall/beads. How do you want to proceed?",
			wantChoices: []string{
				"Run gates, then ship if clean (Recommended)",
				"Run gates, ask again before push",
				"Keep holding",
				"Type something.",
				"Chat about this",
			},
			wantFocused: "Run gates, then ship if clean (Recommended)",
		},
		{
			fixture:      "question-multi-2.1.304-c1.txt",
			wantQuestion: "Which scope should the change cover?",
			wantChoices: []string{
				"Small",
				"Medium",
				"Large",
				"Type something.",
				"Chat about this",
			},
			wantFocused: "Small",
		},
		{
			// A width that wraps the select footer onto two rows; the
			// question wraps with the pane.
			fixture:      "question-multi-wrapped-footer-40x18.txt",
			wantQuestion: "Which scope should the change cover?",
			wantChoices:  []string{"Small", "Medium", "Chat about this"},
			wantFocused:  "Small",
		},
		{
			// The review page: no footer, the Submit answers / Cancel menu
			// directly under "Ready to submit your answers?". One Enter here
			// submits every answer, so it is in scope for #8150.
			fixture:      "review-page-ga-ngrme8.txt",
			wantQuestion: "Ready to submit your answers?",
			wantChoices:  []string{"Submit answers", "Cancel"},
			wantFocused:  "Submit answers",
		},
		{
			// The review page with a blank row between its prompt and its
			// menu, as the 2.1.304 question page spaces its question and
			// options.
			fixture:      "review-page-blank-rows.txt",
			wantQuestion: "Ready to submit your answers?",
			wantChoices:  []string{"Submit answers", "Cancel"},
			wantFocused:  "Submit answers",
		},
		{
			// A multiSelect page draws a checkbox before each label; the
			// labels are read without it.
			fixture:      "question-multiselect-2.1.314.txt",
			wantQuestion: "Which toppings?",
			wantChoices:  []string{"Cheese", "Olives", "Basil", "Type something", "Chat about this"},
			wantFocused:  "Cheese",
		},
		{
			// The same page with Cheese ticked ([✔]) and the cursor on the
			// unnumbered Submit row.
			fixture:      "question-multiselect-ticked-2.1.314.txt",
			wantQuestion: "Which toppings?",
			wantChoices:  []string{"Cheese", "Olives", "Basil", "Type something", "Chat about this"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.fixture, func(t *testing.T) {
			q := parseQuestionDialog(readQuestionFixture(t, tc.fixture))
			if q == nil {
				t.Fatal("parseQuestionDialog = nil; want the live question page")
			}
			if q.Question != tc.wantQuestion {
				t.Errorf("Question = %q, want %q", q.Question, tc.wantQuestion)
			}
			if !slices.Equal(q.Choices, tc.wantChoices) {
				t.Errorf("Choices = %q, want %q", q.Choices, tc.wantChoices)
			}
			if q.Focused != tc.wantFocused {
				t.Errorf("Focused = %q, want %q", q.Focused, tc.wantFocused)
			}
			if !strings.HasPrefix(q.requestID(), "tmux-question-") {
				t.Errorf("requestID = %q, want the tmux-question- prefix", q.requestID())
			}
		})
	}
}

// An open AskUserQuestion owns the pane's input: a submitted Enter selects the
// focused option. Pending must report it, as a question with no response verbs,
// so guarded send paths refuse to type.
func TestProviderPendingReportsAskUserQuestionDialog(t *testing.T) {
	tm, ex := questionTmux(askUserQuestionPane)
	pending, err := (&Provider{tm: tm}).Pending("auq")
	if err != nil {
		t.Fatalf("Pending: %v", err)
	}
	if pending == nil {
		t.Fatal("Pending = nil for an open AskUserQuestion dialog; a nudge's Enter will answer it with option 1")
	}
	if pending.Kind != "question" {
		t.Errorf("Kind = %q, want %q", pending.Kind, "question")
	}
	wantOptions := []string{"Run gates, then ship if clean (Recommended)", "Run gates, ask again before push", "Keep holding"}
	if !slices.Equal(pending.Options, wantOptions) {
		t.Errorf("Options = %q, want the options Respond selects (no free text or chat): %q", pending.Options, wantOptions)
	}
	if !strings.HasPrefix(pending.RequestID, "tmux-question-") {
		t.Errorf("RequestID = %q, want the tmux-question- prefix", pending.RequestID)
	}
	const wantPrompt = "Push deploy/be-tx30v-gate to headfork and open the PR against gastownhall/beads. How do you want to proceed?"
	if pending.Prompt != wantPrompt {
		t.Errorf("Prompt = %q, want the question text %q", pending.Prompt, wantPrompt)
	}
	if pending.Metadata["header"] != "be-tx30v" {
		t.Errorf("Metadata[header] = %q, want be-tx30v", pending.Metadata["header"])
	}
	if pending.Metadata["source"] != "tmux" {
		t.Errorf("Metadata[source] = %q, want tmux", pending.Metadata["source"])
	}
	if got := ex.captures(); got != 1 {
		t.Errorf("Pending took %d pane captures, want 1 per look", got)
	}

	again, err := (&Provider{tm: tm}).Pending("auq")
	if err != nil || again == nil || again.RequestID != pending.RequestID {
		t.Fatalf("second Pending = %+v, %v; want the same stable RequestID %q", again, err, pending.RequestID)
	}
}

// An answered frame in scrollback is not a pending interaction: only a dialog
// the pane still shows owns its input.
func TestProviderPendingIgnoresAnsweredAskUserQuestionDialog(t *testing.T) {
	for name, pane := range map[string]string{
		"idle composer below": answeredAskUserQuestionPane,
		"agent working below": answeredAskUserQuestionWorkingPane,
		"no dialog at all":    "● Done.\n\n❯ \n",
	} {
		t.Run(name, func(t *testing.T) {
			tm, _ := questionTmux(pane)
			pending, err := (&Provider{tm: tm}).Pending("auq")
			if err != nil || pending != nil {
				t.Fatalf("Pending = %+v, %v; want nothing for a pane with no live dialog", pending, err)
			}
			if err := tm.checkNoApprovalPrompt("auq"); err != nil {
				t.Fatalf("checkNoApprovalPrompt = %v; an answered dialog must not hold a nudge", err)
			}
		})
	}
}

// A pane has one input owner. An approval left above a live dialog is stale, so
// the question wins; a dialog answered above a live approval is stale, so the
// approval path is main's.
func TestProviderPendingPrecedenceBetweenQuestionAndApproval(t *testing.T) {
	t.Run("live question over a stale approval", func(t *testing.T) {
		tm, _ := questionTmux(approvalPromptPane() + "\n" + askUserQuestionPane)
		pending, err := (&Provider{tm: tm}).Pending("auq")
		if err != nil || pending == nil {
			t.Fatalf("Pending = %+v, %v; want the question", pending, err)
		}
		if pending.Kind != "question" || !strings.HasPrefix(pending.RequestID, "tmux-question-") {
			t.Fatalf("Pending = %+v, want the live question to win over the stale approval above it", pending)
		}
	})
	t.Run("live approval under an answered question", func(t *testing.T) {
		tm, _ := questionTmux(answeredAskUserQuestionPane + "\n" + approvalPromptPane())
		pending, err := (&Provider{tm: tm}).Pending("auq")
		if err != nil || pending == nil {
			t.Fatalf("Pending = %+v, %v; want the approval", pending, err)
		}
		if pending.Kind != "approval" || strings.HasPrefix(pending.RequestID, "tmux-question-") {
			t.Fatalf("Pending = %+v, want the approval path for an answered dialog above a live approval", pending)
		}
	})
}

// Every typed-nudge path (queue poller, claim backstops, drain reminders,
// warm-bind, mail notify, sling, gc nudge) funnels into nudgeSession. It must
// not paste or press Enter while an AskUserQuestion owns the pane, and it must
// say so in the one error every consumer classifies.
func TestNudgeSessionSendsNoKeysIntoAskUserQuestionDialog(t *testing.T) {
	for _, tc := range []struct {
		name        string
		inMode      string
		allowCancel bool
	}{
		{"pane not in copy-mode", "0", false},
		// Leaving copy-mode types nothing; no text, Enter, C-u or Escape may follow.
		{"pane parked in copy-mode", "1", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ex := &paneExecutor{pane: askUserQuestionPane, inMode: tc.inMode}
			tm := &Tmux{cfg: DefaultConfig(), exec: ex}
			err := tm.NudgeSession("auq", "<system-reminder>\n- [sling] Work slung. Check your hook.\n</system-reminder>\n")
			if !errors.Is(err, runtime.ErrPendingInteraction) {
				t.Fatalf("NudgeSession = %v, want runtime.ErrPendingInteraction", err)
			}
			requireNoKeys(t, ex.calls, tc.allowCancel)
		})
	}
}

// A dialog answered long ago must not hold every later nudge.
func TestNudgeSessionDeliversPastAnAnsweredAskUserQuestionDialog(t *testing.T) {
	ex := &paneExecutor{pane: answeredAskUserQuestionPane, inMode: "0"}
	tm := &Tmux{cfg: DefaultConfig(), exec: ex}
	err := tm.NudgeSession("auq", "hello")
	if errors.Is(err, runtime.ErrPendingInteraction) {
		t.Fatalf("NudgeSession = %v; an answered dialog above an idle composer is not pending", err)
	}
	if callIndexWithTokens(ex.calls, "send-keys", "-l", "hello") < 0 {
		t.Fatalf("the message was never pasted; calls=%v", ex.calls)
	}
}

// Provider.Nudge and NudgeNow refuse before any key, and Nudge refuses before
// it spends the idle wait on a pane that cannot turn idle by itself. Every
// live page shape must refuse: the cursorless and answered pages and the
// review page read as idle composers to the idle scan, so a wait-first Nudge
// would submit into them (#8150).
func TestProviderNudgeRefusesAskUserQuestionDialog(t *testing.T) {
	focusInTypeSomething := ` ←  ☐ Scope  ☐ Approach  ☐ Timing  ✔ Submit  →

Which scope should the change cover?

  1. Small
     Only the bug fix
  2. Medium
     Fix plus regression tests
  3. Large
     Fix, tests and a refactor
  4. Type something.
     fix it fast
────────────────────────────────────────────────────────────
  5. Chat about this

Enter to select · Tab/Arrow keys to navigate · Esc to cancel
`
	for name, pane := range map[string]string{
		"question page":    askUserQuestionPane,
		"no cursor":        focusInTypeSomething,
		"page after Enter": strings.Join(readQuestionFixture(t, "question-after-enter-ga-ngrme8.txt"), "\n") + "\n",
		"wrapped footer":   strings.Join(readQuestionFixture(t, "question-multi-wrapped-footer-40x18.txt"), "\n") + "\n",
		"review page":      reviewPagePane(t),
	} {
		t.Run(name, func(t *testing.T) {
			cfg := DefaultConfig()
			cfg.NudgeIdleTimeout = 5 * time.Second
			ex := &paneExecutor{pane: pane, inMode: "0"}
			p := &Provider{tm: &Tmux{cfg: cfg, exec: ex}}

			start := time.Now()
			err := p.Nudge("auq", runtime.TextContent("hello"))
			if !errors.Is(err, runtime.ErrPendingInteraction) {
				t.Fatalf("Nudge = %v, want runtime.ErrPendingInteraction", err)
			}
			if elapsed := time.Since(start); elapsed > 2*time.Second {
				t.Fatalf("Nudge took %s to refuse; it waited for idle instead of refusing at once", elapsed)
			}
			err = p.NudgeNow("auq", runtime.TextContent("hello"))
			if !errors.Is(err, runtime.ErrPendingInteraction) {
				t.Fatalf("NudgeNow = %v, want runtime.ErrPendingInteraction", err)
			}
			requireNoKeys(t, ex.calls, false)
		})
	}
}

// A look that cannot read the pane fails closed: what it cannot see may be a
// dialog.
func TestNudgeSessionFailsClosedWhenTheQuestionLookCannotReadThePane(t *testing.T) {
	ex := &captureFailExecutor{paneExecutor: paneExecutor{pane: askUserQuestionPane, inMode: "0"}}
	tm := &Tmux{cfg: DefaultConfig(), exec: ex}
	err := tm.NudgeSession("auq", "hello")
	if err == nil {
		t.Fatal("NudgeSession = nil with an unreadable pane, want the look's refusal")
	}
	requireNoKeys(t, ex.calls, false)
}

// captureFailExecutor fails every capture-pane.
type captureFailExecutor struct{ paneExecutor }

func (e *captureFailExecutor) execute(args []string) (string, error) {
	if slices.Contains(args, "capture-pane") {
		e.calls = append(e.calls, slices.Clone(args))
		return "", errors.New("capture-pane: timed out")
	}
	return e.paneExecutor.execute(args)
}

func (e *captureFailExecutor) executeCtx(_ context.Context, args []string) (string, error) {
	return e.execute(args)
}

// The operator text for a question dialog says it is answered with respond's
// select action or in the terminal. It is not a permission prompt.
func TestAskUserQuestionRefusalTextIsKindAware(t *testing.T) {
	tm, _ := questionTmux(askUserQuestionPane)
	err := tm.checkNoApprovalPrompt("auq")
	if !errors.Is(err, runtime.ErrPendingInteraction) {
		t.Fatalf("checkNoApprovalPrompt = %v, want runtime.ErrPendingInteraction", err)
	}
	text := err.Error()
	for _, banned := range []string{"permission prompt", "approve or deny"} {
		if strings.Contains(text, banned) {
			t.Errorf("refusal %q mentions %q, which does not apply to a question dialog", text, banned)
		}
	}
	for _, want := range []string{"question", "gc session attach", "respond", `"select"`} {
		if !strings.Contains(text, want) {
			t.Errorf("refusal %q does not mention %q", text, want)
		}
	}

	// A multi-select page is answered in the terminal only: respond's select
	// refuses it, so the refusal does not offer select. Respond's dismiss
	// cancels it all the same (its footer offers Esc), so it offers that.
	tm, _ = questionTmux(strings.Join(readQuestionFixture(t, "question-multiselect-2.1.314.txt"), "\n"))
	err = tm.checkNoApprovalPrompt("auq")
	if !errors.Is(err, runtime.ErrPendingInteraction) {
		t.Fatalf("checkNoApprovalPrompt on a multi-select page = %v, want runtime.ErrPendingInteraction", err)
	}
	text = err.Error()
	if strings.Contains(text, `"select"`) || strings.Contains(text, "answer it with respond") {
		t.Errorf("refusal %q points a multi-select page at respond's select, which refuses it", text)
	}
	for _, want := range []string{"multi-select", "terminal", "gc session attach", `"dismiss"`} {
		if !strings.Contains(text, want) {
			t.Errorf("refusal %q does not mention %q", text, want)
		}
	}
}

// The dialog's numbered options are per-dialog, not the fixed Yes/Yes-always/No
// menu Respond's approval switch encodes: an approval's action is refused,
// with the typed error the API maps to 409 invalid_interaction, before any
// key is sent. A refusal that already pressed "1" has answered the dialog,
// and one that returned nil would report a still-open dialog as answered.
func TestRespondRefusesAskUserQuestionDialog(t *testing.T) {
	for name, pane := range map[string]string{
		"bare dialog":                askUserQuestionPane,
		"dialog over stale approval": approvalPromptPane() + "\n" + askUserQuestionPane,
	} {
		t.Run(name, func(t *testing.T) {
			for _, action := range []string{"approve", "deny"} {
				ex := &paneExecutor{pane: pane, inMode: "1"}
				tm := &Tmux{cfg: DefaultConfig(), exec: ex}
				err := tm.Respond("auq", runtime.InteractionResponse{Action: action})
				if !errors.Is(err, runtime.ErrInteractionActionUnavailable) {
					t.Fatalf("Respond(%s) = %v, want runtime.ErrInteractionActionUnavailable", action, err)
				}
				requireNoKeys(t, ex.calls, false)
			}
		})
	}
}

// An open AskUserQuestion dialog is not an idle boundary even though its
// focused row ("❯ 1. …") matches the ready-prompt prefix. Like an open approval
// it reads indeterminate (no idle prompt, no busy indicator), never idle.
func TestSnapshotPaneIdleRejectsAskUserQuestionDialog(t *testing.T) {
	tm, _ := questionTmux(askUserQuestionPane)
	idle, err := tm.snapshotPaneIdleWithPrefix("auq", DefaultReadyPromptPrefix)
	if idle {
		t.Fatal("open AskUserQuestion dialog reads as an idle prompt; WaitForIdle returns nil and Provider.Nudge submits into it")
	}
	if !errors.Is(err, runtime.ErrIdleIndeterminate) {
		t.Fatalf("snapshotPaneIdleWithPrefix error = %v, want runtime.ErrIdleIndeterminate", err)
	}

	// PaneShowsIdlePrompt is shared with remote runtimes' captures.
	if PaneShowsIdlePrompt(strings.Split(askUserQuestionPane, "\n"), DefaultReadyPromptPrefix) {
		t.Fatal("PaneShowsIdlePrompt = true for an open AskUserQuestion dialog")
	}
	if !PaneShowsIdlePrompt(strings.Split("● Done.\n\n❯ \n", "\n"), DefaultReadyPromptPrefix) {
		t.Fatal("PaneShowsIdlePrompt = false for an idle composer")
	}
}

// A pane reads as an open question dialog when the select footer is its
// bottom-most block — the cursor, the ☐ chips and the question rows above the
// footer never decide: focus in "Type something." draws no cursor, an answered
// question's chip reads ☒, and the question can wrap. What keeps other panes
// from reading as one is the footer itself: the folder-trust dialog's "Enter to
// confirm", an approval's "Esc to cancel · Tab to amend", and a composer
// standing below the footer, which makes the frame history. The control runs
// first so the nil cases cannot pass vacuously.
func TestPendingRejectsNonDialogPanes(t *testing.T) {
	pendingFor := func(pane string) (*runtime.PendingInteraction, error) {
		tm, _ := questionTmux(pane)
		return (&Provider{tm: tm}).Pending("auq")
	}
	control := askUserQuestionHeaderRows + askUserQuestionOptionRows + askUserQuestionFooterSelect
	if got, err := pendingFor(control); err != nil || got == nil || got.Kind != "question" {
		t.Fatalf("control pane (header + option + select footer): Pending = %+v, %v; the cases below would pass vacuously:\n%s", got, err, control)
	}
	if got, err := pendingFor(askUserQuestionPane); err != nil || got == nil {
		t.Fatalf("the live capture: Pending = %+v, %v", got, err)
	}

	for _, tc := range []struct{ name, pane string }{
		{"folder-trust pane", " Do you trust the files in this folder?\n\n /work/repo\n\n" + askUserQuestionOptionRows + "\n" + askUserQuestionFooterConfirm},
		{"option and header with the confirm footer", askUserQuestionHeaderRows + askUserQuestionOptionRows + "\n" + askUserQuestionFooterConfirm},
		{"answered frame above an idle composer", answeredAskUserQuestionPane},
		{"answered frame above working output", answeredAskUserQuestionWorkingPane},
		{"control frame with an idle composer under it", control + "\n❯ \n  ? for shortcuts\n"},
		// A wrapped footer's rows are adjacent: output lines that only start
		// and end like the footer, with blank rows between them, are not one.
		{"footer words on blank-separated rows", "Enter to select the files you want\n\nreview them\n\nEsc to cancel\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := pendingFor(tc.pane)
			if err != nil || got != nil {
				t.Fatalf("Pending = %+v, %v; want nothing for a pane that is not a live open dialog:\n%s", got, err, tc.pane)
			}
		})
	}
}

// Every live question page reports a pending question: the multi-question
// captures, the page after one Enter (☒ chips), the 2.1.280 single-question
// frame, a wrapped select footer, and a page whose focus sits in the
// free-text row, which draws no cursor. The older detector keyed on the ❯
// cursor and ☐ chips, so the cursorless and answered pages read as idle
// composers and a nudge's Enter answered them (#8150).
func TestProviderPendingReportsEveryLiveQuestionPage(t *testing.T) {
	// questionPaneFocusInTypeSomething is a reconstruction: the 2.1.304
	// multi-question page with focus in the free-text row, which draws no ❯.
	const questionPaneFocusInTypeSomething = ` ←  ☐ Scope  ☐ Approach  ☐ Timing  ✔ Submit  →

Which scope should the change cover?

  1. Small
     Only the bug fix
  2. Medium
     Fix plus regression tests
  3. Large
     Fix, tests and a refactor
  4. Type something.
     fix it fast
────────────────────────────────────────────────────────────
  5. Chat about this

Enter to select · Tab/Arrow keys to navigate · Esc to cancel
`
	for name, pane := range map[string]string{
		// Real multi-question capture, ga-ngrme8 (7ffbed8d04).
		"multi-question page":  strings.Join(readQuestionFixture(t, "question-page-ga-ngrme8.txt"), "\n") + "\n",
		"page after one Enter": strings.Join(readQuestionFixture(t, "question-after-enter-ga-ngrme8.txt"), "\n") + "\n",
		// Real single-question frame, Claude Code 2.1.280 (ga-61fduec).
		"single-question 2.1.280": askUserQuestionPane,
		// Reconstruction: the 2.1.304 page at a width that wraps the footer.
		"wrapped select footer":    strings.Join(readQuestionFixture(t, "question-multi-wrapped-footer-40x18.txt"), "\n") + "\n",
		"focus in Type something.": questionPaneFocusInTypeSomething,
		// The C1 lines of the #8150 report, Claude Code 2.1.304.
		"multi-question 2.1.304 C1": strings.Join(readQuestionFixture(t, "question-multi-2.1.304-c1.txt"), "\n") + "\n",
		// Minimal panes on the key's boundary: the footer alone is the key.
		"select footer alone":                       "Working...\n" + askUserQuestionFooterSelect,
		"numbered rows with no cursor":              askUserQuestionHeaderRows + "  1. Yes\n  2. No\n\n" + askUserQuestionFooterSelect,
		"idle composer row above the select footer": "● Done.\n\n❯ \n" + askUserQuestionFooterSelect,
	} {
		t.Run(name, func(t *testing.T) {
			tm, _ := questionTmux(pane)
			pending, err := (&Provider{tm: tm}).Pending("auq")
			if err != nil {
				t.Fatalf("Pending: %v", err)
			}
			if pending == nil || pending.Kind != "question" {
				t.Fatalf("Pending = %+v; want a pending question — a nudge's Enter would answer this dialog", pending)
			}
		})
	}
}

// Every dismisser sends keys. None may match an AskUserQuestion dialog: their
// Enter or digit would answer it. Folder-trust's "Enter to confirm" footer
// stays the startup dismisser's business.
func TestDismissersLeaveAskUserQuestionDialogAlone(t *testing.T) {
	newTmux := func() (*Tmux, *paneExecutor) {
		ex := &paneExecutor{pane: askUserQuestionPane, inMode: "0"}
		return &Tmux{cfg: DefaultConfig(), exec: ex}, ex
	}

	t.Run("dismissMidSessionDialogBeforeNudge", func(t *testing.T) {
		tm, ex := newTmux()
		if tm.dismissMidSessionDialogBeforeNudge(context.Background(), "auq") {
			t.Fatal("dismissed a dialog that is a question")
		}
		requireNoKeys(t, ex.calls, false)
	})
	t.Run("dismissFeedbackSurveyModalIn", func(t *testing.T) {
		tm, ex := newTmux()
		if err := tm.dismissFeedbackSurveyModalIn(context.Background(), "auq", "auq"); err != nil {
			t.Fatalf("dismissFeedbackSurveyModalIn: %v", err)
		}
		requireNoKeys(t, ex.calls, false)
	})
	t.Run("DismissModelSwitchModalIfPresent", func(t *testing.T) {
		tm, ex := newTmux()
		tm.DismissModelSwitchModalIfPresent("auq")
		requireNoKeys(t, ex.calls, false)
	})
	t.Run("DismissKnownDialogs", func(t *testing.T) {
		tm, ex := newTmux()
		_ = tm.DismissKnownDialogs(context.Background(), "auq", 300*time.Millisecond)
		requireNoKeys(t, ex.calls, false)
	})
}

// reviewPagePane is the review-page capture as a pane string.
func reviewPagePane(t *testing.T) string {
	t.Helper()
	return strings.Join(readQuestionFixture(t, "review-page-ga-ngrme8.txt"), "\n") + "\n"
}

// The review page is the dialog's second shape: no select footer, just the
// Submit answers / Cancel menu under "Ready to submit your answers?". One
// Enter on it submits every answer, so it must read as a live question — not
// as the idle composer its "❯ 1." row resembles — and its pending question
// must differ from the dialog's question pages.
func TestProviderPendingReportsReviewPageAsQuestion(t *testing.T) {
	tm, _ := questionTmux(reviewPagePane(t))
	pending, err := (&Provider{tm: tm}).Pending("auq")
	if err != nil {
		t.Fatalf("Pending: %v", err)
	}
	if pending == nil || pending.Kind != "question" {
		t.Fatalf("Pending = %+v; want a pending question — a nudge's Enter would submit every answer", pending)
	}
	if !strings.HasPrefix(pending.RequestID, "tmux-question-") {
		t.Errorf("RequestID = %q, want the tmux-question- prefix", pending.RequestID)
	}

	questionTm, _ := questionTmux(strings.Join(readQuestionFixture(t, "question-page-ga-ngrme8.txt"), "\n") + "\n")
	questionPending, err := (&Provider{tm: questionTm}).Pending("auq")
	if err != nil || questionPending == nil {
		t.Fatalf("Pending on the question page = %+v, %v", questionPending, err)
	}
	if questionPending.RequestID == pending.RequestID {
		t.Errorf("review page RequestID %q equals the question page's; the ID must move with the page", pending.RequestID)
	}

	lines := readQuestionFixture(t, "review-page-ga-ngrme8.txt")
	if PaneShowsIdlePrompt(lines, DefaultReadyPromptPrefix) {
		t.Error("PaneShowsIdlePrompt = true for the review page; a nudge's Enter would submit every answer")
	}
	if idle, err := ClassifyIdlePane(lines, DefaultReadyPromptPrefix); err == nil && idle {
		t.Error("ClassifyIdlePane(review page) = (true, nil), want not idle")
	}
}

// Every nudge path must refuse the review page before any key: NudgeSession
// (hence every queued, backstop and sling delivery), NudgeNow, and the
// wait-idle Nudge before it spends its idle wait. The idle scan must not read
// its "❯ 1." row as an idle composer either. Blank rows between its prompt and
// its menu change none of that.
func TestNudgeRefusesReviewPage(t *testing.T) {
	for _, fixture := range []string{"review-page-ga-ngrme8.txt", "review-page-blank-rows.txt"} {
		t.Run(fixture, func(t *testing.T) {
			lines := readQuestionFixture(t, fixture)
			if PaneShowsIdlePrompt(lines, DefaultReadyPromptPrefix) {
				t.Fatal("PaneShowsIdlePrompt = true for the review page; a nudge's Enter would submit every answer")
			}

			cfg := DefaultConfig()
			cfg.NudgeIdleTimeout = 5 * time.Second
			ex := &paneExecutor{pane: strings.Join(lines, "\n") + "\n", inMode: "0"}
			p := &Provider{tm: &Tmux{cfg: cfg, exec: ex}}

			start := time.Now()
			if err := p.Nudge("auq", runtime.TextContent("hello")); !errors.Is(err, runtime.ErrPendingInteraction) {
				t.Fatalf("Nudge = %v, want runtime.ErrPendingInteraction", err)
			}
			if elapsed := time.Since(start); elapsed > 2*time.Second {
				t.Fatalf("Nudge took %s to refuse; it waited for idle instead of refusing at once", elapsed)
			}
			if err := p.NudgeNow("auq", runtime.TextContent("hello")); !errors.Is(err, runtime.ErrPendingInteraction) {
				t.Fatalf("NudgeNow = %v, want runtime.ErrPendingInteraction", err)
			}
			requireNoKeys(t, ex.calls, false)
		})
	}
}

// stagedPaneExecutor plays the agent pane of session, an unattached Claude
// Code session whose screen changes under the nudge's feet: capture-pane
// answers screens[0] until a call matches trigger, and screens[1] from that
// call on. swapIndex is the index of the call that matched, -1 until one
// did, so a test can check what was keyed once the screen changed. Being
// unattached, the session gets the composer clear before the paste; being
// Claude, it gets no Escape before the submit.
type stagedPaneExecutor struct {
	calls     [][]string
	screens   [2]string
	trigger   func(args []string) bool
	session   string
	swapIndex int
}

func newStagedPaneExecutor(session string, screens [2]string, trigger func(args []string) bool) *stagedPaneExecutor {
	return &stagedPaneExecutor{screens: screens, trigger: trigger, session: session, swapIndex: -1}
}

func (e *stagedPaneExecutor) execute(args []string) (string, error) {
	e.calls = append(e.calls, slices.Clone(args))
	if row, ok := fakeAgentPaneRow(args); ok {
		return row, nil
	}
	switch {
	case slices.Contains(args, "#{pane_in_mode}"):
		return "0", nil
	case slices.Contains(args, "#{session_name}|#{session_attached}"):
		return e.session + "|0", nil
	case slices.Contains(args, "show-environment") && slices.Contains(args, "GC_PROVIDER"):
		return "GC_PROVIDER=claude", nil
	}
	if e.swapIndex < 0 && e.trigger(args) {
		e.swapIndex = len(e.calls) - 1
	}
	if slices.Contains(args, "capture-pane") {
		if e.swapIndex >= 0 {
			return e.screens[1], nil
		}
		return e.screens[0], nil
	}
	return "", nil
}

func (e *stagedPaneExecutor) executeCtx(_ context.Context, args []string) (string, error) {
	return e.execute(args)
}

// keysAfterSwap fails when the nudge sent keys after the call that changed the
// screen: whatever the dialog is, no text, Ctrl-U, Ctrl-K, Escape or Enter may
// reach it. A screen that never changed fails too, so the check cannot pass
// vacuously.
func keysAfterSwap(t *testing.T, e *stagedPaneExecutor) {
	t.Helper()
	if e.swapIndex < 0 {
		t.Fatal("the screen never changed: no call matched the trigger")
	}
	for _, call := range e.calls[e.swapIndex+1:] {
		if sendsKeys(call) {
			t.Fatalf("sent keys while the question dialog was on screen: %q", call)
		}
	}
}

// A dialog that appears while the nudge holds the lock — after the first look,
// before the paste — must stop it before any key (#8150). The session is
// unattached, so the nudge clears the input box first: a dialog with no input
// box on screen would take the clear's bare Ctrl-U, and one under a stale
// draft that the 120-row capture still shows would take Ctrl-U Ctrl-K. The
// paste and its Enter would answer it.
func TestNudgeSessionRefusesQuestionDialogAppearingUnderTheLock(t *testing.T) {
	afterEnter := strings.Join(readQuestionFixture(t, "question-after-enter-ga-ngrme8.txt"), "\n") + "\n"
	rule := strings.Repeat("─", 60)
	for name, dialog := range map[string]string{
		"dialog alone":               afterEnter,
		"dialog under a stale draft": rule + "\n❯ fix the flaky test\n" + rule + "\n" + afterEnter,
	} {
		t.Run(name, func(t *testing.T) {
			// The mid-session dismissal peek is the visible-only capture (no
			// "-S"): the dialog appears right after the nudge's first look.
			ex := newStagedPaneExecutor("auq", [2]string{"❯ \n", dialog}, func(args []string) bool {
				return slices.Contains(args, "capture-pane") && !slices.Contains(args, "-S")
			})
			tm := &Tmux{cfg: DefaultConfig(), exec: ex}
			err := tm.NudgeSession("auq", "hello")
			if !errors.Is(err, runtime.ErrPendingInteraction) {
				t.Fatalf("NudgeSession = %v, want runtime.ErrPendingInteraction", err)
			}
			if !strings.Contains(err.Error(), "question dialog") || !strings.Contains(err.Error(), "tmux-question-") {
				t.Fatalf("refusal %q must say it is a question dialog and carry the tmux-question- request ID", err)
			}
			if callIndexWithTokens(ex.calls, "send-keys", "-l", "hello") >= 0 {
				t.Fatal("the message was pasted after the dialog appeared")
			}
			keysAfterSwap(t, ex)
		})
	}
}

// A dialog that appears after the paste must stop the nudge before its Enter:
// the text sits in the pane's input, but the submit key is what answers the
// dialog, so it is never sent.
func TestNudgeSessionRefusesQuestionDialogAppearingAfterThePaste(t *testing.T) {
	afterEnter := strings.Join(readQuestionFixture(t, "question-after-enter-ga-ngrme8.txt"), "\n") + "\n"
	ex := newStagedPaneExecutor("auq", [2]string{"❯ \n", afterEnter}, func(args []string) bool {
		return sendsKeys(args) && slices.Contains(args, "-l")
	})
	tm := &Tmux{cfg: DefaultConfig(), exec: ex}
	err := tm.NudgeSession("auq", "hello")
	if !errors.Is(err, runtime.ErrPendingInteraction) {
		t.Fatalf("NudgeSession = %v, want runtime.ErrPendingInteraction", err)
	}
	if !strings.Contains(err.Error(), "question dialog") || !strings.Contains(err.Error(), "tmux-question-") {
		t.Fatalf("refusal %q must say it is a question dialog and carry the tmux-question- request ID", err)
	}
	if callIndexWithTokens(ex.calls, "send-keys", "-l", "hello") < 0 {
		t.Fatal("the message was never pasted; the dialog appeared only after the paste")
	}
	keysAfterSwap(t, ex)
}

// Pending reports the question page's own text as the prompt, and a request
// ID that follows the page, not the pane dressing: the ☐/☒ chips, a
// multi-select page's checkboxes and the focused option change while the
// dialog is the same page (a multiSelect toggle ticks a checkbox and flips a
// chip, arrows move the cursor), so the ID must not hash them. The toggle is
// the live 2.1.314 pair: the page as it opens, then with Cheese ticked and the
// cursor on Submit. A multi-select page offers no options: its keys toggle.
func TestProviderPendingQuestionRequestIDAndPrompt(t *testing.T) {
	multiSelectPage := strings.Join(readQuestionFixture(t, "question-multiselect-2.1.314.txt"), "\n")
	multiSelectAfterToggle := strings.Join(readQuestionFixture(t, "question-multiselect-ticked-2.1.314.txt"), "\n")
	pendingFor := func(pane string) *runtime.PendingInteraction {
		tm, _ := questionTmux(pane)
		pending, err := (&Provider{tm: tm}).Pending("auq")
		if err != nil {
			t.Fatalf("Pending: %v", err)
		}
		if pending == nil {
			t.Fatal("Pending = nil for a live question page")
		}
		return pending
	}

	pending := pendingFor(multiSelectPage)
	if pending.Prompt != "Which toppings?" {
		t.Errorf("Prompt = %q, want the question text itself", pending.Prompt)
	}
	if len(pending.Options) != 0 {
		t.Errorf("Options = %q, want none: a multi-select page is answered in the terminal", pending.Options)
	}

	again := pendingFor(multiSelectPage)
	if again.RequestID != pending.RequestID {
		t.Errorf("RequestID moved between two polls of the same page: %q vs %q", pending.RequestID, again.RequestID)
	}
	toggled := pendingFor(multiSelectAfterToggle)
	if toggled.RequestID != pending.RequestID {
		t.Errorf("RequestID %q changed with the page's checkbox/chips/cursor (%q); the ID must follow the page, not the pane dressing",
			pending.RequestID, toggled.RequestID)
	}
	single := pendingFor(askUserQuestionPane)
	arrowed := pendingFor(strings.Replace(strings.Replace(askUserQuestionPane,
		"❯ 1. Run gates, then ship", "  1. Run gates, then ship", 1),
		"  2. Run gates, ask again", "❯ 2. Run gates, ask again", 1))
	if arrowed.RequestID != single.RequestID {
		t.Errorf("RequestID %q changed with the cursor (%q); the ID must follow the page", single.RequestID, arrowed.RequestID)
	}

	next := pendingFor(strings.Join(readQuestionFixture(t, "question-after-enter-ga-ngrme8.txt"), "\n") + "\n")
	if next.RequestID == pending.RequestID {
		t.Errorf("RequestID %q is the same on the next page; it must move with the page", pending.RequestID)
	}

	// The prompt is bounded like every text a client is shown for the dialog.
	longQuestion := strings.Repeat("Which of these many options ", 20) + "should the change cover?"
	long := pendingFor(" ←  ☐ Scope  ✔ Submit  →\n" + longQuestion + "\n❯ 1. Small\n  2. Large\n" +
		"Enter to select · Tab/Arrow keys to navigate · Esc to cancel\n")
	if n := utf8.RuneCountInString(long.Prompt); n != askUserQuestionPromptMax ||
		!strings.HasSuffix(long.Prompt, "…") || !strings.HasPrefix(longQuestion, strings.TrimSuffix(long.Prompt, "…")) {
		t.Errorf("Prompt = %q (%d runes), want the question cut to %d runes ending in …", long.Prompt, n, askUserQuestionPromptMax)
	}
}

// A question dialog is answered by a human in the terminal, never by Respond:
// its numbered options are its own, and even an action whose approval meaning
// would pick one of them is refused with ErrInteractionActionUnavailable —
// with or without a request ID, and whatever the request ID names. That
// includes a question whose text reads "Do you want to …?", which the
// approval parser's question key matches; the read of the pane is
// question-first, so the page is refused as a question whatever the approval
// parser makes of it.
func TestRespondRefusesEveryQuestionDialogLookalike(t *testing.T) {
	// The approval parser rejects this page too: it has no cursor, and its
	// select footer is not a menu row. Respond on a page no detector reads
	// sends no key but does not refuse either (nil, or ErrInteractionGone for
	// a named request ID); this pins the explicit refusal.
	const approvalLookalikeQuestionPage = ` ←  ☐ Scope  ✔ Submit  →
Do you want to include the regression tests?
  1. Yes, the full suite
  2. Only the new tests
Enter to select · Tab/Arrow keys to navigate · Esc to cancel
`
	tm, _ := questionTmux(approvalLookalikeQuestionPage)
	pending, err := (&Provider{tm: tm}).Pending("auq")
	if err != nil || pending == nil {
		t.Fatalf("Pending = %+v, %v; the lookalike page is a question, not an approval", pending, err)
	}

	for _, tc := range []struct {
		name      string
		requestID string
	}{
		{"no request ID", ""},
		{"the question's own request ID", pending.RequestID},
		{"a request ID naming another request", "tmux-question-0123456789abcdef"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, action := range []string{"approve", "deny", "approve_always", ""} {
				ex := &paneExecutor{pane: approvalLookalikeQuestionPage, inMode: "1"}
				tm := &Tmux{cfg: DefaultConfig(), exec: ex}
				err := tm.Respond("auq", runtime.InteractionResponse{RequestID: tc.requestID, Action: action})
				if !errors.Is(err, runtime.ErrInteractionActionUnavailable) {
					t.Fatalf("Respond(%q, %q) = %v, want runtime.ErrInteractionActionUnavailable", tc.requestID, action, err)
				}
				requireNoKeys(t, ex.calls, false)
			}
		})
	}
}

// A question frame stays in scrollback once it is answered, and a composer
// draft can hold numbered lines. Neither may read as a live dialog: nothing is
// pending and a nudge must be delivered to the pane. The footer and the review
// menu must be the pane's bottom-most block — anything standing below them
// (the composer, working output) makes the frame history. The composer under a
// quoted frame is idle; the idle scan reads a numbered draft's first row as a
// numbered menu's cursor row (isMenuCursorRow), so that pane is not.
func TestQuestionDialogIgnoresQuotedFramesAndComposerDrafts(t *testing.T) {
	quotedReviewAboveComposer := strings.Join(readQuestionFixture(t, "review-page-ga-ngrme8.txt"), "\n") + `
────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────
  ? for shortcuts
`
	const numberedComposerDraft = `❯ 1. Small
  2. Medium
  3. Large
`
	panes := map[string]struct {
		pane string
		idle bool
	}{
		"quoted question page above a composer": {strings.Join(readQuestionFixture(t, "quoted-dialog-above-composer-ga-ngrme8.txt"), "\n") + "\n", true},
		"quoted review page above a composer":   {quotedReviewAboveComposer, true},
		"numbered composer draft, no footer":    {numberedComposerDraft, false},
	}
	for name, tc := range panes {
		t.Run(name, func(t *testing.T) {
			lines := strings.Split(strings.ReplaceAll(tc.pane, "\r", ""), "\n")
			if q := parseQuestionDialog(lines); q != nil {
				t.Fatalf("parseQuestionDialog = %+v; the frame is history, not a live dialog", q)
			}
			if got := PaneShowsIdlePrompt(lines, DefaultReadyPromptPrefix); got != tc.idle {
				t.Fatalf("PaneShowsIdlePrompt = %v, want %v", got, tc.idle)
			}
			tm, _ := questionTmux(tc.pane)
			pending, err := (&Provider{tm: tm}).Pending("auq")
			if err != nil || pending != nil {
				t.Fatalf("Pending = %+v, %v; a quoted frame holds nothing", pending, err)
			}
			if err := tm.checkNoApprovalPrompt("auq"); err != nil {
				t.Fatalf("checkNoApprovalPrompt = %v; the nudge must be delivered", err)
			}

			ex := &paneExecutor{pane: tc.pane, inMode: "0"}
			tm = &Tmux{cfg: DefaultConfig(), exec: ex}
			err = tm.NudgeSession("auq", "hello")
			if errors.Is(err, runtime.ErrPendingInteraction) {
				t.Fatalf("NudgeSession = %v; a quoted frame must not hold a nudge", err)
			}
			if callIndexWithTokens(ex.calls, "send-keys", "-l", "hello") < 0 {
				t.Fatal("the message was never pasted; the nudge was not delivered")
			}
		})
	}
}

// No dialog gc handles today is a question. Every approval capture under
// testdata must stay an approval — the question detector runs first on the
// pane, so a false question would swallow respond and the approval
// dismissal — and a Claude approval classifies exactly as the approval
// parser reads it (same tool, options and request ID). The mid-session
// dialogs the nudge path dismisses keep their own footers: "Enter to
// confirm", "0: Dismiss", "Upgrade", the Codex model switch's confirm line.
func TestApprovalAndMidSessionDialogsAreNotQuestions(t *testing.T) {
	for _, dir := range []string{"claude-approval", "codex-approval"} {
		entries, err := os.ReadDir(filepath.Join("testdata", dir))
		if err != nil {
			t.Fatalf("reading testdata/%s: %v", dir, err)
		}
		if len(entries) == 0 {
			t.Fatalf("testdata/%s holds no captures; the parity below would pass vacuously", dir)
		}
		for _, entry := range entries {
			t.Run(filepath.Join(dir, entry.Name()), func(t *testing.T) {
				data, err := os.ReadFile(filepath.Join("testdata", dir, entry.Name()))
				if err != nil {
					t.Fatalf("reading fixture: %v", err)
				}
				pane := string(data)
				lines := strings.Split(strings.ReplaceAll(pane, "\r", ""), "\n")
				if q := parseQuestionDialog(lines); q != nil {
					t.Fatalf("parseQuestionDialog = %+v; an approval capture must not read as a question", q)
				}
				want := parseApprovalPrompt(pane)
				if want == nil || want.Codex {
					// Codex overlays are re-read with pane geometry, which
					// the fake executor does not serve; the parse above is
					// the question-first precedence they depend on.
					return
				}
				tm, _ := questionTmux(pane)
				got, err := tm.approvalInPane("auq")
				if err != nil {
					t.Fatalf("approvalInPane: %v", err)
				}
				if !reflect.DeepEqual(got, want) || approvalHash(got) != approvalHash(want) {
					t.Fatalf("approvalInPane = %+v, want the approval parser's %+v", got, want)
				}
			})
		}
	}

	// spendLimitModalPane is a reconstruction of Claude's spend-limit modal
	// from its known footer: it shares the resume dialog's "Enter to confirm".
	spendLimitModalPane := "You've hit your spend limit\n" +
		"❯ 1. Pause the fleet\n" +
		"  2. Raise the limit\n" +
		"Enter to confirm · Esc to cancel"
	modelSwitchModal := "Approaching rate limits\n" +
		"Switch to gpt-5.4-mini for lower credit usage?\n" +
		"  2. Keep current model\n" +
		"Press enter to confirm or esc to go back"
	for name, pane := range map[string]string{
		"claude-resume dialog":     resumeDialogPane,
		"session feedback dialog":  feedbackSurveySessionFixture,
		"session-limit chooser":    sessionLimitChooserPane,
		"Codex model-switch modal": modelSwitchModal,
		"spend-limit modal":        spendLimitModalPane,
	} {
		t.Run(name, func(t *testing.T) {
			if q := parseQuestionDialog(strings.Split(pane, "\n")); q != nil {
				t.Fatalf("parseQuestionDialog = %+v; a dialog the nudge path dismisses must not read as a question", q)
			}
		})
	}
}

// dismissableDialogPane is a fake Claude pane that shows dialog on top of its
// composer until dismissKeys arrive, in order, the way the session-limit
// chooser takes "1" then "Enter".
type dismissableDialogPane struct {
	*fakeClaudePane
	dialog      string
	dismissKeys []string
	received    []string
}

func (d *dismissableDialogPane) execute(args []string) (string, error) {
	if d.dialog != "" {
		if slices.Contains(args, "capture-pane") {
			return d.dialog, nil
		}
		if slices.Contains(args, "send-keys") {
			key := args[len(args)-1]
			d.received = append(d.received, key)
			if slices.Equal(d.received, d.dismissKeys) {
				d.dialog = ""
			}
			return "", nil
		}
	}
	return d.fakeClaudePane.execute(args)
}

func (d *dismissableDialogPane) executeCtx(_ context.Context, args []string) (string, error) {
	return d.execute(args)
}

// The question guard sits before the mid-session dismissers and must not
// swallow them: a nudge reaching the session-limit chooser still dismisses it
// with exactly its own keys (1, Enter) and delivers.
func TestNudgeSessionStillDismissesSessionLimitChooserAndDelivers(t *testing.T) {
	pane := &dismissableDialogPane{
		fakeClaudePane: newFakeClaudePane(""),
		dialog:         sessionLimitChooserPane,
		dismissKeys:    []string{"1", "Enter"},
	}
	tm := NewTmux()
	tm.exec = pane
	if err := tm.NudgeSession(pane.sessionName, "run the tests"); err != nil {
		t.Fatalf("NudgeSession = %v; the chooser is dismissed, not refused", err)
	}
	if !slices.Equal(pane.received, []string{"1", "Enter"}) {
		t.Fatalf("the chooser received %q, want 1, Enter", pane.received)
	}
	if submitted, _ := pane.state(); !slices.Equal(submitted, []string{"run the tests"}) {
		t.Fatalf("submitted %q, want the message", submitted)
	}
}

// questionAnswerExecutor serves before to every capture until a typed key
// (send-keys -l, or a named key such as Escape), and after from then on: the
// page the key moved the dialog to, or the same page for a key that changed
// nothing. With afterErr set, every capture after the key fails with it
// instead. It records the keys.
type questionAnswerExecutor struct {
	paneExecutor
	after    string
	afterErr error
	keys     []string
}

func (e *questionAnswerExecutor) execute(args []string) (string, error) {
	// Every key but the copy-mode exit (send-keys -X cancel), which types
	// nothing.
	if sendsKeys(args) && !slices.Contains(args, "-X") {
		e.keys = append(e.keys, args[len(args)-1])
		e.pane = e.after
	}
	if len(e.keys) > 0 && e.afterErr != nil && slices.Contains(args, "capture-pane") {
		e.calls = append(e.calls, slices.Clone(args))
		return "", e.afterErr
	}
	return e.paneExecutor.execute(args)
}

func (e *questionAnswerExecutor) executeCtx(_ context.Context, args []string) (string, error) {
	return e.execute(args)
}

// Respond answers a question page with action select, its text naming one
// of the options Pending offers by label (case ignored) or by number: it
// types that option's number once and returns when the page leaves the
// pane, whether for the next page, the review page or none. The review
// page's Submit answers is option 1.
func TestRespondSelectsAQuestionOption(t *testing.T) {
	withFastRespondVerify(t, time.Second)
	nextPage := strings.Join(readQuestionFixture(t, "question-after-enter-ga-ngrme8.txt"), "\n") + "\n"
	reviewPage := strings.Join(readQuestionFixture(t, "review-page-ga-ngrme8.txt"), "\n") + "\n"
	firstPage := strings.Join(readQuestionFixture(t, "question-page-ga-ngrme8.txt"), "\n") + "\n"
	for _, tc := range []struct {
		name, before, after, text, wantKey string
		withRequestID                      bool
	}{
		{"by label to the idle composer", askUserQuestionPane, answeredAskUserQuestionPane, "keep holding", "3", true},
		{"by number to the next page", firstPage, nextPage, "2", "2", true},
		{"without a request id", firstPage, nextPage, "Gamma variant", "3", false},
		{"submit on the review page", reviewPage, answeredAskUserQuestionPane, "Submit answers", "1", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tm0, _ := questionTmux(tc.before)
			pending, err := (&Provider{tm: tm0}).Pending("auq")
			if err != nil || pending == nil {
				t.Fatalf("Pending = %+v, %v; want the open question", pending, err)
			}
			ex := &questionAnswerExecutor{paneExecutor: paneExecutor{pane: tc.before, inMode: "0"}, after: tc.after}
			tm := &Tmux{cfg: DefaultConfig(), exec: ex}
			response := runtime.InteractionResponse{Action: QuestionSelectAction, Text: tc.text}
			if tc.withRequestID {
				response.RequestID = pending.RequestID
			}
			if err := tm.Respond("auq", response); err != nil {
				t.Fatalf("Respond(select %q) = %v, want nil", tc.text, err)
			}
			if want := []string{tc.wantKey}; !slices.Equal(ex.keys, want) {
				t.Fatalf("keys = %q, want %q typed once", ex.keys, want)
			}
		})
	}
}

// Respond refuses before any key a select naming no option the page offers
// (free text and chat included: they are answered in the terminal) with
// ErrInteractionActionUnavailable, and one naming another request with
// ErrInteractionGone. A page the key leaves in place is an error once the
// deadline passes, the key typed once, and so is one whose option rows were
// redrawn while its question stayed (a label re-wrapped at a new width): only
// another question, or no dialog, shows the page moved on.
func TestRespondSelectRefusalsOnAQuestion(t *testing.T) {
	withFastRespondVerify(t, 20*time.Millisecond)
	tm0, _ := questionTmux(askUserQuestionPane)
	pending, err := (&Provider{tm: tm0}).Pending("auq")
	if err != nil || pending == nil {
		t.Fatalf("Pending = %+v, %v", pending, err)
	}
	for _, tc := range []struct {
		name, text, requestID string
		want                  error
	}{
		{"free text row", "Type something.", pending.RequestID, runtime.ErrInteractionActionUnavailable},
		{"chat row", "5", pending.RequestID, runtime.ErrInteractionActionUnavailable},
		{"no such option", "Ship it", pending.RequestID, runtime.ErrInteractionActionUnavailable},
		{"empty text", "", "", runtime.ErrInteractionActionUnavailable},
		{"another request", "Keep holding", "tmux-question-0123456789abcdef", runtime.ErrInteractionGone},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ex := &questionAnswerExecutor{paneExecutor: paneExecutor{pane: askUserQuestionPane, inMode: "0"}, after: answeredAskUserQuestionPane}
			tm := &Tmux{cfg: DefaultConfig(), exec: ex}
			err := tm.Respond("auq", runtime.InteractionResponse{RequestID: tc.requestID, Action: QuestionSelectAction, Text: tc.text})
			if !errors.Is(err, tc.want) {
				t.Fatalf("Respond(select %q) = %v, want %v", tc.text, err, tc.want)
			}
			requireNoKeys(t, ex.calls, false)
		})
	}

	rewrapped := strings.Replace(askUserQuestionPane,
		"❯ 1. Run gates, then ship if clean (Recommended)\n",
		"❯ 1. Run gates, then ship if clean\n     (Recommended)\n", 1)
	for name, after := range map[string]string{
		"page stays":            askUserQuestionPane,
		"page redrawn in place": rewrapped,
	} {
		t.Run(name, func(t *testing.T) {
			ex := &questionAnswerExecutor{paneExecutor: paneExecutor{pane: askUserQuestionPane, inMode: "0"}, after: after}
			tm := &Tmux{cfg: DefaultConfig(), exec: ex}
			err := tm.Respond("auq", runtime.InteractionResponse{RequestID: pending.RequestID, Action: QuestionSelectAction, Text: "1"})
			if err == nil || !strings.Contains(err.Error(), "still showed") {
				t.Fatalf("Respond = %v, want the page-still-showed error", err)
			}
			if want := []string{"1"}; !slices.Equal(ex.keys, want) {
				t.Fatalf("keys = %q, want %q typed once and never again", ex.keys, want)
			}
		})
	}
}

// questionPreviewPage is a reconstruction, not a live capture, of a page
// whose options carry previews, as Claude Code 2.1.319's renderer draws it
// (read from that release's bundle): the options in a 30-column list beside
// the focused option's preview box and its notes, an unnumbered chat row, and
// "n to add notes" in the select footer. Its number keys only move the focus.
const questionPreviewPage = `
────────────────────────────────────────────────────────────────────────────────
 ←  ☐ Layout  ☐ Theme  ✔ Submit  →
Which layout should the dashboard use?

❯ 1. Sidebar                      ┌──────────────────────────────────────────┐
  2. Top bar                      │ ┌──────┬───────────────────────────┐     │
  3. Tabs                         │ │ nav  │ content                   │     │
                                  │ └──────┴───────────────────────────┘     │
                                  └──────────────────────────────────────────┘

                                  Notes: press n to add notes

────────────────────────────────────────────────────────────────────────────────
  Chat about this

Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel
`

// A page an option's key does not answer offers no options, and Respond
// refuses a select on it before any key, whatever the select names: on a
// multi-select page (the live 2.1.314 pair) the key ticks the option in
// place, and on a page whose options show previews it only moves the focus.
// Typing there would change the page and report an answer it never took.
func TestRespondRefusesQuestionPagesAKeyDoesNotAnswer(t *testing.T) {
	withFastRespondVerify(t, 20*time.Millisecond)
	for name, pane := range map[string]string{
		"multi-select":                strings.Join(readQuestionFixture(t, "question-multiselect-2.1.314.txt"), "\n"),
		"multi-select, Cheese ticked": strings.Join(readQuestionFixture(t, "question-multiselect-ticked-2.1.314.txt"), "\n"),
		"options with previews":       questionPreviewPage,
	} {
		t.Run(name, func(t *testing.T) {
			tm0, _ := questionTmux(pane)
			pending, err := (&Provider{tm: tm0}).Pending("auq")
			if err != nil || pending == nil || pending.Kind != "question" {
				t.Fatalf("Pending = %+v, %v; want the open question", pending, err)
			}
			if len(pending.Options) != 0 {
				t.Fatalf("Options = %q, want none: the page is answered in the terminal", pending.Options)
			}
			for _, text := range []string{"Cheese", "Sidebar", "1", "2"} {
				ex := &questionAnswerExecutor{paneExecutor: paneExecutor{pane: pane, inMode: "0"}, after: answeredAskUserQuestionPane}
				tm := &Tmux{cfg: DefaultConfig(), exec: ex}
				err := tm.Respond("auq", runtime.InteractionResponse{RequestID: pending.RequestID, Action: QuestionSelectAction, Text: text})
				if !errors.Is(err, runtime.ErrInteractionActionUnavailable) {
					t.Fatalf("Respond(select %q) = %v, want runtime.ErrInteractionActionUnavailable", text, err)
				}
				if !strings.Contains(err.Error(), "terminal") {
					t.Errorf("refusal %q does not say the page is answered in the terminal", err)
				}
				requireNoKeys(t, ex.calls, false)
			}
		})
	}
}

// An option's label names it before any number does. With options
// "3 (Recommended) | 1 | 5", "1" is the label of option 2 and "5" of option 3,
// while "2" and "3", no option's label, name options by number. Labels in
// reverse numeric order ("2 | 1") stay reachable both ways. A text that names
// two options (labels whose first wrapped row is the same) is refused before
// any key, and either is still reachable by its number.
func TestRespondSelectPrefersAnOptionsLabelToItsNumber(t *testing.T) {
	withFastRespondVerify(t, time.Second)
	page := func(labels ...string) string {
		var b strings.Builder
		b.WriteString(" ☐ Retries\nHow many retries should the job allow?\n")
		for i, label := range labels {
			cursor := "  "
			if i == 0 {
				cursor = "❯ "
			}
			fmt.Fprintf(&b, "%s%d. %s\n", cursor, i+1, label)
		}
		fmt.Fprintf(&b, "  %d. Type something.\n%s\n  %d. Chat about this\n", len(labels)+1, strings.Repeat("─", 40), len(labels)+2)
		b.WriteString("Enter to select · ↑/↓ to navigate · Esc to cancel\n")
		return b.String()
	}
	numeric := page("3 (Recommended)", "1", "5")
	reversed := page("2", "1")
	wrapped := page("Run the full suite and then\n     ship", "Run the full suite and then\n     wait")
	for _, tc := range []struct {
		name, pane, text string
		// wantKey is the key typed, or "" for a refusal before any key.
		wantKey string
	}{
		{"a label reading as an earlier option's number", numeric, "1", "2"},
		{"a label reading as a later option's number", numeric, "5", "3"},
		{"a number no label reads as", numeric, "3", "3"},
		{"another number no label reads as", numeric, "2", "2"},
		{"the first of labels in reverse order", reversed, "2", "1"},
		{"the second of labels in reverse order", reversed, "1", "2"},
		{"a label two options share", wrapped, "run the full suite and then", ""},
		{"the number of one of them", wrapped, "2", "2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ex := &questionAnswerExecutor{paneExecutor: paneExecutor{pane: tc.pane, inMode: "0"}, after: answeredAskUserQuestionPane}
			tm := &Tmux{cfg: DefaultConfig(), exec: ex}
			err := tm.Respond("auq", runtime.InteractionResponse{Action: QuestionSelectAction, Text: tc.text})
			if tc.wantKey == "" {
				if !errors.Is(err, runtime.ErrInteractionActionUnavailable) {
					t.Fatalf("Respond(select %q) = %v, want runtime.ErrInteractionActionUnavailable", tc.text, err)
				}
				requireNoKeys(t, ex.calls, false)
				return
			}
			if err != nil {
				t.Fatalf("Respond(select %q) = %v, want nil", tc.text, err)
			}
			if want := []string{tc.wantKey}; !slices.Equal(ex.keys, want) {
				t.Fatalf("keys = %q, want %q", ex.keys, want)
			}
		})
	}
}

// Once the option's key is typed, a read of the pane that fails is an error
// that says the key was typed, unless it proves the session or its agent
// pane gone (tmux answered without it), which takes the page with it. A
// failed capture, or a server that could not be reached, is no proof the page
// moved on, and the key is never typed again.
func TestRespondSelectReadsOnlyProofOfAbsenceAsTheAnswer(t *testing.T) {
	withFastRespondVerify(t, time.Second)
	tm0, _ := questionTmux(askUserQuestionPane)
	pending, err := (&Provider{tm: tm0}).Pending("auq")
	if err != nil || pending == nil {
		t.Fatalf("Pending = %+v, %v", pending, err)
	}
	for _, tc := range []struct {
		name    string
		readErr error
		wantErr bool
	}{
		{"a capture that failed", errors.New("tmux capture-pane: timed out"), true},
		{"an unreachable server", ErrNoServer, true},
		{"a session that is gone", ErrSessionNotFound, false},
		{"a server holding no sessions", ErrNoCurrentTarget, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ex := &questionAnswerExecutor{paneExecutor: paneExecutor{pane: askUserQuestionPane, inMode: "0"}, after: askUserQuestionPane, afterErr: tc.readErr}
			tm := &Tmux{cfg: DefaultConfig(), exec: ex}
			err := tm.Respond("auq", runtime.InteractionResponse{RequestID: pending.RequestID, Action: QuestionSelectAction, Text: "Keep holding"})
			if tc.wantErr {
				if !errors.Is(err, tc.readErr) || !strings.Contains(err.Error(), "typed once") {
					t.Fatalf("Respond = %v, want an error wrapping %v that says the key was typed once", err, tc.readErr)
				}
			} else if err != nil {
				t.Fatalf("Respond = %v, want nil: the session ended, and the page with it", err)
			}
			if want := []string{"3"}; !slices.Equal(ex.keys, want) {
				t.Fatalf("keys = %q, want %q typed once and never again", ex.keys, want)
			}
		})
	}
}

// Every review page asks "Ready to submit your answers?" over the same menu,
// so its request ID follows the answers it shows: one questionnaire's review
// page reads the same on every look, another's (or the same with one answer
// changed) differs, and a select naming one review page is refused on
// another before its key could submit the wrong answers.
func TestReviewPageRequestIDFollowsItsAnswers(t *testing.T) {
	reviewLines := readQuestionFixture(t, "review-page-ga-ngrme8.txt")
	idOf := func(lines []string) string {
		t.Helper()
		q := parseQuestionDialog(lines)
		if q == nil {
			t.Fatalf("parseQuestionDialog = nil for a review page:\n%s", strings.Join(lines, "\n"))
		}
		return q.requestID()
	}
	id := idOf(reviewLines)
	if again := idOf(readQuestionFixture(t, "review-page-ga-ngrme8.txt")); again != id {
		t.Errorf("review page request ID moved between two looks: %q vs %q", id, again)
	}
	other := idOf(readQuestionFixture(t, "review-page-blank-rows.txt"))
	if other == id {
		t.Errorf("two questionnaires' review pages share request ID %q", id)
	}
	changed := slices.Clone(reviewLines)
	i := slices.Index(changed, "→ Alpha approach (Recommended)")
	if i < 0 {
		t.Fatal("fixture lost its first answer row")
	}
	changed[i] = "→ Beta variant"
	if idOf(changed) == id {
		t.Errorf("review page request ID %q did not change with an answer", id)
	}

	pane := strings.Join(readQuestionFixture(t, "review-page-blank-rows.txt"), "\n")
	ex := &questionAnswerExecutor{paneExecutor: paneExecutor{pane: pane, inMode: "0"}, after: answeredAskUserQuestionPane}
	tm := &Tmux{cfg: DefaultConfig(), exec: ex}
	err := tm.Respond("auq", runtime.InteractionResponse{RequestID: id, Action: QuestionSelectAction, Text: "Submit answers"})
	if !errors.Is(err, runtime.ErrInteractionGone) {
		t.Fatalf("Respond(select Submit answers) naming another review page = %v, want runtime.ErrInteractionGone", err)
	}
	requireNoKeys(t, ex.calls, false)
}

// Respond dismisses a question page with action dismiss: it presses Escape,
// the key the page's footer offers ("Esc to cancel"), once, and returns when
// the page leaves the pane. A page an option's key does not answer (a
// multi-select page, a page with previews) cancels with Escape all the same,
// so it is dismissed too: dismissing names no option.
func TestRespondDismissesAQuestionWithOneEscape(t *testing.T) {
	withFastRespondVerify(t, time.Second)
	firstPage := strings.Join(readQuestionFixture(t, "question-page-ga-ngrme8.txt"), "\n") + "\n"
	multiSelect := strings.Join(readQuestionFixture(t, "question-multiselect-2.1.314.txt"), "\n") + "\n"
	for _, tc := range []struct {
		name, before  string
		withRequestID bool
	}{
		{"single question to the idle composer", askUserQuestionPane, true},
		{"first page of several", firstPage, true},
		{"without a request id", askUserQuestionPane, false},
		{"multi-select page", multiSelect, true},
		{"page with previews", questionPreviewPage, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tm0, _ := questionTmux(tc.before)
			pending, err := (&Provider{tm: tm0}).Pending("auq")
			if err != nil || pending == nil || pending.Kind != "question" {
				t.Fatalf("Pending = %+v, %v; want the open question", pending, err)
			}
			ex := &questionAnswerExecutor{paneExecutor: paneExecutor{pane: tc.before, inMode: "0"}, after: answeredAskUserQuestionPane}
			tm := &Tmux{cfg: DefaultConfig(), exec: ex}
			response := runtime.InteractionResponse{Action: QuestionDismissAction}
			if tc.withRequestID {
				response.RequestID = pending.RequestID
			}
			if err := tm.Respond("auq", response); err != nil {
				t.Fatalf("Respond(dismiss) = %v, want nil", err)
			}
			if want := []string{"Escape"}; !slices.Equal(ex.keys, want) {
				t.Fatalf("keys = %q, want %q pressed once", ex.keys, want)
			}
		})
	}
}

// A dismiss is refused before any key when it cannot cancel the question it
// names: no dialog is pending, or another question is (ErrInteractionGone),
// or the dialog is on its review page, whose menu offers no "Esc to cancel"
// (ErrInteractionActionUnavailable: select its Cancel option instead). A
// permission prompt is not a question and refuses dismiss with
// ErrInteractionActionUnavailable naming the actions it takes. A page Escape
// leaves in place is an error once the deadline passes, Escape pressed once
// and never again.
func TestRespondDismissRefusals(t *testing.T) {
	withFastRespondVerify(t, 20*time.Millisecond)
	tm0, _ := questionTmux(askUserQuestionPane)
	pending, err := (&Provider{tm: tm0}).Pending("auq")
	if err != nil || pending == nil {
		t.Fatalf("Pending = %+v, %v", pending, err)
	}
	reviewPage := strings.Join(readQuestionFixture(t, "review-page-ga-ngrme8.txt"), "\n") + "\n"
	for _, tc := range []struct {
		name, pane, requestID string
		want                  error
		mentions              []string
	}{
		{"no dialog pending", answeredAskUserQuestionPane, pending.RequestID, runtime.ErrInteractionGone, nil},
		{"another question pending", askUserQuestionPane, "tmux-question-0123456789abcdef", runtime.ErrInteractionGone, nil},
		{"review page", reviewPage, "", runtime.ErrInteractionActionUnavailable, []string{"Submit answers", "Cancel"}},
		{"permission prompt", approvalPromptPane(), "", runtime.ErrInteractionActionUnavailable, []string{"approve", "deny", `"dismiss"`}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ex := &questionAnswerExecutor{paneExecutor: paneExecutor{pane: tc.pane, inMode: "0"}, after: answeredAskUserQuestionPane}
			tm := &Tmux{cfg: DefaultConfig(), exec: ex}
			err := tm.Respond("auq", runtime.InteractionResponse{RequestID: tc.requestID, Action: QuestionDismissAction})
			if !errors.Is(err, tc.want) {
				t.Fatalf("Respond(dismiss) = %v, want %v", err, tc.want)
			}
			for _, want := range tc.mentions {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("refusal %q does not mention %s", err, want)
				}
			}
			requireNoKeys(t, ex.calls, false)
		})
	}

	t.Run("page stays", func(t *testing.T) {
		ex := &questionAnswerExecutor{paneExecutor: paneExecutor{pane: askUserQuestionPane, inMode: "0"}, after: askUserQuestionPane}
		tm := &Tmux{cfg: DefaultConfig(), exec: ex}
		err := tm.Respond("auq", runtime.InteractionResponse{RequestID: pending.RequestID, Action: QuestionDismissAction})
		if err == nil || !strings.Contains(err.Error(), "still showed") || !strings.Contains(err.Error(), "Escape") {
			t.Fatalf("Respond(dismiss) = %v, want the page-still-showed error naming Escape", err)
		}
		if want := []string{"Escape"}; !slices.Equal(ex.keys, want) {
			t.Fatalf("keys = %q, want %q pressed once and never again", ex.keys, want)
		}
	})
}

// An action a question page does not take is refused before any key with
// ErrInteractionActionUnavailable whose text names what the page does take:
// select with its options, and dismiss.
func TestRespondUnknownActionOnAQuestionNamesTheAcceptedActions(t *testing.T) {
	ex := &questionAnswerExecutor{paneExecutor: paneExecutor{pane: askUserQuestionPane, inMode: "0"}, after: answeredAskUserQuestionPane}
	tm := &Tmux{cfg: DefaultConfig(), exec: ex}
	err := tm.Respond("auq", runtime.InteractionResponse{Action: "waive"})
	if !errors.Is(err, runtime.ErrInteractionActionUnavailable) {
		t.Fatalf("Respond(waive) = %v, want runtime.ErrInteractionActionUnavailable", err)
	}
	for _, want := range []string{`"select"`, `"dismiss"`, "Keep holding", `"waive"`} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("refusal %q does not mention %s", err, want)
		}
	}
	requireNoKeys(t, ex.calls, false)
}

// questionFixtureCase is what a question capture parses to, field by field.
type questionFixtureCase struct {
	fixture      string
	wantHeader   string
	wantQuestion string
	wantChoices  []string
	wantNumbers  []int
	wantFocused  string
	// wantTerminalOnly is the reason an option key does not answer the page,
	// empty when it does.
	wantTerminalOnly string
	wantCancelable   bool
	wantSummary      []string
}

func checkQuestionFixture(t *testing.T, tc questionFixtureCase) {
	t.Helper()
	q := parseQuestionDialog(readQuestionFixture(t, tc.fixture))
	if q == nil {
		t.Fatal("parseQuestionDialog = nil; want the live dialog page")
	}
	if q.Header != tc.wantHeader {
		t.Errorf("Header = %q, want %q", q.Header, tc.wantHeader)
	}
	if q.Question != tc.wantQuestion {
		t.Errorf("Question = %q, want %q", q.Question, tc.wantQuestion)
	}
	if !slices.Equal(q.Choices, tc.wantChoices) {
		t.Errorf("Choices = %q, want %q", q.Choices, tc.wantChoices)
	}
	if !slices.Equal(q.Numbers, tc.wantNumbers) {
		t.Errorf("Numbers = %v, want %v", q.Numbers, tc.wantNumbers)
	}
	if q.Focused != tc.wantFocused {
		t.Errorf("Focused = %q, want %q", q.Focused, tc.wantFocused)
	}
	if q.TerminalOnly != tc.wantTerminalOnly {
		t.Errorf("TerminalOnly = %q, want %q", q.TerminalOnly, tc.wantTerminalOnly)
	}
	if q.Cancelable != tc.wantCancelable {
		t.Errorf("Cancelable = %v, want %v", q.Cancelable, tc.wantCancelable)
	}
	if !slices.Equal(q.Summary, tc.wantSummary) {
		t.Errorf("Summary = %q, want %q", q.Summary, tc.wantSummary)
	}
	if !strings.HasPrefix(q.requestID(), "tmux-question-") {
		t.Errorf("requestID = %q, want the tmux-question- prefix", q.requestID())
	}
}

// Claude Code 2.1.355 redrew the AskUserQuestion dialog: an "Ask · <header>"
// lead row (a "Ask  Size ✔   Font   Submit" tab strip for several questions)
// under a full-width rule, no ☐ chips, a lowercase hint footer
// ("↑/↓ to navigate · enter to select · esc to cancel"), "Type something else"
// instead of "Type something." / "Chat about this", a review page without a
// "Ready to submit your answers?" row, and a footer on that review page too.
// The captures were taken on GC2 in a scratch Claude session (haiku, bypass
// permissions, 200x50 unless the name says otherwise) for gcw-uuuy6.
func TestParseQuestionDialog_Claude2_1_355Fixtures(t *testing.T) {
	cases := []questionFixtureCase{
		{
			fixture:        "question-single-2.1.355.txt",
			wantHeader:     "Color",
			wantQuestion:   "Which color should the button be?",
			wantChoices:    []string{"Red", "Blue", "Type something else"},
			wantNumbers:    []int{1, 2, 3},
			wantFocused:    "Red",
			wantCancelable: true,
		},
		{
			// The option descriptions are display fields and the page offers
			// no preview here: haiku's "preview" prop was rejected as invalid
			// tool parameters, so this is the plain single-select page.
			fixture:        "question-preview-prop-rejected-2.1.355.txt",
			wantHeader:     "Layout",
			wantQuestion:   "Which layout?",
			wantChoices:    []string{"Grid", "List", "Type something else"},
			wantNumbers:    []int{1, 2, 3},
			wantFocused:    "Grid",
			wantCancelable: true,
		},
		{
			// The first of two questions: the footer adds "←/→ to switch".
			fixture:        "question-multi-q1-2.1.355.txt",
			wantHeader:     "Size Font Submit",
			wantQuestion:   "Which size?",
			wantChoices:    []string{"Small", "Large", "Type something else"},
			wantNumbers:    []int{1, 2, 3},
			wantFocused:    "Small",
			wantCancelable: true,
		},
		{
			// The second, once the first was answered (✔ on its tab).
			fixture:        "question-multi-q2-2.1.355.txt",
			wantHeader:     "Size ✔ Font Submit",
			wantQuestion:   "Which font?",
			wantChoices:    []string{"Serif", "Sans", "Type something else"},
			wantNumbers:    []int{1, 2, 3},
			wantFocused:    "Serif",
			wantCancelable: true,
		},
		{
			// A 50-column pane drops hints from the footer instead of
			// wrapping it.
			fixture:        "question-narrow50-q1-2.1.355.txt",
			wantHeader:     "Size Layout Submit",
			wantQuestion:   "Which size?",
			wantChoices:    []string{"Small", "Large", "Type something else"},
			wantNumbers:    []int{1, 2, 3},
			wantFocused:    "Small",
			wantCancelable: true,
		},
		{
			fixture:        "question-narrow50-q2-2.1.355.txt",
			wantHeader:     "Size ✔ Layout Submit",
			wantQuestion:   "Which layout?",
			wantChoices:    []string{"Grid", "List", "Type something else"},
			wantNumbers:    []int{1, 2, 3},
			wantFocused:    "Grid",
			wantCancelable: true,
		},
		{
			// A multi-select page: "space to toggle" stands where "enter to
			// select" was, the options carry checkboxes and an unnumbered
			// Submit row follows them.
			fixture:          "question-multiselect-2.1.355.txt",
			wantHeader:       "Toppings",
			wantQuestion:     "Which toppings do you want?",
			wantChoices:      []string{"Cheese", "Ham", "Type something else"},
			wantNumbers:      []int{1, 2, 3},
			wantFocused:      "Cheese",
			wantTerminalOnly: questionMultiSelect,
			wantCancelable:   true,
		},
		{
			fixture:          "question-multiselect-ticked-2.1.355.txt",
			wantHeader:       "Toppings",
			wantQuestion:     "Which toppings do you want?",
			wantChoices:      []string{"Cheese", "Ham", "Type something else"},
			wantNumbers:      []int{1, 2, 3},
			wantFocused:      "Cheese",
			wantTerminalOnly: questionMultiSelect,
			wantCancelable:   true,
		},
		{
			// The review page keeps the question footer but names no prompt:
			// its answers are "Question:  answer" rows and its menu is
			// Submit answers / Cancel. Escape on it is unverified, so the
			// page is not Cancelable and is canceled by selecting Cancel.
			fixture:      "review-page-2.1.355.txt",
			wantHeader:   "Size ✔ Font ✔ Submit",
			wantQuestion: "Ready to submit your answers?",
			wantChoices:  []string{"Submit answers", "Cancel"},
			wantNumbers:  []int{1, 2},
			wantFocused:  "Submit answers",
			wantSummary:  []string{"Size:  Small", "Font:  Sans"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.fixture, func(t *testing.T) { checkQuestionFixture(t, tc) })
	}
}

// Claude Code 2.1.322 (GC3's version) still draws the 2.1.304 layout, so the
// 2.1.355 parser must keep reading it as it did.
func TestParseQuestionDialog_Claude2_1_322Fixtures(t *testing.T) {
	cases := []questionFixtureCase{
		{
			fixture:        "question-single-2.1.322.txt",
			wantHeader:     "Color",
			wantQuestion:   "Which color should the button be?",
			wantChoices:    []string{"Red", "Blue", "Type something.", "Chat about this"},
			wantNumbers:    []int{1, 2, 3, 4},
			wantFocused:    "Red",
			wantCancelable: true,
		},
		{
			fixture:        "question-multi-q1-2.1.322.txt",
			wantHeader:     "Size  ☐ Font  ✔ Submit  →",
			wantQuestion:   "Which size?",
			wantChoices:    []string{"Small", "Large", "Type something.", "Chat about this"},
			wantNumbers:    []int{1, 2, 3, 4},
			wantFocused:    "Small",
			wantCancelable: true,
		},
		{
			fixture:          "question-multiselect-2.1.322.txt",
			wantHeader:       "Toppings  ✔ Submit  →",
			wantQuestion:     "Which toppings do you want?",
			wantChoices:      []string{"Cheese", "Ham", "Type something", "Chat about this"},
			wantNumbers:      []int{1, 2, 3, 4},
			wantFocused:      "Cheese",
			wantTerminalOnly: questionMultiSelect,
			wantCancelable:   true,
		},
		{
			fixture:      "review-page-2.1.322.txt",
			wantQuestion: "Ready to submit your answers?",
			wantChoices:  []string{"Submit answers", "Cancel"},
			wantNumbers:  []int{1, 2},
			wantFocused:  "Submit answers",
			wantSummary:  []string{"● Which size?", "→ Small", "● Which font?", "→ Sans"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.fixture, func(t *testing.T) { checkQuestionFixture(t, tc) })
	}
}

// The panes a 2.1.355 dialog leaves behind — answered, escaped, submitted —
// show the idle composer below the agent's report, and read as no dialog.
func TestParseQuestionDialog_Claude2_1_355IdlePanesAreNotDialogs(t *testing.T) {
	for _, fixture := range []string{
		"idle-after-answer-2.1.355.txt",
		"idle-after-escape-2.1.355.txt",
		"idle-after-submit-2.1.355.txt",
	} {
		t.Run(fixture, func(t *testing.T) {
			if q := parseQuestionDialog(readQuestionFixture(t, fixture)); q != nil {
				t.Fatalf("parseQuestionDialog = %+v; an idle pane must read as no dialog", q)
			}
		})
	}
}

// The footer is read as a grammar of "<keys> to <verb>" hints, not as one
// sentence, so a dialog that answers a question is told from the ones that
// share its "esc to cancel". Each pane here ends in a hint footer that must
// not read as a question, however the hints are cased.
func TestParseQuestionDialog_FooterHintsDecideWhatIsAQuestion(t *testing.T) {
	const options = "  ❯ 1. Yes, proceed\n    2. No, exit\n"
	for name, footer := range map[string]string{
		"folder trust dialog":      "enter to confirm · esc to cancel",
		"legacy folder trust":      "Enter to confirm · Esc to cancel",
		"approval footer":          "tab to amend · esc to cancel",
		"legacy approval footer":   "Esc to cancel · Tab to amend",
		"select without a cancel":  "↑/↓ to navigate · enter to select",
		"cancel without a select":  "↑/↓ to navigate · esc to cancel",
		"prose that ends like one": "Press Enter to select the option you want, then press Esc to cancel",
	} {
		t.Run(name, func(t *testing.T) {
			pane := "  Ask · Proceed\n\n  Do you want to proceed?\n" + options + "\n  " + footer + "\n"
			if q := parseQuestionDialog(strings.Split(pane, "\n")); q != nil {
				t.Fatalf("parseQuestionDialog = %+v for footer %q; it is no question footer", q, footer)
			}
		})
	}

	// The control: the 2.1.355 footers, lowercase hints and all, do read.
	for name, footer := range map[string]string{
		"single select":      "↑/↓ to navigate · enter to select · esc to cancel",
		"multi-question":     "↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel",
		"multi-select":       "↑/↓ to navigate · space to toggle · esc to cancel",
		"a 50-column pane":   "enter to select · esc to cancel",
		"legacy capitalized": "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
	} {
		t.Run("control/"+name, func(t *testing.T) {
			pane := "  Ask · Proceed\n\n  Do you want to proceed?\n" + options + "\n  " + footer + "\n"
			if q := parseQuestionDialog(strings.Split(pane, "\n")); q == nil {
				t.Fatalf("parseQuestionDialog = nil for footer %q; want the dialog", footer)
			}
		})
	}
}

// A footer wrapped across rows by a narrow pane still reads, whichever hint
// the wrap falls inside.
func TestParseQuestionDialog_WrappedHintFooter(t *testing.T) {
	const head = "  Ask · Scope\n\n  Which scope?\n  ❯ 1. Small\n    2. Large\n    3. Type something else\n\n"
	for name, footer := range map[string]string{
		"between hints":     "  ↑/↓ to navigate ·\n  enter to select · esc to cancel\n",
		"inside a hint":     "  ↑/↓ to navigate · enter to\n  select · esc to cancel\n",
		"inside the last":   "  ↑/↓ to navigate · enter to select · esc to\n  cancel\n",
		"three rows":        "  ↑/↓ to navigate ·\n  enter to select ·\n  esc to cancel\n",
		"dot on the second": "  ↑/↓ to navigate\n  · enter to select · esc to cancel\n",
	} {
		t.Run(name, func(t *testing.T) {
			q := parseQuestionDialog(strings.Split(head+footer, "\n"))
			if q == nil {
				t.Fatal("parseQuestionDialog = nil; a wrapped footer is still the footer")
			}
			if q.Question != "Which scope?" || !slices.Equal(q.Choices, []string{"Small", "Large", "Type something else"}) {
				t.Errorf("parsed %q %q; the footer's wrapped rows leaked into the page", q.Question, q.Choices)
			}
		})
	}
}

// Pending reports a 2.1.355 question page with the options Respond selects:
// not the free-text row, none on a multi-select page, and the review page's
// Submit answers / Cancel menu with its answers as the summary.
func TestProviderPendingReportsClaude2_1_355QuestionPages(t *testing.T) {
	cases := []struct {
		fixture     string
		wantPrompt  string
		wantHeader  string
		wantOptions []string
	}{
		{"question-single-2.1.355.txt", "Which color should the button be?", "Color", []string{"Red", "Blue"}},
		{"question-multi-q2-2.1.355.txt", "Which font?", "Size ✔ Font Submit", []string{"Serif", "Sans"}},
		{"question-multiselect-2.1.355.txt", "Which toppings do you want?", "Toppings", nil},
		{"review-page-2.1.355.txt", "Ready to submit your answers?", "Size ✔ Font ✔ Submit", []string{"Submit answers", "Cancel"}},
	}
	for _, tc := range cases {
		t.Run(tc.fixture, func(t *testing.T) {
			tm, _ := questionTmux(strings.Join(readQuestionFixture(t, tc.fixture), "\n"))
			pending, err := (&Provider{tm: tm}).Pending("auq")
			if err != nil {
				t.Fatalf("Pending: %v", err)
			}
			if pending == nil {
				t.Fatal("Pending = nil for an open 2.1.355 question dialog")
			}
			if pending.Kind != "question" {
				t.Errorf("Kind = %q, want question", pending.Kind)
			}
			if !slices.Equal(pending.Options, tc.wantOptions) {
				t.Errorf("Options = %q, want %q", pending.Options, tc.wantOptions)
			}
			if pending.Prompt != tc.wantPrompt {
				t.Errorf("Prompt = %q, want %q", pending.Prompt, tc.wantPrompt)
			}
			if pending.Metadata["header"] != tc.wantHeader {
				t.Errorf("Metadata[header] = %q, want %q", pending.Metadata["header"], tc.wantHeader)
			}
		})
	}
}

// A page's request ID follows its question and options, never the tick on a
// multi-select page, and differs from the next question's page.
func TestClaude2_1_355RequestIDsFollowThePage(t *testing.T) {
	id := func(fixture string) string {
		q := parseQuestionDialog(readQuestionFixture(t, fixture))
		if q == nil {
			t.Fatalf("%s: parseQuestionDialog = nil", fixture)
		}
		return q.requestID()
	}
	if a, b := id("question-multiselect-2.1.355.txt"), id("question-multiselect-ticked-2.1.355.txt"); a != b {
		t.Errorf("a ticked checkbox changed the request ID: %s vs %s", a, b)
	}
	if a, b := id("question-multi-q1-2.1.355.txt"), id("question-multi-q2-2.1.355.txt"); a == b {
		t.Errorf("two questions' pages share the request ID %s", a)
	}
	if a, b := id("question-multi-q2-2.1.355.txt"), id("review-page-2.1.355.txt"); a == b {
		t.Errorf("the last question's page and the review page share the request ID %s", a)
	}
}

// While a 2.1.355 dialog owns the pane the nudge hold applies: the pane is
// not an idle boundary, so a queued nudge's Enter cannot answer the question.
// The idle panes a dialog leaves behind are idle boundaries again.
func TestPaneShowsIdlePromptHoldsForClaude2_1_355Dialogs(t *testing.T) {
	for _, fixture := range []string{
		"question-single-2.1.355.txt",
		"question-multi-q1-2.1.355.txt",
		"question-multiselect-2.1.355.txt",
		"question-narrow50-q1-2.1.355.txt",
		"review-page-2.1.355.txt",
	} {
		t.Run(fixture, func(t *testing.T) {
			if PaneShowsIdlePrompt(readQuestionFixture(t, fixture), DefaultReadyPromptPrefix) {
				t.Fatal("PaneShowsIdlePrompt = true for an open 2.1.355 dialog; a nudge's Enter would answer it")
			}
		})
	}
	for _, fixture := range []string{"idle-after-answer-2.1.355.txt", "idle-after-submit-2.1.355.txt"} {
		t.Run(fixture, func(t *testing.T) {
			if !PaneShowsIdlePrompt(readQuestionFixture(t, fixture), DefaultReadyPromptPrefix) {
				t.Fatal("PaneShowsIdlePrompt = false for the idle pane a dialog left behind")
			}
		})
	}
}

// Respond picks only real answers on a 2.1.355 page: never the free-text row,
// nothing on a multi-select page, and the review page is canceled by selecting
// its Cancel option because Escape on it is unverified.
func TestRespondOnClaude2_1_355Pages(t *testing.T) {
	selectKey := func(fixture, text string) (string, error) {
		q := parseQuestionDialog(readQuestionFixture(t, fixture))
		if q == nil {
			t.Fatalf("%s: parseQuestionDialog = nil", fixture)
		}
		return questionOptionKey(q, runtime.InteractionResponse{Action: QuestionSelectAction, Text: text})
	}
	if key, err := selectKey("question-single-2.1.355.txt", "Blue"); err != nil || key != "2" {
		t.Errorf("select Blue = %q, %v; want key 2", key, err)
	}
	if key, err := selectKey("question-single-2.1.355.txt", "2"); err != nil || key != "2" {
		t.Errorf("select 2 = %q, %v; want key 2", key, err)
	}
	for _, text := range []string{"Type something else", "type something else", "3"} {
		if key, err := selectKey("question-single-2.1.355.txt", text); !errors.Is(err, runtime.ErrInteractionActionUnavailable) {
			t.Errorf("select %q = %q, %v; the free-text row is no answer", text, key, err)
		}
	}
	if key, err := selectKey("question-multiselect-2.1.355.txt", "Cheese"); !errors.Is(err, runtime.ErrInteractionActionUnavailable) {
		t.Errorf("select on a multi-select page = %q, %v; a key only ticks there", key, err)
	}
	if key, err := selectKey("review-page-2.1.355.txt", "Cancel"); err != nil || key != "2" {
		t.Errorf("select Cancel on the review page = %q, %v; want key 2", key, err)
	}
	if key, err := selectKey("review-page-2.1.355.txt", "Submit answers"); err != nil || key != "1" {
		t.Errorf("select Submit answers on the review page = %q, %v; want key 1", key, err)
	}

	for fixture, want := range map[string]bool{
		"question-single-2.1.355.txt":      true,
		"question-multiselect-2.1.355.txt": true,
		"review-page-2.1.355.txt":          false,
	} {
		if q := parseQuestionDialog(readQuestionFixture(t, fixture)); q == nil || q.Cancelable != want {
			t.Errorf("%s: parsed %+v; want Cancelable %v", fixture, q, want)
		}
	}
}
