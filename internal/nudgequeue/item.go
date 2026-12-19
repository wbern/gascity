package nudgequeue

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"time"
)

// DefaultTTL is how long a queued nudge waits for delivery before it
// expires.
const DefaultTTL = 24 * time.Hour

// ItemOptions are a new queue item's optional fields.
type ItemOptions struct {
	// ID is the item's id; "" mints one (NewID).
	ID string
	// SessionID is the recipient's session bead id.
	SessionID string
	// ContinuationEpoch scopes the item to the recipient's continuation.
	ContinuationEpoch string
	// Reference names the object the item was queued for, which the queue
	// re-reads at delivery.
	Reference *Reference
}

// NewItem is a nudge for agent queued at now from source: deliverable at
// once, expiring after DefaultTTL.
func NewItem(agent, message, source string, now time.Time, opts ItemOptions) Item {
	id := opts.ID
	if id == "" {
		id = NewID()
	}
	return Item{
		ID:                id,
		Agent:             agent,
		SessionID:         opts.SessionID,
		ContinuationEpoch: opts.ContinuationEpoch,
		Source:            source,
		Message:           message,
		Reference:         opts.Reference,
		CreatedAt:         now.UTC(),
		DeliverAfter:      now.UTC(),
		ExpiresAt:         now.Add(DefaultTTL).UTC(),
	}
}

// NewID mints a queue item id: "nudge-" and 12 random hex digits, or the
// clock's nanoseconds when no randomness can be read.
func NewID() string {
	var buf [6]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("nudge-%d", time.Now().UnixNano())
	}
	return "nudge-" + hex.EncodeToString(buf[:])
}
