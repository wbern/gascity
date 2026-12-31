package main

import (
	"fmt"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/config"
)

// retentionCostStore is a MemStore that charges a simulated clock for every
// store call, priced from GC3 hq measurements (gci-gvwz1u, 2026-12-31): a
// predicate-form List costs ~0.5 s whatever it returns (`bd list --parent X`
// with no rows: 0.54 s) plus ~0.14 ms per row returned (a whole-ledger read of
// 13.5k rows: 2.4 s). The point reads and writes are guesses, and generous to
// the per-bead path. With batch set it also implements beads.BatchDeleter with
// bd's all-or-nothing contract: a batch naming any id that is not there fails
// with "issues not found" and deletes nothing.
type retentionCostStore struct {
	*beads.MemStore
	clock *time.Time
	batch bool

	lists, deletes, batchCalls int
	// vanishOnBatch is removed by a "concurrent deleter" just before the
	// first DeleteBatch call runs.
	vanishOnBatch []string
}

const (
	retentionCostList        = 500 * time.Millisecond
	retentionCostListPerRow  = 140 * time.Microsecond
	retentionCostGet         = 50 * time.Millisecond
	retentionCostDepList     = 30 * time.Millisecond
	retentionCostDelete      = 150 * time.Millisecond
	retentionCostBatchDelete = 150 * time.Millisecond
	retentionCostBatchPerID  = 5 * time.Millisecond
)

func (s *retentionCostStore) spend(d time.Duration) { *s.clock = s.clock.Add(d) }

func (s *retentionCostStore) List(q beads.ListQuery) ([]beads.Bead, error) {
	s.lists++
	rows, err := s.MemStore.List(q)
	s.spend(retentionCostList + time.Duration(len(rows))*retentionCostListPerRow)
	return rows, err
}

func (s *retentionCostStore) Get(id string) (beads.Bead, error) {
	s.spend(retentionCostGet)
	return s.MemStore.Get(id)
}

func (s *retentionCostStore) DepList(id, direction string) ([]beads.Dep, error) {
	s.spend(retentionCostDepList)
	return s.MemStore.DepList(id, direction)
}

func (s *retentionCostStore) Delete(id string) error {
	s.deletes++
	s.spend(retentionCostDelete)
	return s.MemStore.Delete(id)
}

func (s *retentionCostStore) DeleteBatch(ids []string) error {
	if !s.batch {
		return beads.ErrBatchDeleteUnsupported
	}
	s.batchCalls++
	s.spend(retentionCostBatchDelete + time.Duration(len(ids))*retentionCostBatchPerID)
	for _, id := range s.vanishOnBatch {
		_ = s.MemStore.Delete(id)
	}
	s.vanishOnBatch = nil
	var missing []string
	for _, id := range ids {
		if _, err := s.MemStore.Get(id); err != nil {
			missing = append(missing, id)
		}
	}
	if len(missing) > 0 {
		return fmt.Errorf("bd delete: exit status 1: issues not found: %s", strings.Join(missing, ", "))
	}
	for _, id := range ids {
		if err := s.MemStore.Delete(id); err != nil {
			return err
		}
	}
	return nil
}

// retentionBacklogSeed is a backlog of eligible closed order-tracking runs
// spread over orders, each order also holding its retain floor.
func retentionBacklogSeed(now time.Time, orderCount, eligiblePerOrder int) []beads.Bead {
	var seed []beads.Bead
	for k := 0; k < orderCount; k++ {
		seed = append(seed, agedTrackingRuns(fmt.Sprintf("o%02d", k), eligiblePerOrder+minClosedOrderTrackingRetained, now.Add(-72*time.Hour))...)
	}
	return seed
}

// runRetentionPasses runs watchdog-shaped passes (the 30 s time budget and the
// delete budget) on the simulated clock until a pass deletes nothing, and
// returns each pass's deletions.
func runRetentionPasses(t *testing.T, store *retentionCostStore, now time.Time, maxPasses int) []int {
	t.Helper()
	policy := orderTrackingRetentionPolicy{deleteAfterClose: 12 * time.Hour, retainLast: minClosedOrderTrackingRetained}
	var perPass []int
	for pass := 0; pass < maxPasses; pass++ {
		start := *store.clock
		deadline := store.clock.Add(orderTrackingRetentionWatchdogPassTimeBudget)
		expired := func() bool { return !store.clock.Before(deadline) }
		deleted, _, err := sweepClosedOrderTrackingRetentionAcrossStoresBounded(
			[]beads.Store{store}, now, policy, nil, orderTrackingRetentionWatchdogDeleteBudget, expired)
		if err != nil {
			t.Fatalf("pass %d: %v", pass, err)
		}
		if deleted == 0 {
			break
		}
		t.Logf("pass %d: deleted %d in %s of simulated store time", pass, deleted, store.clock.Sub(start))
		perPass = append(perPass, deleted)
	}
	return perPass
}

// TestOrderTrackingRetentionBatchedPassDrainsLargeBacklog is the gci-gvwz1u
// throughput regression. A 5,000-run backlog on a store priced like GC3 hq
// must drain in a handful of watchdog passes. The per-bead sweep paid two
// ~0.5 s predicate reads and a graph delete for every bead and pruned ~20 per
// 30 s pass on this model (0-42 on GC3), so this backlog took ~250 passes.
func TestOrderTrackingRetentionBatchedPassDrainsLargeBacklog(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	const orderCount, eligiblePerOrder = 10, 500
	wall := time.Date(2026, 12, 31, 9, 0, 0, 0, time.UTC)
	store := &retentionCostStore{
		MemStore: beads.NewMemStoreFrom(100000, retentionBacklogSeed(now, orderCount, eligiblePerOrder), nil),
		clock:    &wall,
		batch:    true,
	}
	perPass := runRetentionPasses(t, store, now, 50)
	total := 0
	for _, n := range perPass {
		total += n
	}
	t.Logf("batched: %d pass(es), deletions per pass %v, %d batch call(s), %d list read(s)", len(perPass), perPass, store.batchCalls, store.lists)
	if total != orderCount*eligiblePerOrder {
		t.Fatalf("deleted %d in total, want the whole backlog of %d", total, orderCount*eligiblePerOrder)
	}
	if perPass[0] < 500 {
		t.Fatalf("first pass deleted %d, want hundreds (the per-bead sweep managed ~20 on this cost model)", perPass[0])
	}
	if len(perPass) > 10 {
		t.Fatalf("draining took %d passes, want at most 10", len(perPass))
	}
	if store.deletes != 0 {
		t.Fatalf("%d per-bead Delete call(s) on a store with batched delete, want 0", store.deletes)
	}
	// Every order keeps exactly its retain floor.
	left, err := store.MemStore.List(beads.ListQuery{Label: labelOrderTracking, IncludeClosed: true, TierMode: beads.TierBoth})
	if err != nil {
		t.Fatal(err)
	}
	if want := orderCount * minClosedOrderTrackingRetained; len(left) != want {
		t.Fatalf("%d tracking run(s) left, want the retain floors (%d)", len(left), want)
	}
}

// TestOrderTrackingRetentionPerBeadPassThroughputBaseline records what one
// watchdog pass manages on the same cost model when the store has no batched
// delete, so the per-bead fallback's behaviour is pinned and visible next to
// the batched number. The guard is still batched there; only the deletes are
// per bead.
func TestOrderTrackingRetentionPerBeadPassThroughputBaseline(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	wall := time.Date(2026, 12, 31, 9, 0, 0, 0, time.UTC)
	store := &retentionCostStore{
		MemStore: beads.NewMemStoreFrom(100000, retentionBacklogSeed(now, 10, 500), nil),
		clock:    &wall,
	}
	perPass := runRetentionPasses(t, store, now, 1)
	t.Logf("per-bead deletes: first pass deleted %v", perPass)
	if len(perPass) != 1 || perPass[0] == 0 {
		t.Fatalf("per-bead pass deleted %v, want progress", perPass)
	}
}

// TestOrderTrackingRetentionWatchdog_DeleteBudgetSpentResumesAtCatchUp pins
// the cadence half of gci-gvwz1u: a batched pass reaches the delete budget
// well inside its time budget, and with a backlog left the next pass is due
// after the catch-up interval, not the full one, so the drain is not capped at
// one delete budget per 15 minutes.
func TestOrderTrackingRetentionWatchdog_DeleteBudgetSpentResumesAtCatchUp(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	const eligible = orderTrackingRetentionWatchdogDeleteBudget + 300
	// Older than the default 7d TTL the watchdog applies with no policy set.
	wall := time.Date(2026, 12, 31, 9, 0, 0, 0, time.UTC)
	store := &retentionCostStore{
		MemStore: beads.NewMemStoreFrom(100000, agedTrackingRuns("big", eligible+minClosedOrderTrackingRetained, now.Add(-8*24*time.Hour)), nil),
		clock:    &wall,
		batch:    true,
	}
	var stderrBuf strings.Builder
	cr := &CityRuntime{
		cityName:            "test-city",
		cfg:                 &config.City{Workspace: config.Workspace{Name: "test-city"}},
		standaloneCityStore: store,
		stdout:              io.Discard,
		stderr:              &stderrBuf,
		logPrefix:           "gc test",
		retentionNow:        func() time.Time { return wall },
	}
	cr.runOrderTrackingRetentionWatchdog(cr.cfg, now)
	if got := stderrBuf.String(); !strings.Contains(got, "stopped at the 1000 delete budget after pruning 1000; resuming in 1m0s") {
		t.Fatalf("stderr = %q, want the delete-budget stop and the catch-up interval", got)
	}
	cr.runOrderTrackingRetentionWatchdog(cr.cfg, now.Add(orderTrackingRetentionWatchdogCatchUpInterval))
	left, err := store.MemStore.List(beads.ListQuery{Label: labelOrderTracking, IncludeClosed: true, TierMode: beads.TierBoth})
	if err != nil {
		t.Fatal(err)
	}
	if len(left) != minClosedOrderTrackingRetained {
		t.Fatalf("%d run(s) left after the catch-up pass, want the retain floor %d", len(left), minClosedOrderTrackingRetained)
	}
	// The draining pass stopped at neither budget, so it stamps the full
	// interval again.
	if want := now.Add(orderTrackingRetentionWatchdogCatchUpInterval); !cr.orderTrackingRetentionWatchdogLast.Equal(want) {
		t.Fatalf("orderTrackingRetentionWatchdogLast = %v, want %v", cr.orderTrackingRetentionWatchdogLast, want)
	}
}
