//go:build unix

package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// crossRigDepsScriptPath is the on-disk copy of the cross-rig-deps order's
// script. The test runs it, so it needs a real path.
const crossRigDepsScriptPath = "assets/scripts/cross-rig-deps.sh"

// crossRigDepsEnvKeys are the settings each test supplies itself.
var crossRigDepsEnvKeys = map[string]struct{}{
	"GC_CITY":                 {},
	"CROSS_RIG_LOOKBACK":      {},
	"CROSS_RIG_CURSOR_MARGIN": {},
	"CROSS_RIG_MAX_LOOKBACK":  {},
	"GC_CITY_RUNTIME_DIR":     {},
	"GC_BD_TRACE_JSON":        {},
	"GC_ORDER_OUTCOME_FILE":   {},
}

func runCrossRigDeps(t *testing.T, binDir string) (string, error) {
	t.Helper()
	return runPackScript(t, crossRigDepsScriptPath, binDir, crossRigDepsEnvKeys, nil)
}

// TestCrossRigDepsUsesQueryNotClosedAfter pins the HTTP-store fix: the script
// must ask for recently-closed issues with `bd query`, not
// `bd list --closed-after`. maintainer-city's HTTP-backed city store refuses
// the ClosedAfter listIssues filter outright (no wire member for it), so a
// script still calling --closed-after would always hit the error path and,
// before this fix, silently convert zero cross-rig deps on every run.
//
// It also pins the rest of the query's contract: the closed-after time
// filter, --json (the script parses the array), and --limit 0. bd before
// v1.3.1 caps an unflagged query at 50 rows even when piped, so without
// --limit 0 any recent close past the cap would be dropped without a word.
func TestCrossRigDepsUsesQueryNotClosedAfter(t *testing.T) {
	binDir, logPath := fakeGCBin(t, `case "$*" in
bd\ query\ status=closed*) printf '[]\n' ;;
rig\ list*) printf '{"rigs":[]}\n' ;;
esac
exit 0
`)
	out, err := runCrossRigDeps(t, binDir)
	if err != nil {
		t.Fatalf("cross-rig-deps.sh failed: %v\n%s", err, out)
	}
	logged, readErr := os.ReadFile(logPath)
	if readErr != nil {
		t.Fatalf("read gc log: %v", readErr)
	}
	if strings.Contains(string(logged), "closed-after") {
		t.Fatalf("script must not call the refused --closed-after flag, got:\n%s", logged)
	}
	query := regexp.MustCompile(`(?m)^gc bd query .*$`).FindString(string(logged))
	for _, want := range []string{"status=closed AND closed>\"", " --json", " --limit 0"} {
		if !strings.Contains(query, want) {
			t.Fatalf("script must call `bd query` with %q, got:\n%s", want, logged)
		}
	}
}

// TestCrossRigDepsConvertsExternalBlockOnQueryHit pins the happy path end to
// end with the new query-based lookup: a closed issue with an external
// (cross-rig) blocker dependent gets that dependency converted from blocks to
// related.
func TestCrossRigDepsConvertsExternalBlockOnQueryHit(t *testing.T) {
	binDir, logPath := fakeGCBin(t, `case "$*" in
bd\ query\ status=closed*) printf '[{"id":"ga-blocker","status":"closed"}]\n' ;;
rig\ list*) printf '{"rigs":[]}\n' ;;
bd\ dep\ list\ ga-blocker*) printf '[{"id":"external:dep-1"}]\n' ;;
bd\ dep\ remove*) ;;
bd\ dep\ add*) ;;
esac
exit 0
`)
	out, err := runCrossRigDeps(t, binDir)
	if err != nil {
		t.Fatalf("cross-rig-deps.sh failed: %v\n%s", err, out)
	}
	if !strings.Contains(out, "resolved 1 cross-rig dependencies") {
		t.Fatalf("expected one resolved dependency, got:\n%s", out)
	}
	logged, readErr := os.ReadFile(logPath)
	if readErr != nil {
		t.Fatalf("read gc log: %v", readErr)
	}
	if !strings.Contains(string(logged), "gc bd dep remove external:dep-1 external:ga-blocker") {
		t.Fatalf("expected the blocks dep to be removed, got:\n%s", logged)
	}
	if !strings.Contains(string(logged), "gc bd dep add external:dep-1 external:ga-blocker --type=related") {
		t.Fatalf("expected the related dep to be added, got:\n%s", logged)
	}
}

// TestCrossRigDepsRefusalFailsLoudly pins the other half of the HTTP-store
// fix: a real bd refusal (not just "nothing closed recently") must not be
// swallowed. Before this fix the lookup redirected stderr to /dev/null and
// then exited 0 on any failure, so an HTTP store's refusal of the whole
// query shape looked identical, in the order log, to an empty result and the
// order went green while doing nothing. Now the script must exit non-zero
// (so the order fails visibly) and the refusal text must still reach the
// combined output so an operator can see why.
func TestCrossRigDepsRefusalFailsLoudly(t *testing.T) {
	binDir, _ := fakeGCBin(t, `case "$*" in
bd\ query\ status=closed*)
    echo "Error: bd query is not supported against HTTP workspace: part of this command is not served over HTTP" >&2
    exit 1
    ;;
esac
exit 0
`)
	out, err := runCrossRigDeps(t, binDir)
	if err == nil {
		t.Fatalf("a real bd refusal must fail the order (non-zero exit), got success:\n%s", out)
	}
	if !strings.Contains(out, "not supported against HTTP workspace") {
		t.Fatalf("a real bd refusal must reach the order's log, not be swallowed; got:\n%s", out)
	}
}

// TestCrossRigDepsSkipsNonBdStore pins the one refusal that is not a failure:
// on a city whose beads provider is not bd (file- or exec-backed) gc refuses
// every bd verb, and there is nothing for this order to do. The script must
// exit 0, print a line saying why, and declare the run skipped, as the reaper
// and jsonl-export orders do, instead of failing the order every cooldown.
func TestCrossRigDepsSkipsNonBdStore(t *testing.T) {
	binDir, logPath := fakeGCBin(t, `case "$*" in
bd\ query\ status=closed*)
    echo 'gc bd: only supported for bd-backed beads providers (resolved "file" for /city)' >&2
    exit 1
    ;;
esac
exit 0
`)
	outcomePath := filepath.Join(t.TempDir(), "outcome.json")
	out, err := runPackScript(t, crossRigDepsScriptPath, binDir, crossRigDepsEnvKeys,
		[]string{"GC_ORDER_OUTCOME_FILE=" + outcomePath})
	if err != nil {
		t.Fatalf("a city without a bd bead store must not fail the order: %v\n%s", err, out)
	}
	if !strings.Contains(out, "cross-rig-deps: city is not a bd bead store; nothing to resolve there") {
		t.Fatalf("a skipped run must say why in its output, got:\n%s", out)
	}
	data, readErr := os.ReadFile(outcomePath)
	if readErr != nil {
		t.Fatalf("read outcome declaration: %v", readErr)
	}
	type scopeSkip struct {
		Scope  string `json:"scope"`
		Reason string `json:"reason"`
	}
	var declared struct {
		Outcome string      `json:"outcome"`
		Reason  string      `json:"reason"`
		Scopes  []scopeSkip `json:"scopes"`
	}
	if err := json.Unmarshal(data, &declared); err != nil {
		t.Fatalf("decode outcome declaration %q: %v", data, err)
	}
	wantScope := scopeSkip{Scope: "city", Reason: "not a bd bead store"}
	if declared.Outcome != "skipped" || declared.Reason != "not a bd bead store" ||
		len(declared.Scopes) != 1 || declared.Scopes[0] != wantScope {
		t.Fatalf("outcome = %+v, want skipped: not a bd bead store, scope %+v", declared, wantScope)
	}
	logged, readErr := os.ReadFile(logPath)
	if readErr != nil {
		t.Fatalf("read gc log: %v", readErr)
	}
	if strings.Contains(string(logged), "dep list") {
		t.Fatalf("a skipped run must not walk dependencies, got:\n%s", logged)
	}
}

// TestCrossRigDepsNoRecentClosesIsQuiet pins that an empty query result (the
// ordinary idle case) exits 0 with no "resolved" line and no attempt to walk
// dependencies.
func TestCrossRigDepsNoRecentClosesIsQuiet(t *testing.T) {
	binDir, logPath := fakeGCBin(t, `case "$*" in
bd\ query\ status=closed*) printf '[]\n' ;;
esac
exit 0
`)
	out, err := runCrossRigDeps(t, binDir)
	if err != nil {
		t.Fatalf("cross-rig-deps.sh failed: %v\n%s", err, out)
	}
	if strings.Contains(out, "resolved") {
		t.Fatalf("an empty result must not report anything resolved, got:\n%s", out)
	}
	logged, readErr := os.ReadFile(logPath)
	if readErr != nil {
		t.Fatalf("read gc log: %v", readErr)
	}
	if strings.Contains(string(logged), "dep list") {
		t.Fatalf("an empty result must not attempt to walk dependencies, got:\n%s", logged)
	}
}

// crossRigDepsCursorFile is where the script persists the start time of its
// last fully successful run, under GC_PACK_STATE_DIR.
const crossRigDepsCursorFile = "cross-rig-deps-last-success"

// crossRigDepsEmptyQueryGC is a fake gc whose closed-issue query finds nothing.
const crossRigDepsEmptyQueryGC = `case "$*" in
bd\ query\ status=closed*) printf '[]\n' ;;
rig\ list*) printf '{"rigs":[]}\n' ;;
esac
exit 0
`

// runCrossRigDepsWithState runs the script against stateDir (optionally
// seeded with a cursor) and returns the output, the "since" timestamp the
// closed-issue query used, and the run's wall-clock bounds.
func runCrossRigDepsWithState(t *testing.T, gcBody, stateDir string, extraEnv ...string) (out string, since, before, after time.Time, err error) {
	t.Helper()
	binDir, logPath := fakeGCBin(t, gcBody)
	before = time.Now().UTC().Truncate(time.Second)
	out, err = runPackScript(t, crossRigDepsScriptPath, binDir, crossRigDepsEnvKeys,
		append([]string{"GC_PACK_STATE_DIR=" + stateDir}, extraEnv...))
	after = time.Now().UTC()
	logged, readErr := os.ReadFile(logPath)
	if readErr != nil {
		t.Fatalf("read gc log: %v", readErr)
	}
	m := regexp.MustCompile(`closed>"([^"]+)"`).FindStringSubmatch(string(logged))
	if m == nil {
		t.Fatalf("no closed-issue query in gc log:\n%s\noutput:\n%s", logged, out)
	}
	since, parseErr := time.Parse(time.RFC3339, m[1])
	if parseErr != nil {
		t.Fatalf("parse since %q: %v", m[1], parseErr)
	}
	return out, since, before, after, err
}

func seedCrossRigDepsCursor(t *testing.T, stateDir string, at time.Time) {
	t.Helper()
	data := strconv.FormatInt(at.Unix(), 10) + "\n"
	if err := os.WriteFile(filepath.Join(stateDir, crossRigDepsCursorFile), []byte(data), 0o644); err != nil {
		t.Fatalf("seed cursor: %v", err)
	}
}

func readCrossRigDepsCursor(t *testing.T, stateDir string) (time.Time, bool) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(stateDir, crossRigDepsCursorFile))
	if os.IsNotExist(err) {
		return time.Time{}, false
	}
	if err != nil {
		t.Fatalf("read cursor: %v", err)
	}
	epoch, err := strconv.ParseInt(strings.TrimSpace(string(data)), 10, 64)
	if err != nil {
		t.Fatalf("cursor %q is not an epoch: %v", data, err)
	}
	return time.Unix(epoch, 0).UTC(), true
}

// assertSinceWithin checks that since equals ref-offset, where ref is some
// instant in [before, after] (the script reads the clock once, mid-run).
func assertSinceWithin(t *testing.T, since, before, after time.Time, offset time.Duration) {
	t.Helper()
	lo := before.Add(-offset).Add(-time.Second)
	hi := after.Add(-offset).Add(time.Second)
	if since.Before(lo) || since.After(hi) {
		t.Fatalf("since = %s, want now-%s (between %s and %s)", since.Format(time.RFC3339), offset, lo.Format(time.RFC3339), hi.Format(time.RFC3339))
	}
}

// TestCrossRigDepsFirstRunUsesLookbackAndRecordsCursor pins the cursor-less
// behaviour: with no recorded last success the window is the old fixed 15m,
// and a successful run records its own start as the next run's cursor.
func TestCrossRigDepsFirstRunUsesLookbackAndRecordsCursor(t *testing.T) {
	stateDir := t.TempDir()
	out, since, before, after, err := runCrossRigDepsWithState(t, crossRigDepsEmptyQueryGC, stateDir)
	if err != nil {
		t.Fatalf("cross-rig-deps.sh failed: %v\n%s", err, out)
	}
	assertSinceWithin(t, since, before, after, 15*time.Minute)
	cursor, ok := readCrossRigDepsCursor(t, stateDir)
	if !ok {
		t.Fatalf("a successful run must record its start as the cursor")
	}
	if cursor.Before(before) || cursor.After(after) {
		t.Fatalf("cursor = %s, want the run's start (between %s and %s)", cursor, before, after)
	}
}

// TestCrossRigDepsSteadyStateWindowTracksCadence pins the perf fix: with a
// cursor from the previous run 5m ago (the order's cooldown), the window is
// cadence + 2m margin (~7m), not the old fixed 15m that re-walked every
// close ~3 times.
func TestCrossRigDepsSteadyStateWindowTracksCadence(t *testing.T) {
	stateDir := t.TempDir()
	last := time.Now().UTC().Add(-5 * time.Minute).Truncate(time.Second)
	seedCrossRigDepsCursor(t, stateDir, last)
	out, since, _, _, err := runCrossRigDepsWithState(t, crossRigDepsEmptyQueryGC, stateDir)
	if err != nil {
		t.Fatalf("cross-rig-deps.sh failed: %v\n%s", err, out)
	}
	if want := last.Add(-2 * time.Minute); !since.Equal(want) {
		t.Fatalf("since = %s, want last success - 2m = %s", since.Format(time.RFC3339), want.Format(time.RFC3339))
	}
}

// TestCrossRigDepsLateRunCoversGap pins the safety half of the fix: a run
// that comes long after the previous one (order skipped, city down for 3h)
// must reach back to the last success, not just a fixed window from now,
// so closes in the gap still get their cross-rig dependents unblocked.
func TestCrossRigDepsLateRunCoversGap(t *testing.T) {
	stateDir := t.TempDir()
	last := time.Now().UTC().Add(-3 * time.Hour).Truncate(time.Second)
	seedCrossRigDepsCursor(t, stateDir, last)
	out, since, _, _, err := runCrossRigDepsWithState(t, crossRigDepsEmptyQueryGC, stateDir)
	if err != nil {
		t.Fatalf("cross-rig-deps.sh failed: %v\n%s", err, out)
	}
	if want := last.Add(-2 * time.Minute); !since.Equal(want) {
		t.Fatalf("since = %s, want last success - 2m = %s", since.Format(time.RFC3339), want.Format(time.RFC3339))
	}
}

// TestCrossRigDepsLateRunIsCappedAtMaxLookback pins the bound on a very stale
// cursor: a run never reaches back further than 24h.
func TestCrossRigDepsLateRunIsCappedAtMaxLookback(t *testing.T) {
	stateDir := t.TempDir()
	seedCrossRigDepsCursor(t, stateDir, time.Now().UTC().Add(-72*time.Hour))
	out, since, before, after, err := runCrossRigDepsWithState(t, crossRigDepsEmptyQueryGC, stateDir)
	if err != nil {
		t.Fatalf("cross-rig-deps.sh failed: %v\n%s", err, out)
	}
	assertSinceWithin(t, since, before, after, 24*time.Hour)
}

// TestCrossRigDepsCorruptCursorFallsBackToLookback pins that an unreadable
// cursor is ignored rather than failing the order or widening the window.
func TestCrossRigDepsCorruptCursorFallsBackToLookback(t *testing.T) {
	stateDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(stateDir, crossRigDepsCursorFile), []byte("not-a-time\n"), 0o644); err != nil {
		t.Fatalf("seed cursor: %v", err)
	}
	out, since, before, after, err := runCrossRigDepsWithState(t, crossRigDepsEmptyQueryGC, stateDir)
	if err != nil {
		t.Fatalf("cross-rig-deps.sh failed: %v\n%s", err, out)
	}
	assertSinceWithin(t, since, before, after, 15*time.Minute)
}

// TestCrossRigDepsFailedQueryKeepsCursor pins that a run whose closed-issue
// query fails does not advance the cursor, so the next run re-covers its
// window.
func TestCrossRigDepsFailedQueryKeepsCursor(t *testing.T) {
	stateDir := t.TempDir()
	last := time.Now().UTC().Add(-5 * time.Minute).Truncate(time.Second)
	seedCrossRigDepsCursor(t, stateDir, last)
	out, _, _, _, err := runCrossRigDepsWithState(t, `case "$*" in
bd\ query\ status=closed*) echo "boom" >&2; exit 1 ;;
esac
exit 0
`, stateDir)
	if err == nil {
		t.Fatalf("a failed query must fail the order, got success:\n%s", out)
	}
	if cursor, _ := readCrossRigDepsCursor(t, stateDir); !cursor.Equal(last) {
		t.Fatalf("cursor = %s after a failed run, want it left at %s", cursor, last)
	}
}

// TestCrossRigDepsUnreadableDepsRetriesWithinLookback pins the bounded retry
// for a close whose dependents could not be read: the next run reaches back
// the full 15m LOOKBACK from this run's start (cursor = start - 15m + 2m),
// like the old fixed window, rather than skipping that close forever or
// freezing the cursor (which would grow every later window to 24h).
func TestCrossRigDepsUnreadableDepsRetriesWithinLookback(t *testing.T) {
	stateDir := t.TempDir()
	seedCrossRigDepsCursor(t, stateDir, time.Now().UTC().Add(-5*time.Minute))
	out, _, before, after, err := runCrossRigDepsWithState(t, `case "$*" in
bd\ query\ status=closed*) printf '[{"id":"ga-blocker","status":"closed"}]\n' ;;
rig\ list*) printf '{"rigs":[]}\n' ;;
bd\ dep\ list*) echo "transient" >&2; exit 1 ;;
esac
exit 0
`, stateDir)
	if err != nil {
		t.Fatalf("cross-rig-deps.sh failed: %v\n%s", err, out)
	}
	cursor, ok := readCrossRigDepsCursor(t, stateDir)
	if !ok {
		t.Fatalf("an incomplete run must still record a cursor")
	}
	lo := before.Add(-13 * time.Minute).Add(-time.Second)
	hi := after.Add(-13 * time.Minute).Add(time.Second)
	if cursor.Before(lo) || cursor.After(hi) {
		t.Fatalf("cursor = %s, want run start - 13m (between %s and %s)", cursor, lo, hi)
	}
}

// TestCrossRigDepsOverlappingRunsStayIdempotent pins that the overlap the
// margin introduces is harmless: a close seen by two consecutive runs is
// converted again (remove blocks + add related) with the same calls and both
// runs succeed — converting an already-related dep is a no-op.
func TestCrossRigDepsOverlappingRunsStayIdempotent(t *testing.T) {
	stateDir := t.TempDir()
	gcBody := `case "$*" in
bd\ query\ status=closed*) printf '[{"id":"ga-blocker","status":"closed"}]\n' ;;
rig\ list*) printf '{"rigs":[]}\n' ;;
bd\ dep\ list\ ga-blocker*) printf '[{"id":"external:dep-1"}]\n' ;;
esac
exit 0
`
	for run := 1; run <= 2; run++ {
		out, _, _, _, err := runCrossRigDepsWithState(t, gcBody, stateDir)
		if err != nil {
			t.Fatalf("run %d failed: %v\n%s", run, err, out)
		}
		if !strings.Contains(out, "resolved 1 cross-rig dependencies") {
			t.Fatalf("run %d: expected one resolved dependency, got:\n%s", run, out)
		}
	}
}

// TestCrossRigDepsSkippedRunLeavesNoCursor pins that a non-bd city (skipped
// run) does not record a cursor.
func TestCrossRigDepsSkippedRunLeavesNoCursor(t *testing.T) {
	stateDir := t.TempDir()
	out, _, _, _, err := runCrossRigDepsWithState(t, `case "$*" in
bd\ query\ status=closed*)
    echo 'gc bd: only supported for bd-backed beads providers (resolved "file" for /city)' >&2
    exit 1
    ;;
esac
exit 0
`, stateDir)
	if err != nil {
		t.Fatalf("skipped run must not fail: %v\n%s", err, out)
	}
	if _, ok := readCrossRigDepsCursor(t, stateDir); ok {
		t.Fatalf("a skipped run must not record a cursor")
	}
}
