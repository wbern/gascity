package orders

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/convergence"
)

// This file holds the order-class typed READ surface plus the mixed
// orders+graph reads. It confines the order-tracking / order-run label codec and
// the bead->OrderRun projection so cmd/gc and internal/api hold OrderRun values
// (or typed verdicts) rather than raw order beads.
//
// Read tiers are declared per method and preserved from the ops they replace:
//   - RecentRunsAll / OpenRuns (the dispatch cooldown/single-flight index) read
//     the LIVE tier — cache-bypass is the duplicate-dispatch guarantee.
//   - StaleOpenRuns / StaleNotClosedRuns / OrphanedOpenRuns (the sweeps that
//     clear that gate) read the LIVE tier too, so they see every tracking bead
//     OpenRuns does.
//   - LastRun / Cursor preserve the dispatcher's pre-existing bare-List tier so
//     the migration is behavior-preserving.
//   - Get / RunDetail are the by-id detail reads (bare Get).

// The close-verify retry parameters mirror the dispatcher's original
// closeAndVerifyOrderTrackingBeads: three attempts with a short backoff between
// each, so a store that briefly reports a bead still open (Dolt write lag) is
// re-verified rather than treated as a failed close.
const (
	closeVerifyAttempts   = 3
	closeVerifyRetryDelay = 25 * time.Millisecond
)

// Get reads the tracking/run bead named by handle and projects it onto an
// OrderRun. The handle arrives WITH orders-class context (a typed order endpoint
// or list), so no class discovery is needed; it reads the bare tier (a by-id
// detail read is cache-tolerant). A bead that carries no order-run label / order:
// title still decodes (best-effort scoped name) so a caller that already holds a
// valid handle gets its fields back. Provided as the typed by-id contract; the
// API order-history-detail path (an exempt by-id federation surface that still
// emits raw labels on the wire) will migrate onto it in WI-6/7.
func (s *Store) Get(handle string) (OrderRun, error) {
	if s.store == (beads.OrdersStore{}) {
		return OrderRun{}, fmt.Errorf("orders get %q: nil store", handle)
	}
	b, err := s.store.Get(handle)
	if err != nil {
		return OrderRun{}, fmt.Errorf("orders get %q: %w", handle, err)
	}
	name, _ := NameFromTrackingBead(b)
	return decodeRun(name, b), nil
}

// RunDetail is the by-id detail projection: an OrderRun paired with the run's
// exec-gate output. It is provided as the typed by-id contract that will back the
// order-history-detail handler once that path migrates off its raw bead + inline
// convergence.gate_* crack (WI-6/7); the handler is an exempt by-id federation
// surface today and has no production caller here yet.
type RunDetail struct {
	// Run is the decoded order run.
	Run OrderRun
	// Gate is the run's captured exec-gate output (empty when the run has none).
	Gate convergence.GateOutput
}

// RunDetail reads the tracking/run bead named by handle and projects it onto a
// RunDetail (OrderRun + the run's gate output). The gate-output vocabulary stays
// owned by internal/convergence; only the typed GateOutput escapes.
func (s *Store) RunDetail(handle string) (RunDetail, error) {
	if s.store == (beads.OrdersStore{}) {
		return RunDetail{}, fmt.Errorf("orders run detail %q: nil store", handle)
	}
	b, err := s.store.Get(handle)
	if err != nil {
		return RunDetail{}, fmt.Errorf("orders run detail %q: %w", handle, err)
	}
	name, _ := NameFromTrackingBead(b)
	return RunDetail{
		Run:  decodeRun(name, b),
		Gate: convergence.GateOutputFromMetadata(b.Metadata),
	}, nil
}

// RecentRunsAll lists up to limit tracking beads across EVERY order (newest-first,
// including closed), decoded into OrderRun. It folds the dispatcher's cooldown
// history index (order_dispatch.go historyEntriesForStore) without per-handle
// Gets — a per-handle read reintroduces the cold-cache serial-query hang
// (#3201/#2893). It reads the LIVE tier (cache-bypass is the duplicate-dispatch
// guarantee); beads with no resolvable order name are skipped, exactly like the
// index fold.
func (s *Store) RecentRunsAll(limit int) ([]OrderRun, error) {
	if s.store == (beads.OrdersStore{}) {
		return nil, nil
	}
	list, err := beads.LiveFor(s.store).List(beads.ListQuery{
		Label:         labelOrderTracking,
		Limit:         limit,
		IncludeClosed: true,
		Sort:          beads.SortCreatedDesc,
		// Both tiers, stated rather than inherited. A policy-wrapped store
		// rewrites TierIssues to TierBoth on the way in (cmd/gc
		// expandPolicyReadTier), so production already reads both — but the
		// backing limit only rides down when the backing set IS the query set,
		// and TierIssues is one of the three predicates that disqualify it
		// (internal/beads nativeListLimitPushdown). Left unstated, this read's
		// whole reason for opting into the bounded limit silently evaporates the
		// moment it runs over an unwrapped store.
		TierMode: beads.TierBoth,
		// Aggregate read: the rows fold into entries[order] = max(CreatedAt), so
		// the backing's created-desc tie-break at the limit boundary is
		// irrelevant. Opt into the bounded backing limit to keep the fetch off
		// the full retained corpus (sr-dp9o).
		AllowBackingCreatedLimit: true,
	})
	return decodeTrackingRuns(list), err
}

// OpenRuns lists the OPEN tracking beads across every order (newest-first),
// decoded into OrderRun. It folds the dispatcher's single-flight open-tracking
// index (order_dispatch.go entriesForStore) onto OrderRun and reads the LIVE
// tier for the same cache-bypass reason as RecentRunsAll. Beads with no
// resolvable order name are skipped.
func (s *Store) OpenRuns() ([]OrderRun, error) {
	if s.store == (beads.OrdersStore{}) {
		return nil, nil
	}
	list, err := beads.LiveFor(s.store).List(beads.ListQuery{
		Label:  labelOrderTracking,
		Status: "open",
		Sort:   beads.SortCreatedDesc,
	})
	return decodeTrackingRuns(list), err
}

// StaleOpenRuns lists the open and in_progress tracking beads whose CreatedAt is
// at or before cutoff, oldest-first, decoded into OrderRun across both tiers
// (legacy issues and wisp). It reads the LIVE tier: the sweep clears the gate
// OpenRuns holds, so it must see the same set rather than a cache snapshot that
// never absorbed the dispatcher's uncached writes (#5832).
//
// It is the read of most of the stale watchdog's 30 s passes, so it asks for
// each status by name: a native Dolt listing cannot exclude a status, so one
// not-closed query would decode every retained closed tracking bead (a week of
// runs by default) only to drop it in Go. open and in_progress are the statuses
// every backing selects exactly. Gas City creates a tracking bead open
// (CreateRun) and only ever closes it; in_progress comes from a claim by hand,
// and the strict open-work gate counts it, so it is read too. A bead parked by
// hand (blocked, deferred, ...) also holds that gate but is in neither query:
// StaleNotClosedRuns lists it, for the on-demand sweep and the watchdog's
// slower passes.
//
// It is the typed read half of the stale-order-tracking sweep: the caller
// applies any order-name filter (run.Scoped), close budget, and the
// sweep-vocabulary metadata close. Names are resolved best-effort (Scoped is ""
// for a tracking bead that carries neither an order-run label nor an order:
// title), matching the sweep's "when no order filter is set, close every stale
// tracking bead" behavior.
func (s *Store) StaleOpenRuns(cutoff time.Time) ([]OrderRun, error) {
	if s.store == (beads.OrdersStore{}) {
		return nil, nil
	}
	// Open first: a claim moves a bead forward to in_progress, so a bead
	// claimed between the two reads is read twice rather than missed.
	return staleRuns(beads.LiveFor(s.store), cutoff, "open", "in_progress")
}

// StaleNotClosedRuns lists every not-closed tracking bead whose CreatedAt is at
// or before cutoff, oldest-first, decoded into OrderRun across both tiers: the
// whole set the strict open-work gate counts, a tracking bead parked by hand
// (blocked, deferred, ...) included. Like StaleOpenRuns it reads the LIVE tier
// and is a typed read half of the stale-order-tracking sweep, with the same
// best-effort names.
//
// It is the read of the on-demand sweep (gc order sweep-tracking, which the
// core order-tracking-sweep order runs every minute) and of the stale
// watchdog's slower passes (every ten minutes), so a parked tracking bead
// releases its order once it is stale rather than holding it until the next
// boot. It reads every not-closed status in one query, so a native Dolt store
// decodes the retained closed tracking history for it, as it already does when
// gc order sweep-tracking reads that history to prune it.
func (s *Store) StaleNotClosedRuns(cutoff time.Time) ([]OrderRun, error) {
	if s.store == (beads.OrdersStore{}) {
		return nil, nil
	}
	return staleRuns(beads.LiveFor(s.store), cutoff, everyNotClosed)
}

// staleRuns is the stale readers' shared body: the tracking beads in statuses
// whose CreatedAt is at or before cutoff, oldest-first, read through live. A
// bead with no CreatedAt is never stale.
func staleRuns(live beads.LiveReader, cutoff time.Time, statuses ...string) ([]OrderRun, error) {
	all, err := sweepTrackingBeads(live, statuses...)
	if err != nil {
		return nil, err
	}
	out := make([]OrderRun, 0, len(all))
	for _, b := range all {
		if b.CreatedAt.IsZero() || b.CreatedAt.After(cutoff) {
			continue
		}
		name, _ := NameFromTrackingBead(b)
		out = append(out, decodeRun(name, b))
	}
	return out, nil
}

// OrphanedOpenRuns lists every not-closed tracking bead EXCEPT pre-dispatch
// trigger-env-failure markers (which the open-work gate intentionally keeps open
// until the normal stale sweep), oldest-first, decoded into OrderRun across both
// tiers. Like StaleOpenRuns it reads the LIVE tier, so it sees every tracking
// bead OpenRuns does. Like StaleNotClosedRuns it reads every not-closed status
// in one query, a tracking bead parked by hand included: it runs once per boot,
// so it can afford the closed rows a native Dolt store decodes for that query.
// It is the typed read half of the orphaned-order-tracking startup sweep; the
// caller closes the returned runs via CloseRuns. Names are best-effort (the
// sweep closes by ID and does not resolve names).
func (s *Store) OrphanedOpenRuns() ([]OrderRun, error) {
	if s.store == (beads.OrdersStore{}) {
		return nil, nil
	}
	all, err := sweepTrackingBeads(beads.LiveFor(s.store), everyNotClosed)
	if err != nil {
		return nil, err
	}
	out := make([]OrderRun, 0, len(all))
	for _, b := range all {
		if beadLabelsContain(b.Labels, labelTriggerEnvFail) {
			continue
		}
		name, _ := NameFromTrackingBead(b)
		out = append(out, decodeRun(name, b))
	}
	return out, nil
}

// everyNotClosed is the ListQuery status that selects every tracking bead that
// is not closed, whatever its status.
const everyNotClosed = ""

// sweepTrackingBeads is the sweep readers' shared LIVE read through live: the
// tracking beads in each of statuses, one query per status across both tiers.
// A bead two queries both read is listed once, and the list is oldest-first so
// the caller's close budget drains the oldest jam rather than letting newer
// beads starve it. No query carries a backing limit: callers post-filter
// before applying their close budget.
func sweepTrackingBeads(live beads.LiveReader, statuses ...string) ([]beads.Bead, error) {
	var out []beads.Bead
	seen := make(map[string]bool)
	for _, status := range statuses {
		list, err := live.List(beads.ListQuery{
			Label:    labelOrderTracking,
			Status:   status,
			Sort:     beads.SortCreatedAsc,
			TierMode: beads.TierBoth,
		})
		if err != nil {
			return nil, err
		}
		for _, b := range list {
			if !seen[b.ID] {
				seen[b.ID] = true
				out = append(out, b)
			}
		}
	}
	beads.SortBeads(out, beads.SortCreatedAsc)
	return out, nil
}

// ClosedRunsForRetention lists the CLOSED tracking beads across every order
// (the unbounded read; production retention uses ClosedRunsForRetentionBounded,
// and this stays as the part of the OrdersStore contract and the full-read
// oracle the bounded read is tested against)
// (newest-first, both tiers), decoded into OrderRun on the LIVE tier — the read
// half of the closed-tracking retention prune. The caller buckets by order name
// (using the legacy bucket for an unresolvable name), keeps the recent-history
// floor, and deletes the aged remainder. Names are resolved best-effort so an
// unresolvable-name bead can be routed to the legacy retention bucket.
func (s *Store) ClosedRunsForRetention() ([]OrderRun, error) {
	if s.store == (beads.OrdersStore{}) {
		return nil, nil
	}
	list, err := beads.LiveFor(s.store).List(beads.ListQuery{
		Status:   "closed",
		Label:    labelOrderTracking,
		Sort:     beads.SortCreatedDesc,
		TierMode: beads.TierBoth,
	})
	if err != nil {
		return nil, err
	}
	out := make([]OrderRun, 0, len(list))
	for _, b := range list {
		name, _ := NameFromTrackingBead(b)
		out = append(out, decodeRun(name, b))
	}
	return out, nil
}

// retentionAnchorOverfetch scales the per-order anchor read limit so non-tracking
// rows sharing the order-run label do not crowd the tracking anchors out.
const retentionAnchorOverfetch = 4

// ClosedRunsForRetentionBounded is the bounded sibling of ClosedRunsForRetention
// for the closed-tracking retention prune. The full read lists EVERY closed
// tracking bead on every call (tens of thousands of rows, ~211 s per sweep and
// frequently timing out), only to delete a handful. This read returns just what
// the prune's decision depends on:
//
//   - every closed tracking bead created before cutoff: for any bead with
//     UpdatedAt >= CreatedAt (always true for real beads) reference time
//     UpdatedAt (falling back to CreatedAt) < cutoff implies CreatedAt < cutoff,
//     so these are the only beads that can be eligible. EXACTNESS (not safety)
//     depends on that ordering: a bead with UpdatedAt < CreatedAt could be
//     missed, which only means it is deleted later, never earlier.
//     CreatedBefore is pushed to the backing store (bd list --created-before);
//     and
//   - for each order seen among those candidates, that order's newest floor
//     closed tracking beads, so the recent-history floor still anchors against
//     the order's real newest runs and not merely against its newest old ones.
//
// SAFETY, by construction: the prune keeps the newest `floor` runs of each order
// and deletes the older ones past cutoff. Every row here is a row the full read
// would also return, so a row's rank within this set is never higher than its
// rank within the full set. Anything the prune would delete from this set it
// would therefore also delete from the full set. A missing anchor (a crowded or
// failed floor query, an unresolvable order name) can only make the prune delete
// LESS, never more. Callers keep the same bucketing, sort and delete logic.
//
// The floor query reads the order-run:<name> label, which also rides graph and
// molecule roots, so its result is filtered to tracking beads after the fact.
func (s *Store) ClosedRunsForRetentionBounded(cutoff time.Time, floor int) ([]OrderRun, error) {
	runs, _, err := s.ClosedRunsForRetentionPage(cutoff, floor, 0, nil)
	return runs, err
}

// RetentionPageStats describes one ClosedRunsForRetentionPage read, so the
// retention sweep can tell "nothing eligible" from a page wedged by rows it
// can never delete, and see where a slow read spent its time.
type RetentionPageStats struct {
	// Candidates is the number of closed tracking rows created before the
	// cutoff that the candidate read returned.
	Candidates int
	// PageFull reports that a paged read returned a whole page, so more aged
	// candidates may sit behind it.
	PageFull bool
	// AnchorOrders is the number of orders whose floor anchors were read.
	AnchorOrders int
	// SkippedAnchorOrders is the number of orders seen in the candidates whose
	// floor-anchor read was skipped because stopAnchors reported true.
	SkippedAnchorOrders int
}

// ClosedRunsForRetentionPage is ClosedRunsForRetentionBounded with two bounds
// for a time-limited retention pass (gcw-pujr7).
//
// page > 0 reads only the page OLDEST closed tracking rows created before
// cutoff (SortCreatedAsc + Limit, pushed to the backing through
// AllowBackingCreatedLimit), instead of every aged row. Without it a large
// backlog makes the read alone outlast the pass budget, so nothing is pruned
// and the backlog keeps growing. Oldest-first is also the drain order. page <= 0
// keeps the full newest-first candidate read.
//
// stopAnchors, when non-nil, is checked before each per-order floor-anchor
// read; once it reports true the remaining orders' anchors are skipped. Every
// anchor read costs a wide backing read of its own, one per order in the page,
// so a pass can otherwise spend its whole budget there. Orders are visited in
// name order.
//
// Both bounds keep the SAFETY argument of ClosedRunsForRetentionBounded: a page
// is a subset of the full candidate set, and an order without its anchors is
// ranked against its page rows alone, so its newest page rows are held back as
// its floor. Either way a row's rank here is never higher than in the full read
// and the prune can only delete LESS. A full page whose rows are all held back
// deletes nothing; the stats let the caller report that as a wedged page.
func (s *Store) ClosedRunsForRetentionPage(cutoff time.Time, floor, page int, stopAnchors func() bool) ([]OrderRun, RetentionPageStats, error) {
	var stats RetentionPageStats
	if s.store == (beads.OrdersStore{}) {
		return nil, stats, nil
	}
	if floor < 1 {
		floor = 1
	}
	live := beads.LiveFor(s.store)
	query := beads.ListQuery{
		Status:        "closed",
		Label:         labelOrderTracking,
		CreatedBefore: cutoff,
		Sort:          beads.SortCreatedDesc,
		TierMode:      beads.TierBoth,
	}
	if page > 0 {
		// The created-asc backing tie-break (id ASC) matches the canonical
		// order, so the backing's page is the exact oldest page.
		query.Sort = beads.SortCreatedAsc
		query.Limit = page
		query.AllowBackingCreatedLimit = true
	}
	candidates, err := live.List(query)
	if err != nil {
		return nil, stats, err
	}
	stats.Candidates = len(candidates)
	stats.PageFull = page > 0 && len(candidates) >= page
	if len(candidates) == 0 {
		return nil, stats, nil
	}
	out := make([]OrderRun, 0, len(candidates)+floor)
	seen := make(map[string]struct{}, len(candidates))
	nameSet := make(map[string]struct{})
	for _, b := range candidates {
		name, _ := NameFromTrackingBead(b)
		out = append(out, decodeRun(name, b))
		seen[b.ID] = struct{}{}
		if name != "" {
			nameSet[name] = struct{}{}
		}
	}
	names := make([]string, 0, len(nameSet))
	for name := range nameSet {
		names = append(names, name)
	}
	slices.Sort(names)
	for i, name := range names {
		if stopAnchors != nil && stopAnchors() {
			stats.SkippedAnchorOrders = len(names) - i
			break
		}
		stats.AnchorOrders++
		newest, err := live.List(beads.ListQuery{
			Status: "closed",
			Label:  labelOrderRunPrefix + name,
			// The label also rides non-tracking roots, which are dropped
			// after the read, so over-fetch to keep them from crowding the
			// tracking anchors out of the limit.
			Limit:    floor * retentionAnchorOverfetch,
			Sort:     beads.SortCreatedDesc,
			TierMode: beads.TierBoth,
			// The anchors only need the newest rows by created_at, and the
			// backing's id-ASC tie-break at the limit boundary can only swap
			// rows that share the boundary created_at. That is outside the
			// documented contract of AllowBackingCreatedLimit (which names
			// max(created_at) reducers): here a boundary tie can drop one
			// anchor. A dropped anchor is safe (the prune deletes less, see
			// SAFETY) and the alternative is listing the order's whole closed
			// history, which is the read this method exists to avoid.
			AllowBackingCreatedLimit: true,
		})
		if err != nil {
			// Return the error: a missing anchor would make the pre-delete
			// count undercount against the fail-closed confirm gate.
			return nil, stats, fmt.Errorf("reading retention floor anchors for order %q: %w", name, err)
		}
		for _, b := range newest {
			if !beadLabelsContain(b.Labels, labelOrderTracking) {
				continue
			}
			// Bucket by the row's OWN order name, as the full read does. A
			// bead carrying several order-run: labels is queried under each
			// of them, and decoding it under the queried name would move it
			// into another order's bucket and inflate that bucket's rank.
			own, _ := NameFromTrackingBead(b)
			if own != name {
				continue
			}
			if _, dup := seen[b.ID]; dup {
				continue
			}
			seen[b.ID] = struct{}{}
			out = append(out, decodeRun(own, b))
		}
	}
	return out, stats, nil
}

// CloseRuns closes a batch of tracking beads, stamping close_reason so
// validation.on-close cities accept the close, then re-verifies that every id is
// closed — retrying a bounded number of times with a short backoff to tolerate a
// store that briefly reports a just-closed bead as still open (Dolt write lag).
// It returns the number of beads actually closed. It is the byte-identical
// replacement for the dispatcher's closeAndVerifyOrderTrackingBeads for the
// close_reason-only close sites (dispatch completion, orphaned-startup sweep).
// ctx cancels the inter-attempt backoff.
//
// DRIFT GUARD: this retry loop (attempts/backoff via closeVerifyAttempts +
// closeVerifyRetryDelay, plus uniqueNonEmptyIDs / openIDs / waitCloseRetry) is a
// deliberate twin of cmd/gc/order_dispatch.go closeAndVerifyOrderTrackingBeads,
// which survives for the stale sweep's richer sweep-vocabulary metadata close.
// Any change to the retry policy MUST land in both.
func (s *Store) CloseRuns(ctx context.Context, ids []string, reason string) (int, error) {
	ids = uniqueNonEmptyIDs(ids)
	if len(ids) == 0 {
		return 0, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if s.store == (beads.OrdersStore{}) {
		return 0, fmt.Errorf("order-tracking close: nil store")
	}
	metadata := map[string]string{"close_reason": reason}

	closed := 0
	var lastErr error
	for attempt := 1; attempt <= closeVerifyAttempts; attempt++ {
		n, err := s.store.CloseAll(ids, metadata)
		closed += n
		if closed > len(ids) {
			closed = len(ids)
		}
		if err != nil {
			lastErr = fmt.Errorf("closing order-tracking beads %s: %w", strings.Join(ids, ", "), err)
			if attempt < closeVerifyAttempts {
				if waitErr := s.waitCloseRetry(ctx); waitErr != nil {
					return closed, errors.Join(lastErr, waitErr)
				}
			}
			continue
		}
		openIDs, err := s.openIDs(ids)
		if err != nil {
			lastErr = fmt.Errorf("verifying order-tracking close for %s: %w", strings.Join(ids, ", "), err)
			if attempt < closeVerifyAttempts {
				if waitErr := s.waitCloseRetry(ctx); waitErr != nil {
					return closed, errors.Join(lastErr, waitErr)
				}
			}
			continue
		}
		if len(openIDs) == 0 {
			return closed, nil
		}
		lastErr = fmt.Errorf("verifying order-tracking close: still open: %s", strings.Join(openIDs, ", "))
		if attempt < closeVerifyAttempts {
			if waitErr := s.waitCloseRetry(ctx); waitErr != nil {
				return closed, errors.Join(lastErr, waitErr)
			}
		}
	}
	return closed, lastErr
}

// CloseRunsSwept closes tracking runs with the stale-sweep audit metadata.
func (s *Store) CloseRunsSwept(ctx context.Context, ids []string, reason, sweptBy string) (int, error) {
	ids = uniqueNonEmptyIDs(ids)
	if len(ids) == 0 {
		return 0, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if s.store == (beads.OrdersStore{}) {
		return 0, fmt.Errorf("order-tracking close: nil store")
	}
	metadata := map[string]string{"close_reason": reason, "order_tracking_sweep": reason}
	if sweptBy != "" {
		metadata["order_tracking_sweep_by"] = sweptBy
	}
	closed := 0
	var lastErr error
	for attempt := 1; attempt <= closeVerifyAttempts; attempt++ {
		n, err := s.store.CloseAll(ids, metadata)
		closed += n
		if closed > len(ids) {
			closed = len(ids)
		}
		if err == nil {
			openIDs, openErr := s.openIDs(ids)
			if openErr == nil && len(openIDs) == 0 {
				return closed, nil
			}
			if openErr != nil {
				err = openErr
			} else {
				err = fmt.Errorf("still open: %s", strings.Join(openIDs, ", "))
			}
		}
		lastErr = fmt.Errorf("closing swept order-tracking beads %s: %w", strings.Join(ids, ", "), err)
		if attempt < closeVerifyAttempts {
			if waitErr := s.waitCloseRetry(ctx); waitErr != nil {
				return closed, errors.Join(lastErr, waitErr)
			}
		}
	}
	return closed, lastErr
}

func (s *Store) waitCloseRetry(ctx context.Context) error {
	timer := time.NewTimer(closeVerifyRetryDelay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// openIDs returns the subset of ids whose tracking bead is still open. Beads that
// no longer exist are treated as closed (dropped).
func (s *Store) openIDs(ids []string) ([]string, error) {
	var openIDs []string
	for _, id := range ids {
		b, err := s.store.Get(id)
		if errors.Is(err, beads.ErrNotFound) {
			continue
		}
		if err != nil {
			return openIDs, err
		}
		if b.Status != "closed" {
			openIDs = append(openIDs, id)
		}
	}
	return openIDs, nil
}

func uniqueNonEmptyIDs(ids []string) []string {
	out := make([]string, 0, len(ids))
	seen := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

// MarkFailed stamps the wisp-failure outcome on a tracking bead in ONE Update,
// optionally appending the event cursor labels (order:<scoped>, seq:<N>) when the
// order is event-triggered with a non-nil cursor. Combining the outcome and
// cursor labels in a single Update is load-bearing: SetOutcome followed by
// SetCursor would be two writes and is NOT byte-equivalent to the dispatcher's
// original markTrackingFailure. cursor is nil for non-event triggers (no cursor
// labels), matching the caller's a.Trigger=="event" && headSeq>0 guard.
//
// It returns the RAW Update error unwrapped: the sole caller (the dispatcher's
// markTrackingFailure) logs it under its own "failed to mark tracking bead %s as
// failed: %v" context, so wrapping here would double the context in the operator
// log.
func (s *Store) MarkFailed(runID, scoped string, outcome RunOutcome, cursor *EventCursor) error {
	labels := outcome.Labels()
	if cursor != nil {
		labels = append(labels,
			labelOrderTitlePrefix+scoped,
			fmt.Sprintf("%s%d", labelSeqPrefix, uint64(*cursor)),
		)
	}
	return s.store.Update(runID, beads.UpdateOpts{Labels: labels})
}

// LastRun reports the most recent run time (the cooldown clock) for the named
// order, unioning the order-run:<name> evidence across the orders leg and the
// graph leg. It is a MIXED orders+graph read: the order-run label rides both
// order-tracking beads (orders class) and wisp/molecule roots (graph class), so
// reading only one class would miss the other under a graph-store split
// (cursor/cooldown regression). It preserves the dispatcher's original bare-List
// tier and its partial-tier-error tolerance (surviving rows win; the error is
// logged, not returned, once any row is in hand).
func (s *Store) LastRun(name string) (time.Time, error) {
	label := labelOrderRunPrefix + name
	var latest time.Time
	for _, store := range s.mixedLegStores() {
		// One leg of a federation: an order's run evidence is a tracking bead
		// (orders), a wisp or graph.v2 root (graph) or, for a v1 poured
		// formula, a work-class root on the work leg the dispatcher's gate
		// adds. Each leg is read by the run label; a miss on one is covered
		// by the leg that holds the row.
		var results []beads.Bead
		err := beads.FederatedRead(func() error {
			var readErr error
			results, readErr = lastRunRecords(store, label, 1)
			return readErr
		})
		if err != nil {
			if len(results) == 0 {
				return time.Time{}, err
			}
			runtimeHelpersLogf("orders: last-run lookup partially failed for %s: %v", name, err)
		}
		if len(results) == 0 {
			continue
		}
		if results[0].CreatedAt.After(latest) {
			latest = results[0].CreatedAt
		}
	}
	return latest, nil
}

// runRecordScanBound is how far back an order's run reads look past beads
// that carry its order-run label without being one of its run records
// (IsRunRecord): the newest bead is read first, and only when it is no run
// record are this many read, so the ga-klv bound holds for a store with none.
const runRecordScanBound = 64

// lastRunRecords is NewestRunRecords over store's beads carrying label
// (newest first, both tiers, closed included, live).
func lastRunRecords(store beads.Store, label string, n int) ([]beads.Bead, error) {
	return NewestRunRecords(func(limit int) ([]beads.Bead, error) {
		// Live: over a CachingStore a hard backing failure of this
		// closed-history read comes back as a partial result holding only the
		// cached open rows, which would read as surviving rows and shorten the
		// cooldown or regress the cursor.
		return beads.HandlesFor(store).Live.List(beads.ListQuery{
			Label:         label,
			Limit:         limit,
			IncludeClosed: true,
			Sort:          beads.SortCreatedDesc,
			TierMode:      beads.TierBoth,
			// Aggregate read over the newest rows. For LastRun it reduces to
			// max(CreatedAt), so the backing tie-break at the boundary is
			// irrelevant; for Cursor see its own note.
			AllowBackingCreatedLimit: n == 1,
		})
	}, n)
}

// NewestRunRecords is list's run records (IsRunRecord), up to n, newest
// first: list(n), and when a newer bead that is no run record displaced
// one, the run records among list(n + runRecordScanBound), so the second
// read never asks for fewer rows than the first. list reads an
// order's run-labeled beads newest first, limit at most. LastRun, Cursor and
// the storebinding adapter share it (the #7766 review).
func NewestRunRecords(list func(limit int) ([]beads.Bead, error), n int) ([]beads.Bead, error) {
	results, err := list(n)
	records := slices.DeleteFunc(slices.Clone(results), func(b beads.Bead) bool { return !IsRunRecord(b) })
	if len(records) == len(results) {
		return records, err
	}
	results, err = list(n + runRecordScanBound)
	records = slices.DeleteFunc(results, func(b beads.Bead) bool { return !IsRunRecord(b) })
	if len(records) > n {
		records = records[:n]
	}
	return records, err
}

// Cursor reports the max event seq (the order's event-bus high-water mark) for
// the named order, unioning across the orders leg and the graph leg. Like
// LastRun it is a MIXED orders+graph read (the seq labels ride both tracking
// beads and wisp roots) and preserves the dispatcher's original bare-List tier
// and partial-tier-error tolerance.
func (s *Store) Cursor(name string) EventCursor {
	label := labelOrderRunPrefix + name
	var latest uint64
	for _, store := range s.mixedLegStores() {
		// Live, for LastRun's reason: a cached partial answer would regress the
		// cursor to the open rows' seqs and replay consumed events. Only run
		// records count (IsRunRecord).
		//
		// Deliberately NOT an AllowBackingCreatedLimit caller (lastRunRecords
		// sets it only for a one-row read). This read reduces to
		// MaxSeqFromLabels — a max over seq, a DIFFERENT column than the
		// created_at sort key. The backing breaks created_at ties by id ASC, so a
		// bounded backing created-desc read keeps the smaller-id members of the
		// newest second and drops the larger ids; because seq is forward-only the
		// max-seq run is exactly that newest largest-id row, so a bounded backing
		// read could omit it and regress the event cursor into replaying consumed
		// events. Fetch the full candidate set so ApplyListQuery cuts the canonical
		// (created_at DESC, id DESC) prefix, which keeps the max-seq run at the
		// front (the Limit is an exact client-side cap).
		results, err := lastRunRecords(store, label, 10)
		if err != nil {
			if len(results) == 0 {
				runtimeHelpersLogf("orders: cursor lookup failed for %s: %v", name, err)
				continue
			}
			runtimeHelpersLogf("orders: cursor lookup partially failed for %s: %v", name, err)
		}
		if len(results) == 0 {
			continue
		}
		labelSets := make([][]string, 0, len(results))
		for _, b := range results {
			labelSets = append(labelSets, b.Labels)
		}
		if seq := MaxSeqFromLabels(labelSets); seq > latest {
			latest = seq
		}
	}
	return EventCursor(latest)
}

// HasOpenWork reports whether any in-flight work exists for the scoped order:
// an open order-tracking bead (orders class), or an open wisp/molecule root whose
// subtree still holds open work (graph class). It is a MIXED orders+graph read:
// it unions the order-run:<scoped> list across the orders leg and the graph leg
// (so a split store still sees both classes) on the LIVE tier, classifies
// order-tracking beads inline, and defers each wisp-root subtree verdict to
// wispHasOpenWork — the graph-walk predicate that stays graph-owned in the
// controller (the wisp-subtree traversal is graph residual). Only the boolean
// verdict escapes the edge.
func (s *Store) HasOpenWork(scoped string, wispHasOpenWork func(store beads.Store, root beads.Bead) (bool, error)) (bool, error) {
	label := labelOrderRunPrefix + scoped
	for _, store := range s.mixedLegStores() {
		results, err := beads.HandlesFor(store).Live.List(beads.ListQuery{
			Label:    label,
			Sort:     beads.SortCreatedDesc,
			TierMode: beads.TierBoth,
		})
		if err != nil {
			return false, fmt.Errorf("listing order work beads: %w", err)
		}
		for _, b := range results {
			if b.Status == "closed" || !IsRunRecord(b) { // a plain bead carrying the label is no run (mc-v8g4p)
				continue
			}
			if beadLabelsContain(b.Labels, labelOrderTracking) {
				return true, nil
			}
			if wispHasOpenWork == nil {
				continue
			}
			open, err := wispHasOpenWork(store, b)
			if err != nil {
				return false, err
			}
			if open {
				return true, nil
			}
		}
	}
	return false, nil
}
