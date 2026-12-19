package nudgequeue

import (
	"regexp"
	"testing"
	"time"
)

func TestNewItemIsDueAtOnceAndExpiresAfterDefaultTTL(t *testing.T) {
	now := time.Date(2026, 12, 19, 14, 0, 0, 0, time.FixedZone("CET", 3600))
	ref := &Reference{Kind: "mail", ID: "m-1"}
	item := NewItem("worker-1", "You have mail", "mail", now, ItemOptions{SessionID: "s-1", ContinuationEpoch: "3", Reference: ref})

	if item.Agent != "worker-1" || item.Message != "You have mail" || item.Source != "mail" {
		t.Fatalf("item = %+v, want agent worker-1, the message and source mail", item)
	}
	if item.SessionID != "s-1" || item.ContinuationEpoch != "3" || item.Reference != ref {
		t.Fatalf("item = %+v, want the options' session, epoch and reference", item)
	}
	if !item.CreatedAt.Equal(now) || !item.DeliverAfter.Equal(now) || item.CreatedAt.Location() != time.UTC {
		t.Fatalf("created %v, deliver after %v; want now in UTC", item.CreatedAt, item.DeliverAfter)
	}
	if want := now.Add(DefaultTTL); !item.ExpiresAt.Equal(want) {
		t.Fatalf("expires %v, want %v", item.ExpiresAt, want)
	}
}

func TestNewItemMintsAnIDUnlessGivenOne(t *testing.T) {
	now := time.Now()
	if got := NewItem("a", "m", "s", now, ItemOptions{ID: "nudge-fixed"}).ID; got != "nudge-fixed" {
		t.Fatalf("id = %q, want the given id", got)
	}
	first := NewItem("a", "m", "s", now, ItemOptions{}).ID
	second := NewItem("a", "m", "s", now, ItemOptions{}).ID
	if !regexp.MustCompile(`^nudge-[0-9a-f]{12}$`).MatchString(first) {
		t.Fatalf("minted id %q, want nudge- and 12 hex digits", first)
	}
	if first == second {
		t.Fatalf("two minted ids are both %q", first)
	}
}
