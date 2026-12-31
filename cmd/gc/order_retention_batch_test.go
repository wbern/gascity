package main

import (
	"errors"
	"fmt"
	"math/rand"
	"sort"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/beadmeta"
	"github.com/gastownhall/gascity/internal/beads"
)

func newBatchRetentionStore(seed []beads.Bead) *retentionCostStore {
	wall := time.Date(2026, 12, 31, 9, 0, 0, 0, time.UTC)
	return &retentionCostStore{
		MemStore: beads.NewMemStoreFrom(100000, seed, nil),
		clock:    &wall,
		batch:    true,
	}
}

// TestSweepClosedRetentionBatchedKeepsEveryRule runs the batched sweep over a
// mixed store and checks it deletes exactly what closedRetentionDeletable
// names, less the roots the strand guard must keep: the newest retain floor of
// every order, runs inside the TTL, open runs and other closed beads all stay.
func TestSweepClosedRetentionBatchedKeepsEveryRule(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	var seed []beads.Bead
	// busy: 30 runs past the TTL, so 20 are eligible.
	seed = append(seed, agedTrackingRuns("busy", 30, now.Add(-72*time.Hour))...)
	// sparse: only its floor, all past the TTL: nothing eligible.
	seed = append(seed, agedTrackingRuns("sparse", minClosedOrderTrackingRetained, now.Add(-30*24*time.Hour))...)
	// fresh: 25 runs inside the 12h TTL: nothing eligible.
	seed = append(seed, agedTrackingRuns("fresh", 25, now.Add(-2*time.Hour))...)
	// An open tracking run and a closed non-tracking bead, both old.
	seed = append(seed,
		beads.Bead{ID: "open-run", Title: "order:busy", Status: "open", Type: "task", CreatedAt: now.Add(-96 * time.Hour), Labels: []string{"order-run:busy", labelOrderTracking}, Ephemeral: true},
		beads.Bead{ID: "plain-closed", Title: "not tracking", Status: "closed", Type: "task", CreatedAt: now.Add(-96 * time.Hour), Ephemeral: true},
	)
	// Strand-guard shapes on eligible busy runs:
	//   busy-000 owns an open gc.root_bead_id step: kept.
	//   busy-001 has a closed ParentID child with an open grandchild: kept.
	//   busy-002 owns only an open transient nudge: deletable (carve-out).
	//   busy-003 owns only a closed step: deletable.
	seed = append(seed,
		beads.Bead{ID: "s-open", Status: "open", Type: "task", CreatedAt: now.Add(-72 * time.Hour), Ephemeral: true, Metadata: map[string]string{beadmeta.RootBeadIDMetadataKey: "busy-000"}},
		beads.Bead{ID: "s-mid", Status: "closed", Type: "task", CreatedAt: now.Add(-72 * time.Hour), Ephemeral: true, ParentID: "busy-001"},
		beads.Bead{ID: "s-leaf", Status: "open", Type: "task", CreatedAt: now.Add(-72 * time.Hour), Ephemeral: true, ParentID: "s-mid"},
		beads.Bead{ID: "s-nudge", Status: "open", Type: nudgeBeadType, Labels: []string{nudgeBeadLabel}, CreatedAt: now.Add(-72 * time.Hour), Ephemeral: true, Metadata: map[string]string{beadmeta.RootBeadIDMetadataKey: "busy-002"}},
		beads.Bead{ID: "s-done", Status: "closed", Type: "task", CreatedAt: now.Add(-72 * time.Hour), Ephemeral: true, Metadata: map[string]string{beadmeta.RootBeadIDMetadataKey: "busy-003"}},
	)
	store := newBatchRetentionStore(seed)
	policy := orderTrackingRetentionPolicy{deleteAfterClose: 12 * time.Hour, retainLast: minClosedOrderTrackingRetained}

	deleted, timedOut, err := sweepClosedOrderTrackingRetentionBounded(store, now, policy, nil, 1000, nil)
	if err != nil || timedOut {
		t.Fatalf("sweep: deleted=%d timedOut=%v err=%v", deleted, timedOut, err)
	}
	if deleted != 18 {
		t.Fatalf("deleted = %d, want 18 (20 eligible busy runs less busy-000 and busy-001)", deleted)
	}
	for i := 0; i < 30; i++ {
		id := fmt.Sprintf("busy-%03d", i)
		_, getErr := store.MemStore.Get(id)
		wantKept := i >= 20 || i == 0 || i == 1
		if kept := getErr == nil; kept != wantKept {
			t.Fatalf("%s kept=%v, want %v", id, kept, wantKept)
		}
	}
	for _, id := range []string{"open-run", "plain-closed", "s-open", "s-mid", "s-leaf", "s-nudge", "s-done", "sparse-000", "sparse-009", "fresh-000", "fresh-024"} {
		if _, err := store.MemStore.Get(id); err != nil {
			t.Fatalf("%s must survive the sweep: %v", id, err)
		}
	}
	if store.deletes != 0 || store.batchCalls == 0 {
		t.Fatalf("deletes=%d batchCalls=%d, want only batched deletes", store.deletes, store.batchCalls)
	}
}

// TestRetentionStrandGuardBatchMatchesPerBeadGuard pins the batched strand
// guard to the per-bead one on random graphs: every candidate it clears, the
// per-bead guard clears, and every candidate it refuses, the per-bead guard
// refuses.
func TestRetentionStrandGuardBatchMatchesPerBeadGuard(t *testing.T) {
	statuses := []string{"open", "closed", "closed", "in_progress", "blocked"}
	for seedN := int64(1); seedN <= 40; seedN++ {
		rng := rand.New(rand.NewSource(seedN))
		var seed []beads.Bead
		var candidates []string
		for i := 0; i < 30; i++ {
			id := fmt.Sprintf("c%02d", i)
			candidates = append(candidates, id)
			b := beads.Bead{ID: id, Status: "closed", Type: "task", Labels: []string{labelOrderTracking}, Ephemeral: true}
			if rng.Intn(6) == 0 {
				b.Metadata = map[string]string{beadmeta.KindMetadataKey: beadmeta.KindWorkflow}
			}
			seed = append(seed, b)
		}
		pick := func(ids []string) string { return ids[rng.Intn(len(ids))] }
		var nodes []string
		for i := 0; i < 40; i++ {
			id := fmt.Sprintf("n%02d", i)
			b := beads.Bead{ID: id, Status: statuses[rng.Intn(len(statuses))], Type: "task", Ephemeral: true}
			parents := append(append([]string{}, candidates...), nodes...)
			switch rng.Intn(4) {
			case 0:
				b.ParentID = pick(parents)
			case 1:
				b.Metadata = map[string]string{beadmeta.RootBeadIDMetadataKey: pick(candidates)}
			case 2:
				b.ParentID = pick(parents)
				b.Metadata = map[string]string{beadmeta.RootBeadIDMetadataKey: pick(candidates)}
			}
			if rng.Intn(8) == 0 {
				b.Type = nudgeBeadType
				b.Labels = []string{nudgeBeadLabel}
			}
			seed = append(seed, b)
			nodes = append(nodes, id)
		}
		store := beads.NewMemStoreFrom(1000, seed, nil)
		// A candidate that is already gone goes through the per-bead path too.
		ids := append(append([]string{}, candidates...), "gone-candidate")

		cleared, refused, timedOut, err := retentionStrandGuardBatch(beads.OrdersStore{Store: store}, ids, nil)
		if err != nil || timedOut {
			t.Fatalf("seed %d: guard err=%v timedOut=%v", seedN, err, timedOut)
		}
		got := map[string]string{}
		for _, id := range cleared {
			got[id] = "cleared"
		}
		for _, id := range refused {
			got[id] = "refused"
		}
		for _, id := range ids {
			want := "cleared"
			perBead := assertWorkflowDeleteLeavesNothingStranded(store, id, nil)
			if errors.Is(perBead, errWorkflowDeleteLiveDescendants) {
				want = "refused"
			} else if perBead != nil {
				t.Fatalf("seed %d: per-bead guard for %s: %v", seedN, id, perBead)
			}
			if got[id] != want {
				t.Fatalf("seed %d: %s batched=%q per-bead=%q", seedN, id, got[id], want)
			}
		}
	}
}

// TestRetentionStrandGuardBatchReadsOnceForPlainRuns pins the amortization:
// a batch of plain closed tracking runs (no members, no children, as GC3's
// are) costs one store read, not two per run.
func TestRetentionStrandGuardBatchReadsOnceForPlainRuns(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	store := newBatchRetentionStore(agedTrackingRuns("plain", 150, now.Add(-72*time.Hour)))
	var ids []string
	for i := 0; i < 150; i++ {
		ids = append(ids, fmt.Sprintf("plain-%03d", i))
	}
	cleared, refused, _, err := retentionStrandGuardBatch(beads.OrdersStore{Store: store}, ids, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(cleared) != 150 || len(refused) != 0 {
		t.Fatalf("cleared=%d refused=%d, want 150 and 0", len(cleared), len(refused))
	}
	if store.lists != 1 {
		t.Fatalf("guard issued %d List read(s), want 1", store.lists)
	}
}

// TestSweepClosedRetentionBatchSurvivesVanishedIDs is the concurrent-deleter
// case: ids removed by someone else between the guard and the batched delete
// make bd refuse the whole batch ("issues not found"). The pass must still
// delete every other eligible run, report no error, and not count the
// vanished ones.
func TestSweepClosedRetentionBatchSurvivesVanishedIDs(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	const total = 500
	store := newBatchRetentionStore(agedTrackingRuns("race", total+minClosedOrderTrackingRetained, now.Add(-72*time.Hour)))
	store.vanishOnBatch = []string{"race-000", "race-123", "race-499"}
	policy := orderTrackingRetentionPolicy{deleteAfterClose: 12 * time.Hour, retainLast: minClosedOrderTrackingRetained}

	deleted, timedOut, err := sweepClosedOrderTrackingRetentionBounded(store, now, policy, nil, 1000, nil)
	if err != nil {
		t.Fatalf("a vanished id must not fail the pass: %v", err)
	}
	if timedOut {
		t.Fatal("timedOut with no time bound")
	}
	if want := total - 3; deleted != want {
		t.Fatalf("deleted = %d, want %d (every eligible run but the 3 that vanished)", deleted, want)
	}
	left, err := store.MemStore.List(beads.ListQuery{Label: labelOrderTracking, IncludeClosed: true, TierMode: beads.TierBoth})
	if err != nil {
		t.Fatal(err)
	}
	if len(left) != minClosedOrderTrackingRetained {
		t.Fatalf("%d run(s) left, want only the retain floor %d", len(left), minClosedOrderTrackingRetained)
	}
	// Three vanished ids in three batches of 200: the split retries stay
	// logarithmic, nowhere near one call per id.
	if store.batchCalls > 60 {
		t.Fatalf("%d DeleteBatch call(s), want O(k log n)", store.batchCalls)
	}
}

// failingBatchStore fails every DeleteBatch with a non-not-found error, after
// committing the first commit ids.
type failingBatchStore struct {
	*beads.MemStore
	commit int
	calls  int
}

func (s *failingBatchStore) DeleteBatch(ids []string) error {
	s.calls++
	n := min(s.commit, len(ids))
	for _, id := range ids[:n] {
		_ = s.Delete(id)
	}
	return &beads.BatchDeleteError{Committed: append([]string(nil), ids[:n]...), Err: errors.New("dolt: connection refused")}
}

// TestDeleteClosedRetentionBatchReportsRealFailures pins the other side of
// the vanished-id handling: a failure that is not a missing id is reported,
// not split and retried, and ids a partial batch committed still count.
func TestDeleteClosedRetentionBatchReportsRealFailures(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	seed := agedTrackingRuns("fail", 10, now.Add(-72*time.Hour))
	store := &failingBatchStore{MemStore: beads.NewMemStoreFrom(100, seed, nil), commit: 4}
	ids := make([]string, 0, len(seed))
	for _, b := range seed {
		ids = append(ids, b.ID)
	}
	deleted, timedOut, err := deleteClosedRetentionIDs(beads.OrdersStore{Store: store}, ids, nil)
	if err == nil {
		t.Fatal("want the batch failure reported")
	}
	if deleted != 4 || timedOut {
		t.Fatalf("deleted=%d timedOut=%v, want the 4 committed ids counted", deleted, timedOut)
	}
	if store.calls != 1 {
		t.Fatalf("%d DeleteBatch call(s), want 1 (no retry on a real failure)", store.calls)
	}
}

// TestDeleteClosedRetentionIDsFallsBackPerBead pins the fallback for a store
// whose wrapper advertises BatchDeleter without a backing for it: deletes go
// one bead at a time, a vanished bead is skipped, and expired is honored
// before each delete.
func TestDeleteClosedRetentionIDsFallsBackPerBead(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	seed := agedTrackingRuns("solo", 5, now.Add(-72*time.Hour))
	wall := time.Date(2026, 12, 31, 9, 0, 0, 0, time.UTC)
	store := &retentionCostStore{MemStore: beads.NewMemStoreFrom(100, seed, nil), clock: &wall}
	ids := []string{"solo-000", "missing", "solo-001", "solo-002", "solo-003", "solo-004"}
	checks := 0
	// The budget runs out at the fourth check: solo-000 and solo-001 are
	// deleted, "missing" is skipped, and solo-002 onward are left.
	deleted, timedOut, err := deleteClosedRetentionIDs(beads.OrdersStore{Store: store}, ids, func() bool {
		checks++
		return checks > 3
	})
	if err != nil {
		t.Fatalf("a vanished bead must not be an error: %v", err)
	}
	if !timedOut || deleted != 2 {
		t.Fatalf("deleted=%d timedOut=%v, want 2 and true", deleted, timedOut)
	}
	var left []string
	for _, b := range seed {
		if _, err := store.MemStore.Get(b.ID); err == nil {
			left = append(left, b.ID)
		}
	}
	sort.Strings(left)
	if want := []string{"solo-002", "solo-003", "solo-004"}; fmt.Sprint(left) != fmt.Sprint(want) {
		t.Fatalf("left %v, want %v", left, want)
	}
	if store.deletes != 3 {
		t.Fatalf("%d per-bead Delete call(s), want 3 (two deletions and the vanished id)", store.deletes)
	}
}
