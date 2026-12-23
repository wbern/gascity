package session

import (
	"errors"
	"fmt"

	"github.com/gastownhall/gascity/internal/nudgequeue"
)

// EnqueueThenWake queues item for a managed session that is not running and
// then requests the wake that gets the session to drain it (a wake request
// such as Store.RequestWakeUnlessHeld). An enqueue that fails is the error,
// with nothing queued and no wake requested. A wake that fails rolls the
// item back, under a reason naming the wake's error, and is the error; a
// rollback that fails too is named in it (WakeRollbackError).
func EnqueueThenWake(
	item nudgequeue.Item,
	enqueue func(nudgequeue.Item) error,
	wake func() (WakeRequestOutcome, error),
	rollback func(item nudgequeue.Item, reason string) error,
) (WakeRequestOutcome, error) {
	if err := enqueue(item); err != nil {
		return 0, err
	}
	outcome, err := wake()
	if err != nil {
		if rollbackErr := rollback(item, "managed wake failed: "+err.Error()); rollbackErr != nil {
			return 0, WakeRollbackError(item.ID, err, rollbackErr)
		}
		return 0, err
	}
	return outcome, nil
}

// WakeRollbackError reports a managed wake that failed and the rollback of
// its queued item that failed too. Only the wake's error is wrapped, so it
// alone classifies the op: the rollback's (a busy queue lock, say) is named
// in the text but must not make the op read as "nothing was queued" while
// the item it failed to roll back is still queued.
func WakeRollbackError(itemID string, wakeErr, rollbackErr error) error {
	return errors.Join(wakeErr, fmt.Errorf("rolling back queued nudge %q after managed wake failure: %s", itemID, rollbackErr.Error()))
}
