package session

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/gastownhall/gascity/internal/nudgequeue"
)

// queueCalls records what EnqueueThenWake did, in order.
type queueCalls struct {
	steps    []string
	reason   string
	enqErr   error
	wakeErr  error
	rollErr  error
	outcome  WakeRequestOutcome
	enqueued nudgequeue.Item
}

func (c *queueCalls) run(item nudgequeue.Item) (WakeRequestOutcome, error) {
	return EnqueueThenWake(item,
		func(item nudgequeue.Item) error {
			c.steps = append(c.steps, "enqueue")
			c.enqueued = item
			return c.enqErr
		},
		func() (WakeRequestOutcome, error) {
			c.steps = append(c.steps, "wake")
			return c.outcome, c.wakeErr
		},
		func(_ nudgequeue.Item, reason string) error {
			c.steps = append(c.steps, "rollback")
			c.reason = reason
			return c.rollErr
		},
	)
}

func TestEnqueueThenWakeQueuesThenWakes(t *testing.T) {
	c := &queueCalls{outcome: WakeHeld}
	outcome, err := c.run(nudgequeue.Item{ID: "n-1"})
	if err != nil || outcome != WakeHeld {
		t.Fatalf("outcome, err = %v, %v; want the wake's outcome", outcome, err)
	}
	if got := strings.Join(c.steps, ","); got != "enqueue,wake" || c.enqueued.ID != "n-1" {
		t.Fatalf("steps %q enqueued %q; want n-1 queued, then the wake", got, c.enqueued.ID)
	}
}

func TestEnqueueThenWakeRequestsNoWakeWhenTheEnqueueFails(t *testing.T) {
	c := &queueCalls{enqErr: errors.New("queue down")}
	if _, err := c.run(nudgequeue.Item{ID: "n-1"}); !errors.Is(err, c.enqErr) {
		t.Fatalf("err = %v, want the enqueue's", err)
	}
	if got := strings.Join(c.steps, ","); got != "enqueue" {
		t.Fatalf("steps %q, want only the enqueue", got)
	}
}

func TestEnqueueThenWakeRollsBackWhenTheWakeFails(t *testing.T) {
	c := &queueCalls{wakeErr: errors.New("wake refused")}
	if _, err := c.run(nudgequeue.Item{ID: "n-1"}); !errors.Is(err, c.wakeErr) {
		t.Fatalf("err = %v, want the wake's", err)
	}
	if got := strings.Join(c.steps, ","); got != "enqueue,wake,rollback" {
		t.Fatalf("steps %q, want the rollback after the wake", got)
	}
	if c.reason != "managed wake failed: wake refused" {
		t.Fatalf("rollback reason %q, want the wake's error named", c.reason)
	}
}

func TestEnqueueThenWakeNamesAFailedRollback(t *testing.T) {
	c := &queueCalls{wakeErr: errors.New("wake refused"), rollErr: fmt.Errorf("locking: %w", nudgequeue.ErrQueueBusy)}
	_, err := c.run(nudgequeue.Item{ID: "n-1"})
	if !errors.Is(err, c.wakeErr) || !strings.Contains(err.Error(), nudgequeue.ErrQueueBusy.Error()) {
		t.Fatalf("err = %v, want the wake's error with the rollback's named", err)
	}
}

// A managed wake that fails, followed by a rollback that fails, reports both,
// but only the wake's error is the outcome: a busy rollback must not make the
// op read as "nothing was queued" while the nudge is still queued.
func TestWakeRollbackErrorKeepsTheWakeOutcome(t *testing.T) {
	wakeErr := errors.New("wake refused")
	rollbackErr := fmt.Errorf("locking: %w", nudgequeue.ErrQueueBusy)
	err := WakeRollbackError("n-1", wakeErr, rollbackErr)
	if !errors.Is(err, wakeErr) {
		t.Fatalf("err = %v, want it to wrap the wake error", err)
	}
	if errors.Is(err, nudgequeue.ErrQueueBusy) {
		t.Fatalf("err = %v wraps ErrQueueBusy, which classifies the op as refused:nudge_queue_busy", err)
	}
	if !strings.Contains(err.Error(), "n-1") || !strings.Contains(err.Error(), nudgequeue.ErrQueueBusy.Error()) {
		t.Fatalf("err = %q, want the rollback failure named", err)
	}
}
