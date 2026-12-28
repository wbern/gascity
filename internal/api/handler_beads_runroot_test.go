package api

import (
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/convergence"
	"github.com/gastownhall/gascity/internal/coordclass"
	"github.com/gastownhall/gascity/internal/orders"
)

// runRootShapes are the shapes of an order's run root a worker may be on:
// a root-only wisp (a task with gc.kind=wisp), a molecule, a wisp, and a
// graph workflow root.
var runRootShapes = []struct {
	name string
	typ  string
	meta map[string]string
}{
	{"root-only wisp", "task", map[string]string{"gc.kind": "wisp"}},
	{"molecule", "molecule", nil},
	{"wisp", "wisp", nil},
	{"workflow root", "task", map[string]string{"gc.kind": "workflow"}},
}

// claimedRunRoot is an order's run root on store that a worker has claimed:
// in progress with an assignee.
func claimedRunRoot(t *testing.T, store beads.Store, typ string, meta map[string]string) beads.Bead {
	t.Helper()
	b := ownedRow(t, store, typ, []string{"order-run:digest"}, meta)
	status, assignee := "in_progress", "pool-worker-1"
	if err := store.Update(b.ID, beads.UpdateOpts{Status: &status, Assignee: &assignee}); err != nil {
		t.Fatal(err)
	}
	got, err := store.Get(b.ID)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

// TestGenericAPIWritesAClaimedOrderRunRootsStepMetadata: on a root-only
// formula run the root is the worker's claimed work item, so while it is
// claimed and open a metadata-only write that leaves its class alone (the
// claim stamp, the report, the outcome) is taken, by PATCH and POST /update.
// Its type, labels, status and assignee stay as they were and it stays a run.
func TestGenericAPIWritesAClaimedOrderRunRootsStepMetadata(t *testing.T) {
	steps := map[string]string{
		"gc.session_id": "s-1", "gc.session_name": "pool-worker-1", "gc.claimed_at": "2026-12-28T09:00:00Z",
		"gc.work_branch": "b", "gc.work_dir": "/tmp/w", "gc.dolt_cleanup.scan_report": "{}",
		"gc.outcome": "pass", "close_reason": "done",
	}
	for _, root := range runRootShapes {
		for _, c := range []struct{ name, method, path string }{{"PATCH", "PATCH", ""}, {"POST /update", "POST", "/update"}} {
			t.Run(root.name+"/"+c.name, func(t *testing.T) {
				state := newFakeState(t)
				store := state.stores["myrig"]
				h := newTestCityHandler(t, state)
				b := claimedRunRoot(t, store, root.typ, root.meta)
				body, err := json.Marshal(map[string]any{"metadata": steps})
				if err != nil {
					t.Fatal(err)
				}
				if rec := beadRequest(t, h, c.method, cityURL(state, "/bead/")+b.ID+c.path, string(body)); rec.Code != http.StatusOK {
					t.Fatalf("%d %s, want the step write taken", rec.Code, rec.Body.String())
				}
				got, _ := store.Get(b.ID)
				for k, v := range steps {
					if got.Metadata[k] != v {
						t.Fatalf("metadata %s = %q, want %q", k, got.Metadata[k], v)
					}
				}
				if got.Type != b.Type || got.Status != "in_progress" || got.Assignee != b.Assignee || !reflect.DeepEqual(got.Labels, b.Labels) {
					t.Fatalf("row changed: %+v, was %+v", got, b)
				}
				if !orders.IsRunRecord(got) || !orderRunRoot(got) {
					t.Fatalf("an accepted write left the row no run root: %+v", got)
				}
			})
		}
	}
}

// TestGenericAPIRefusesRunEvidenceWritesOnARunRoot: a claimed run root's
// evidence stays order dispatch's. A write of any metadata key the
// classifier reads, of the captured gate output, or alongside a status,
// label, assignee, parent, title or type is refused with 422 and writes
// nothing.
func TestGenericAPIRefusesRunEvidenceWritesOnARunRoot(t *testing.T) {
	cases := map[string]string{
		"status in_progress": `{"metadata":{"gc.outcome":"pass"},"status":"in_progress"}`,
		"status closed":      `{"metadata":{"gc.outcome":"pass"},"status":"closed"}`,
		"label":              `{"metadata":{"gc.outcome":"pass"},"labels":["note"]}`,
		"remove order-run":   `{"metadata":{"gc.outcome":"pass"},"remove_labels":["order-run:digest"]}`,
		"assignee":           `{"metadata":{"gc.outcome":"pass"},"assignee":"someone"}`,
		"parent":             `{"metadata":{"gc.outcome":"pass"},"parent":"x-1"}`,
		"title":              `{"metadata":{"gc.outcome":"pass"},"title":"renamed"}`,
		"type":               `{"metadata":{"gc.outcome":"pass"},"type":"task"}`,
		"no metadata":        `{}`,
		"empty metadata":     `{"metadata":{}}`,
		"initiator":          `{"metadata":{"gc.initiator":"x"}}`,
	}
	for _, k := range coordclass.ClassifierMetadataKeys() {
		cases["classifier key "+k] = `{"metadata":{"` + k + `":"x"}}`
	}
	for _, k := range []string{convergence.FieldGateStdout, convergence.FieldGateStderr, convergence.FieldGateExitCode, convergence.FieldGateDurationMs} {
		cases["gate key "+k] = `{"metadata":{"` + k + `":"x"}}`
	}
	for name, body := range cases {
		for _, root := range runRootShapes {
			t.Run(name+"/"+root.name, func(t *testing.T) {
				state := newFakeState(t)
				store := state.stores["myrig"]
				h := newTestCityHandler(t, state)
				b := claimedRunRoot(t, store, root.typ, root.meta)
				if rec := beadRequest(t, h, "PATCH", cityURL(state, "/bead/")+b.ID, body); rec.Code != http.StatusUnprocessableEntity {
					t.Fatalf("%d %s, want 422", rec.Code, rec.Body.String())
				}
				if got, _ := store.Get(b.ID); !reflect.DeepEqual(got, b) {
					t.Fatalf("a refused write changed the row: %+v, was %+v", got, b)
				}
			})
		}
	}
}

// TestGenericAPIRefusesStepMetadataOnAnUnclaimedOrClosedRunRoot: only a row a
// worker is on takes the step write.
func TestGenericAPIRefusesStepMetadataOnAnUnclaimedOrClosedRunRoot(t *testing.T) {
	for name, prep := range map[string]func(t *testing.T, store beads.Store, b beads.Bead){
		"unclaimed": func(t *testing.T, store beads.Store, b beads.Bead) {
			empty := ""
			if err := store.Update(b.ID, beads.UpdateOpts{Assignee: &empty}); err != nil {
				t.Fatal(err)
			}
		},
		"open": func(t *testing.T, store beads.Store, b beads.Bead) {
			open := "open"
			if err := store.Update(b.ID, beads.UpdateOpts{Status: &open}); err != nil {
				t.Fatal(err)
			}
		},
		"closed": func(t *testing.T, store beads.Store, b beads.Bead) {
			if err := store.Close(b.ID); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			state := newFakeState(t)
			store := state.stores["myrig"]
			h := newTestCityHandler(t, state)
			b := claimedRunRoot(t, store, "molecule", nil)
			prep(t, store, b)
			before, _ := store.Get(b.ID)
			if rec := beadRequest(t, h, "PATCH", cityURL(state, "/bead/")+b.ID, `{"metadata":{"gc.outcome":"pass"}}`); rec.Code != http.StatusUnprocessableEntity {
				t.Fatalf("%d %s, want 422", rec.Code, rec.Body.String())
			}
			if got, _ := store.Get(b.ID); !reflect.DeepEqual(got, before) {
				t.Fatalf("a refused write changed the row: %+v, was %+v", got, before)
			}
		})
	}
}

// TestGenericAPIRefusesStepMetadataOnOtherOwnedRows: the exemption is the run
// root's alone. A tracking bead, a task carrying a forged run label, and a
// root also carrying another owned mark stay refused, claimed and open.
func TestGenericAPIRefusesStepMetadataOnOtherOwnedRows(t *testing.T) {
	for _, other := range []struct {
		name   string
		typ    string
		labels []string
	}{
		{"tracking bead", "task", []string{"order-run:digest", "order-tracking"}},
		{"plain task", "task", []string{"order-run:digest"}},
		{"root that is also a queued nudge", "molecule", []string{"order-run:digest", "gc:nudge"}},
		{"root carrying the session label", "molecule", []string{"order-run:digest", "gc:session"}},
	} {
		t.Run(other.name, func(t *testing.T) {
			state := newFakeState(t)
			store := state.stores["myrig"]
			h := newTestCityHandler(t, state)
			b := ownedRow(t, store, other.typ, other.labels, nil)
			status, assignee := "in_progress", "pool-worker-1"
			if err := store.Update(b.ID, beads.UpdateOpts{Status: &status, Assignee: &assignee}); err != nil {
				t.Fatal(err)
			}
			before, _ := store.Get(b.ID)
			if rec := beadRequest(t, h, "PATCH", cityURL(state, "/bead/")+b.ID, `{"metadata":{"gc.outcome":"pass"}}`); rec.Code != http.StatusUnprocessableEntity {
				t.Fatalf("%d %s, want 422", rec.Code, rec.Body.String())
			}
			if got, _ := store.Get(b.ID); !reflect.DeepEqual(got, before) {
				t.Fatalf("a refused write changed the row: %+v, was %+v", got, before)
			}
		})
	}
}

// TestRunRootStepWriteFailsClosedOnEveryOtherBodyField: runRootStepWrite
// takes a body only when it equals its metadata-only reduction, so a field
// added to beadUpdateBody later is refused until the exemption names it.
func TestRunRootStepWriteFailsClosedOnEveryOtherBodyField(t *testing.T) {
	state := newFakeState(t)
	root := claimedRunRoot(t, state.stores["myrig"], "molecule", nil)
	step := beadUpdateBody{Metadata: map[string]string{"gc.outcome": "pass"}}
	if !runRootStepWrite(root, step) {
		t.Fatal("a metadata-only step write on a claimed run root was refused")
	}
	typ := reflect.TypeOf(step)
	for i := 0; i < typ.NumField(); i++ {
		f := typ.Field(i)
		if f.Name == "Metadata" {
			continue
		}
		body := step
		v := reflect.ValueOf(&body).Elem().Field(i)
		switch {
		case !f.IsExported() && f.Type.Kind() == reflect.Bool:
			body.parentSet = true
		case f.Type.Kind() == reflect.Pointer:
			v.Set(reflect.New(f.Type.Elem()))
		case f.Type.Kind() == reflect.Slice:
			v.Set(reflect.MakeSlice(f.Type, 1, 1))
		default:
			t.Fatalf("field %s of kind %s: teach the test to set it", f.Name, f.Type.Kind())
		}
		if runRootStepWrite(root, body) {
			t.Errorf("a body setting %s was taken as a step write", f.Name)
		}
	}
}

// TestRunRootStepWriteKeepsTheRowARunRoot: whichever key a step write
// names, the row it would leave is still a run record and a run root.
func TestRunRootStepWriteKeepsTheRowARunRoot(t *testing.T) {
	for _, root := range runRootShapes {
		state := newFakeState(t)
		b := claimedRunRoot(t, state.stores["myrig"], root.typ, root.meta)
		keys := append(coordclass.ClassifierMetadataKeys(), "gc.outcome", "gc.kind", "gc.formula_contract", convergence.FieldGateStdout)
		for _, k := range keys {
			body := beadUpdateBody{Metadata: map[string]string{k: ""}}
			if !runRootStepWrite(b, body) {
				continue
			}
			if after := afterUpdate(b, body); !orders.IsRunRecord(after) || !orderRunRoot(after) {
				t.Errorf("%s: accepted write on a %s left %+v no run root", k, root.name, after)
			}
		}
	}
}

// TestGateFieldPrefixNamesEveryGateField: the prefix the generic API refuses
// on a run root covers every gate field the order history reads.
func TestGateFieldPrefixNamesEveryGateField(t *testing.T) {
	for _, k := range []string{convergence.FieldGateStdout, convergence.FieldGateStderr, convergence.FieldGateExitCode, convergence.FieldGateDurationMs} {
		if !strings.HasPrefix(k, convergence.GateFieldPrefix) {
			t.Errorf("%s lacks the prefix %s", k, convergence.GateFieldPrefix)
		}
	}
}
