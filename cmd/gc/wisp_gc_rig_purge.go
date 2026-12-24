package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/gastownhall/gascity/internal/beadmeta"
	"github.com/gastownhall/gascity/internal/beads"
)

// purgeRigStoresEnv selects whether the wisp GC purges expired closed workflow
// roots from rig stores (the city-store purge never sees them). Values: "off"
// (the default), "dry-run" (log what would be deleted, delete nothing) and "on".
const purgeRigStoresEnv = "GC_WISP_GC_PURGE_RIG_STORES"

// rigPurgeMode is the parsed purgeRigStoresEnv value.
type rigPurgeMode string

// The rig-store purge modes.
const (
	rigPurgeOff    rigPurgeMode = "off"
	rigPurgeDryRun rigPurgeMode = "dry-run"
	rigPurgeOn     rigPurgeMode = "on"
)

// parseRigPurgeMode maps an env value to a mode; anything but "dry-run" or "on"
// (including unset and unrecognized values) is off.
func parseRigPurgeMode(v string) rigPurgeMode {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "off":
		return rigPurgeOff
	case "on":
		return rigPurgeOn
	case "dry-run":
		return rigPurgeDryRun
	default:
		return rigPurgeOff
	}
}

// rigPurgeModeFn reads the mode; a package var so tests can flip it.
var rigPurgeModeFn = func() rigPurgeMode {
	return parseRigPurgeMode(os.Getenv(purgeRigStoresEnv))
}

// purgeClosedRigRoots runs the closed-root purge of the city graph store
// (closedWispGCEntries + purgeExpiredBeadClosures, same ttl, same
// wispGCClosurePurgeBatchCap) against every rig store. In dry-run mode it
// deletes nothing and logs, per rig, the roots and members it would delete. A
// failing rig does not stop the others; its error is returned joined.
//
// The per-rig work stays in this one function so the raw rig store is a local,
// not a parameter of new helpers (storeclass counts raw-store parameters).
func purgeClosedRigRoots(ctx context.Context, rigStores map[string]beads.Store, ttl time.Duration, now time.Time) (int, error) {
	mode := rigPurgeModeFn()
	if mode == rigPurgeOff || ttl <= 0 {
		return 0, nil
	}
	names := make([]string, 0, len(rigStores))
	for name := range rigStores {
		names = append(names, name)
	}
	slices.Sort(names)
	cutoff := now.Add(-ttl)
	purged := 0
	var sweepErr error
	for _, name := range names {
		if err := ctx.Err(); err != nil {
			return purged, errors.Join(sweepErr, fmt.Errorf("rig purge abandoned before rig %s: %w", name, err))
		}
		start := time.Now()
		store := rigStores[name]
		if store == nil {
			continue
		}
		var rigPurged int
		var rigErr error
		entries, err := closedWispGCEntries(store)
		if err != nil {
			rigErr = fmt.Errorf("listing closed roots: %w", err)
		}
		// Fail closed: references from live beads cannot be ruled out when
		// the listing fails.
		var live []beads.Bead
		if rigErr == nil {
			for _, status := range []string{"open", "in_progress"} {
				beadsOfStatus, listErr := store.List(beads.ListQuery{Status: status, TierMode: beads.TierBoth})
				if listErr != nil {
					rigErr = fmt.Errorf("listing roots referenced by open beads: listing %s beads: %w", status, listErr)
					break
				}
				live = append(live, beadsOfStatus...)
			}
		}
		if rigErr == nil {
			referenced := openBeadReferencedRoots(live)
			candidates := entries[:0:0]
			held := 0
			for _, e := range entries {
				if _, ok := referenced[e.ID]; ok {
					held++
					continue
				}
				candidates = append(candidates, e)
			}
			if mode == rigPurgeOn {
				if held > 0 {
					log.Printf("wisp gc: rig closed-root purge rig=%s kept %d closed root(s) referenced by open beads", name, held)
				}
				rigPurged, rigErr = purgeExpiredBeadClosures(store, candidates, cutoff, wispGCClosurePurgeBatchCap)
			} else {
				// Dry-run: walk, read-only, the closures of up to batchCap
				// expired roots and count the roots whose closure is entirely
				// closed and the members a purge would delete.
				roots, members, walked := 0, 0, 0
				for _, e := range candidates {
					if wispGCClosurePurgeBatchCap > 0 && walked >= wispGCClosurePurgeBatchCap {
						break
					}
					if e.CreatedAt.IsZero() || !e.CreatedAt.Before(cutoff) {
						continue
					}
					walked++
					ids, open, _, walkErr := collectExpiredBeadClosureWithOpen(store, e)
					if walkErr != nil {
						rigErr = errors.Join(rigErr, fmt.Errorf("walking closure of %q: %w", e.ID, walkErr))
						continue
					}
					if len(open) > 0 {
						continue
					}
					roots++
					members += len(ids)
				}
				log.Printf("wisp gc: rig closed-root purge rig=%s mode=%s would_delete_roots=%d would_delete_members=%d held_by_open_refs=%d", name, mode, roots, members, held)
			}
		}
		purged += rigPurged
		log.Printf("wisp gc: rig closed-root purge rig=%s mode=%s purged=%d took=%s", name, mode, rigPurged, time.Since(start).Round(time.Millisecond))
		if rigErr != nil {
			sweepErr = errors.Join(sweepErr, fmt.Errorf("rig %s: %w", name, rigErr))
		}
	}
	return purged, sweepErr
}

// openBeadReferencedRoots returns the ids that a live (open or in_progress)
// bead still points at through molecule_id, gc.workflow_id, gc.root_bead_id or
// its parent. Deleting such a root would strand the live bead, so the rig
// purge keeps it; the closure purge itself guards only open closure members
// and open gc.root_bead_id members.
func openBeadReferencedRoots(live []beads.Bead) map[string]struct{} {
	refs := make(map[string]struct{})
	for _, b := range live {
		for _, key := range []string{beadmeta.MoleculeIDMetadataKey, beadmeta.WorkflowIDMetadataKey, beadmeta.RootBeadIDMetadataKey} {
			if id := strings.TrimSpace(b.Metadata[key]); id != "" {
				refs[id] = struct{}{}
			}
		}
		if id := stepParentID(b); id != "" {
			refs[id] = struct{}{}
		}
	}
	return refs
}
