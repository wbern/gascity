package main

import (
	"fmt"
	"math/rand"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/orders"
)

// retentionFixture seeds a MemStore with closed order-tracking beads and returns
// the store plus the cutoff/now used by the prune.
type retentionFixture struct {
	store  *beads.MemStore
	now    time.Time
	cutoff time.Time
}

type retentionFixtureOpts struct {
	seed int64
	// consistentUpdate keeps UpdatedAt >= CreatedAt with the SAME ordering as
	// CreatedAt (UpdatedAt = CreatedAt + a constant), the shape real tracking
	// beads have in practice. When false UpdatedAt is created+random, which can
	// invert the created/updated ordering between beads.
	consistentUpdate bool
	// crowd adds closed NON-tracking beads that carry an order-run:<name> label
	// (graph/molecule roots), newer than every tracking bead, so a per-order
	// floor read can be crowded by non-tracking rows.
	crowd bool
	// legacy adds closed tracking beads with no resolvable order name.
	legacy bool
}

func newRetentionFixture(t *testing.T, o retentionFixtureOpts) retentionFixture {
	t.Helper()
	r := rand.New(rand.NewSource(o.seed))
	now := time.Date(2026, 10, 31, 12, 0, 0, 0, time.UTC)
	ttl := 72 * time.Hour
	cutoff := now.Add(-ttl)
	var all []beads.Bead
	seq := 0
	add := func(b beads.Bead) {
		seq++
		b.ID = fmt.Sprintf("rt-%05d", seq)
		b.Status = "closed"
		b.Type = "task"
		all = append(all, b)
	}
	nOrders := 3 + r.Intn(6)
	for i := 0; i < nOrders; i++ {
		name := fmt.Sprintf("order-%d", i)
		// Mix of fast orders (hundreds of runs spanning days) and slow orders
		// (a few runs, ALL older than the cutoff) so the floor must anchor on
		// old rows for the slow ones.
		var count int
		var span time.Duration
		switch r.Intn(3) {
		case 0: // fast
			count, span = 40+r.Intn(160), 8*24*time.Hour
		case 1: // slow, entirely old
			count, span = 2+r.Intn(25), 6*24*time.Hour
		default: // medium
			count, span = 5+r.Intn(40), 5*24*time.Hour
		}
		for k := 0; k < count; k++ {
			age := time.Duration(r.Int63n(int64(span)))
			if i%3 == 1 {
				age += ttl + time.Hour // slow orders: everything older than cutoff
			}
			created := now.Add(-age)
			updated := created.Add(5 * time.Minute)
			if !o.consistentUpdate {
				updated = created.Add(time.Duration(r.Int63n(int64(36 * time.Hour))))
			}
			add(beads.Bead{
				Title:     "order:" + name,
				Labels:    []string{"order-run:" + name, "order-tracking"},
				CreatedAt: created,
				UpdatedAt: updated,
			})
		}
		if o.crowd {
			for k := 0; k < 30; k++ {
				c := now.Add(-time.Duration(r.Int63n(int64(time.Hour))))
				add(beads.Bead{Title: "mol-root", Labels: []string{"order-run:" + name}, CreatedAt: c, UpdatedAt: c})
			}
		}
	}
	if o.legacy {
		for k := 0; k < 25; k++ {
			created := now.Add(-time.Duration(r.Int63n(int64(7 * 24 * time.Hour))))
			add(beads.Bead{Title: "foreign", Labels: []string{"order-tracking"}, CreatedAt: created, UpdatedAt: created.Add(time.Minute)})
		}
	}
	return retentionFixture{store: beads.NewMemStoreFrom(seq, all, nil), now: now, cutoff: cutoff}
}

func deletableIDs(runs []orders.OrderRun, cutoff time.Time) map[string]string {
	out := map[string]string{}
	for _, run := range closedRetentionDeletable(runs, nil, minClosedOrderTrackingRetained, cutoff) {
		out[run.ID] = run.Scoped
	}
	return out
}

func retentionSortedIDs(m map[string]string) []string {
	ids := make([]string, 0, len(m))
	for id := range m {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// TestClosedRetentionBoundedReadNeverDeletesMoreThanFullRead is the safety
// property of the bounded retention read: for any store, anything the prune
// would delete using the bounded read it would also delete using the full read.
// It must hold even when created/updated orderings invert, a floor query is
// crowded by non-tracking rows, and some runs have no resolvable order name.
func TestClosedRetentionBoundedReadNeverDeletesMoreThanFullRead(t *testing.T) {
	const floor = minClosedOrderTrackingRetained
	for seed := int64(1); seed <= 120; seed++ {
		for _, o := range []retentionFixtureOpts{
			{seed: seed, consistentUpdate: true},
			{seed: seed, consistentUpdate: false},
			{seed: seed, consistentUpdate: true, crowd: true, legacy: true},
			{seed: seed, consistentUpdate: false, crowd: true, legacy: true},
		} {
			fx := newRetentionFixture(t, o)
			st := orders.NewStore(beads.OrdersStore{Store: fx.store})
			full, err := st.ClosedRunsForRetention()
			if err != nil {
				t.Fatal(err)
			}
			bounded, err := st.ClosedRunsForRetentionBounded(fx.cutoff, floor)
			if err != nil {
				t.Fatal(err)
			}
			dOld := deletableIDs(full, fx.cutoff)
			dNew := deletableIDs(bounded, fx.cutoff)
			for id, name := range dNew {
				if _, ok := dOld[id]; !ok {
					t.Fatalf("seed=%d opts=%+v: bounded read would delete %s (order %q) that the full read keeps", seed, o, id, name)
				}
			}
			if len(bounded) > len(full) {
				t.Fatalf("seed=%d: bounded read returned %d rows, more than the full read's %d", seed, len(bounded), len(full))
			}
		}
	}
}

// TestClosedRetentionBoundedReadEqualsFullReadWhenOrderingIsConsistent proves the
// bounded read is not merely safe but EXACT for the shape real tracking beads
// have: UpdatedAt follows CreatedAt, floor queries are not crowded, and every
// run resolves to an order name.
func TestClosedRetentionBoundedReadEqualsFullReadWhenOrderingIsConsistent(t *testing.T) {
	const floor = minClosedOrderTrackingRetained
	for seed := int64(1); seed <= 120; seed++ {
		fx := newRetentionFixture(t, retentionFixtureOpts{seed: seed, consistentUpdate: true})
		st := orders.NewStore(beads.OrdersStore{Store: fx.store})
		full, err := st.ClosedRunsForRetention()
		if err != nil {
			t.Fatal(err)
		}
		bounded, err := st.ClosedRunsForRetentionBounded(fx.cutoff, floor)
		if err != nil {
			t.Fatal(err)
		}
		dOld := retentionSortedIDs(deletableIDs(full, fx.cutoff))
		dNew := retentionSortedIDs(deletableIDs(bounded, fx.cutoff))
		if fmt.Sprint(dOld) != fmt.Sprint(dNew) {
			t.Fatalf("seed=%d: delete sets differ: full=%d bounded=%d", seed, len(dOld), len(dNew))
		}
		if len(dOld) == 0 {
			t.Fatalf("seed=%d: fixture produced nothing deletable; the equality check proves nothing", seed)
		}
	}
}

// TestClosedRetentionBoundedReadKeepsSlowOrderFloor is the case the floor anchor
// exists for: a slow order whose every run is older than the cutoff must still
// keep its newest `floor` runs, not delete them because nothing newer exists in
// the candidate set.
func TestClosedRetentionBoundedReadKeepsSlowOrderFloor(t *testing.T) {
	const floor = minClosedOrderTrackingRetained
	now := time.Date(2026, 10, 31, 12, 0, 0, 0, time.UTC)
	cutoff := now.Add(-72 * time.Hour)
	var all []beads.Bead
	for k := 0; k < 25; k++ {
		c := now.Add(-100*time.Hour - time.Duration(k)*time.Hour)
		all = append(all, beads.Bead{
			ID: fmt.Sprintf("slow-%02d", k), Title: "order:weekly", Status: "closed", Type: "task",
			Labels: []string{"order-run:weekly", "order-tracking"}, CreatedAt: c, UpdatedAt: c.Add(time.Minute),
		})
	}
	st := orders.NewStore(beads.OrdersStore{Store: beads.NewMemStoreFrom(len(all), all, nil)})
	bounded, err := st.ClosedRunsForRetentionBounded(cutoff, floor)
	if err != nil {
		t.Fatal(err)
	}
	got := deletableIDs(bounded, cutoff)
	if len(got) != 25-floor {
		t.Fatalf("slow order: %d deletable, want %d (25 runs, floor %d)", len(got), 25-floor, floor)
	}
	for k := 0; k < floor; k++ {
		if _, bad := got[fmt.Sprintf("slow-%02d", k)]; bad {
			t.Fatalf("slow-%02d is among the newest %d runs and must be kept", k, floor)
		}
	}
}

// TestClosedRetentionBoundedReadSteadyStateIsSmall pins the point of the change:
// when nothing is past the cutoff the bounded read returns nothing, instead of
// listing the whole closed corpus.
func TestClosedRetentionBoundedReadSteadyStateIsSmall(t *testing.T) {
	now := time.Date(2026, 10, 31, 12, 0, 0, 0, time.UTC)
	var all []beads.Bead
	for k := 0; k < 5000; k++ {
		c := now.Add(-time.Duration(k) * time.Second)
		all = append(all, beads.Bead{
			ID: fmt.Sprintf("hot-%05d", k), Title: "order:busy", Status: "closed", Type: "task",
			Labels: []string{"order-run:busy", "order-tracking"}, CreatedAt: c, UpdatedAt: c.Add(time.Second),
		})
	}
	st := orders.NewStore(beads.OrdersStore{Store: beads.NewMemStoreFrom(len(all), all, nil)})
	full, err := st.ClosedRunsForRetention()
	if err != nil {
		t.Fatal(err)
	}
	bounded, err := st.ClosedRunsForRetentionBounded(now.Add(-72*time.Hour), minClosedOrderTrackingRetained)
	if err != nil {
		t.Fatal(err)
	}
	if len(full) != 5000 || len(bounded) != 0 {
		t.Fatalf("full read=%d (want 5000), bounded read=%d (want 0: nothing is past the cutoff)", len(full), len(bounded))
	}
}

// TestClosedRetentionBoundedReadNeverReturnsOpenBeads pins the Status filter of
// the candidate query: an OPEN tracking bead is an in-flight single-flight marker
// and must never reach the retention prune, however old it is. (Every other
// fixture bead is closed, so without this a candidate query that dropped
// Status:"closed" would pass the whole suite.)
func TestClosedRetentionBoundedReadNeverReturnsOpenBeads(t *testing.T) {
	now := time.Date(2026, 10, 31, 12, 0, 0, 0, time.UTC)
	cutoff := now.Add(-72 * time.Hour)
	var all []beads.Bead
	for k := 0; k < 30; k++ {
		c := now.Add(-time.Duration(100+k) * time.Hour)
		all = append(all, beads.Bead{
			ID: fmt.Sprintf("closed-%02d", k), Title: "order:mixed", Status: "closed", Type: "task",
			Labels: []string{"order-run:mixed", "order-tracking"}, CreatedAt: c, UpdatedAt: c.Add(time.Minute),
		})
	}
	for k := 0; k < 5; k++ {
		c := now.Add(-time.Duration(200+k) * time.Hour)
		all = append(all, beads.Bead{
			ID: fmt.Sprintf("open-%02d", k), Title: "order:mixed", Status: "open", Type: "task",
			Labels: []string{"order-run:mixed", "order-tracking"}, CreatedAt: c, UpdatedAt: c,
		})
	}
	st := orders.NewStore(beads.OrdersStore{Store: beads.NewMemStoreFrom(len(all), all, nil)})
	bounded, err := st.ClosedRunsForRetentionBounded(cutoff, minClosedOrderTrackingRetained)
	if err != nil {
		t.Fatal(err)
	}
	for _, run := range bounded {
		if run.Open {
			t.Fatalf("bounded read returned OPEN tracking bead %s; only closed beads may reach the prune", run.ID)
		}
	}
	for id := range deletableIDs(bounded, cutoff) {
		if len(id) >= 4 && id[:4] == "open" {
			t.Fatalf("open bead %s is deletable", id)
		}
	}
	if got := len(deletableIDs(bounded, cutoff)); got != 30-minClosedOrderTrackingRetained {
		t.Fatalf("closed deletable = %d, want %d", got, 30-minClosedOrderTrackingRetained)
	}
}

// TestClosedRetentionBoundedReadBucketsDualLabeledBeadByOwnName pins that an
// anchor row is bucketed by its own order name, not the label it was queried
// under: a newer bead labeled for orders A and B belongs to A, so it must not
// raise B's rank and cause one of B's exactly-floor rows to be deleted.
func TestClosedRetentionBoundedReadBucketsDualLabeledBeadByOwnName(t *testing.T) {
	const floor = minClosedOrderTrackingRetained
	now := time.Date(2026, 10, 31, 12, 0, 0, 0, time.UTC)
	cutoff := now.Add(-72 * time.Hour)
	var all []beads.Bead
	add := func(id, own string, extra []string, age time.Duration) {
		c := now.Add(-age)
		all = append(all, beads.Bead{
			ID: id, Title: "order:" + own, Status: "closed", Type: "task",
			Labels:    append([]string{"order-run:" + own}, append(extra, "order-tracking")...),
			CreatedAt: c, UpdatedAt: c.Add(time.Minute),
		})
	}
	for k := 0; k < floor+2; k++ {
		add(fmt.Sprintf("a-%02d", k), "A", nil, 100*time.Hour+time.Duration(k)*time.Hour)
	}
	for k := 0; k < floor; k++ {
		add(fmt.Sprintf("b-%02d", k), "B", nil, 100*time.Hour+time.Duration(k)*time.Hour)
	}
	add("x-dual", "A", []string{"order-run:B"}, time.Hour)
	st := orders.NewStore(beads.OrdersStore{Store: beads.NewMemStoreFrom(len(all), all, nil)})
	full, err := st.ClosedRunsForRetention()
	if err != nil {
		t.Fatal(err)
	}
	want := deletableIDs(full, cutoff)
	// The anchor loop visits orders in map order; repeat so both orders are
	// exercised first.
	for i := 0; i < 50; i++ {
		bounded, err := st.ClosedRunsForRetentionBounded(cutoff, floor)
		if err != nil {
			t.Fatal(err)
		}
		for id, scoped := range deletableIDs(bounded, cutoff) {
			if want[id] != scoped {
				t.Fatalf("bounded read deletes %s (bucket %q) but the full read does not (bucket %q)", id, scoped, want[id])
			}
		}
	}
}

// TestClosedRetentionBoundedReadPartiallyCrowdedFloorStaysExact pins that
// non-tracking rows sharing the order-run label, newer than the tracking rows
// but fewer than the over-fetch, do not displace the tracking anchors.
func TestClosedRetentionBoundedReadPartiallyCrowdedFloorStaysExact(t *testing.T) {
	const floor = minClosedOrderTrackingRetained
	now := time.Date(2026, 10, 31, 12, 0, 0, 0, time.UTC)
	cutoff := now.Add(-72 * time.Hour)
	var all []beads.Bead
	for k := 0; k < 25; k++ {
		c := now.Add(-100*time.Hour - time.Duration(k)*time.Hour)
		all = append(all, beads.Bead{
			ID: fmt.Sprintf("t-%02d", k), Title: "order:weekly", Status: "closed", Type: "task",
			Labels: []string{"order-run:weekly", "order-tracking"}, CreatedAt: c, UpdatedAt: c.Add(time.Minute),
		})
	}
	for k := 0; k < 2*floor; k++ {
		c := now.Add(-time.Duration(k) * time.Minute)
		all = append(all, beads.Bead{
			ID: fmt.Sprintf("m-%02d", k), Title: "mol-root", Status: "closed", Type: "task",
			Labels: []string{"order-run:weekly"}, CreatedAt: c, UpdatedAt: c,
		})
	}
	st := orders.NewStore(beads.OrdersStore{Store: beads.NewMemStoreFrom(len(all), all, nil)})
	full, err := st.ClosedRunsForRetention()
	if err != nil {
		t.Fatal(err)
	}
	bounded, err := st.ClosedRunsForRetentionBounded(cutoff, floor)
	if err != nil {
		t.Fatal(err)
	}
	want, got := deletableIDs(full, cutoff), deletableIDs(bounded, cutoff)
	if fmt.Sprint(retentionSortedIDs(got)) != fmt.Sprint(retentionSortedIDs(want)) {
		t.Fatalf("partially crowded floor: bounded deletes %v, full deletes %v", retentionSortedIDs(got), retentionSortedIDs(want))
	}
	if len(got) != 25-floor {
		t.Fatalf("deletable = %d, want %d", len(got), 25-floor)
	}
}

// pageAnchorStops are the floor-anchor stop policies a paged retention read
// must stay safe under: every anchor read, none, and a cut after a few orders
// (the watchdog's time box firing mid-way).
func pageAnchorStops() map[string]func() func() bool {
	return map[string]func() func() bool{
		"all-anchors": func() func() bool { return nil },
		"no-anchors":  func() func() bool { return func() bool { return true } },
		"two-anchors": func() func() bool {
			n := 0
			return func() bool { n++; return n > 2 }
		},
	}
}

// TestClosedRetentionPageNeverDeletesMoreThanFullRead extends the bounded
// read's safety property to the oldest-first page (gcw-pujr7): whatever the
// page size and however many floor-anchor reads the time box allows, the page
// is a subset of the full read, so the prune never deletes a run the full read
// would keep.
func TestClosedRetentionPageNeverDeletesMoreThanFullRead(t *testing.T) {
	const floor = minClosedOrderTrackingRetained
	for seed := int64(1); seed <= 60; seed++ {
		for _, o := range []retentionFixtureOpts{
			{seed: seed, consistentUpdate: true},
			{seed: seed, consistentUpdate: false, crowd: true, legacy: true},
		} {
			fx := newRetentionFixture(t, o)
			st := orders.NewStore(beads.OrdersStore{Store: fx.store})
			full, err := st.ClosedRunsForRetention()
			if err != nil {
				t.Fatal(err)
			}
			fullDel := deletableIDs(full, fx.cutoff)
			for _, page := range []int{1, 7, 50, 400, 100000} {
				for stopName, stop := range pageAnchorStops() {
					runs, stats, err := st.ClosedRunsForRetentionPage(fx.cutoff, floor, page, stop())
					if err != nil {
						t.Fatal(err)
					}
					if stats.Candidates > page {
						t.Fatalf("seed %d page %d: read %d candidates, more than the page", seed, page, stats.Candidates)
					}
					for id, order := range deletableIDs(runs, fx.cutoff) {
						if _, ok := fullDel[id]; !ok {
							t.Fatalf("seed %d opts %+v page %d anchors %s: page read would delete %s (order %q), the full read keeps it",
								seed, o, page, stopName, id, order)
						}
					}
				}
			}
		}
	}
}

// TestClosedRetentionPageReadsOldestCandidatesFirst pins the drain order: the
// page holds the OLDEST closed tracking runs before the cutoff, so a backlog
// drains from its oldest end and a full page reports PageFull.
func TestClosedRetentionPageReadsOldestCandidatesFirst(t *testing.T) {
	fx := newRetentionFixture(t, retentionFixtureOpts{seed: 7, consistentUpdate: true})
	st := orders.NewStore(beads.OrdersStore{Store: fx.store})
	full, err := st.ClosedRunsForRetention()
	if err != nil {
		t.Fatal(err)
	}
	var old []orders.OrderRun
	for _, run := range full {
		if run.CreatedAt.Before(fx.cutoff) {
			old = append(old, run)
		}
	}
	sort.Slice(old, func(i, j int) bool {
		if old[i].CreatedAt.Equal(old[j].CreatedAt) {
			return old[i].ID < old[j].ID
		}
		return old[i].CreatedAt.Before(old[j].CreatedAt)
	})
	const page = 25
	if len(old) <= page {
		t.Fatalf("fixture has %d aged runs, need more than %d", len(old), page)
	}
	runs, stats, err := st.ClosedRunsForRetentionPage(fx.cutoff, minClosedOrderTrackingRetained, page, nil)
	if err != nil {
		t.Fatal(err)
	}
	if stats.Candidates != page || !stats.PageFull {
		t.Fatalf("stats = %+v, want a full page of %d candidates", stats, page)
	}
	got := map[string]bool{}
	for _, run := range runs {
		got[run.ID] = true
	}
	for _, run := range old[:page] {
		if !got[run.ID] {
			t.Fatalf("oldest aged run %s (created %s) missing from the page", run.ID, run.CreatedAt)
		}
	}
}

// TestClosedRetentionPageSkipsAnchorsOnceStopped pins the time box: once stop
// reports true no further floor-anchor read is issued, the skipped orders are
// counted, and the result is still the page's candidates.
func TestClosedRetentionPageSkipsAnchorsOnceStopped(t *testing.T) {
	fx := newRetentionFixture(t, retentionFixtureOpts{seed: 11, consistentUpdate: true})
	st := orders.NewStore(beads.OrdersStore{Store: fx.store})
	_, all, err := st.ClosedRunsForRetentionPage(fx.cutoff, minClosedOrderTrackingRetained, 100000, nil)
	if err != nil {
		t.Fatal(err)
	}
	if all.AnchorOrders < 2 || all.SkippedAnchorOrders != 0 {
		t.Fatalf("unstopped stats = %+v, want anchors for every order and none skipped", all)
	}
	_, stopped, err := st.ClosedRunsForRetentionPage(fx.cutoff, minClosedOrderTrackingRetained, 100000, func() bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	if stopped.AnchorOrders != 0 || stopped.SkippedAnchorOrders != all.AnchorOrders || stopped.Candidates != all.Candidates {
		t.Fatalf("stopped stats = %+v, want 0 anchors, %d skipped, %d candidates", stopped, all.AnchorOrders, all.Candidates)
	}
}

// TestClosedRetentionPagedPassesDrainTheBacklog is the liveness half: with a
// page sized budget + (orders x floor), repeated bounded passes delete
// everything the full read would, so the oldest-first page is never wedged by
// its own undeletable floor rows. Like the bounded read's exactness test it
// covers runs that resolve to an order name: the legacy bucket has no floor
// anchor in either read.
func TestClosedRetentionPagedPassesDrainTheBacklog(t *testing.T) {
	const floor = minClosedOrderTrackingRetained
	for seed := int64(1); seed <= 40; seed++ {
		fx := newRetentionFixture(t, retentionFixtureOpts{seed: seed, consistentUpdate: true})
		st := orders.NewStore(beads.OrdersStore{Store: fx.store})
		before, err := st.ClosedRunsForRetention()
		if err != nil {
			t.Fatal(err)
		}
		backlog := len(deletableIDs(before, fx.cutoff))
		const budget = 5
		page := budget + 8*floor // the fixture has at most 8 orders
		passes := 0
		for pass := 0; ; pass++ {
			if pass > 2000 {
				t.Fatalf("seed %d: backlog still draining after %d passes", seed, pass)
			}
			runs, _, err := st.ClosedRunsForRetentionPage(fx.cutoff, floor, page, nil)
			if err != nil {
				t.Fatal(err)
			}
			del := closedRetentionDeletable(runs, nil, floor, fx.cutoff)
			if len(del) == 0 {
				break
			}
			passes++
			for i, run := range del {
				if i == budget {
					break
				}
				if err := fx.store.Delete(run.ID); err != nil {
					t.Fatal(err)
				}
			}
		}
		full, err := st.ClosedRunsForRetention()
		if err != nil {
			t.Fatal(err)
		}
		if left := deletableIDs(full, fx.cutoff); len(left) != 0 {
			t.Fatalf("seed %d: paged passes stopped with %d run(s) the full read would still delete: %v", seed, len(left), retentionSortedIDs(left))
		}
		if backlog > budget && passes < 2 {
			t.Fatalf("seed %d: a backlog of %d drained in %d pass(es) with budget %d; the fixture did not exercise paging", seed, backlog, passes, budget)
		}
	}
}

func agedTrackingRuns(order string, n int, from time.Time) []beads.Bead {
	out := make([]beads.Bead, 0, n)
	for i := 0; i < n; i++ {
		out = append(out, beads.Bead{
			ID:        fmt.Sprintf("%s-%03d", order, i),
			Title:     "order:" + order,
			Status:    "closed",
			Type:      "task",
			CreatedAt: from.Add(time.Duration(i) * time.Second),
			Labels:    []string{"order-run:" + order, labelOrderTracking},
			Ephemeral: true,
		})
	}
	return out
}

// TestSweepClosedRetentionBoundedLogsTimeoutDuringRead pins the distinct
// outcome for a pass whose time budget runs out before its first delete: it
// prunes nothing, reports timedOut, and says the read used the budget instead
// of looking like a pass with nothing eligible.
func TestSweepClosedRetentionBoundedLogsTimeoutDuringRead(t *testing.T) {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	seed := agedTrackingRuns("busy", minClosedOrderTrackingRetained+5, now.Add(-48*time.Hour))
	store := beads.NewMemStoreFrom(100, seed, nil)
	logs := captureStdLog(t)
	deleted, timedOut, err := sweepClosedOrderTrackingRetentionBounded(store, now, orderTrackingRetentionPolicy{
		deleteAfterClose: 12 * time.Hour,
		retainLast:       minClosedOrderTrackingRetained,
	}, nil, 100, func() bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	if deleted != 0 || !timedOut {
		t.Fatalf("deleted=%d timedOut=%v, want 0 and true", deleted, timedOut)
	}
	got := logs.String()
	for _, want := range []string{
		"read 15 aged candidate(s) (page 2100) and floor anchors for 1 order(s) in ",
		"; 5 eligible",
		"the pass time budget ran out during the candidate read",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("log = %q, want it to contain %q", got, want)
		}
	}
}

// TestSweepClosedRetentionBoundedPagedPassKeepsFloor pins a paged pass end to
// end: it deletes every eligible run of the page and keeps the order's newest
// retain-floor runs.
func TestSweepClosedRetentionBoundedPagedPassKeepsFloor(t *testing.T) {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	seed := agedTrackingRuns("busy", 40, now.Add(-48*time.Hour))
	store := beads.NewMemStoreFrom(100, seed, nil)
	policy := orderTrackingRetentionPolicy{deleteAfterClose: 12 * time.Hour, retainLast: minClosedOrderTrackingRetained}
	deleted, _, err := sweepClosedOrderTrackingRetentionBounded(store, now, policy, nil, 30, nil)
	if err != nil {
		t.Fatal(err)
	}
	if deleted != 30 {
		t.Fatalf("deleted = %d, want 30", deleted)
	}
	for i := 0; i < 40; i++ {
		id := fmt.Sprintf("busy-%03d", i)
		_, getErr := store.Get(id)
		if kept := getErr == nil; kept != (i >= 30) {
			t.Fatalf("%s kept=%v, want only the newest %d kept", id, kept, minClosedOrderTrackingRetained)
		}
	}
}

// TestSweepClosedRetentionBoundedLogsHeadBlockedPage pins the warning for the
// one way an oldest-first page can wedge: when more never-deletable floor runs
// sit at the old end than the page has room for, every pass reads a full page,
// prunes 0, and must say so rather than report nothing eligible.
func TestSweepClosedRetentionBoundedLogsHeadBlockedPage(t *testing.T) {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	oldest := now.Add(-30 * 24 * time.Hour)
	var seed []beads.Bead
	// Sparse orders: each holds exactly its retain floor, all past the TTL,
	// so none is deletable and together they fill the page.
	sparse := orderTrackingRetentionPageHeadroom/minClosedOrderTrackingRetained + 1
	for k := 0; k < sparse; k++ {
		seed = append(seed, agedTrackingRuns(fmt.Sprintf("sparse%03d", k), minClosedOrderTrackingRetained, oldest.Add(time.Duration(k)*time.Minute))...)
	}
	// A busy order with eligible runs newer than every sparse run.
	seed = append(seed, agedTrackingRuns("busy", minClosedOrderTrackingRetained+5, now.Add(-48*time.Hour))...)
	store := beads.NewMemStoreFrom(100000, seed, nil)
	logs := captureStdLog(t)
	deleted, _, err := sweepClosedOrderTrackingRetentionBounded(store, now, orderTrackingRetentionPolicy{
		deleteAfterClose: 12 * time.Hour,
		retainLast:       minClosedOrderTrackingRetained,
	}, nil, 1, nil)
	if err != nil {
		t.Fatal(err)
	}
	if deleted != 0 {
		t.Fatalf("deleted = %d, want 0 from a head-blocked page", deleted)
	}
	if got := logs.String(); !strings.Contains(got, "head-blocked") {
		t.Fatalf("log = %q, want the head-blocked warning", got)
	}
}
