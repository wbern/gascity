package main

import (
	"bytes"
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/bddispatch"
	"github.com/gastownhall/gascity/internal/beadclient"
	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/config"
	"github.com/gastownhall/gascity/internal/events"
	"github.com/gastownhall/gascity/internal/orders"
	"github.com/gastownhall/gascity/internal/runtime"
)

// TestFormulaOrderRunWorkerClaimsRecordsAndCloses: a root-only formula order
// pours one bead that is both its run record and the pool worker's work item.
// The worker, through the bd shim's door (bddispatch.DispatchViaAPI over the
// controller's API), claims it, stamps its identity, reports and records its
// outcome, then closes it. Afterwards the order's single-flight gate is open
// and the next due tick dispatches. The same write on an exec order's
// tracking bead stays refused.
func TestFormulaOrderRunWorkerClaimsRecordsAndCloses(t *testing.T) {
	const (
		cityName = "formula-run-city"
		worker   = "pool-worker-1"
	)
	t.Setenv("GC_BEADS", "file")
	t.Setenv("GC_DOLT", "skip")
	t.Setenv("GC_HOME", t.TempDir())
	formulaDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(formulaDir, "mol-vapor-check.toml"), []byte(`
description = "Vapor check recipe."
formula = "mol-vapor-check"
version = 1
phase = "vapor"

[[steps]]
id = "work"
title = "Do the check"
description = "Do it."
`), 0o644); err != nil {
		t.Fatal(err)
	}
	cityPath := t.TempDir()
	cfg := &config.City{
		Workspace: config.Workspace{Name: cityName},
		Agents:    []config.Agent{{Name: "pool-worker"}},
	}
	a := orders.Order{Name: "vapor-check", Formula: "mol-vapor-check", Trigger: "cooldown", Interval: "4h", Pool: "pool-worker", FormulaLayer: formulaDir}
	store := beads.NewMemStore()

	cs := newControllerState(context.Background(), cfg, runtime.NewFake(), events.NewFake(), cityName, cityPath)
	cs.cityBeadStore = store
	srv := httptest.NewServer(cityAPI(cs))
	t.Cleanup(srv.Close)
	client := beadclient.NewCityScopedClient(srv.URL, cityName)

	var dispatchLog bytes.Buffer
	dispatchCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m := &memoryOrderDispatcher{
		aa:                   []orders.Order{a},
		storeFn:              func(execStoreTarget) (beads.Store, error) { return store, nil },
		cfg:                  cfg,
		cityName:             cityName,
		cityPath:             cityPath,
		rec:                  events.Discard,
		stderr:               &dispatchLog,
		maxDispatchesPerTick: 1,
		dispatchCtx:          dispatchCtx,
		dispatchCancel:       cancel,
	}
	tick := func(now time.Time) {
		t.Helper()
		m.dispatch(context.Background(), cityPath, now)
		drainCtx, drainCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer drainCancel()
		if !m.drain(drainCtx) {
			t.Fatal("order dispatch did not drain")
		}
	}
	// runRoots are the order's open run roots: ListByLabel lists open beads.
	runRoots := func() []beads.Bead {
		t.Helper()
		got, err := store.ListByLabel("order-run:vapor-check", 0)
		if err != nil {
			t.Fatal(err)
		}
		var roots []beads.Bead
		for _, b := range got {
			if b.Metadata["gc.kind"] == "wisp" {
				roots = append(roots, b)
			}
		}
		return roots
	}

	start := time.Now()
	tick(start)
	roots := runRoots()
	if len(roots) != 1 {
		t.Fatalf("first tick poured %d run roots, want 1", len(roots))
	}
	root := roots[0]

	claimed, ok, err := client.ClaimBead(root.ID, worker)
	if err != nil || !ok || claimed.Assignee != worker {
		t.Fatalf("claim = %+v, %v, %v; want %s holding the root", claimed, ok, err, worker)
	}
	bdUpdate := func(id string, kv ...string) (int, string) {
		t.Helper()
		args := []string{id, "--json"}
		for _, p := range kv {
			args = append(args, "--set-metadata", p)
		}
		var stdout, stderr bytes.Buffer
		code := bddispatch.DispatchViaAPI(client, "update", args, &stdout, &stderr)
		return code, stderr.String()
	}
	for _, step := range [][]string{
		{"gc.session_id=s-1", "gc.session_name=" + worker, "gc.claimed_at=2026-12-28T09:00:00Z", "gc.work_dir=/tmp/w"},
		{"gc.dolt_cleanup.scan_report={}"},
		{"gc.outcome=pass"},
	} {
		if code, stderr := bdUpdate(root.ID, step...); code != 0 {
			t.Fatalf("bd update %v on the claimed run root exited %d: %s", step, code, stderr)
		}
	}
	got, err := store.Get(root.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Metadata["gc.outcome"] != "pass" || got.Metadata["gc.session_id"] != "s-1" || got.Status != "in_progress" || got.Assignee != worker {
		t.Fatalf("run root after the worker's writes = %+v", got)
	}

	tracking, err := store.Create(beads.Bead{Title: "exec run", Type: "task", Labels: []string{"order-run:exec-check", "order-tracking"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := client.ClaimBead(tracking.ID, worker); err != nil {
		t.Fatal(err)
	}
	if code, _ := bdUpdate(tracking.ID, "gc.outcome=pass"); code != 1 {
		t.Fatalf("bd update on a tracking bead exited %d, want 1 (refused)", code)
	}

	has, err := m.hasOpenWorkStrict(store, "vapor-check")
	if err != nil || !has {
		t.Fatalf("hasOpenWorkStrict with the run claimed = %v, %v; want true", has, err)
	}
	tick(start.Add(5 * time.Hour))
	if n := len(runRoots()); n != 1 {
		t.Fatalf("a due tick while the run is open poured %d roots total, want single-flight 1", n)
	}

	if err := client.CloseBead(root.ID); err != nil {
		t.Fatalf("close of the run root: %v", err)
	}
	if has, err := m.hasOpenWorkStrict(store, "vapor-check"); err != nil || has {
		t.Fatalf("hasOpenWorkStrict after the close = %v, %v; want false", has, err)
	}
	tick(start.Add(10 * time.Hour))
	next := runRoots()
	if len(next) != 1 || next[0].ID == root.ID {
		t.Fatalf("the next due tick after the close left open run roots %+v, want one new run (not %s); dispatcher log: %s", next, root.ID, dispatchLog.String())
	}
}
