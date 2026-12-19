package session

import (
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/beads"
)

func TestStampLastNudgeDeliveredRecordsTheDeliveryInUTC(t *testing.T) {
	front := NewStore(beads.SessionStore{Store: beads.NewMemStore()})
	id, err := front.CreateSession(CreateSpec{Title: "worker", AgentName: "rig/worker"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	at := time.Date(2026, 12, 19, 15, 4, 5, 0, time.FixedZone("CET", 3600))

	front.StampLastNudgeDelivered(id, at)

	info, err := front.Get(id)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if !info.LastNudgeDeliveredAt.Equal(at) {
		t.Fatalf("LastNudgeDeliveredAt = %v, want %v", info.LastNudgeDeliveredAt, at)
	}
}

// A nil or unbacked store, and an empty id, record nothing and do not panic.
func TestStampLastNudgeDeliveredRecordsNothingWithoutAStoreOrID(t *testing.T) {
	var unbacked *Store
	unbacked.StampLastNudgeDelivered("s-1", time.Now())
	NewStore(beads.SessionStore{}).StampLastNudgeDelivered("s-1", time.Now())

	front := NewStore(beads.SessionStore{Store: beads.NewMemStore()})
	id, err := front.CreateSession(CreateSpec{Title: "worker", AgentName: "rig/worker"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	front.StampLastNudgeDelivered("", time.Now())

	info, err := front.Get(id)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if !info.LastNudgeDeliveredAt.IsZero() {
		t.Fatalf("LastNudgeDeliveredAt = %v after a stamp with no id, want unset", info.LastNudgeDeliveredAt)
	}
}
