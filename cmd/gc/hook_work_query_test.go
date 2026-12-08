package main

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/gastownhall/gascity/internal/beadmeta"
	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/config"
	"github.com/gastownhall/gascity/internal/readywork"
)

func decodeHookWorkQueryIDs(t *testing.T, raw string) []string {
	t.Helper()
	var rows []readywork.ReadyBead
	if err := json.Unmarshal([]byte(raw), &rows); err != nil {
		t.Fatalf("unmarshal %q: %v", raw, err)
	}
	ids := make([]string, len(rows))
	for i, r := range rows {
		ids[i] = r.ID
	}
	return ids
}

func TestDefaultWorkQueryInProcessParityCorpus(t *testing.T) {
	agent := &config.Agent{Name: "worker"}
	baseEnv := map[string]string{
		"GC_SESSION_ID":   "sess-1",
		"GC_SESSION_NAME": "s-worker-1",
		"GC_ALIAS":        "worker",
	}

	t.Run("idle returns empty array", func(t *testing.T) {
		mem := beads.NewMemStore()
		out, handled, err := runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, baseEnv)
		if !handled || err != nil || out != "[]" {
			t.Fatalf("got (%q, %v, %v), want ([], true, nil)", out, handled, err)
		}
	})

	t.Run("fresh routed skips assigned tiers and excludes epic/human/held", func(t *testing.T) {
		mem := beads.NewMemStore()
		if _, err := mem.Create(beads.Bead{Title: "epic", Type: "epic", Metadata: map[string]string{beadmeta.RoutedToMetadataKey: "worker"}}); err != nil {
			t.Fatal(err)
		}
		if _, err := mem.Create(beads.Bead{Title: "human", Type: "task", Labels: []string{"human"}, Metadata: map[string]string{beadmeta.RoutedToMetadataKey: "worker"}}); err != nil {
			t.Fatal(err)
		}
		if _, err := mem.Create(beads.Bead{Title: "held", Type: "task", Labels: []string{"hold:mayor"}, Metadata: map[string]string{beadmeta.RoutedToMetadataKey: "worker"}}); err != nil {
			t.Fatal(err)
		}
		// Assigned message bead must not count as work or block routed discovery.
		if _, err := mem.Create(beads.Bead{Title: "mail", Type: "message", Assignee: "sess-1"}); err != nil {
			t.Fatal(err)
		}
		routed, err := mem.Create(beads.Bead{Title: "real-work", Type: "task", Metadata: map[string]string{beadmeta.RoutedToMetadataKey: "worker"}})
		if err != nil {
			t.Fatal(err)
		}

		out, handled, err := runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, baseEnv)
		if !handled || err != nil {
			t.Fatalf("got (%v, %v)", handled, err)
		}
		ids := decodeHookWorkQueryIDs(t, out)
		if len(ids) != 1 || ids[0] != routed.ID {
			t.Fatalf("ids = %v, want [%s]", ids, routed.ID)
		}
	})

	t.Run("tier priority in_progress > ready_assigned > routed_unassigned", func(t *testing.T) {
		mem := beads.NewMemStore()
		routed, err := mem.Create(beads.Bead{Title: "routed", Type: "task", Metadata: map[string]string{beadmeta.RoutedToMetadataKey: "worker"}})
		if err != nil {
			t.Fatal(err)
		}
		readyAssigned, err := mem.Create(beads.Bead{Title: "ready-assigned", Type: "task", Assignee: "s-worker-1"})
		if err != nil {
			t.Fatal(err)
		}
		out, _, err := runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, baseEnv)
		if err != nil {
			t.Fatal(err)
		}
		if ids := decodeHookWorkQueryIDs(t, out); len(ids) != 1 || ids[0] != readyAssigned.ID {
			t.Fatalf("ready assigned tier ids = %v, want [%s] (not routed %s)", ids, readyAssigned.ID, routed.ID)
		}

		inProg, err := mem.Create(beads.Bead{Title: "in-progress", Type: "task", Assignee: "sess-1"})
		if err != nil {
			t.Fatal(err)
		}
		inProgStatus := "in_progress"
		if err := mem.Update(inProg.ID, beads.UpdateOpts{Status: &inProgStatus}); err != nil {
			t.Fatal(err)
		}
		out, _, err = runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, baseEnv)
		if err != nil {
			t.Fatal(err)
		}
		if ids := decodeHookWorkQueryIDs(t, out); len(ids) != 1 || ids[0] != inProg.ID {
			t.Fatalf("in_progress tier ids = %v, want [%s]", ids, inProg.ID)
		}
	})

	t.Run("blocked in_progress falls through to ready assigned", func(t *testing.T) {
		mem := beads.NewMemStore()
		blocker, err := mem.Create(beads.Bead{Title: "blocker", Type: "task"})
		if err != nil {
			t.Fatal(err)
		}
		blockedInProg, err := mem.Create(beads.Bead{Title: "blocked-inprog", Type: "task", Assignee: "sess-1"})
		if err != nil {
			t.Fatal(err)
		}
		inProgStatus := "in_progress"
		if err := mem.Update(blockedInProg.ID, beads.UpdateOpts{Status: &inProgStatus}); err != nil {
			t.Fatal(err)
		}
		if err := mem.DepAdd(blockedInProg.ID, blocker.ID, "blocks"); err != nil {
			t.Fatal(err)
		}
		readyAssigned, err := mem.Create(beads.Bead{Title: "ready-assigned", Type: "task", Assignee: "sess-1"})
		if err != nil {
			t.Fatal(err)
		}
		out, _, err := runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, baseEnv)
		if err != nil {
			t.Fatal(err)
		}
		if ids := decodeHookWorkQueryIDs(t, out); len(ids) != 1 || ids[0] != readyAssigned.ID {
			t.Fatalf("ids = %v, want [%s]", ids, readyAssigned.ID)
		}
	})

	t.Run("graph.v2 workflow anchor defers behind ordinary assigned work and serves as fallback", func(t *testing.T) {
		mem := beads.NewMemStore()
		anchor, err := mem.Create(beads.Bead{
			Title:    "wf-root",
			Type:     "task",
			Assignee: "sess-1",
			Metadata: map[string]string{
				beadmeta.KindMetadataKey:            beadmeta.KindWorkflow,
				beadmeta.FormulaContractMetadataKey: beadmeta.FormulaContractGraphV2,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		inProgStatus := "in_progress"
		if err := mem.Update(anchor.ID, beads.UpdateOpts{Status: &inProgStatus}); err != nil {
			t.Fatal(err)
		}
		// With only the anchor, anchor is returned as fallback.
		out, _, err := runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, baseEnv)
		if err != nil {
			t.Fatal(err)
		}
		if ids := decodeHookWorkQueryIDs(t, out); len(ids) != 1 || ids[0] != anchor.ID {
			t.Fatalf("anchor fallback ids = %v, want [%s]", ids, anchor.ID)
		}

		// With ordinary ready assigned work, anchor is deferred.
		step, err := mem.Create(beads.Bead{Title: "step-1", Type: "task", Assignee: "sess-1"})
		if err != nil {
			t.Fatal(err)
		}
		out, _, err = runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, baseEnv)
		if err != nil {
			t.Fatal(err)
		}
		if ids := decodeHookWorkQueryIDs(t, out); len(ids) != 1 || ids[0] != step.ID {
			t.Fatalf("deferred anchor ids = %v, want [%s]", ids, step.ID)
		}
	})

	t.Run("named session origin admits matching alias graph.v2 and blocks mismatched", func(t *testing.T) {
		mem := beads.NewMemStore()
		if _, err := mem.Create(beads.Bead{Title: "non-graph", Type: "task", Metadata: map[string]string{beadmeta.RoutedToMetadataKey: "worker"}}); err != nil {
			t.Fatal(err)
		}
		g2, err := mem.Create(beads.Bead{
			Title:    "graph-v2-step",
			Type:     "task",
			Metadata: map[string]string{beadmeta.RoutedToMetadataKey: "worker", beadmeta.FormulaContractMetadataKey: beadmeta.FormulaContractGraphV2},
		})
		if err != nil {
			t.Fatal(err)
		}

		namedEnv := map[string]string{
			"GC_SESSION_ID":     "sess-1",
			"GC_ALIAS":          "worker",
			"GC_SESSION_ORIGIN": "named",
		}
		out, _, err := runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, namedEnv)
		if err != nil {
			t.Fatal(err)
		}
		if ids := decodeHookWorkQueryIDs(t, out); len(ids) != 1 || ids[0] != g2.ID {
			t.Fatalf("named matching alias ids = %v, want [%s]", ids, g2.ID)
		}

		mismatchEnv := map[string]string{
			"GC_SESSION_ID":     "sess-1",
			"GC_ALIAS":          "other",
			"GC_SESSION_ORIGIN": "named",
		}
		out, _, err = runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, mismatchEnv)
		if err != nil || out != "[]" {
			t.Fatalf("named mismatch = (%q, %v), want ([], nil)", out, err)
		}
	})

	t.Run("legacy gc.run_target fallback", func(t *testing.T) {
		mem := beads.NewMemStore()
		legacy, err := mem.Create(beads.Bead{
			Title: "legacy-wf",
			Type:  "task",
			Metadata: map[string]string{
				beadmeta.KindMetadataKey:      beadmeta.KindWorkflow,
				beadmeta.RunTargetMetadataKey: "worker",
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		out, _, err := runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, baseEnv)
		if err != nil {
			t.Fatal(err)
		}
		if ids := decodeHookWorkQueryIDs(t, out); len(ids) != 1 || ids[0] != legacy.ID {
			t.Fatalf("legacy run_target ids = %v, want [%s]", ids, legacy.ID)
		}
	})
}

type failingPresenceStore struct {
	beads.Store
	listCalls atomic.Int64
}

func (s *failingPresenceStore) List(q beads.ListQuery) ([]beads.Bead, error) {
	if s.listCalls.Add(1) == 1 {
		return nil, errors.New("transient presence probe failure")
	}
	return s.Store.List(q)
}

func TestDefaultWorkQueryPresenceProbeFailOpen(t *testing.T) {
	mem := beads.NewMemStore()
	assigned, err := mem.Create(beads.Bead{Title: "assigned", Type: "task", Assignee: "sess-1"})
	if err != nil {
		t.Fatal(err)
	}
	wrapped := &failingPresenceStore{Store: mem}
	out, handled, err := runDefaultWorkQueryInProcess(context.Background(), wrapped, true, &config.Agent{Name: "worker"}, map[string]string{"GC_SESSION_ID": "sess-1"})
	if !handled || err != nil {
		t.Fatalf("got (%v, %v), want (true, nil)", handled, err)
	}
	if ids := decodeHookWorkQueryIDs(t, out); len(ids) != 1 || ids[0] != assigned.ID {
		t.Fatalf("fail-open ids = %v, want [%s]", ids, assigned.ID)
	}
}

func TestInProcessWorkQueryRunnerFallsBackForCustomAndExec(t *testing.T) {
	var shellCalls int
	fallback := func(command, dir string, env []string) (string, error) {
		shellCalls++
		return "[]", nil
	}

	// Custom work_query always uses shell.
	customRunner := inProcessWorkQueryRunner(context.Background(), "/city", nil, &config.Agent{Name: "worker", WorkQuery: "custom-cmd"}, config.QueryTopology{}, "custom-cmd", fallback)
	if _, err := customRunner("custom-cmd", "/city", nil); err != nil {
		t.Fatal(err)
	}
	if shellCalls != 1 {
		t.Fatalf("custom work_query shellCalls = %d, want 1", shellCalls)
	}

	// GC_BEADS=exec:... always uses shell.
	execRunner := inProcessWorkQueryRunner(context.Background(), "/city", nil, &config.Agent{Name: "worker"}, config.QueryTopology{}, "default-cmd", fallback)
	if _, err := execRunner("default-cmd", "/city", []string{"GC_BEADS=exec:/bin/true"}); err != nil {
		t.Fatal(err)
	}
	if shellCalls != 2 {
		t.Fatalf("exec store shellCalls = %d, want 2", shellCalls)
	}

	// GC_WORK_QUERY_SHELL=1 always uses shell.
	t.Setenv("GC_WORK_QUERY_SHELL", "1")
	optOutRunner := inProcessWorkQueryRunner(context.Background(), "/city", nil, &config.Agent{Name: "worker"}, config.QueryTopology{}, "default-cmd", fallback)
	if _, err := optOutRunner("default-cmd", "/city", nil); err != nil {
		t.Fatal(err)
	}
	if shellCalls != 3 {
		t.Fatalf("GC_WORK_QUERY_SHELL=1 shellCalls = %d, want 3", shellCalls)
	}

	// Non-native store (e.g. BdStore with GC_BEADS_PROXIED_NATIVE=0) falls back to shell.
	t.Setenv("GC_WORK_QUERY_SHELL", "")
	origOpen := openHookWorkQueryStore
	t.Cleanup(func() { openHookWorkQueryStore = origOpen })
	openHookWorkQueryStore = func(string, string, *config.City) (beads.StoreOpenResult, error) {
		return beads.StoreOpenResult{
			Store:      beads.NewMemStore(),
			Diagnostic: beads.BeadsDiagnostic{Store: beads.BeadsStoreNameBdStore, NativeStoreEligible: false},
		}, nil
	}
	nonNativeRunner := inProcessWorkQueryRunner(context.Background(), "/city", nil, &config.Agent{Name: "worker"}, config.QueryTopology{}, "default-cmd", fallback)
	if _, err := nonNativeRunner("default-cmd", "/city", nil); err != nil {
		t.Fatal(err)
	}
	if shellCalls != 4 {
		t.Fatalf("non-native fallback shellCalls = %d, want 4", shellCalls)
	}
	if strings.TrimSpace("x") != "x" {
		t.Fatal("unreachable")
	}
}
