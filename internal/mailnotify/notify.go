// Package mailnotify tells a mail recipient's session it has mail. It is the
// one notify path shared by the CLI and the API: it routes the notice to the
// session's conversation lane when one serves it, else records the notice as
// a message{role: notice} op keyed by the mail message and delivers it live
// to a running session or queues it with a managed wake. The caller injects
// every site-specific side effect (lane, op journal, queue, wake, poller,
// warnings) through Deps.
package mailnotify

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/gastownhall/gascity/internal/nudgequeue"
	"github.com/gastownhall/gascity/internal/opjournal"
	"github.com/gastownhall/gascity/internal/runtime/tmux"
	"github.com/gastownhall/gascity/internal/session"
	"github.com/gastownhall/gascity/internal/telemetry"
	"github.com/gastownhall/gascity/internal/worker"
)

// Principal is the principal of a mail notice on the conversation lane; its
// label is mail.
const Principal = "gc:mail"

// Source is the nudge source of a mail notice.
const Source = "mail"

// ReferenceKind is the nudge reference kind naming a mail message, which the
// queue re-reads at delivery to withdraw a notice whose message was read or
// archived meanwhile (gastownhall/gascity#5321).
const ReferenceKind = "mail"

// Policy is a mail notice's message policy: a notice delivered at the
// boundary, waking the session if needed (DES-O0API §3.1).
var Policy = opjournal.Policy{Message: opjournal.MessagePolicy{When: opjournal.WhenBoundary, Wake: opjournal.WakeIfNeeded, Role: opjournal.RoleNotice}}

// Text is the notice a mail recipient receives from sender.
func Text(sender string) string {
	return fmt.Sprintf("You have mail from %s", sender)
}

// OpKey is a mail notice's client key, the cause key mail:<message id>
// (DES-O0API §3.2): one op per message and recipient.
func OpKey(messageID string) string {
	return "mail:" + messageID
}

// RefusedError is a mail notice the op journal refused: the notice for
// messageID was not sent.
func RefusedError(messageID string) error {
	return fmt.Errorf("the op journal refused the notice for %s, so it was not sent", messageID)
}

// Target names the notice's recipient session.
type Target struct {
	// AgentKey is the recipient's queue and telemetry identity.
	AgentKey string
	// SessionID is the recipient's session bead id; "" when it has none.
	SessionID string
}

// Start is the outcome of starting a notice's op.
type Start int

const (
	// StartRun means the op started (or runs unrecorded): deliver the notice.
	StartRun Start = iota
	// StartRefused means the op journal refused the notice: nothing is sent.
	StartRefused
	// StartReplayed means an op already closed the notice with success:
	// nothing is sent again.
	StartReplayed
)

// Recording is a started notice op.
type Recording interface {
	// ID is the op's id, "" when the notice runs unrecorded. It is read
	// after Finish (or at once for a replay).
	ID() string
	// Finish closes the op from the delivery's result.
	Finish(queued bool, err error)
	// End releases the op; it runs last, after ID.
	End()
}

// Deps are a notify's site-specific side effects.
type Deps struct {
	// Lane offers the notice to the session's conversation lane. handled
	// false, with nothing written, sends the notice down the legacy path;
	// handled true returns opID and err as the notify's result. nil means no
	// lane.
	Lane func(ctx context.Context, text, messageID string) (opID string, handled bool, err error)
	// Record starts the op recording the notice. It must not return nil.
	Record func(ctx context.Context, text, messageID string) (Recording, Start)
	// StampDelivered records a live delivery at t on the recipient's
	// session, best effort.
	StampDelivered func(t time.Time)
	// Actor is the actor typing a live notice.
	Actor session.Actor
	// Observe reports whether the recipient's runtime is running.
	Observe func(ctx context.Context) (worker.LiveObservation, error)
	// Handle returns the recipient's worker handle for a live notice.
	Handle func(ctx context.Context) (worker.Handle, error)
	// NewItem builds the queue item of a notice.
	NewItem func(text string, ref *nudgequeue.Reference, now time.Time) nudgequeue.Item
	// ManagedWakeSkip names the first missing precondition of a managed wake
	// for a stopped recipient, "" when the wake can be requested.
	ManagedWakeSkip func() string
	// EnqueueThenWake queues item and requests the stopped recipient's
	// managed wake, rolling the item back when the wake fails.
	EnqueueThenWake func(ctx context.Context, item nudgequeue.Item) (session.WakeRequestOutcome, error)
	// Enqueue queues item without a wake.
	Enqueue func(ctx context.Context, item nudgequeue.Item) error
	// PokeController asks the controller to reconcile the recipient now.
	PokeController func() error
	// StartPoller starts the running recipient's queue poller; nil starts
	// none.
	StartPoller func()
	// HeldNote is appended to the warning of a notice queued for a held
	// session.
	HeldNote string
	// Warn writes one warning line about what the notice did.
	Warn func(format string, args ...any)
	// Now is the clock.
	Now func() time.Time
}

// Notify tells target it has mail from sender and returns the id of the op
// recording the notice, "" when none does. messageID is the mail message
// the notice refers to; "" for a notice with no addressable message, which
// is delivered unconditionally and recorded by no op.
//
// A lane that serves the session takes the notice (Deps.Lane). Elsewhere the
// notice's op starts (Deps.Record): a refused op sends nothing and is the
// error, a replayed op returns its id. The notice is then typed live into a
// running session not awaiting an interaction, else queued: with a managed
// wake for a stopped session that can take one, without one otherwise. The
// op closes from that result.
func Notify(ctx context.Context, deps Deps, target Target, sender, messageID string) (string, error) {
	text := Text(sender)
	if deps.Lane != nil {
		if opID, handled, err := deps.Lane(ctx, text, messageID); handled {
			if err != nil {
				return "", err
			}
			return opID, nil
		}
	}
	rec, start := deps.Record(ctx, text, messageID)
	switch start {
	case StartRefused:
		return "", RefusedError(messageID)
	case StartReplayed:
		return rec.ID(), nil
	}
	defer rec.End()
	queued, err := Deliver(ctx, deps, target, text, messageID)
	rec.Finish(queued, err)
	return rec.ID(), err
}

// Deliver is a notice's delivery past the lane and the op: it types text
// live into a running target, else queues it (with a managed wake for a
// stopped managed session), and reports whether it queued it. Deps.Lane and
// Deps.Record are not used.
func Deliver(ctx context.Context, deps Deps, target Target, text, messageID string) (queued bool, err error) {
	now := deps.Now()
	// The message id is the queued notice's re-validation reference, so the
	// queue withdraws it if the message was read or archived before delivery.
	var ref *nudgequeue.Reference
	if messageID != "" {
		ref = &nudgequeue.Reference{Kind: ReferenceKind, ID: messageID}
	}
	obs, err := deps.Observe(ctx)
	if err != nil {
		return false, err
	}
	if obs.Running && deliverLive(ctx, deps, target, text) {
		return false, nil
	}
	skipped := ""
	if !obs.Running {
		skipped = deps.ManagedWakeSkip()
	}
	if !obs.Running && skipped == "" {
		outcome, err := deps.EnqueueThenWake(ctx, deps.NewItem(text, ref, now))
		if err != nil {
			return false, err
		}
		switch outcome {
		case session.WakeHeld:
			// A held session keeps the notice queued; no poke.
			deps.Warn("queued for %s%s", target.AgentKey, deps.HeldNote)
			return true, nil
		case session.WakeNotDormant:
			deps.Warn("queued for %s; no wake was recorded because the session is not asleep (it is starting, draining, or its state is stale); it is delivered the next time the session runs", target.AgentKey)
		}
		if err := deps.PokeController(); err != nil {
			deps.Warn("warning: poke failed after managed wake: %v", err)
		}
		return true, nil
	}
	if err := deps.Enqueue(ctx, deps.NewItem(text, ref, now)); err != nil {
		return false, err
	}
	if obs.Running {
		if deps.StartPoller != nil {
			deps.StartPoller()
		}
	} else {
		deps.Warn("queued for %s but no managed wake was requested (%s); it is delivered when the session next runs", target.AgentKey, skipped)
	}
	return true, nil
}

// deliverLive types text into the running target at its next idle boundary
// and reports whether it was delivered. A session awaiting an interaction
// is not typed into: the queue delivers once the prompt is answered.
func deliverLive(ctx context.Context, deps Deps, target Target, text string) bool {
	handle, err := deps.Handle(ctx)
	if err != nil || awaitsInteraction(ctx, handle) {
		return false
	}
	result, err := handle.Nudge(ctx, deps.Actor, worker.NudgeRequest{
		Text:     text,
		Delivery: worker.NudgeDeliveryWaitIdle,
		Source:   Source,
		Wake:     worker.NudgeWakeLiveOnly,
	})
	// The submit Enter can be delivered and the composer drained with only
	// the busy-indicator observation timing out. Delivery is proven either
	// way, so this must not fall through to the queue and duplicate the
	// notice.
	if (err != nil || !result.Delivered) && !errors.Is(err, tmux.ErrNudgeSubmitDeliveredUnobserved) {
		return false
	}
	telemetry.RecordNudge(ctx, target.AgentKey, nil)
	deps.StampDelivered(deps.Now())
	return true
}

// awaitsInteraction reports whether handle's session is waiting on a
// pending interaction. A look that fails reads as none: the delivery looks
// again before it types.
func awaitsInteraction(ctx context.Context, handle worker.Handle) bool {
	pending, err := handle.Pending(ctx)
	return err == nil && pending != nil
}
