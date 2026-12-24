package sling

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/config"
	"github.com/gastownhall/gascity/internal/runtime"
)

const blockedSourceFormula = `formula = "graph-blocked"
version = 1
contract = "graph.v2"
type = "workflow"

[[steps]]
id = "entry"
title = "Entry step"

[[steps]]
id = "finish"
title = "Finish step"
needs = ["entry"]
`

// slingBlockedSource slings SRC-1 onto the graph formula with the given blocker.
func slingBlockedSource(t *testing.T, depType string, blocker beads.Bead, relocated, batch bool) beads.Store {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "graph-blocked.toml"), []byte(blockedSourceFormula), 0o644); err != nil {
		t.Fatal(err)
	}
	store := beads.NewMemStoreFrom(0, []beads.Bead{
		blocker,
		{ID: "SRC-1", Type: "task", Status: "open"},
	}, nil)
	if err := store.DepAdd("SRC-1", blocker.ID, depType); err != nil {
		t.Fatalf("DepAdd: %v", err)
	}
	cfg := &config.City{
		Workspace:     config.Workspace{Name: "test"},
		FormulaLayers: config.FormulaLayers{City: []string{dir}},
		Agents: []config.Agent{{
			Name:         config.ControlDispatcherAgentName,
			StartCommand: config.ControlDispatcherStartCommandFor("{{.Agent}}"),
		}},
	}
	deps := withStore(testDeps(cfg, runtime.NewFake(), newFakeRunner().run), store)
	resultStore := beads.Store(store)
	if relocated {
		resultStore = beads.NewMemStore()
		deps.GraphStore = beads.GraphStore{Store: resultStore}
	}
	a := config.Agent{Name: "builder", MaxActiveSessions: intPtr(1), DefaultSlingFormula: stringPtr("graph-blocked")}
	opts := SlingOpts{Target: a, BeadOrFormula: "SRC-1"}
	var err error
	if batch {
		child, getErr := store.Get("SRC-1")
		if getErr != nil {
			t.Fatal(getErr)
		}
		_, err = attachBatchFormula(context.Background(), opts, deps, child, a, "graph-blocked", "formula", "bead", true)
	} else {
		_, err = DoSling(opts, deps, store)
	}
	if err != nil {
		t.Fatalf("DoSling: %v", err)
	}
	return resultStore
}

func beadTitled(t *testing.T, store beads.Store, title string) beads.Bead {
	t.Helper()
	all, err := store.List(beads.ListQuery{AllowScan: true})
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	for _, b := range all {
		if b.Title == title {
			return b
		}
	}
	t.Fatalf("no bead titled %q", title)
	return beads.Bead{}
}

func depTargets(t *testing.T, store beads.Store, id string) map[string]string {
	t.Helper()
	deps, err := store.DepList(id, "down")
	if err != nil {
		t.Fatalf("DepList(%s): %v", id, err)
	}
	out := make(map[string]string, len(deps))
	for _, d := range deps {
		out[d.DependsOnID] = d.Type
	}
	return out
}

func TestSlingBlockedSourceBlocksOnlyWorkflowEntryStep(t *testing.T) {
	store := slingBlockedSource(t, "blocks", beads.Bead{ID: "BLK-1", Type: "task", Status: "open"}, false, false)

	if got := depTargets(t, store, beadTitled(t, store, "Entry step").ID)["BLK-1"]; got != "blocks" {
		t.Fatalf("entry step dep on BLK-1 = %q, want blocks", got)
	}
	if _, ok := depTargets(t, store, beadTitled(t, store, "Finish step").ID)["BLK-1"]; ok {
		t.Fatal("finish step must not depend on the source blocker; the entry step gates it")
	}
	entryID := beadTitled(t, store, "Entry step").ID
	assertReady := func(want bool) {
		t.Helper()
		ready, err := store.Ready()
		if err != nil {
			t.Fatal(err)
		}
		for _, b := range ready {
			if b.ID == entryID {
				if !want {
					t.Fatalf("entry %s is ready despite blocker", entryID)
				}
				return
			}
		}
		if want {
			t.Fatalf("entry %s is still blocked after closing source blocker", entryID)
		}
	}
	assertReady(false)
	if err := store.Close("BLK-1"); err != nil {
		t.Fatal(err)
	}
	assertReady(true)
}

func TestSlingBlockedSourceIgnoresClosedAndNonBlockingDeps(t *testing.T) {
	for _, tc := range []struct{ name, depType, status string }{
		{"closed blocker", "blocks", "closed"},
		{"related dep", "related", "open"},
		{"parent-child dep", "parent-child", "open"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := slingBlockedSource(t, tc.depType, beads.Bead{ID: "BLK-1", Type: "task", Status: tc.status}, false, false)
			if _, ok := depTargets(t, store, beadTitled(t, store, "Entry step").ID)["BLK-1"]; ok {
				t.Fatalf("entry step must not depend on BLK-1 for a %s", tc.name)
			}
		})
	}
}

func TestSlingBlockedSourcePreservesReadinessBlockers(t *testing.T) {
	for _, tc := range []struct {
		name, depType, status, outcome string
	}{
		{name: "waits-for", depType: "waits-for", status: "open"},
		{name: "conditional-blocks", depType: "conditional-blocks", status: "open"},
		{name: "closed blocked", depType: "blocks", status: "closed", outcome: "blocked"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := slingBlockedSource(t, tc.depType, beads.Bead{
				ID: "BLK-1", Type: "task", Status: tc.status,
				Metadata: map[string]string{"gc.work_outcome": tc.outcome},
			}, false, false)
			entry := beadTitled(t, store, "Entry step")
			if got := depTargets(t, store, entry.ID)["BLK-1"]; got != tc.depType {
				t.Fatalf("entry blocker type = %q, want %q", got, tc.depType)
			}
			ready, err := store.Ready()
			if err != nil {
				t.Fatal(err)
			}
			for _, b := range ready {
				if b.ID == entry.ID {
					t.Fatalf("entry %s is ready despite blocker", entry.ID)
				}
			}
		})
	}
}

func TestSlingBlockedSourceDoesNotWriteRelocatedDependency(t *testing.T) {
	graph := slingBlockedSource(t, "blocks", beads.Bead{ID: "BLK-1", Type: "task", Status: "open"}, true, false)
	entry := beadTitled(t, graph, "Entry step")
	if _, ok := depTargets(t, graph, entry.ID)["BLK-1"]; ok {
		t.Fatal("entry dependency points outside the graph store")
	}
}

func TestSlingBlockedSourceBatchAttachmentCarriesBlocker(t *testing.T) {
	store := slingBlockedSource(t, "waits-for", beads.Bead{ID: "BLK-1", Type: "task", Status: "open"}, false, true)
	entry := beadTitled(t, store, "Entry step")
	if got := depTargets(t, store, entry.ID)["BLK-1"]; got != "waits-for" {
		t.Fatalf("batch entry blocker type = %q, want waits-for", got)
	}
}

func TestSourceEntryBlockersIgnoresExplicitExternalRefWithLocalID(t *testing.T) {
	store := beads.NewMemStoreFrom(0, []beads.Bead{
		{ID: "SRC-1", Type: "task", Status: "open"},
		{ID: "SRC-2", Type: "task", Status: "open"},
	}, nil)
	if err := store.DepAdd("SRC-1", "external:SRC-2", "blocks"); err != nil {
		t.Fatal(err)
	}
	blockers, err := withStore(SlingDeps{}, store).sourceEntryBlockers("SRC-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(blockers) != 0 {
		t.Fatalf("entry blockers = %+v, want none for the external edge", blockers)
	}
}
