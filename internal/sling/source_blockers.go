package sling

import (
	"errors"
	"fmt"

	"github.com/gastownhall/gascity/internal/beads"
)

// openSourceBlockerIDs returns the IDs of the beads that currently block
// sourceID: the targets of its "blocks" dependencies whose bead is not closed.
// Closed blockers, non-blocking edges (parent-child, tracks, related), bd
// capability refs, and targets this store does not hold block nothing and are
// left out, so a source with no live blocker yields nil.
func openSourceBlockerIDs(store beads.Store, sourceID string) ([]string, error) {
	if store == nil || sourceID == "" {
		return nil, nil
	}
	deps, err := store.DepList(sourceID, "down")
	if err != nil {
		return nil, fmt.Errorf("listing dependencies of %s: %w", sourceID, err)
	}
	var open []string
	seen := make(map[string]bool, len(deps))
	for _, dep := range deps {
		if dep.Type != "blocks" {
			continue
		}
		target, capability := beads.ExternalBlockerTarget(dep.DependsOnID)
		if capability || target == "" || seen[target] {
			continue
		}
		seen[target] = true
		blocker, err := store.Get(target)
		if errors.Is(err, beads.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("reading blocker %s of %s: %w", target, sourceID, err)
		}
		if blocker.Status == "closed" {
			continue
		}
		open = append(open, target)
	}
	return open, nil
}
