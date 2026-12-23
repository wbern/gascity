package messageop

import (
	"errors"
	"fmt"
	"testing"

	"github.com/gastownhall/gascity/internal/nudgequeue"
	"github.com/gastownhall/gascity/internal/opjournal"
	"github.com/gastownhall/gascity/internal/runtime"
	"github.com/gastownhall/gascity/internal/session"
)

func TestResultMapsLegacyErrors(t *testing.T) {
	for _, tc := range []struct {
		name   string
		queued bool
		err    error
		arm    opjournal.Arm
		reason string
	}{
		{"delivered", false, nil, opjournal.ArmSucceeded, ""},
		{"queued", true, nil, opjournal.ArmSucceeded, ""},
		{"interrupt unsupported", false, fmt.Errorf("x: %w", session.ErrTurnInterruptUnsupported), opjournal.ArmFailed, opjournal.ReasonUnsupported},
		{"closed", false, fmt.Errorf("x: %w", session.ErrSessionClosed), opjournal.ArmSkipped, opjournal.ReasonConversationClosed},
		{"gone", false, fmt.Errorf("x: %w", session.ErrSessionNotFound), opjournal.ArmFailed, opjournal.ReasonSessionGone},
		{"runtime gone", false, fmt.Errorf("x: %w", runtime.ErrSessionNotFound), opjournal.ArmFailed, opjournal.ReasonSessionGone},
		{"runtime unavailable", false, fmt.Errorf("x: %w", runtime.ErrRuntimeUnavailable), opjournal.ArmFailed, opjournal.ReasonProviderUnavailable},
		{"other", false, errors.New("boom"), opjournal.ArmFailed, opjournal.ReasonOther},
	} {
		t.Run(tc.name, func(t *testing.T) {
			res := Result(tc.queued, tc.err, nil)
			if res.Outcome.Arm != tc.arm || res.Outcome.Reason != tc.reason || res.LeaveOpen {
				t.Fatalf("result = %+v, want %s{%s} closed", res, tc.arm, tc.reason)
			}
		})
	}
}

// A message whose enqueue could not take the nudge queue's lock delivered and
// queued nothing and a retry may succeed: it closes failed{refused:...}.
func TestResultNudgeQueueBusyIsARefusal(t *testing.T) {
	err := fmt.Errorf("deferring submit: %w", fmt.Errorf("enqueue: %w", nudgequeue.ErrQueueBusy))
	res := Result(false, err, nil)
	if want := opjournal.RefusedReasonPrefix + RefusedNudgeQueueBusy; res.Outcome.Arm != opjournal.ArmFailed || res.Outcome.Reason != want || res.LeaveOpen {
		t.Fatalf("result = %+v, want failed{%s} closed", res, want)
	}
}

func TestResultRecordsAnUnfencedInterruptOnlyOnSuccess(t *testing.T) {
	unfenced := &session.TurnInterruptReport{Outcome: session.TurnInterruptSettled, Degradation: session.DegradationUnfencedInterrupt}
	if res := Result(false, nil, unfenced); res.Outcome.Degradation != session.DegradationUnfencedInterrupt {
		t.Fatalf("unfenced interrupt outcome = %+v", res.Outcome)
	}
	if res := Result(false, errors.New("x"), unfenced); res.Outcome.Degradation != "" {
		t.Fatalf("a failed delivery carries a degradation: %+v", res.Outcome)
	}
}
