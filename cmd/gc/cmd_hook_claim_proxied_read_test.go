package main

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"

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
			if len(args) >= 3 && args[0] == "update" && args[2] == "--claim" {
				out, _ := json.Marshal([]beads.Bead{workBead})
				return out, nil
			}
			return nil, nil
		}
	}

	t.Setenv("GC_BEADS_PROXIED_NATIVE", "1")
	t.Setenv("GC_BEADS_FORCE_FALLBACK", "")

	// Read-only helpers route through openHookClaimReadStore (0 bd subprocesses).
	got, err := hookReadClaimedBeadWithBdStore(context.Background(), "/tmp/city", nil, workBead.ID, "worker-1")
	if err != nil || got.ID != workBead.ID {
		t.Fatalf("hookReadClaimedBeadWithBdStore = (%q, %v), want %q", got.ID, err, workBead.ID)
	}
	resolved, found, err := hookResolveBeadWithBdStore(context.Background(), "/tmp/city", nil, workBead.ID)
	if err != nil || !found || resolved.ID != workBead.ID {
		t.Fatalf("hookResolveBeadWithBdStore = (%q, %v, %v), want (%q, true, nil)", resolved.ID, found, err, workBead.ID)
	}
	if len(bdCommands) != 0 {
		t.Fatalf("read helpers spawned bd commands %v, want 0", bdCommands)
	}

	// hookClaimWithBdStore keeps Claim on bd CLI leaf and canonical Get readback on OpenStoreAtForCity.
	claimed, ok, err := hookClaimWithBdStore(context.Background(), "/tmp/city", nil, workBead.ID, "worker-1")
	if err != nil || !ok || claimed.ID != workBead.ID {
		t.Fatalf("hookClaimWithBdStore = (%q, %v, %v), want (%q, true, nil)", claimed.ID, ok, err, workBead.ID)
	}
	if !reflect.DeepEqual(bdCommands, []string{"bd update"}) {
		t.Fatalf("bdCommands = %v, want [bd update] (Claim on bd, Get readback on native/proxied store)", bdCommands)
	}
	if openCalls != 3 {
		t.Fatalf("openHookClaimReadStore calls = %d, want 3", openCalls)
	}

	// Flag off or GC_BEADS_FORCE_FALLBACK=1 falls back to BdStore without calling openHookClaimReadStore.
	t.Setenv("GC_BEADS_FORCE_FALLBACK", "1")
	fallbackStore := hookClaimReadStoreContext(context.Background(), "/tmp/city", nil, "worker-1")
	if _, isBd := fallbackStore.(*beads.BdStore); !isBd {
		t.Fatalf("fallback store = %T, want *beads.BdStore", fallbackStore)
	}
	if openCalls != 3 {
		t.Fatalf("openHookClaimReadStore called under GC_BEADS_FORCE_FALLBACK=1 (count=%d)", openCalls)
	}
}
