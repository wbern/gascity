package sling

import (
	"errors"
	"fmt"
	"strings"

	"github.com/gastownhall/gascity/internal/beads"
)

// sourceEntryBlockers returns the unsatisfied local readiness dependencies
// that can be copied to the workflow entry steps.
func (deps SlingDeps) sourceEntryBlockers(sourceID string) ([]beads.Dep, error) {
	store := deps.Store
	if store == (beads.WorkStore{}) || sourceID == "" {
		return nil, nil
	}
	edges, err := store.DepList(sourceID, "down")
	if err != nil {
		return nil, fmt.Errorf("listing dependencies of %s: %w", sourceID, err)
	}
	var open []beads.Dep
	seen := make(map[string]bool, len(edges))
	for _, dep := range edges {
		if !beads.IsReadyBlockingDependencyType(dep.Type) {
			continue
		}
		target := strings.TrimSpace(dep.DependsOnID)
		// Copy only local edges. Resolving an explicit external target by
		// its bare ID can accidentally pick up a different, local bead.
		if strings.HasPrefix(strings.ToLower(target), "external:") {
			SlingTracef("skip source entry blocker source=%s blocker=%s type=%s reason=explicit-external-reference", sourceID, target, dep.Type)
			continue
		}
		if target == "" || seen[target] {
			continue
		}
		seen[target] = true
		blocker, err := store.Get(target)
		if errors.Is(err, beads.ErrNotFound) {
			SlingTracef("skip source entry blocker source=%s blocker=%s type=%s reason=missing-in-work-store", sourceID, target, dep.Type)
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("reading blocker %s of %s: %w", target, sourceID, err)
		}
		if beads.DependencySatisfied(blocker.Status, beads.ReadinessWorkOutcome(blocker.Metadata)) {
			continue
		}
		open = append(open, beads.Dep{DependsOnID: target, Type: dep.Type})
	}
	if len(open) > 0 && deps.graphRelocated() {
		SlingTracef("skip source entry blockers source=%s count=%d reason=graph-store-relocated", sourceID, len(open))
		return nil, nil
	}
	return open, nil
}
