package sling

import (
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

// slingBlockedSource slings SRC-1 onto the two-step graph.v2 formula after
// wiring the given dependency from SRC-1 onto BLK-1 (status blockerStatus).
func slingBlockedSource(t *testing.T, depType, blockerStatus string) (beads.Store, SlingResult) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "graph-blocked.toml"), []byte(blockedSourceFormula), 0o644); err != nil {
		t.Fatal(err)
	}
	store := beads.NewMemStoreFrom(0, []beads.Bead{
		{ID: "BLK-1", Type: "task", Status: blockerStatus},
		{ID: "SRC-1", Type: "task", Status: "open"},
	}, nil)
	if err := store.DepAdd("SRC-1", "BLK-1", depType); err != nil {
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
	a := config.Agent{Name: "builder", MaxActiveSessions: intPtr(1), DefaultSlingFormula: stringPtr("graph-blocked")}
	result, err := DoSling(SlingOpts{Target: a, BeadOrFormula: "SRC-1"}, deps, store)
	if err != nil {
		t.Fatalf("DoSling: %v", err)
	}
	return store, result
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
	store, _ := slingBlockedSource(t, "blocks", "open")

	if got := depTargets(t, store, beadTitled(t, store, "Entry step").ID)["BLK-1"]; got != "blocks" {
		t.Fatalf("entry step dep on BLK-1 = %q, want blocks", got)
	}
	if _, ok := depTargets(t, store, beadTitled(t, store, "Finish step").ID)["BLK-1"]; ok {
		t.Fatal("finish step must not depend on the source blocker; the entry step gates it")
	}
}

func TestSlingBlockedSourceIgnoresClosedAndNonBlockingDeps(t *testing.T) {
	for _, tc := range []struct{ name, depType, status string }{
		{"closed blocker", "blocks", "closed"},
		{"related dep", "related", "open"},
		{"parent-child dep", "parent-child", "open"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store, _ := slingBlockedSource(t, tc.depType, tc.status)
			if _, ok := depTargets(t, store, beadTitled(t, store, "Entry step").ID)["BLK-1"]; ok {
				t.Fatalf("entry step must not depend on BLK-1 for a %s", tc.name)
			}
		})
	}
}
