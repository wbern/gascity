package main

import (
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/beadmeta"
	"github.com/gastownhall/gascity/internal/beads"
)

// memberWalkCountingStore records every gc.root_bead_id membership read the
// generated-members arm issues (each one is a both-tier metadata scan against
// Dolt) and can fail the read for chosen roots.
type memberWalkCountingStore struct {
	*gcTestStore
	walked   []string
	failRoot map[string]error
}

func (s *memberWalkCountingStore) ListByMetadata(filters map[string]string, limit int, opts ...beads.QueryOpt) ([]beads.Bead, error) {
	if rootID, ok := filters[beadmeta.RootBeadIDMetadataKey]; ok {
		s.walked = append(s.walked, rootID)
		if err := s.failRoot[rootID]; err != nil {
			return nil, err
		}
	}
	return s.gcTestStore.ListByMetadata(filters, limit, opts...)
}

func graphV2Workflow(id, status string, created time.Time) beads.Bead {
	return makeGCBeadWithMetadata(id, created, status, "task", map[string]string{
		beadmeta.KindMetadataKey:            beadmeta.KindWorkflow,
		beadmeta.FormulaContractMetadataKey: beadmeta.FormulaContractGraphV2,
	})
}

// graphV2Step is a workflow step as graph.v2 materializes it: it carries the
// formula contract (so the closed-root selector lists it) and its owner's
// gc.root_bead_id.
func graphV2Step(id, status, rootID, kind string, created time.Time) beads.Bead {
	md := map[string]string{
		beadmeta.FormulaContractMetadataKey: beadmeta.FormulaContractGraphV2,
		beadmeta.RootBeadIDMetadataKey:      rootID,
	}
	if kind != "" {
		md[beadmeta.KindMetadataKey] = kind
	}
	return makeGCBeadWithMetadata(id, created, status, "task", md)
}

func mustStatus(t *testing.T, store beads.Store, id, want string) {
	t.Helper()
	got, err := store.Get(id)
	if err != nil {
		t.Fatalf("Get(%s): %v", id, err)
	}
	if got.Status != want {
		t.Fatalf("%s status = %q, want %q", id, got.Status, want)
	}
}

// A closed workflow's closed steps and finalizer match the graph.v2 root
// selector, so every pass listed them as roots and paid a membership scan for
// each. The owner's walk already reaches everything a step's walk would, so
// only the owner is walked — and the step's open child is still closed.
func TestCloseGeneratedMembersWalksOwnerNotItsClosedMembers(t *testing.T) {
	now := time.Now().Add(-time.Hour)
	child := makeGCBeadWithMetadata("wf-1.step-a.child", now, "open", "task", map[string]string{
		beadmeta.RootBeadIDMetadataKey: "wf-1",
	})
	child.ParentID = "wf-1.step-a"
	unstampedGrandchild := makeGCBead("wf-1.step-a.child.leaf", now, "open", "task")
	unstampedGrandchild.ParentID = "wf-1.step-a.child"
	store := &memberWalkCountingStore{gcTestStore: newGCStore([]beads.Bead{
		graphV2Workflow("wf-1", "closed", now),
		graphV2Step("wf-1.step-a", "closed", "wf-1", "", now),
		graphV2Step("wf-1.step-b", "closed", "wf-1", "", now),
		graphV2Step("wf-1.finalize", "closed", "wf-1", beadmeta.KindWorkflowFinalize, now),
		child,
		unstampedGrandchild,
	})}

	closed, err := closeGeneratedMembersForClosedRoots(store)
	if err != nil {
		t.Fatalf("closeGeneratedMembersForClosedRoots: %v", err)
	}
	if closed != 2 {
		t.Fatalf("closed = %d, want 2 (the open child and its unstamped leaf)", closed)
	}
	mustStatus(t, store, child.ID, "closed")
	mustStatus(t, store, unstampedGrandchild.ID, "closed")
	if !slices.Equal(store.walked, []string{"wf-1"}) {
		t.Fatalf("membership reads = %v, want only the owner [wf-1]", store.walked)
	}
}

// A closed step whose owner is still open is NOT covered by any walk this
// pass (live roots are never listed), so it keeps being walked on its own,
// exactly as before.
func TestCloseGeneratedMembersStillWalksMemberOfOpenOwner(t *testing.T) {
	now := time.Now().Add(-time.Hour)
	child := makeGCBead("wf-2.step-a.child", now, "open", "task")
	child.ParentID = "wf-2.step-a"
	store := &memberWalkCountingStore{gcTestStore: newGCStore([]beads.Bead{
		graphV2Workflow("wf-2", "open", now),
		graphV2Step("wf-2.step-a", "closed", "wf-2", "", now),
		child,
	})}

	if _, err := closeGeneratedMembersForClosedRoots(store); err != nil {
		t.Fatalf("closeGeneratedMembersForClosedRoots: %v", err)
	}
	if !slices.Equal(store.walked, []string{"wf-2.step-a"}) {
		t.Fatalf("membership reads = %v, want [wf-2.step-a]", store.walked)
	}
	mustStatus(t, store, child.ID, "closed")
}

// When the owner's walk fails, the members it would have covered are walked
// individually, so a failing owner never hides a member's repair.
func TestCloseGeneratedMembersFallsBackToMembersWhenOwnerWalkFails(t *testing.T) {
	now := time.Now().Add(-time.Hour)
	child := makeGCBead("wf-3.step-a.child", now, "open", "task")
	child.ParentID = "wf-3.step-a"
	ownerErr := errors.New("dolt: owner scan failed")
	store := &memberWalkCountingStore{
		gcTestStore: newGCStore([]beads.Bead{
			graphV2Workflow("wf-3", "closed", now),
			graphV2Step("wf-3.step-a", "closed", "wf-3", "", now),
			child,
		}),
		failRoot: map[string]error{"wf-3": ownerErr},
	}

	_, err := closeGeneratedMembersForClosedRoots(store)
	if !errors.Is(err, ownerErr) {
		t.Fatalf("err = %v, want the owner's walk error", err)
	}
	if !slices.Equal(store.walked, []string{"wf-3", "wf-3.step-a"}) {
		t.Fatalf("membership reads = %v, want [wf-3 wf-3.step-a]", store.walked)
	}
	mustStatus(t, store, child.ID, "closed")
}

// A member that can own members of its own — a nested workflow, a wisp or a
// molecule — is always walked, even when its owner is walked too.
func TestCloseGeneratedMembersStillWalksNestedRootShapes(t *testing.T) {
	now := time.Now().Add(-time.Hour)
	nestedMember := makeGCBeadWithMetadata("wf-4.inner.step", now, "open", "task", map[string]string{
		beadmeta.RootBeadIDMetadataKey: "wf-4.inner",
	})
	store := &memberWalkCountingStore{gcTestStore: newGCStore([]beads.Bead{
		graphV2Workflow("wf-4", "closed", now),
		graphV2Step("wf-4.inner", "closed", "wf-4", beadmeta.KindWorkflow, now),
		nestedMember,
	})}

	if _, err := closeGeneratedMembersForClosedRoots(store); err != nil {
		t.Fatalf("closeGeneratedMembersForClosedRoots: %v", err)
	}
	slices.Sort(store.walked)
	if !slices.Equal(store.walked, []string{"wf-4", "wf-4.inner"}) {
		t.Fatalf("membership reads = %v, want [wf-4 wf-4.inner]", store.walked)
	}
	mustStatus(t, store, nestedMember.ID, "closed")
}
