package mailnotify

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/nudgequeue"
	"github.com/gastownhall/gascity/internal/runtime/tmux"
	"github.com/gastownhall/gascity/internal/session"
	"github.com/gastownhall/gascity/internal/worker"
)

// fakeHandle is a worker.Handle answering only the calls a notice makes.
type fakeHandle struct {
	worker.Handle
	pending  *worker.PendingInteraction
	result   worker.NudgeResult
	err      error
	requests []worker.NudgeRequest
}

func (h *fakeHandle) Pending(context.Context) (*worker.PendingInteraction, error) {
	return h.pending, nil
}

func (h *fakeHandle) Nudge(_ context.Context, _ session.Actor, req worker.NudgeRequest) (worker.NudgeResult, error) {
	h.requests = append(h.requests, req)
	return h.result, h.err
}

// fakeRecording records how the notice's op closed.
type fakeRecording struct {
	id       string
	finished bool
	queued   bool
	err      error
	ended    bool
}

func (r *fakeRecording) ID() string { return r.id }

func (r *fakeRecording) Finish(queued bool, err error) {
	r.finished, r.queued, r.err = true, queued, err
}

func (r *fakeRecording) End() { r.ended = true }

// harness is a notice's Deps over fakes, with what each hook saw.
type harness struct {
	running   bool
	observe   error
	handle    *fakeHandle
	handleErr error
	skip      string
	wake      session.WakeRequestOutcome
	wakeErr   error
	enqErr    error
	pokeErr   error
	start     Start

	rec      *fakeRecording
	wakeQ    []nudgequeue.Item
	plainQ   []nudgequeue.Item
	pokes    int
	pollers  int
	stamps   []time.Time
	warnings []string
}

var now = time.Date(2026, 12, 19, 11, 0, 0, 0, time.UTC)

func newHarness() *harness {
	return &harness{handle: &fakeHandle{result: worker.NudgeResult{Delivered: true}}, wake: session.WakeRecorded, rec: &fakeRecording{id: "op-1"}}
}

func (h *harness) deps() Deps {
	return Deps{
		Record: func(context.Context, string, string) (Recording, Start) { return h.rec, h.start },
		Observe: func(context.Context) (worker.LiveObservation, error) {
			return worker.LiveObservation{Running: h.running}, h.observe
		},
		Handle:         func(context.Context) (worker.Handle, error) { return h.handle, h.handleErr },
		StampDelivered: func(t time.Time) { h.stamps = append(h.stamps, t) },
		NewItem: func(text string, ref *nudgequeue.Reference, at time.Time) nudgequeue.Item {
			return nudgequeue.Item{Message: text, Source: Source, Reference: ref, CreatedAt: at}
		},
		ManagedWakeSkip: func() string { return h.skip },
		EnqueueThenWake: func(_ context.Context, item nudgequeue.Item) (session.WakeRequestOutcome, error) {
			if h.wakeErr != nil {
				return 0, h.wakeErr
			}
			h.wakeQ = append(h.wakeQ, item)
			return h.wake, nil
		},
		Enqueue: func(_ context.Context, item nudgequeue.Item) error {
			if h.enqErr != nil {
				return h.enqErr
			}
			h.plainQ = append(h.plainQ, item)
			return nil
		},
		PokeController: func() error { h.pokes++; return h.pokeErr },
		StartPoller:    func() { h.pollers++ },
		HeldNote:       " (held)",
		Warn:           func(format string, args ...any) { h.warnings = append(h.warnings, fmt.Sprintf(format, args...)) },
		Now:            func() time.Time { return now },
	}
}

var target = Target{AgentKey: "rig/worker", SessionID: "s-1"}

func TestTextAndOpKey(t *testing.T) {
	if got := Text("alice"); got != "You have mail from alice" {
		t.Errorf("Text = %q", got)
	}
	if got := OpKey("m-1"); got != "mail:m-1" {
		t.Errorf("OpKey = %q", got)
	}
}

func TestNotifyLaneTakesNotice(t *testing.T) {
	h := newHarness()
	deps := h.deps()
	var gotText, gotID string
	deps.Lane = func(_ context.Context, text, messageID string) (string, bool, error) {
		gotText, gotID = text, messageID
		return "lane-op", true, nil
	}
	deps.Record = func(context.Context, string, string) (Recording, Start) {
		t.Fatal("Record called for a notice the lane took")
		return nil, StartRun
	}
	id, err := Notify(context.Background(), deps, target, "alice", "m-1")
	if err != nil || id != "lane-op" {
		t.Fatalf("Notify = (%q, %v), want (lane-op, nil)", id, err)
	}
	if gotText != "You have mail from alice" || gotID != "m-1" {
		t.Errorf("lane got (%q, %q)", gotText, gotID)
	}
}

func TestNotifyLaneRefusalIsTheError(t *testing.T) {
	h := newHarness()
	deps := h.deps()
	refused := errors.New("lane refused")
	deps.Lane = func(context.Context, string, string) (string, bool, error) { return "ignored", true, refused }
	id, err := Notify(context.Background(), deps, target, "alice", "m-1")
	if !errors.Is(err, refused) || id != "" {
		t.Fatalf("Notify = (%q, %v), want (\"\", lane refused)", id, err)
	}
	if h.rec.finished || len(h.wakeQ)+len(h.plainQ) != 0 {
		t.Errorf("a refused lane notice was recorded or queued")
	}
}

func TestNotifyUnhandledLaneTakesLegacyPath(t *testing.T) {
	h := newHarness()
	h.running = true
	deps := h.deps()
	deps.Lane = func(context.Context, string, string) (string, bool, error) {
		return "", false, errors.New("ignored when unhandled")
	}
	id, err := Notify(context.Background(), deps, target, "alice", "m-1")
	if err != nil || id != "op-1" {
		t.Fatalf("Notify = (%q, %v), want (op-1, nil)", id, err)
	}
	if len(h.handle.requests) != 1 {
		t.Errorf("live nudges = %d, want 1", len(h.handle.requests))
	}
}

func TestNotifyRefusedOpSendsNothing(t *testing.T) {
	h := newHarness()
	h.running = true
	h.start = StartRefused
	id, err := Notify(context.Background(), h.deps(), target, "alice", "m-1")
	if err == nil || err.Error() != RefusedError("m-1").Error() || id != "" {
		t.Fatalf("Notify = (%q, %v), want refusal", id, err)
	}
	if len(h.handle.requests) != 0 || h.rec.ended {
		t.Errorf("a refused notice was delivered or its op ended")
	}
}

func TestNotifyReplayedOpSendsNothing(t *testing.T) {
	h := newHarness()
	h.running = true
	h.start = StartReplayed
	id, err := Notify(context.Background(), h.deps(), target, "alice", "m-1")
	if err != nil || id != "op-1" {
		t.Fatalf("Notify = (%q, %v), want (op-1, nil)", id, err)
	}
	if len(h.handle.requests) != 0 || h.rec.finished {
		t.Errorf("a replayed notice was delivered again")
	}
}

func TestNotifyLiveDelivery(t *testing.T) {
	h := newHarness()
	h.running = true
	id, err := Notify(context.Background(), h.deps(), target, "alice", "m-1")
	if err != nil || id != "op-1" {
		t.Fatalf("Notify = (%q, %v), want (op-1, nil)", id, err)
	}
	want := worker.NudgeRequest{Text: "You have mail from alice", Delivery: worker.NudgeDeliveryWaitIdle, Source: "mail", Wake: worker.NudgeWakeLiveOnly}
	if len(h.handle.requests) != 1 || h.handle.requests[0] != want {
		t.Fatalf("live nudges = %+v, want [%+v]", h.handle.requests, want)
	}
	if !h.rec.finished || h.rec.queued || h.rec.err != nil || !h.rec.ended {
		t.Errorf("op = %+v, want finished unqueued and ended", h.rec)
	}
	if len(h.stamps) != 1 || !h.stamps[0].Equal(now) {
		t.Errorf("stamps = %v, want [%v]", h.stamps, now)
	}
	if len(h.wakeQ)+len(h.plainQ) != 0 {
		t.Errorf("a delivered notice was also queued")
	}
}

func TestDeliverUnobservedSubmitCountsAsDelivered(t *testing.T) {
	h := newHarness()
	h.running = true
	h.handle.result = worker.NudgeResult{}
	h.handle.err = fmt.Errorf("observing: %w", tmux.ErrNudgeSubmitDeliveredUnobserved)
	queued, err := Deliver(context.Background(), h.deps(), target, Text("alice"), "m-1")
	if err != nil || queued {
		t.Fatalf("Deliver = (%v, %v), want (false, nil)", queued, err)
	}
	if len(h.plainQ) != 0 || len(h.stamps) != 1 {
		t.Errorf("queue = %d, stamps = %d; want 0 and 1", len(h.plainQ), len(h.stamps))
	}
}

func TestDeliverRunningFallsBackToQueue(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(*harness)
	}{
		{"pending interaction", func(h *harness) { h.handle.pending = &worker.PendingInteraction{Kind: "approval"} }},
		{"handle error", func(h *harness) { h.handleErr = errors.New("no handle") }},
		{"undelivered", func(h *harness) { h.handle.result = worker.NudgeResult{} }},
		{"nudge error", func(h *harness) { h.handle.result, h.handle.err = worker.NudgeResult{}, errors.New("boom") }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness()
			h.running = true
			tc.setup(h)
			queued, err := Deliver(context.Background(), h.deps(), target, Text("alice"), "m-1")
			if err != nil || !queued {
				t.Fatalf("Deliver = (%v, %v), want (true, nil)", queued, err)
			}
			if len(h.plainQ) != 1 || len(h.wakeQ) != 0 || h.pollers != 1 || len(h.warnings) != 0 || len(h.stamps) != 0 {
				t.Fatalf("plain=%d wake=%d pollers=%d warnings=%v stamps=%d", len(h.plainQ), len(h.wakeQ), h.pollers, h.warnings, len(h.stamps))
			}
			ref := h.plainQ[0].Reference
			if ref == nil || ref.Kind != "mail" || ref.ID != "m-1" {
				t.Errorf("reference = %+v, want mail/m-1", ref)
			}
		})
	}
}

func TestDeliverWithoutMessageCarriesNoReference(t *testing.T) {
	h := newHarness()
	h.running = true
	h.handle.pending = &worker.PendingInteraction{}
	if _, err := Deliver(context.Background(), h.deps(), target, Text("human"), ""); err != nil {
		t.Fatal(err)
	}
	if len(h.plainQ) != 1 || h.plainQ[0].Reference != nil {
		t.Fatalf("queued = %+v, want one item with no reference", h.plainQ)
	}
}

func TestDeliverStoppedRequestsManagedWake(t *testing.T) {
	for _, tc := range []struct {
		name      string
		wake      session.WakeRequestOutcome
		pokeErr   error
		wantPokes int
		wantWarn  string
	}{
		{"recorded", session.WakeRecorded, nil, 1, ""},
		{"held", session.WakeHeld, nil, 0, "queued for rig/worker (held)"},
		{"not dormant", session.WakeNotDormant, nil, 1, "queued for rig/worker; no wake was recorded because the session is not asleep"},
		{"poke fails", session.WakeRecorded, errors.New("down"), 1, "warning: poke failed after managed wake: down"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness()
			h.wake, h.pokeErr = tc.wake, tc.pokeErr
			queued, err := Deliver(context.Background(), h.deps(), target, Text("alice"), "m-1")
			if err != nil || !queued {
				t.Fatalf("Deliver = (%v, %v), want (true, nil)", queued, err)
			}
			if len(h.wakeQ) != 1 || len(h.plainQ) != 0 || h.pokes != tc.wantPokes || h.pollers != 0 {
				t.Fatalf("wake=%d plain=%d pokes=%d pollers=%d", len(h.wakeQ), len(h.plainQ), h.pokes, h.pollers)
			}
			if !h.wakeQ[0].CreatedAt.Equal(now) {
				t.Errorf("item created at %v, want %v", h.wakeQ[0].CreatedAt, now)
			}
			switch {
			case tc.wantWarn == "" && len(h.warnings) != 0:
				t.Errorf("warnings = %v, want none", h.warnings)
			case tc.wantWarn != "" && (len(h.warnings) != 1 || !strings.HasPrefix(h.warnings[0], tc.wantWarn)):
				t.Errorf("warnings = %v, want one starting %q", h.warnings, tc.wantWarn)
			}
		})
	}
}

func TestDeliverStoppedWithoutManagedWakeQueuesAndWarns(t *testing.T) {
	h := newHarness()
	h.skip = "no controller"
	queued, err := Deliver(context.Background(), h.deps(), target, Text("alice"), "m-1")
	if err != nil || !queued {
		t.Fatalf("Deliver = (%v, %v), want (true, nil)", queued, err)
	}
	want := "queued for rig/worker but no managed wake was requested (no controller); it is delivered when the session next runs"
	if len(h.plainQ) != 1 || h.pollers != 0 || len(h.warnings) != 1 || h.warnings[0] != want {
		t.Fatalf("plain=%d pollers=%d warnings=%v", len(h.plainQ), h.pollers, h.warnings)
	}
}

func TestNotifyFailuresCloseTheOp(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(*harness)
	}{
		{"observe", func(h *harness) { h.observe = errors.New("observe failed") }},
		{"managed wake", func(h *harness) { h.wakeErr = errors.New("wake failed") }},
		{"enqueue", func(h *harness) { h.skip, h.enqErr = "no controller", errors.New("queue busy") }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness()
			tc.setup(h)
			id, err := Notify(context.Background(), h.deps(), target, "alice", "m-1")
			if err == nil || id != "op-1" {
				t.Fatalf("Notify = (%q, %v), want (op-1, error)", id, err)
			}
			if !h.rec.finished || h.rec.queued || !errors.Is(h.rec.err, err) || !h.rec.ended {
				t.Errorf("op = %+v, want finished unqueued with the error and ended", h.rec)
			}
		})
	}
}
