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
	if raw == "" {
		// The shell's origin gate exits with no output at all.
		return nil
	}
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
		if err != nil || out != "" {
			t.Fatalf("named mismatch = (%q, %v), want (\"\", nil): the shell gate exits printing nothing", out, err)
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

// createHookWorkQueryBead creates b in mem and, when status is set, moves it to
// that status (MemStore.Create always opens a bead).
func createHookWorkQueryBead(t *testing.T, mem *beads.MemStore, b beads.Bead, status string) beads.Bead {
	t.Helper()
	created, err := mem.Create(b)
	if err != nil {
		t.Fatalf("create %q: %v", b.Title, err)
	}
	if status != "" && status != "open" {
		if err := mem.Update(created.ID, beads.UpdateOpts{Status: &status}); err != nil {
			t.Fatalf("set %s status %s: %v", created.ID, status, err)
		}
		created.Status = status
	}
	return created
}

func runHookWorkQueryIDs(t *testing.T, mem beads.Store, a *config.Agent, env map[string]string) []string {
	t.Helper()
	out, handled, err := runDefaultWorkQueryInProcess(context.Background(), mem, true, a, env)
	if !handled || err != nil {
		t.Fatalf("runDefaultWorkQueryInProcess = (%q, %v, %v), want handled with no error", out, handled, err)
	}
	return decodeHookWorkQueryIDs(t, out)
}

// TestDefaultWorkQueryInProcessServesRoutedStepUnderAssignedGraphRoot mirrors
// the shell pin TestEffectiveWorkQueryPrefersReadyStepOverAssignedGraphWorkflowRoot
// (internal/config/workquery_graph_anchor_test.go) over the same fixture: a
// session holding an in_progress graph.v2 root is served the ready, unassigned
// child STEP of that root routed to its target (probe_assigned_graph_anchor_ready),
// never another workflow's root or step, and the root itself only as the
// fallback when no such step is ready.
func TestDefaultWorkQueryInProcessServesRoutedStepUnderAssignedGraphRoot(t *testing.T) {
	agent := &config.Agent{Name: "worker", Dir: "hello-world"}
	env := map[string]string{"GC_SESSION_NAME": "worker-session", "GC_SESSION_ORIGIN": "ephemeral"}
	graphRoot := map[string]string{
		beadmeta.KindMetadataKey:            beadmeta.KindWorkflow,
		beadmeta.FormulaContractMetadataKey: beadmeta.FormulaContractGraphV2,
		beadmeta.RoutedToMetadataKey:        "hello-world/worker",
	}
	step := func(rootID, routedTo string) map[string]string {
		return map[string]string{
			beadmeta.KindMetadataKey:       "task",
			beadmeta.RootBeadIDMetadataKey: rootID,
			beadmeta.RoutedToMetadataKey:   routedTo,
		}
	}

	t.Run("ready routed child step is served ahead of the anchor", func(t *testing.T) {
		mem := beads.NewMemStore()
		root := createHookWorkQueryBead(t, mem, beads.Bead{Title: "workflow-root", Type: "task", Assignee: "worker-session", Metadata: graphRoot}, "in_progress")
		foreignRoot := createHookWorkQueryBead(t, mem, beads.Bead{Title: "foreign-workflow-root", Type: "task", Metadata: graphRoot}, "")
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "foreign-ready-step", Type: "task", Metadata: step(foreignRoot.ID, "hello-world/worker")}, "")
		ready := createHookWorkQueryBead(t, mem, beads.Bead{Title: "ready-step", Type: "task", Metadata: step(root.ID, "hello-world/worker")}, "")

		ids := runHookWorkQueryIDs(t, mem, agent, env)
		if len(ids) != 1 || ids[0] != ready.ID {
			t.Fatalf("ids = %v, want only the anchor's routed ready step %s (root %s must not be re-adopted ahead of it)", ids, ready.ID, root.ID)
		}
	})

	t.Run("anchor is the fallback when its steps are routed elsewhere", func(t *testing.T) {
		mem := beads.NewMemStore()
		root := createHookWorkQueryBead(t, mem, beads.Bead{Title: "workflow-root", Type: "task", Assignee: "worker-session", Metadata: graphRoot}, "in_progress")
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "other-step", Type: "task", Metadata: step(root.ID, "hello-world/other")}, "")

		ids := runHookWorkQueryIDs(t, mem, agent, env)
		if len(ids) != 1 || ids[0] != root.ID {
			t.Fatalf("ids = %v, want the anchor fallback %s", ids, root.ID)
		}
	})

	t.Run("a root assigned to the target identity is not an anchor-ready row", func(t *testing.T) {
		// The shell's anchor probe reads child steps by gc.root_bead_id; it
		// never serves a graph.v2 root merely assigned to the route target.
		mem := beads.NewMemStore()
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "target-assigned-root", Type: "task", Assignee: "hello-world/worker", Metadata: graphRoot}, "")

		if ids := runHookWorkQueryIDs(t, mem, agent, env); len(ids) != 0 {
			t.Fatalf("ids = %v, want [] (no anchor held, nothing routed unassigned)", ids)
		}
	})
}

// TestDefaultWorkQueryInProcessUsesShellRouteTargets pins the in-process probe
// to the positional targets buildWorkQuery bakes into the shell form: a
// numbered pool slot probes its PoolName (TestEffectiveWorkQueryPoolNameOverride),
// the legacy workflow-control alias exists only for a control dispatcher, and
// the named-session origin gate admits only GC_ALIAS == $1 (namedSelfTargetAdmit).
func TestDefaultWorkQueryInProcessUsesShellRouteTargets(t *testing.T) {
	t.Run("numbered pool slot probes the pool's routed_to", func(t *testing.T) {
		agent := &config.Agent{Name: "polecat-2", Dir: "rig", PoolName: "rig/polecat"}
		env := map[string]string{"GC_SESSION_ID": "sess-2", "GC_SESSION_NAME": "rig/polecat-2", "GC_SESSION_ORIGIN": "ephemeral"}
		mem := beads.NewMemStore()
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "slot-routed", Type: "task", Metadata: map[string]string{beadmeta.RoutedToMetadataKey: "rig/polecat-2"}}, "")
		pool := createHookWorkQueryBead(t, mem, beads.Bead{Title: "pool-routed", Type: "task", Metadata: map[string]string{beadmeta.RoutedToMetadataKey: "rig/polecat"}}, "")

		ids := runHookWorkQueryIDs(t, mem, agent, env)
		if len(ids) != 1 || ids[0] != pool.ID {
			t.Fatalf("ids = %v, want the pool-routed bead %s only", ids, pool.ID)
		}
	})

	t.Run("named gate does not admit the legacy alias", func(t *testing.T) {
		agent := &config.Agent{Name: config.ControlDispatcherAgentName, Dir: "gascity"}
		env := map[string]string{"GC_SESSION_ID": "sess-1", "GC_ALIAS": "gascity/workflow-control", "GC_SESSION_ORIGIN": "named"}
		mem := beads.NewMemStore()
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "legacy-routed", Type: "task", Metadata: map[string]string{
			beadmeta.RoutedToMetadataKey:        "gascity/workflow-control",
			beadmeta.FormulaContractMetadataKey: beadmeta.FormulaContractGraphV2,
		}}, "")

		if ids := runHookWorkQueryIDs(t, mem, agent, env); len(ids) != 0 {
			t.Fatalf("ids = %v, want [] (shell gate admits only GC_ALIAS == target)", ids)
		}
	})

	t.Run("control-dispatcher suffix without a path separator has no legacy target", func(t *testing.T) {
		agent := &config.Agent{Name: "my-control-dispatcher", Dir: "rig"}
		env := map[string]string{"GC_SESSION_ID": "sess-1", "GC_SESSION_ORIGIN": "ephemeral"}
		mem := beads.NewMemStore()
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "not-legacy", Type: "task", Metadata: map[string]string{beadmeta.RoutedToMetadataKey: "rig/my-workflow-control"}}, "")

		if ids := runHookWorkQueryIDs(t, mem, agent, env); len(ids) != 0 {
			t.Fatalf("ids = %v, want [] (legacyWorkflowControlQualifiedName is empty for this target)", ids)
		}
	})

	t.Run("legacy run_target migration requires a workflow root", func(t *testing.T) {
		agent := &config.Agent{Name: "worker"}
		env := map[string]string{"GC_SESSION_ID": "sess-1"}
		mem := beads.NewMemStore()
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "run-target-task", Type: "task", Metadata: map[string]string{beadmeta.RunTargetMetadataKey: "worker"}}, "")

		if ids := runHookWorkQueryIDs(t, mem, agent, env); len(ids) != 0 {
			t.Fatalf("ids = %v, want [] (bdReadyPoolDemandMigrationShell filters gc.kind=workflow)", ids)
		}
	})
}

// TestDefaultWorkQueryInProcessInProgressSkipsAssignedMail mirrors the shell pin
// TestEffectiveWorkQueryInProgressSkipsAssignedMailWisp: an in_progress mail
// bead must not hold the crash-recovery slot, directly or behind a deferred
// graph anchor, so the in_progress task behind it is served (#5815).
func TestDefaultWorkQueryInProcessInProgressSkipsAssignedMail(t *testing.T) {
	agent := &config.Agent{Name: "worker"}
	env := map[string]string{"GC_SESSION_ID": "sess-1"}

	t.Run("mail ahead of an in_progress task", func(t *testing.T) {
		mem := beads.NewMemStore()
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "mail-claimed", Type: "message", Assignee: "sess-1"}, "in_progress")
		task := createHookWorkQueryBead(t, mem, beads.Bead{Title: "progress-task", Type: "task", Assignee: "sess-1"}, "in_progress")

		ids := runHookWorkQueryIDs(t, mem, agent, env)
		if len(ids) != 1 || ids[0] != task.ID {
			t.Fatalf("ids = %v, want the in_progress task %s and no message bead", ids, task.ID)
		}
	})

	t.Run("mail behind a graph anchor defers the anchor and task to the shell", func(t *testing.T) {
		mem := beads.NewMemStore()
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "graph-root", Type: "task", Assignee: "sess-1", Metadata: map[string]string{
			beadmeta.KindMetadataKey:            beadmeta.KindWorkflow,
			beadmeta.FormulaContractMetadataKey: beadmeta.FormulaContractGraphV2,
		}}, "in_progress")
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "mail-claimed", Type: "message", Assignee: "sess-1"}, "in_progress")
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "progress-task", Type: "task", Assignee: "sess-1"}, "in_progress")

		// The anchor and the task are two servable in_progress rows, whose
		// order only the shell decides; the mail is not counted as one.
		out, handled, err := runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, env)
		if handled {
			t.Fatalf("handled in process = (%q, %v), want the shell fallback", out, err)
		}
	})
}

// TestDefaultWorkQueryInProcessFallsBackOnMultipleInProgressRows: the shell's
// crash-recovery tier reads ONE issues row per identity in bd list order
// (priority, then NEWEST first) and the wisp tier in a later, separate step.
// The in-process reader merges both tiers in ready order (oldest first), so it
// answers only when an identity holds at most one servable in_progress row and
// hands every other case to the shell.
func TestDefaultWorkQueryInProcessFallsBackOnMultipleInProgressRows(t *testing.T) {
	agent := &config.Agent{Name: "worker"}
	env := map[string]string{"GC_SESSION_ID": "sess-1"}

	t.Run("older blocked and newer unblocked issue at one priority", func(t *testing.T) {
		mem := beads.NewMemStore()
		blocker := createHookWorkQueryBead(t, mem, beads.Bead{Title: "gate", Type: "task"}, "")
		older := createHookWorkQueryBead(t, mem, beads.Bead{Title: "older-blocked", Type: "task", Assignee: "sess-1"}, "in_progress")
		if err := mem.DepAdd(older.ID, blocker.ID, "blocks"); err != nil {
			t.Fatal(err)
		}
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "newer-unblocked", Type: "task", Assignee: "sess-1"}, "in_progress")

		out, handled, err := runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, env)
		if handled {
			t.Fatalf("handled in process = (%q, %v), want the shell fallback for two in_progress rows", out, err)
		}
	})

	t.Run("an in_progress issue and an in_progress wisp", func(t *testing.T) {
		mem := beads.NewMemStore()
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "issue", Type: "task", Assignee: "sess-1"}, "in_progress")
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "wisp", Type: "task", Assignee: "sess-1", Ephemeral: true}, "in_progress")

		out, handled, err := runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, env)
		if handled {
			t.Fatalf("handled in process = (%q, %v), want the shell fallback for an issue and a wisp", out, err)
		}
	})

	t.Run("one in_progress row beside mail and a held row is answered in process", func(t *testing.T) {
		mem := beads.NewMemStore()
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "mail", Type: "message", Assignee: "sess-1"}, "in_progress")
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "held", Type: "task", Assignee: "sess-1", Labels: []string{beadmeta.DispatchHoldLabels[0]}}, "in_progress")
		only := createHookWorkQueryBead(t, mem, beads.Bead{Title: "only", Type: "task", Assignee: "sess-1"}, "in_progress")

		if ids := runHookWorkQueryIDs(t, mem, agent, env); len(ids) != 1 || ids[0] != only.ID {
			t.Fatalf("ids = %v, want [%s]", ids, only.ID)
		}
	})
}

// TestDefaultWorkQueryInProcessFallsBackOnWispReadyRowsUnderBD104: under the
// default bd-1.0.4 compatibility the shell's ready reads carry no
// --include-ephemeral, so `bd ready` answers from the issues table alone and
// wisps are read by a later jq probe. The in-process ready reads merge both
// tiers, so any wisp in an answer they would serve sends the query to the
// shell; an all-issues answer is the shell's own prefix.
func TestDefaultWorkQueryInProcessFallsBackOnWispReadyRowsUnderBD104(t *testing.T) {
	agent := &config.Agent{Name: "worker"}
	env := map[string]string{"GC_SESSION_ID": "sess-1"}

	t.Run("assigned ready wisp", func(t *testing.T) {
		mem := beads.NewMemStore()
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "wisp", Type: "task", Assignee: "sess-1", Ephemeral: true}, "")
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "issue", Type: "task", Assignee: "sess-1"}, "")

		out, handled, err := runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, env)
		if handled {
			t.Fatalf("handled in process = (%q, %v), want the shell fallback for a ready wisp", out, err)
		}
	})

	t.Run("routed ready wisp", func(t *testing.T) {
		mem := beads.NewMemStore()
		createHookWorkQueryBead(t, mem, beads.Bead{Title: "routed-wisp", Type: "task", Ephemeral: true, Metadata: map[string]string{beadmeta.RoutedToMetadataKey: "worker"}}, "")

		out, handled, err := runDefaultWorkQueryInProcess(context.Background(), mem, true, agent, env)
		if handled {
			t.Fatalf("handled in process = (%q, %v), want the shell fallback for a routed wisp", out, err)
		}
	})
}

// TestDefaultWorkQueryInProcessAnswersMergedWispsUnderBD105: at bd-1.0.5
// compatibility the shell's `bd ready --include-ephemeral` merges the tiers
// itself, so a merged answer holding a wisp is served in process.
func TestDefaultWorkQueryInProcessAnswersMergedWispsUnderBD105(t *testing.T) {
	mem := beads.NewMemStore()
	wisp := createHookWorkQueryBead(t, mem, beads.Bead{Title: "wisp", Type: "task", Assignee: "sess-1", Ephemeral: true}, "")
	topo := config.QueryTopology{Beads: config.BeadsConfig{BDCompatibility: config.BeadsBDCompatibility105}}
	out, handled, err := runDefaultWorkQueryInProcessFor(context.Background(), readywork.Leg{Store: mem}, true, &config.Agent{Name: "worker"}, map[string]string{"GC_SESSION_ID": "sess-1"}, topo)
	if !handled || err != nil {
		t.Fatalf("runDefaultWorkQueryInProcessFor = (%q, %v, %v), want handled", out, handled, err)
	}
	if ids := decodeHookWorkQueryIDs(t, out); len(ids) != 1 || ids[0] != wisp.ID {
		t.Fatalf("ids = %v, want [%s]", ids, wisp.ID)
	}
}

type alwaysFailingListStore struct{ beads.Store }

func (alwaysFailingListStore) List(beads.ListQuery) ([]beads.Bead, error) {
	return nil, errors.New("proxied read failed")
}

// TestInProcessWorkQueryRunnerFallsBackOnReadError: a failed in-process read is
// not the shell's answer, so the runner hands the query to the shell instead of
// failing the hook.
func TestInProcessWorkQueryRunnerFallsBackOnReadError(t *testing.T) {
	origOpen := openHookWorkQueryStore
	t.Cleanup(func() { openHookWorkQueryStore = origOpen })
	openHookWorkQueryStore = func(string, string, *config.City) (beads.StoreOpenResult, error) {
		return beads.StoreOpenResult{
			Store:      alwaysFailingListStore{Store: beads.NewMemStore()},
			Diagnostic: beads.BeadsDiagnostic{Store: beads.BeadsStoreNameNativeDoltStore, NativeStoreEligible: true},
		}, nil
	}
	shellCalls := 0
	fallback := func(string, string, []string) (string, error) {
		shellCalls++
		return "[]", nil
	}
	runner := inProcessWorkQueryRunner(context.Background(), "/city", nil, &config.Agent{Name: "worker"}, config.QueryTopology{}, "default-cmd", fallback)
	out, err := runner("default-cmd", "/city", []string{"GC_SESSION_ID=sess-1"})
	if err != nil || shellCalls != 1 || out != "[]" {
		t.Fatalf("runner = (%q, %v) with %d shell call(s), want the shell answer", out, err, shellCalls)
	}
}

// runDefaultWorkQueryInProcess is runDefaultWorkQueryInProcessFor over store
// on the zero topology: a single-store city at the default bd-1.0.4
// compatibility.
func runDefaultWorkQueryInProcess(ctx context.Context, store beads.Store, nativeEligible bool, a *config.Agent, envMap map[string]string) (string, bool, error) {
	return runDefaultWorkQueryInProcessFor(ctx, readywork.Leg{Store: store}, nativeEligible, a, envMap, config.QueryTopology{})
}
