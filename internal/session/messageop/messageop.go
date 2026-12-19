// Package messageop maps a message delivery's legacy result onto the op
// outcome its message op closes with (DES-O0API §6.3). The API's message
// paths, the CLI's and the shared mail notify all close a message op through
// Result, so one op id closes alike on every surface.
package messageop

import (
	"context"

	"github.com/gastownhall/gascity/internal/nudgequeue"
	"github.com/gastownhall/gascity/internal/opjournal/legacyop"
	"github.com/gastownhall/gascity/internal/runtime"
	"github.com/gastownhall/gascity/internal/session"
)

// RefusedNudgeQueueBusy is the refused:<why> of a message op whose enqueue
// timed out waiting for the nudge queue's lock.
const RefusedNudgeQueueBusy = "nudge_queue_busy"

// Sentinels maps the message paths' legacy errors onto op outcomes. A session
// whose row or runtime is gone is session_gone. A delivery timeout is
// reported as context.DeadlineExceeded (or Canceled). An enqueue that could
// not take the nudge queue's lock in its budget delivered and queued nothing;
// a retry may succeed, so it is a refusal (ga-fsp5w9).
var Sentinels = legacyop.Sentinels{
	Unsupported:         []error{session.ErrTurnInterruptUnsupported},
	ConversationClosed:  []error{session.ErrSessionClosed},
	SessionGone:         []error{session.ErrSessionNotFound, runtime.ErrSessionNotFound},
	ProviderUnavailable: []error{runtime.ErrRuntimeUnavailable},
	DeliveryTimeout:     []error{context.DeadlineExceeded, context.Canceled},
	Refusals:            []legacyop.Refusal{{Err: nudgequeue.ErrQueueBusy, Why: RefusedNudgeQueueBusy}},
}

// Result is the op result of a message delivery's legacy result, its error
// mapped by Sentinels: a delivery whose interrupt the runtime accepted
// unfenced records that degradation.
func Result(queued bool, err error, interrupt *session.TurnInterruptReport) legacyop.Result {
	res := Sentinels.MessageResult(queued, err)
	if err == nil && interrupt != nil && interrupt.Degradation != "" {
		res.Outcome.Degradation = interrupt.Degradation
	}
	return res
}
