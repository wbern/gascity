package main

import (
	"fmt"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/beads"
)

// orphanListRecorder records the closed wisp-tier listings the orphan reaper
// issues, and the IDs each returned, so tests can pin that the listing is
// bounded and never surfaces rows newer than the cutoff (gci-dnzgtd).
type orphanListRecorder struct {
	*gcTestStore
	queries  []beads.ListQuery
	returned [][]string
}

func (s *orphanListRecorder) List(query beads.ListQuery) ([]beads.Bead, error) {
	items, err := s.gcTestStore.List(query)
	if query.Status == "closed" && query.TierMode == beads.TierWisps && query.Type == "" && len(query.Metadata) == 0 {
		s.queries = append(s.queries, query)
		ids := make([]string, 0, len(items))
		for _, b := range items {
			ids = append(ids, b.ID)
		}
		s.returned = append(s.returned, ids)
	}
	return items, err
}

func withReapOrphanScanCap(t *testing.T, scanCap int) {
	t.Helper()
	prev := wispGCReapOrphanScanCap
	wispGCReapOrphanScanCap = scanCap
	t.Cleanup(func() { wispGCReapOrphanScanCap = prev })
}

// orphanBacklog builds n aged closed orphan wisps whose root is gone, oldest
// first, and m recent ones created after cutoff.
func orphanBacklog(now time.Time, aged, recent int) []beads.Bead {
	out := make([]beads.Bead, 0, aged+recent)
	for i := 0; i < aged; i++ {
		out = append(out, makeGCOrphanWisp(fmt.Sprintf("aged-%03d", i), now.Add(-48*time.Hour+time.Duration(i)*time.Minute), "ghost-root"))
	}
	for i := 0; i < recent; i++ {
		out = append(out, makeGCOrphanWisp(fmt.Sprintf("recent-%03d", i), now.Add(-time.Duration(i+1)*time.Minute), "ghost-root"))
	}
	return out
}

// A large closed set is read through one bounded, cutoff-filtered, oldest-first
// listing — never one unbounded List of every closed wisp row.
func TestWispGC_ReapOrphanListingIsBoundedByCutoffAndScanCap(t *testing.T) {
	withReapOrphansEnforced(t, true)
	now := time.Now()
	cutoff := now.Add(-time.Hour)
	store := &orphanListRecorder{gcTestStore: newGCStore(orphanBacklog(now, 50, 5))}

	reaped, next, err := reapOrphanedClosedWisps(store, cutoff, 3, 10, nil)
	if err != nil {
		t.Fatalf("reapOrphanedClosedWisps: %v", err)
	}
	if reaped != 3 {
		t.Fatalf("reaped = %d, want the batch cap 3", reaped)
	}
	if len(store.queries) != 1 {
		t.Fatalf("closed wisp-tier listings = %d, want exactly 1", len(store.queries))
	}
	q := store.queries[0]
	if q.Limit != 10 {
		t.Fatalf("listing Limit = %d, want the scan cap 10 (an unbounded read is the bug)", q.Limit)
	}
	if !q.CreatedBefore.Equal(cutoff) {
		t.Fatalf("listing CreatedBefore = %v, want the cutoff %v", q.CreatedBefore, cutoff)
	}
	if q.Sort != beads.SortCreatedAsc {
		t.Fatalf("listing Sort = %q, want oldest first", q.Sort)
	}
	if got := len(store.returned[0]); got > 10 {
		t.Fatalf("listing returned %d rows, want at most 10", got)
	}
	assertDeletedIDs(t, store.deletedIDs, "aged-000", "aged-001", "aged-002")
	if next == nil || next.ID != "aged-002" {
		t.Fatalf("next cursor = %+v, want resume after aged-002", next)
	}
}

// The production arm (runOrphanArm, dry-run default) reads through the same
// bounded listing.
func TestWispGC_ReapOrphanArmUsesScanCap(t *testing.T) {
	withReapOrphansEnforced(t, false)
	withReapOrphanScanCap(t, 7)
	now := time.Now()
	store := &orphanListRecorder{gcTestStore: newGCStore(orphanBacklog(now, 20, 0))}

	m := newWispGC(time.Minute, time.Hour, 0).(*memoryWispGC)
	if _, err := m.runOrphanArm(store, now.Add(-time.Hour)); err != nil {
		t.Fatalf("runOrphanArm: %v", err)
	}
	if len(store.queries) != 1 || store.queries[0].Limit != 7 || len(store.returned[0]) != 7 {
		t.Fatalf("queries = %+v returned = %v, want one listing bounded to 7", store.queries, store.returned)
	}
	if m.orphanReapCursor == nil || m.orphanReapCursor.ID != "aged-006" {
		t.Fatalf("orphanReapCursor = %+v, want resume after aged-006", m.orphanReapCursor)
	}
}

// Rows closed after the cutoff are never listed and never reaped, across a
// full drain.
func TestWispGC_ReapOrphanNeverListsOrReapsRowsNewerThanCutoff(t *testing.T) {
	withReapOrphansEnforced(t, true)
	now := time.Now()
	cutoff := now.Add(-time.Hour)
	store := &orphanListRecorder{gcTestStore: newGCStore(orphanBacklog(now, 8, 6))}

	var cursor *beads.SeekBoundary
	for sweep := 0; sweep < 10; sweep++ {
		_, next, err := reapOrphanedClosedWisps(store, cutoff, 2, 4, cursor)
		if err != nil {
			t.Fatalf("sweep %d: %v", sweep, err)
		}
		cursor = next
	}
	for i, ids := range store.returned {
		for _, id := range ids {
			if len(id) >= 6 && id[:6] == "recent" {
				t.Fatalf("listing %d returned %s, a row newer than the cutoff", i, id)
			}
		}
	}
	for i := 0; i < 6; i++ {
		id := fmt.Sprintf("recent-%03d", i)
		if _, err := store.Get(id); err != nil {
			t.Fatalf("%s must survive: %v", id, err)
		}
	}
	if len(store.deletedIDs) != 8 {
		t.Fatalf("deleted %v, want all 8 aged orphans", store.deletedIDs)
	}
}

// The backlog drains over multiple sweeps through the production arm, and
// rows the fences skip at the head of the oldest-first order (descendants of a
// live root) do not starve the reapable rows behind them.
func TestWispGC_ReapOrphanBacklogDrainsAcrossSweeps(t *testing.T) {
	withReapOrphansEnforced(t, true)
	withReapOrphanBatchCap(t, 3)
	withReapOrphanScanCap(t, 5)
	now := time.Now()
	existing := []beads.Bead{makeGCBead("live-root", now.Add(-72*time.Hour), "open", "task")}
	for i := 0; i < 6; i++ {
		// Older than every reapable orphan: an uncursored oldest-first window
		// of 5 would be all skips forever.
		existing = append(existing, makeGCOrphanWisp(fmt.Sprintf("held-%03d", i), now.Add(-60*time.Hour+time.Duration(i)*time.Minute), "live-root"))
	}
	existing = append(existing, orphanBacklog(now, 12, 2)...)
	store := &orphanListRecorder{gcTestStore: newGCStore(existing)}

	wg := newWispGC(5*time.Minute, time.Hour, 0)
	total := 0
	for sweep := 0; sweep < 12; sweep++ {
		before := len(store.deletedIDs)
		purged, err := wg.runGC(nil, beads.GraphStore{Store: store}, beads.SessionStore{}, beads.MailStore{Store: store}, now)
		if err != nil {
			t.Fatalf("sweep %d runGC: %v", sweep, err)
		}
		if got := len(store.deletedIDs) - before; got > 3 {
			t.Fatalf("sweep %d deleted %d rows, want at most the batch cap 3", sweep, got)
		}
		total += purged
	}
	for _, q := range store.queries {
		if q.Limit != 5 || q.CreatedBefore.IsZero() {
			t.Fatalf("orphan listing %+v is not bounded by scan cap and cutoff", q)
		}
	}
	if total != 12 || len(store.deletedIDs) != 12 {
		t.Fatalf("total purged = %d, deleted = %v; want all 12 aged reapable orphans", total, store.deletedIDs)
	}
	for _, id := range []string{"held-000", "held-005", "recent-000", "recent-001", "live-root"} {
		if _, err := store.Get(id); err != nil {
			t.Fatalf("%s must survive: %v", id, err)
		}
	}
}

// A config reload carries the orphan cursor so the sweep does not restart
// from the oldest row.
func TestCarryWispGCStateCarriesOrphanReapCursor(t *testing.T) {
	prev := newWispGC(time.Minute, time.Hour, 0).(*memoryWispGC)
	prev.orphanReapCursor = &beads.SeekBoundary{ID: "x"}
	next := carryWispGCState(prev, newWispGC(time.Minute, time.Hour, 0)).(*memoryWispGC)
	if next.orphanReapCursor == nil || next.orphanReapCursor.ID != "x" {
		t.Fatalf("orphanReapCursor = %+v, want carried", next.orphanReapCursor)
	}
}
