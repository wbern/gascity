package main

import (
	"bytes"
	"context"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/session"
)

// The controller's drain writes only a drain admission into the seat's
// work_started cell: the session row still reads state=awake. A claim nudge
// that lands in that window must neither mint a claim the seat will not run
// nor, when the claim already exists, leave the turn without an instruction.

// drainAdmissionClaimRun runs the post-claim hand-over (the step that records the
// claim as started) for a seat whose controller drain admission is open and whose
// row still reads active, with the production drain probe.
func drainAdmissionClaimRun(t *testing.T, verdict hookAdoptionVerdict, prepare ...func(*testing.T, s1FileAdmissionFixture)) (fixture s1FileAdmissionFixture, code int, stdout string, released []hookClaimReleaseRecord, acked bool) {
	t.Helper()
	fixture = newS1FileAdmissionFixture(t, "in_progress", "worker-1")
	if _, err := sessionFrontDoor(fixture.store).BeginControllerDrainAdmission(fixture.seat.ID, fixture.fence); err != nil {
		t.Fatalf("beginning the controller drain admission: %v", err)
	}
	for _, fn := range prepare {
		fn(t, fixture)
	}
	row, err := fixture.store.Get(fixture.seat.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got := row.Metadata["state"]; got == string(session.StateDraining) {
		t.Fatalf("setup: the drain admission must leave the row state undrained, got %q", got)
	}
	opts := hookClaimOptions{
		Assignee: "worker-1", SessionID: fixture.seat.ID, ExecutionFence: &fixture.fence,
		Env: []string{"GC_SESSION_ID=" + fixture.seat.ID}, JSON: true, DrainAck: true,
	}
	ops := hookClaimOps{
		StampWorkMeta:     func(context.Context, string, []string, string, string, map[string]string) error { return nil },
		StampSessionClaim: func(string, string) error { return nil },
		ReadWorkMeta: func(_ context.Context, _ string, _ []string, id, _ string) (beads.Bead, error) {
			return fixture.store.Get(id)
		},
		ResolveWorkBranch:     func(hookClaimWorkTree) string { return "" },
		ResolveSessionWorkDir: func(string) string { return "" },
		DrainAck:              func(io.Writer) error { acked = true; return nil },
		EmitClaimReleased:     func(r hookClaimReleaseRecord) { released = append(released, r) },
		Release: func(_ context.Context, _ string, _ []string, beadID, assignee string) (bool, error) {
			status, empty := "open", ""
			current, err := fixture.store.Get(beadID)
			if err != nil || current.Assignee != assignee {
				return false, err
			}
			writer, _, err := beads.ResolveConditionalWriter(fixture.store)
			if err != nil || writer == nil {
				t.Fatalf("conditional writer: %v", err)
			}
			if err := writer.UpdateIfMatch(beadID, current.Revision, beads.UpdateOpts{Status: &status, Assignee: &empty}); err != nil {
				return false, err
			}
			return true, nil
		},
	}
	ops.applyDefaults()
	result := hookClaimJSONResult{SchemaVersion: "1", OK: true, Command: "hook", Action: "work", Reason: "claimed", BeadID: fixture.work.ID, Assignee: "worker-1"}
	var out, errOut bytes.Buffer
	code = writeHookClaimWorkResultForBead(result, fixture.work, opts, ops, fixture.city, verdict, time.Now(), &out, &errOut)
	t.Logf("stderr: %s", errOut.String())
	return fixture, code, out.String(), released, acked
}

func startedClaimBeads(t *testing.T, fixture s1FileAdmissionFixture) []string {
	t.Helper()
	_, cell, _, err := sessionFrontDoor(fixture.store).ExecutionEvidence(fixture.seat.ID)
	if err != nil {
		t.Fatal(err)
	}
	var started []string
	for _, claim := range cell.Claims {
		started = append(started, claim.Bead)
	}
	return started
}

// A claim minted while the drain admission is open is given back: the work
// bead returns to open with no assignee, the seat holds nothing, and the turn
// gets the drain_pending answer (acknowledged), not a bare exit 1.
func TestHookClaimMintedUnderOpenDrainAdmissionIsUnwound(t *testing.T) {
	fixture, code, stdout, released, acked := drainAdmissionClaimRun(t, hookClaimMinted)

	work, err := fixture.store.Get(fixture.work.ID)
	if err != nil {
		t.Fatal(err)
	}
	if work.Status != "open" || work.Assignee != "" {
		t.Errorf("work bead = status %q assignee %q, want open and unassigned (claim parked on a draining seat)", work.Status, work.Assignee)
	}
	if got := startedClaimBeads(t, fixture); len(got) != 0 {
		t.Errorf("seat work_started names %v, want nothing", got)
	}
	if !strings.Contains(stdout, `"action":"drain"`) || !strings.Contains(stdout, `"reason":"`+hookClaimReasonDrainPending+`"`) {
		t.Errorf("stdout = %s, want the drain_pending answer", stdout)
	}
	if code != 0 || !acked {
		t.Errorf("code=%d acked=%v, want the drain acknowledged", code, acked)
	}
	if len(released) != 1 || released[0].Reason != hookClaimReleaseReasonDraining {
		t.Errorf("claim_released records = %+v, want one with reason %s", released, hookClaimReleaseReasonDraining)
	}
}

// An adopted claim was not minted by this invocation: custody stays with the
// seat, but the turn still gets the drain_pending answer.
func TestHookClaimAdoptedUnderOpenDrainAdmissionKeepsCustodyAndAnswersDrainPending(t *testing.T) {
	fixture, code, stdout, released, acked := drainAdmissionClaimRun(t, hookAdoptionOwned)

	work, err := fixture.store.Get(fixture.work.ID)
	if err != nil {
		t.Fatal(err)
	}
	if work.Status != "in_progress" || work.Assignee != "worker-1" {
		t.Errorf("work bead = status %q assignee %q, want the adopted claim kept", work.Status, work.Assignee)
	}
	if len(released) != 0 {
		t.Errorf("claim_released records = %+v, want none for an adopted claim", released)
	}
	if !strings.Contains(stdout, `"action":"drain"`) || !strings.Contains(stdout, `"reason":"`+hookClaimReasonDrainPending+`"`) {
		t.Errorf("stdout = %s, want the drain_pending answer", stdout)
	}
	if code != 0 || !acked {
		t.Errorf("code=%d acked=%v, want the drain acknowledged", code, acked)
	}
}

// The pre-claim fences read the same probe: an open drain admission on an
// undrained row reads as a pending drain, so no claim is minted in the first place.
func TestHookDrainPendingSeesAnOpenDrainAdmission(t *testing.T) {
	fixture := newS1FileAdmissionFixture(t, "open", "")
	if pending, err := sessionDrainPendingVia(sessionCurrentClaimFrontDoor, fixture.seat.ID); err != nil || pending {
		t.Fatalf("before the drain: pending=%v err=%v, want false", pending, err)
	}
	if _, err := sessionFrontDoor(fixture.store).BeginControllerDrainAdmission(fixture.seat.ID, fixture.fence); err != nil {
		t.Fatal(err)
	}
	if pending, err := sessionDrainPendingVia(sessionCurrentClaimFrontDoor, fixture.seat.ID); err != nil || !pending {
		t.Fatalf("after the drain admission opened: pending=%v err=%v, want true", pending, err)
	}
}

// A closed session row that still carries a matching drain admission is the
// stale-session fence's business: the probe reads false and the hook does not
// answer drain_pending.
func TestHookDrainPendingIgnoresClosedRowWithDrainAdmission(t *testing.T) {
	closeSeat := func(t *testing.T, fixture s1FileAdmissionFixture) {
		t.Helper()
		if err := fixture.store.Close(fixture.seat.ID); err != nil {
			t.Fatalf("closing the session row: %v", err)
		}
	}

	t.Run("probe", func(t *testing.T) {
		fixture := newS1FileAdmissionFixture(t, "open", "")
		if _, err := sessionFrontDoor(fixture.store).BeginControllerDrainAdmission(fixture.seat.ID, fixture.fence); err != nil {
			t.Fatal(err)
		}
		closeSeat(t, fixture)
		if open, err := sessionFrontDoor(fixture.store).DrainAdmissionOpen(fixture.seat.ID); err != nil || open {
			t.Fatalf("DrainAdmissionOpen on a closed row = %v, %v; want false, nil", open, err)
		}
		if pending, err := sessionDrainPendingVia(sessionCurrentClaimFrontDoor, fixture.seat.ID); err != nil || pending {
			t.Fatalf("drain probe on a closed row = %v, %v; want false, nil", pending, err)
		}
	})

	t.Run("hook", func(t *testing.T) {
		_, _, stdout, _, _ := drainAdmissionClaimRun(t, hookClaimMinted, closeSeat)
		if strings.Contains(stdout, `"reason":"`+hookClaimReasonDrainPending+`"`) {
			t.Errorf("stdout = %s, want the stale-session answer, not drain_pending", stdout)
		}
		if !strings.Contains(stdout, `"reason":"`+hookClaimReasonStaleSession+`"`) {
			t.Errorf("stdout = %s, want the stale-session answer", stdout)
		}
	})
}
