package main

import (
	"bytes"
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/beads"
)

func TestHookClaimReadStoreContextUsesProxiedNativeStoreForReadsOnly(t *testing.T) {
	mem := beads.NewMemStore()
	workBead, err := mem.Create(beads.Bead{
		Title:    "readback-work",
		Type:     "task",
		Assignee: "worker-1",
		Status:   "in_progress",
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	origOpen := openHookClaimReadStore
	origRunner := hookClaimCommandRunnerWithEnvContext
	t.Cleanup(func() {
		openHookClaimReadStore = origOpen
		hookClaimCommandRunnerWithEnvContext = origRunner
	})

	var openCalls int
	openHookClaimReadStore = func(string) (beads.StoreOpenResult, error) {
		openCalls++
		return beads.StoreOpenResult{
			Store: mem,
			Diagnostic: beads.BeadsDiagnostic{
				Store:               beads.BeadsStoreNameNativeDoltStore,
				NativeStoreEligible: true,
			},
		}, nil
	}

	var bdCommands []string
	hookClaimCommandRunnerWithEnvContext = func(context.Context, map[string]string) beads.CommandRunner {
		return func(_ string, name string, args ...string) ([]byte, error) {
			bdCommands = append(bdCommands, name+" "+args[0])
			if (len(args) >= 3 && args[0] == "update" && args[2] == "--claim") || args[0] == "show" {
				out, _ := json.Marshal([]beads.Bead{workBead})
				return out, nil
			}
			return nil, nil
		}
	}

	t.Setenv("GC_BEADS_PROXIED_NATIVE", "1")
	t.Setenv("GC_BEADS_FORCE_FALLBACK", "")

	// Pre-claim read helpers route through openHookClaimReadStore (0 bd subprocesses).
	resolved, found, err := hookResolveBeadWithBdStore(context.Background(), "/tmp/city", nil, workBead.ID)
	if err != nil || !found || resolved.ID != workBead.ID {
		t.Fatalf("hookResolveBeadWithBdStore = (%q, %v, %v), want (%q, true, nil)", resolved.ID, found, err, workBead.ID)
	}
	if len(bdCommands) != 0 {
		t.Fatalf("read helpers spawned bd commands %v, want 0", bdCommands)
	}

	// hookClaimWithBdStore keeps Claim and its canonical Get readback on the bd
	// store: the readback must see the write the CAS made.
	claimed, ok, err := hookClaimWithBdStore(context.Background(), "/tmp/city", nil, workBead.ID, "worker-1")
	if err != nil || !ok || claimed.ID != workBead.ID {
		t.Fatalf("hookClaimWithBdStore = (%q, %v, %v), want (%q, true, nil)", claimed.ID, ok, err, workBead.ID)
	}
	if !reflect.DeepEqual(bdCommands, []string{"bd update", "bd show"}) {
		t.Fatalf("bdCommands = %v, want [bd update bd show] (Claim and its readback on bd)", bdCommands)
	}
	if openCalls != 1 {
		t.Fatalf("openHookClaimReadStore calls = %d, want 1", openCalls)
	}

	// Flag off or GC_BEADS_FORCE_FALLBACK=1 falls back to BdStore without calling openHookClaimReadStore.
	t.Setenv("GC_BEADS_FORCE_FALLBACK", "1")
	fallbackStore := hookClaimReadStoreContext(context.Background(), "/tmp/city", nil, "worker-1")
	if _, isBd := fallbackStore.(*beads.BdStore); !isBd {
		t.Fatalf("fallback store = %T, want *beads.BdStore", fallbackStore)
	}
	if openCalls != 1 {
		t.Fatalf("openHookClaimReadStore called under GC_BEADS_FORCE_FALLBACK=1 (count=%d)", openCalls)
	}
}

// fakeHookBdCall is one bd subprocess the claim path ran: the context and exact
// environment its runner was built with, and its argv after `bd`.
type fakeHookBdCall struct {
	ctx  context.Context
	env  map[string]string
	args []string
}

// fakeHookBd answers the claim path's bd subprocesses from a live MemStore, so
// a test can hold a second, stale store behind the proxied read lane and see
// which of the two each read and write reached.
type fakeHookBd struct {
	live  *beads.MemStore
	calls []fakeHookBdCall
}

func installFakeHookBd(t *testing.T, live *beads.MemStore) *fakeHookBd {
	t.Helper()
	f := &fakeHookBd{live: live}
	orig := hookClaimCommandRunnerWithEnvContext
	t.Cleanup(func() { hookClaimCommandRunnerWithEnvContext = orig })
	hookClaimCommandRunnerWithEnvContext = func(ctx context.Context, env map[string]string) beads.CommandRunner {
		return func(_ string, _ string, args ...string) ([]byte, error) {
			f.calls = append(f.calls, fakeHookBdCall{ctx: ctx, env: env, args: append([]string(nil), args...)})
			switch args[0] {
			case "show":
				b, err := f.live.Get(args[len(args)-1])
				if err != nil {
					return nil, err
				}
				return json.Marshal([]beads.Bead{b})
			case "update":
				if len(args) >= 3 && args[2] == "--claim" {
					actor := env["BEADS_ACTOR"]
					status := "in_progress"
					if err := f.live.Update(args[1], beads.UpdateOpts{Status: &status, Assignee: &actor}); err != nil {
						return nil, err
					}
					b, err := f.live.Get(args[1])
					if err != nil {
						return nil, err
					}
					return json.Marshal([]beads.Bead{b})
				}
			}
			return nil, nil
		}
	}
	return f
}

func (f *fakeHookBd) commands() []string {
	out := make([]string, len(f.calls))
	for i, c := range f.calls {
		out[i] = c.args[0]
	}
	return out
}

// hookReadLaneCountingStore is the proxied read handle under test: it counts the reads
// and the writes that reach it.
type hookReadLaneCountingStore struct {
	beads.Store
	gets, closeAlls int
}

func (s *hookReadLaneCountingStore) Get(id string) (beads.Bead, error) {
	s.gets++
	return s.Store.Get(id)
}

func (s *hookReadLaneCountingStore) CloseAll(ids []string, metadata map[string]string) (int, error) {
	s.closeAlls++
	return s.Store.CloseAll(ids, metadata)
}

// installProxiedReadLane turns the proxied-native read lane on with read as
// its handle and returns how many times the lane was opened.
func installProxiedReadLane(t *testing.T, read beads.Store) *int {
	t.Helper()
	origEnabled, origOpen := hookClaimProxiedNativeReadEnabled, openHookClaimReadStore
	t.Cleanup(func() {
		hookClaimProxiedNativeReadEnabled, openHookClaimReadStore = origEnabled, origOpen
	})
	opens := 0
	hookClaimProxiedNativeReadEnabled = func() bool { return true }
	openHookClaimReadStore = func(string) (beads.StoreOpenResult, error) {
		opens++
		return beads.StoreOpenResult{
			Store:      read,
			Diagnostic: beads.BeadsDiagnostic{Store: beads.BeadsStoreNameNativeDoltStore, NativeStoreEligible: true},
		}, nil
	}
	return &opens
}

// TestHookWorkflowStoreWritesThroughActorBoundBdStore: the stop gate reads
// ancestry through the workflow store and closes a stranded step through the
// same handle. The close must run on the bd store bound to the caller's ctx and
// actor (BEADS_ACTOR), never on the proxied read handle, whose own bd leaf runs
// with the process env.
func TestHookWorkflowStoreWritesThroughActorBoundBdStore(t *testing.T) {
	live := beads.NewMemStore()
	step, err := live.Create(beads.Bead{Title: "step", Type: "task", Assignee: "worker-1"})
	if err != nil {
		t.Fatal(err)
	}
	read := &hookReadLaneCountingStore{Store: live}
	installProxiedReadLane(t, read)
	bd := installFakeHookBd(t, live)

	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	store := hookWorkflowStoreWithBdStore(ctx, "/tmp/city", nil, step.ID, "worker-1")
	if _, err := store.Get(step.ID); err != nil {
		t.Fatalf("Get: %v", err)
	}
	if read.gets != 1 || len(bd.calls) != 0 {
		t.Fatalf("ancestry read: read-handle gets=%d bd=%v, want the read on the proxied handle", read.gets, bd.commands())
	}
	if _, err := store.CloseAll([]string{step.ID}, map[string]string{"close_reason": "stopped"}); err != nil {
		t.Fatalf("CloseAll: %v", err)
	}
	if read.closeAlls != 0 {
		t.Fatalf("CloseAll reached the proxied read handle %d time(s), want the bd write path", read.closeAlls)
	}
	var closed bool
	for _, c := range bd.calls {
		if c.args[0] != "close" {
			continue
		}
		closed = true
		if c.env["BEADS_ACTOR"] != "worker-1" {
			t.Fatalf("close ran as BEADS_ACTOR=%q, want worker-1", c.env["BEADS_ACTOR"])
		}
		if _, ok := c.ctx.Deadline(); !ok {
			t.Fatal("close ran without the caller's deadline")
		}
	}
	if !closed {
		t.Fatalf("bd commands = %v, want a bd close", bd.commands())
	}
}

// TestHookClaimCanonicalReadbackUsesTheClaimStore: the readback after the
// claim CAS reads the store the CAS wrote. A proxied read that has not seen the
// claim must not turn a landed claim into a lost one.
func TestHookClaimCanonicalReadbackUsesTheClaimStore(t *testing.T) {
	live := beads.NewMemStore()
	b, err := live.Create(beads.Bead{Title: "work", Type: "task"})
	if err != nil {
		t.Fatal(err)
	}
	stale := beads.NewMemStore()
	if _, err := stale.Create(beads.Bead{Title: "work", Type: "task"}); err != nil {
		t.Fatal(err)
	}
	installProxiedReadLane(t, stale)
	bd := installFakeHookBd(t, live)

	claimed, ok, err := hookClaimWithBdStore(context.Background(), "/tmp/city", nil, b.ID, "worker-1")
	if err != nil || !ok || claimed.Assignee != "worker-1" {
		t.Fatalf("hookClaimWithBdStore = (assignee %q, %v, %v), want the landed claim (worker-1, true, nil); bd=%v", claimed.Assignee, ok, err, bd.commands())
	}
	if !reflect.DeepEqual(bd.commands(), []string{"update", "show"}) {
		t.Fatalf("bd commands = %v, want [update show] (CAS and its readback on one store)", bd.commands())
	}
}

// TestHookReadWorkMetaReadsTheWriteStore: ReadWorkMeta is the authoritative
// readback after the claim-time stamp, so it reads the store the stamp wrote.
func TestHookReadWorkMetaReadsTheWriteStore(t *testing.T) {
	live := beads.NewMemStore()
	b, err := live.Create(beads.Bead{Title: "work", Type: "task", Metadata: map[string]string{"gc.work_dir": "/w"}})
	if err != nil {
		t.Fatal(err)
	}
	stale := beads.NewMemStore()
	if _, err := stale.Create(beads.Bead{Title: "work", Type: "task"}); err != nil {
		t.Fatal(err)
	}
	opens := installProxiedReadLane(t, stale)
	installFakeHookBd(t, live)

	got, err := hookReadClaimedBeadWithBdStore(context.Background(), "/tmp/city", nil, b.ID, "worker-1")
	if err != nil || got.Metadata["gc.work_dir"] != "/w" {
		t.Fatalf("ReadWorkMeta = (%v, %v), want the stamped gc.work_dir=/w", got.Metadata, err)
	}
	if *opens != 0 {
		t.Fatalf("ReadWorkMeta opened the proxied read lane %d time(s), want 0", *opens)
	}
}

// TestHookConfirmBlockedHonorsCallerDeadline: ConfirmBlocked's dependency walk
// must never outlive the deadline its caller set, so it runs on the ctx-bound
// bd store, not the proxied handle (whose reads take no context).
func TestHookConfirmBlockedHonorsCallerDeadline(t *testing.T) {
	live := beads.NewMemStore()
	b, err := live.Create(beads.Bead{Title: "work", Type: "task"})
	if err != nil {
		t.Fatal(err)
	}
	opens := installProxiedReadLane(t, live)
	bd := installFakeHookBd(t, live)

	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if _, err := hookConfirmBeadBlockedWithBdStore(ctx, "/tmp/city", nil, b.ID, "worker-1"); err != nil {
		t.Fatalf("ConfirmBlocked: %v", err)
	}
	if *opens != 0 {
		t.Fatalf("ConfirmBlocked opened the proxied read lane %d time(s), want the ctx-bound bd store", *opens)
	}
	if len(bd.calls) == 0 {
		t.Fatal("ConfirmBlocked ran no bd command")
	}
	for _, c := range bd.calls {
		if _, ok := c.ctx.Deadline(); !ok {
			t.Fatalf("bd %v ran without the caller's deadline", c.args)
		}
	}
}

// TestHookClaimPostCASWorkflowRecheckReadsTheWriteStore: the post-CAS stop
// re-check exists to catch a root that settled while the claim was in flight,
// so it must read the live store, not a proxied handle that has not seen the
// settle.
func TestHookClaimPostCASWorkflowRecheckReadsTheWriteStore(t *testing.T) {
	f := newHookWorkflowStopFixture(t)
	root := f.root("do-work", "")
	step := f.step("implement", root.ID, nil)
	// The proxied handle: the same rows, never updated after this point.
	stale := beads.NewMemStore()
	for _, b := range []beads.Bead{root, step} {
		if _, err := stale.Create(beads.Bead{Title: b.Title, Type: b.Type, Metadata: b.Metadata}); err != nil {
			t.Fatal(err)
		}
	}
	installProxiedReadLane(t, stale)
	bd := installFakeHookBd(t, f.store)
	f.served = []string{step.ID}
	f.afterClaim = func(string) { f.closeAs(root.ID, "fail", nil) }

	var stdout, stderr bytes.Buffer
	ops := f.ops()
	ops.WorkflowStore = nil // the production seam
	code := doHookClaim("query", t.TempDir(), hookClaimOptions{
		Assignee:           "worker-1",
		IdentityCandidates: []string{"worker-1"},
		RouteTargets:       []string{"worker"},
		DrainAck:           true,
		JSON:               true,
	}, ops, &stdout, &stderr)
	if code != 0 {
		t.Fatalf("doHookClaim = %d; stdout=%s stderr=%s", code, stdout.String(), stderr.String())
	}
	if strings.Contains(stdout.String(), `"action":"work"`) {
		t.Fatalf("handed out work under a root that settled during the claim: %s; stderr=%s", stdout.String(), stderr.String())
	}
	var shownRoot bool
	for _, c := range bd.calls {
		if c.args[0] == "show" && c.args[len(c.args)-1] == root.ID {
			shownRoot = true
		}
	}
	if !shownRoot {
		t.Fatalf("post-CAS re-check never read root %s through bd (bd=%v)", root.ID, bd.commands())
	}
}
