package main

import (
	"errors"
	"fmt"
	"strings"

	"github.com/gastownhall/gascity/internal/beadmeta"
	"github.com/gastownhall/gascity/internal/beads"
)

// orderTrackingRetentionDeleteBatchSize is how many eligible candidates one
// step of the bounded retention sweep guards and deletes together.
//
// WHY: the per-bead path paid two predicate-form List reads (the
// gc.root_bead_id membership read and the ParentID walk read) plus a
// dep-unwind and a Delete for every bead. On GC3 hq a predicate List costs
// ~0.5 s whatever it returns, so a 30 s pass pruned 0-42 beads against ~800/h
// created and the table grew to 81k rows (gci-gvwz1u). A batch step costs one
// whole-store read and one batched delete, whatever its size.
//
// The size bounds how far a step can run past the pass time budget, which is
// checked before each step: one store read plus one batched delete of this
// many ids. 200 keeps that to a few seconds on GC3 while still amortizing the
// store read across a few hundred deletes.
const orderTrackingRetentionDeleteBatchSize = 200

// errRetentionGuardStoreRead marks a failed whole-store read of
// retentionStrandGuardBatch. The sweep stops at it rather than paying the same
// failing read for every later batch.
var errRetentionGuardStoreRead = errors.New("order-tracking retention strand-guard store read failed")

// retentionStrandGuardBatch is assertWorkflowDeleteLeavesNothingStranded(store,
// id, nil) for every id in ids, with one whole-store read standing in for the
// two per-bead List reads on the common shape.
//
// The per-bead guard refuses id only when (a) a non-closed bead other than id
// carries gc.root_bead_id == id, or (b) its descendant walk reaches an open
// bead, which needs at least one ParentID child of id, or a graph dependent,
// which it only looks for when orderWispMayHaveGraphDependents(id's row). The
// store read answers (a), the existence of a ParentID child and id's own row
// for every id at once, using the same TierBoth, closed-included view the
// guard's reads use. An id with none of those is cleared without further
// reads: the per-bead guard could only have cleared it too. Every other id
// (it has a non-closed member, any ParentID child, a row that may have graph
// dependents, or no row at all) goes through the unchanged per-bead guard, so
// the guard's answer for it is exactly the per-bead one. The read skips
// labels: labels only feed the guard's transient-notification carve-out, and
// a bead that needs the carve-out goes through the per-bead guard.
//
// It fails closed: an unreadable store clears nothing and reports
// errRetentionGuardStoreRead. A non-nil expired is
// checked before each per-bead guard; once it reports true the remaining ids
// are left unguarded (neither cleared nor refused) for a later pass, and
// timedOut is set.
func retentionStrandGuardBatch(store beads.OrdersStore, ids []string, expired func() bool) (cleared, refused []string, timedOut bool, err error) {
	if len(ids) == 0 {
		return nil, nil, false, nil
	}
	rows, err := beads.HandlesFor(store).Live.List(beads.ListQuery{
		AllowScan:     true,
		IncludeClosed: true,
		SkipLabels:    true,
		TierMode:      beads.TierBoth,
	})
	if err != nil {
		return nil, nil, false, fmt.Errorf("%w: reading the store to guard %d closed order-tracking bead(s): %w", errRetentionGuardStoreRead, len(ids), err)
	}
	want := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		want[id] = struct{}{}
	}
	own := make(map[string]beads.Bead, len(ids))
	mayOwnWork := make(map[string]bool)
	for _, b := range rows {
		if _, ok := want[b.ID]; ok {
			own[b.ID] = b
		}
		// (a) The membership read, less the carve-out: a non-closed member.
		if root := b.Metadata[beadmeta.RootBeadIDMetadataKey]; root != "" && root != b.ID && b.Status != "closed" {
			if _, ok := want[root]; ok {
				mayOwnWork[root] = true
			}
		}
		// (b) The walk's first read: any ParentID child, open or closed (a
		// closed child is walked through to its own children).
		if b.ParentID != "" && b.ParentID != b.ID {
			if _, ok := want[b.ParentID]; ok {
				mayOwnWork[b.ParentID] = true
			}
		}
	}
	for _, id := range ids {
		row, found := own[id]
		if found && !mayOwnWork[id] && !orderWispMayHaveGraphDependents(row) {
			cleared = append(cleared, id)
			continue
		}
		if expired != nil && expired() {
			return cleared, refused, true, err
		}
		guardErr := assertWorkflowDeleteLeavesNothingStranded(store, id, nil)
		switch {
		case guardErr == nil:
			cleared = append(cleared, id)
		case errors.Is(guardErr, errWorkflowDeleteLiveDescendants):
			refused = append(refused, id)
		default:
			err = errors.Join(err, fmt.Errorf("guarding closed order-tracking bead %q: %w", id, guardErr))
		}
	}
	return cleared, refused, false, err
}

// deleteClosedRetentionIDs deletes ids, which the strand guard has already
// cleared, and returns how many this call removed. An id that is already gone
// (a concurrent wisp GC or overlapping sweep removed it) is neither an error
// nor a deletion, exactly as on the per-bead path.
//
// A store that implements beads.BatchDeleter gets one batched delete
// (`bd delete … --force`: the ids' edges go with them and dependents are
// orphaned, the same end state as the per-bead dep unwind plus Delete). Any
// other store, or a wrapper whose backing lacks the capability, is deleted one
// bead at a time with expired checked before each delete, as before.
func deleteClosedRetentionIDs(store beads.OrdersStore, ids []string, expired func() bool) (deleted int, timedOut bool, err error) {
	if len(ids) == 0 {
		return 0, false, nil
	}
	if batcher, ok := beads.As[beads.BatchDeleter](store); ok {
		n, batchErr := deleteClosedRetentionBatch(batcher, ids)
		if !errors.Is(batchErr, beads.ErrBatchDeleteUnsupported) {
			return n, false, batchErr
		}
	}
	for _, id := range ids {
		if expired != nil && expired() {
			return deleted, true, err
		}
		if delErr := deleteWorkflowBeadUnguarded(store, id); delErr != nil {
			if errors.Is(delErr, beads.ErrNotFound) {
				continue
			}
			err = errors.Join(err, fmt.Errorf("deleting closed order-tracking bead %q: %w", id, delErr))
			continue
		}
		deleted++
	}
	return deleted, false, err
}

// deleteClosedRetentionBatch deletes ids with one DeleteBatch call and returns
// how many it removed.
//
// A batch delete is all-or-nothing on a missing id: bd's Deleter role refuses
// the whole request with "issues not found: …" and deletes nothing. Retention
// races other deleters by design, so one vanished id must not cost the pass
// the rest of its batch. On a not-found failure the batch is split in half and
// each half retried; a single id that still reports not-found is already gone
// and is skipped. k vanished ids cost O(k log n) extra calls. Ids a failed
// batch reports as committed (beads.BatchDeleteError) count as deleted and are
// not retried. Any other failure is returned as is.
func deleteClosedRetentionBatch(batcher beads.BatchDeleter, ids []string) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	err := batcher.DeleteBatch(ids)
	if err == nil {
		return len(ids), nil
	}
	if errors.Is(err, beads.ErrBatchDeleteUnsupported) {
		return 0, err
	}
	rest := ids
	var partial *beads.BatchDeleteError
	if errors.As(err, &partial) && len(partial.Committed) > 0 {
		rest = withoutRetentionIDs(ids, partial.Committed)
	}
	deleted := len(ids) - len(rest)
	if !isRetentionDeleteNotFound(err) {
		return deleted, fmt.Errorf("batch-deleting %d closed order-tracking bead(s): %w", len(rest), err)
	}
	if len(rest) <= 1 {
		return deleted, nil
	}
	mid := len(rest) / 2
	left, leftErr := deleteClosedRetentionBatch(batcher, rest[:mid])
	right, rightErr := deleteClosedRetentionBatch(batcher, rest[mid:])
	return deleted + left + right, errors.Join(leftErr, rightErr)
}

// isRetentionDeleteNotFound reports whether a batch delete failed because an
// id it named does not exist. bd's Deleter role reports that as
// issueops.NotFoundError ("issues not found: <ids>"), which reaches gc either
// in-process or as bd's stderr text; the bead layer's own sentinel covers the
// per-bead fallbacks a wrapper may take. It deliberately does not match a bare
// "not found", which bd also prints for infrastructure faults (a missing
// database or executable) that must surface as errors.
func isRetentionDeleteNotFound(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, beads.ErrNotFound) || strings.Contains(err.Error(), "issues not found")
}

// withoutRetentionIDs returns ids minus drop, keeping ids' order.
func withoutRetentionIDs(ids, drop []string) []string {
	gone := make(map[string]struct{}, len(drop))
	for _, id := range drop {
		gone[id] = struct{}{}
	}
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if _, ok := gone[id]; ok {
			continue
		}
		out = append(out, id)
	}
	return out
}
