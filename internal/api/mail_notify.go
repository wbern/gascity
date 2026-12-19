package api

import (
	"context"
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/mail"
	"github.com/gastownhall/gascity/internal/mailnotify"
	"github.com/gastownhall/gascity/internal/nudgequeue"
	"github.com/gastownhall/gascity/internal/opjournal"
	"github.com/gastownhall/gascity/internal/opjournal/legacyop"
	"github.com/gastownhall/gascity/internal/reconcilekey"
	"github.com/gastownhall/gascity/internal/session"
	"github.com/gastownhall/gascity/internal/worker"
)

// errMailNotifyNoSession is a notify whose recipient names no session that
// can take a turn, such as a configured agent with no session of its own.
var errMailNotifyNoSession = errors.New("the recipient has no session to notify")

// errMailNotifyNoNoticeQueue is a notice to queue on a city whose nudge queue
// cannot take one (NoticeQueue).
var errMailNotifyNoNoticeQueue = errors.New("the city's nudge queue cannot take a queued notice")

// mailNotifyOutcome is what a mail request's notify did, for its response.
type mailNotifyOutcome struct {
	notified bool
	opIDs    []string
	err      string
}

// result is the outcome on the response's wire.
func (o mailNotifyOutcome) result() MailNotifyResult {
	return MailNotifyResult{Notified: o.notified, NotifyOpIDs: o.opIDs, NotifyError: o.err}
}

// sendMailDeduped sends a message through mp, deduplicated under key when
// key is set, as gc mail send --dedup sends it: a provider that cannot
// deduplicate (mail.DedupSender) sends it plainly, with a warning logged.
// suppressed reports a send dedup skipped; msg is then the earlier message.
func sendMailDeduped(mp mail.Provider, from, to, subject, body, key string) (msg mail.Message, suppressed bool, err error) {
	if key == "" {
		msg, err = mp.Send(from, to, subject, body)
		return msg, false, err
	}
	ds, ok := mp.(mail.DedupSender)
	if !ok {
		log.Printf("gc api: mail provider does not support dedup; sending to %q without dedup key %q", to, key)
		msg, err = mp.Send(from, to, subject, body)
		return msg, false, err
	}
	return ds.SendDeduped(from, to, subject, body, key)
}

// notifyMail runs a mail request's notify when it asked for one: the API's
// gc mail send --notify and gc mail reply --notify. recipient is the stored
// message's recipient and sender its sender. An operator recipient is never
// notified, as the CLI never notifies human. A notify that fails does not
// fail the request, since the message is already stored: its error is
// logged and reported in the outcome, as the CLI warns and exits 0.
func (s *Server) notifyMail(ctx context.Context, requested bool, recipient, sender, messageID string) mailNotifyOutcome {
	recipient = strings.TrimSpace(recipient)
	if !requested || slices.Contains(operatorMailIdentities(), recipient) {
		return mailNotifyOutcome{}
	}
	opID, err := s.notifyMailRecipient(ctx, recipient, sender, messageID)
	if err != nil {
		log.Printf("gc api: mail %s was sent, but notifying %q failed: %v", messageID, recipient, err)
		return mailNotifyOutcome{err: err.Error()}
	}
	out := mailNotifyOutcome{notified: true}
	if opID != "" {
		out.opIDs = []string{opID}
	}
	return out
}

// notifyMailRecipient tells recipient's session it has mail messageID from
// sender, through the notify path the CLI shares (mailnotify.Notify), and
// returns the id of the op that records the notice, "" when none does. A
// configured named session that does not exist yet is materialized, as the
// CLI's notify materializes it. The API's side effects:
//
//   - a city whose lane host executes message proposes a lane notice from
//     gc:mail caused by the message (proposeLaneNotice), as every API notice
//     under lane authority is proposed;
//   - otherwise the notice is recorded under the ops.content gate as a
//     message{role: notice} op keyed mail:<message id> and delivered live at
//     the running session's next idle boundary, or queued on the city's
//     nudge queue (NoticeQueue) with the session's managed wake, never over
//     an operator's hold, and a controller poke; the dispatcher is woken
//     after every enqueue (NudgeDispatcherWaker).
//
// A queued notice refers to the message, so reading or archiving the message
// first withdraws it.
func (s *Server) notifyMailRecipient(ctx context.Context, recipient, sender, messageID string) (string, error) {
	store := s.state.Stores().Sessions()
	if store == (beads.SessionStore{}) {
		return "", errMailNoBeadStore
	}
	id, err := s.resolveSessionTargetIDWithContext(ctx, store, recipient, apiSessionResolveOptions{materialize: true})
	if errors.Is(err, session.ErrSessionNotFound) {
		return "", errMailNotifyNoSession
	}
	if err != nil {
		return "", err
	}
	front := session.NewStore(store)
	info, err := front.Get(id)
	if err != nil {
		return "", fmt.Errorf("reading session %s: %w", id, err)
	}
	n := &apiMailNotice{s: s, store: store, front: front, info: info}
	return mailnotify.Notify(ctx, n.deps(), n.target(), sender, messageID)
}

// apiMailNotice is one mail notice's API side effects on session info.
type apiMailNotice struct {
	s     *Server
	store beads.SessionStore
	front *session.Store
	info  session.Info

	handle    worker.Handle
	handleErr error
	resolved  bool
}

// target is the notice's recipient: the session's alias, else its id, keys
// its queue items, as a deferred submit's do.
func (n *apiMailNotice) target() mailnotify.Target {
	key := strings.TrimSpace(n.info.Alias)
	if key == "" {
		key = n.info.ID
	}
	return mailnotify.Target{AgentKey: key, SessionID: n.info.ID}
}

// workerHandle resolves the session's worker handle once.
func (n *apiMailNotice) workerHandle() (worker.Handle, error) {
	if !n.resolved {
		n.handle, n.handleErr = n.s.workerHandleForSession(n.store, n.info.ID)
		n.resolved = true
	}
	return n.handle, n.handleErr
}

// deps are the notice's mailnotify.Deps.
func (n *apiMailNotice) deps() mailnotify.Deps {
	id := n.info.ID
	target := n.target()
	queue, canQueue := n.s.state.NudgeQueue().(NoticeQueue)
	wakeDispatcher := func() {
		if w, ok := n.s.state.(NudgeDispatcherWaker); ok {
			w.WakeNudgeDispatcher()
		}
	}
	return mailnotify.Deps{
		Lane: func(_ context.Context, text, messageID string) (string, bool, error) {
			if !n.s.laneExecutes(opjournal.KindMessage) {
				return "", false, nil
			}
			op, err := n.s.proposeLaneNotice(id, mailnotify.Principal, messageID, text)
			if err != nil {
				return "", true, err
			}
			return op.ID, true, nil
		},
		Record: func(_ context.Context, text, messageID string) (mailnotify.Recording, mailnotify.Start) {
			return n.s.startMailNoticeOp(id, text, messageID)
		},
		StampDelivered: func(t time.Time) { n.front.StampLastNudgeDelivered(id, t) },
		Actor:          n.s.actor(session.ActorBackground),
		Observe: func(ctx context.Context) (worker.LiveObservation, error) {
			handle, err := n.workerHandle()
			if err != nil {
				return worker.LiveObservation{}, err
			}
			return handle.LiveObservation(ctx)
		},
		Handle: func(context.Context) (worker.Handle, error) { return n.workerHandle() },
		NewItem: func(text string, ref *nudgequeue.Reference, now time.Time) nudgequeue.Item {
			return nudgequeue.NewItem(target.AgentKey, text, mailnotify.Source, now, nudgequeue.ItemOptions{
				SessionID:         id,
				ContinuationEpoch: strings.TrimSpace(n.info.ContinuationEpoch),
				Reference:         ref,
			})
		},
		// The API runs under the city's controller and the session has a
		// row, so a stopped session can always take a managed wake.
		ManagedWakeSkip: func() string { return "" },
		EnqueueThenWake: func(_ context.Context, item nudgequeue.Item) (session.WakeRequestOutcome, error) {
			if !canQueue {
				return 0, errMailNotifyNoNoticeQueue
			}
			outcome, err := session.EnqueueThenWake(item, queue.Enqueue,
				func() (session.WakeRequestOutcome, error) {
					return n.front.RequestWakeUnlessHeld(id, false, time.Now().UTC())
				},
				queue.Rollback,
			)
			if err == nil {
				wakeDispatcher()
			}
			return outcome, err
		},
		Enqueue: func(_ context.Context, item nudgequeue.Item) error {
			if !canQueue {
				return errMailNotifyNoNoticeQueue
			}
			if err := queue.Enqueue(item); err != nil {
				return err
			}
			wakeDispatcher()
			return nil
		},
		PokeController: func() error {
			n.s.state.Enqueue(reconcilekey.Session(id))
			return nil
		},
		HeldNote: " (an operator or a wait holds the session; it is delivered the next time the session runs)",
		Warn: func(format string, args ...any) {
			log.Printf("gc api: mail notify: "+format, args...)
		},
		Now: time.Now,
	}
}

// startMailNoticeOp records a mail notice to session conv as an operator
// message{role: notice} op keyed by its message (mailnotify.OpKey, causation
// the message id) under the ops.content gate. An op already closed with
// success replays: the notice is not sent again. A refusal (busy, a reused
// key, or a journal require cannot write) sends nothing and is logged.
func (s *Server) startMailNoticeOp(conv, text, messageID string) (mailnotify.Recording, mailnotify.Start) {
	if s.ops == nil {
		return apiMailNoticeRecording{}, mailnotify.StartRun
	}
	adm, err := s.ops.content.Admit(legacyop.Request{
		Conversation: conv,
		Principal:    legacyop.PrincipalOperator,
		Actor:        opjournal.ActorOperator,
		Key:          mailnotify.OpKey(messageID),
		Payload:      text,
		Causation:    messageID,
		Kind:         opjournal.KindMessage,
		Policy:       mailnotify.Policy,
	})
	if err != nil {
		log.Printf("gc api: mail notify: recording the notice for %s refused: %v", messageID, err)
		return apiMailNoticeRecording{}, mailnotify.StartRefused
	}
	if adm.Recorded {
		s.ops.healthy(legacyop.StageOpen, legacyop.StagePropose)
	}
	if adm.Decision != legacyop.Replay {
		return apiMailNoticeRecording{s: s, adm: adm}, mailnotify.StartRun
	}
	if arm, reason := adm.Op.Outcome.Effective(); arm != opjournal.ArmSucceeded {
		log.Printf("gc api: mail notify: the notice for %s already ran and closed %s{%s}; it is not sent again", messageID, arm, reason)
		return apiMailNoticeRecording{}, mailnotify.StartRefused
	}
	return apiMailNoticeRecording{s: s, adm: adm}, mailnotify.StartReplayed
}

// apiMailNoticeRecording is a mail notice's API op as a mailnotify.Recording.
// The zero value runs unrecorded.
type apiMailNoticeRecording struct {
	s   *Server
	adm *legacyop.Admission
}

// ID is the op's id, "" when the notice runs unrecorded.
func (r apiMailNoticeRecording) ID() string {
	if r.adm == nil || (!r.adm.Recorded && r.adm.Decision != legacyop.Replay) {
		return ""
	}
	return r.adm.Op.ID
}

// Finish closes the op from the delivery's result.
func (r apiMailNoticeRecording) Finish(queued bool, err error) {
	if r.adm == nil {
		return
	}
	r.s.finishMessageOp(r.adm, MessageOpResult(queued, err, nil))
}

// End leaves an op that Finish never closed (a delivery that panicked) open
// and releases its in-flight entry, so the sweeper or a retry settles it. It
// does nothing after Finish.
func (r apiMailNoticeRecording) End() {
	if r.adm == nil {
		return
	}
	r.adm.Finish(legacyop.Result{Outcome: opjournal.Outcome{Arm: opjournal.ArmFailed, Reason: opjournal.ReasonOther}, LeaveOpen: true})
}
