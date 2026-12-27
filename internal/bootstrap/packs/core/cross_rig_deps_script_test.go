//go:build unix

package core

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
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
	"CROSS_RIG_MAX_WALKS":     {},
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

// crossRigDepsStateFile is where the script persists its cursor, done set and
// pending retries, under GC_PACK_STATE_DIR.
const crossRigDepsStateFile = "cross-rig-deps-state.json"

type crossRigDepsState struct {
	Cursor  *int64           `json:"cursor"`
	Done    map[string]int64 `json:"done"`
	Pending map[string]int64 `json:"pending"`
}

// crossRigDepsRun is one script run's observable result.
type crossRigDepsRun struct {
	out           string
	err           error
	log           string
	since         time.Time
	before, after time.Time
}

// stamp renders a time as bd renders closed_at.
func stamp(at time.Time) string { return at.UTC().Format("2006-01-02T15:04:05Z") }

// closedJSON renders a bd query result of closes at the given times.
func closedJSON(closes map[string]time.Time) string {
	parts := make([]string, 0, len(closes))
	for id, at := range closes {
		parts = append(parts, `{"id":"`+id+`","status":"closed","closed_at":"`+stamp(at)+`"}`)
	}
	return "[" + strings.Join(parts, ",") + "]"
}

// crossRigDepsGC builds a fake gc. queryJSON answers the closed-issue query;
// the extra case arms (shell `case` syntax) come before the defaults, which
// answer rig list with no rigs and dep list/remove/add with success.
func crossRigDepsGC(queryJSON, extraArms string) string {
	return "case \"$*\" in\n" +
		"bd\\ query\\ status=closed*) printf '%s\\n' '" + queryJSON + "' ;;\n" +
		extraArms +
		"rig\\ list*) printf '{\"rigs\":[]}\\n' ;;\n" +
		"bd\\ dep\\ list\\ ga-blocker*) printf '[{\"id\":\"external:dep-1\"}]\\n' ;;\n" +
		"esac\nexit 0\n"
}

func runCrossRigDepsWithState(t *testing.T, gcBody, stateDir string, extraEnv ...string) crossRigDepsRun {
	t.Helper()
	binDir, logPath := fakeGCBin(t, gcBody)
	run := crossRigDepsRun{before: time.Now().UTC().Truncate(time.Second)}
	run.out, run.err = runPackScript(t, crossRigDepsScriptPath, binDir, crossRigDepsEnvKeys,
		append([]string{"GC_PACK_STATE_DIR=" + stateDir}, extraEnv...))
	run.after = time.Now().UTC()
	logged, readErr := os.ReadFile(logPath)
	if readErr != nil {
		t.Fatalf("read gc log: %v", readErr)
	}
	run.log = string(logged)
	if m := regexp.MustCompile(`closed>"([^"]+)"`).FindStringSubmatch(run.log); m != nil {
		since, err := time.Parse(time.RFC3339, m[1])
		if err != nil {
			t.Fatalf("parse since %q: %v", m[1], err)
		}
		run.since = since
	}
	return run
}

func seedCrossRigDepsState(t *testing.T, stateDir, raw string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(stateDir, crossRigDepsStateFile), []byte(raw), 0o644); err != nil {
		t.Fatalf("seed state: %v", err)
	}
}

func seedCrossRigDepsCursor(t *testing.T, stateDir string, at time.Time) {
	t.Helper()
	seedCrossRigDepsState(t, stateDir, `{"cursor":`+strconv.FormatInt(at.Unix(), 10)+`,"done":{},"pending":{}}`)
}

func readCrossRigDepsState(t *testing.T, stateDir string) (crossRigDepsState, bool) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(stateDir, crossRigDepsStateFile))
	if os.IsNotExist(err) {
		return crossRigDepsState{}, false
	}
	if err != nil {
		t.Fatalf("read state: %v", err)
	}
	var st crossRigDepsState
	if err := json.Unmarshal(data, &st); err != nil {
		t.Fatalf("decode state %q: %v", data, err)
	}
	return st, true
}

// assertSinceAgo checks that the query's since equals ref-offset for some ref
// in the run's wall-clock bounds (the script reads the clock once, mid-run).
func assertSinceAgo(t *testing.T, run crossRigDepsRun, offset time.Duration) {
	t.Helper()
	lo := run.before.Add(-offset).Add(-time.Second)
	hi := run.after.Add(-offset).Add(time.Second)
	if run.since.Before(lo) || run.since.After(hi) {
		t.Fatalf("since = %s, want now-%s (between %s and %s)\n%s", stamp(run.since), offset, stamp(lo), stamp(hi), run.out)
	}
}

func assertSinceEquals(t *testing.T, run crossRigDepsRun, want time.Time) {
	t.Helper()
	if !run.since.Equal(want.Truncate(time.Second)) {
		t.Fatalf("since = %s, want %s\n%s", stamp(run.since), stamp(want), run.out)
	}
}

func mustSucceed(t *testing.T, run crossRigDepsRun) {
	t.Helper()
	if run.err != nil {
		t.Fatalf("cross-rig-deps.sh failed: %v\n%s", run.err, run.out)
	}
}

// TestCrossRigDepsFirstRunUsesLookbackAndAnchorsCursorOnStoreClock pins the
// cursor-less behavior (the old fixed 15m window) and that the recorded
// cursor is the newest closed_at bd returned, i.e. the store's clock, not
// this host's: a close stamped 40m ago by a lagging store clock becomes the
// cursor even though the host's now is later.
func TestCrossRigDepsFirstRunUsesLookbackAndAnchorsCursorOnStoreClock(t *testing.T) {
	stateDir := t.TempDir()
	closedAt := time.Now().UTC().Add(-40 * time.Minute).Truncate(time.Second)
	run := runCrossRigDepsWithState(t, crossRigDepsGC(closedJSON(map[string]time.Time{"ga-blocker": closedAt}), ""), stateDir)
	mustSucceed(t, run)
	assertSinceAgo(t, run, 15*time.Minute)
	st, ok := readCrossRigDepsState(t, stateDir)
	if !ok || st.Cursor == nil {
		t.Fatalf("a successful run must record a cursor")
	}
	if *st.Cursor != closedAt.Unix() {
		t.Fatalf("cursor = %d, want newest closed_at %d (store clock)", *st.Cursor, closedAt.Unix())
	}
	if _, ok := st.Done["ga-blocker"]; !ok {
		t.Fatalf("a fully handled close must be recorded as done, state = %+v", st)
	}
}

// TestCrossRigDepsSteadyStateWindowTracksCadence pins the perf fix: with a
// cursor 5m old (the order's cooldown) the window is cursor - 10m, not the old
// fixed 15m that re-walked every close ~3 times.
func TestCrossRigDepsSteadyStateWindowTracksCadence(t *testing.T) {
	stateDir := t.TempDir()
	last := time.Now().UTC().Add(-5 * time.Minute).Truncate(time.Second)
	seedCrossRigDepsCursor(t, stateDir, last)
	run := runCrossRigDepsWithState(t, crossRigDepsGC("[]", ""), stateDir)
	mustSucceed(t, run)
	assertSinceEquals(t, run, last.Add(-10*time.Minute))
}

// TestCrossRigDepsDoneCloseIsNotRewalked pins the other half of the perf fix
// and idempotency: a close already handled and re-returned inside the
// overlap band is not walked again, and if the state is lost the re-walk is
// harmless (the conversion simply runs again and succeeds).
func TestCrossRigDepsDoneCloseIsNotRewalked(t *testing.T) {
	stateDir := t.TempDir()
	gcBody := crossRigDepsGC(closedJSON(map[string]time.Time{"ga-blocker": time.Now().Add(-time.Minute)}), "")
	first := runCrossRigDepsWithState(t, gcBody, stateDir)
	mustSucceed(t, first)
	if !strings.Contains(first.out, "resolved 1 cross-rig dependencies") {
		t.Fatalf("first run: expected one resolved dependency, got:\n%s", first.out)
	}
	second := runCrossRigDepsWithState(t, gcBody, stateDir)
	mustSucceed(t, second)
	if strings.Contains(second.log, "dep list") || strings.Contains(second.out, "resolved") {
		t.Fatalf("second run must not re-walk a done close, log:\n%s\nout:\n%s", second.log, second.out)
	}
	if err := os.Remove(filepath.Join(stateDir, crossRigDepsStateFile)); err != nil {
		t.Fatalf("drop state: %v", err)
	}
	third := runCrossRigDepsWithState(t, gcBody, stateDir)
	mustSucceed(t, third)
	if !strings.Contains(third.out, "resolved 1 cross-rig dependencies") {
		t.Fatalf("a re-walk after state loss must convert again harmlessly, got:\n%s", third.out)
	}
}

// TestCrossRigDepsLateRunCoversGap pins that a run long after the previous
// one (order skipped, city down 3h) reaches back to the cursor, not just a
// fixed window from now.
func TestCrossRigDepsLateRunCoversGap(t *testing.T) {
	stateDir := t.TempDir()
	last := time.Now().UTC().Add(-3 * time.Hour).Truncate(time.Second)
	seedCrossRigDepsCursor(t, stateDir, last)
	run := runCrossRigDepsWithState(t, crossRigDepsGC("[]", ""), stateDir)
	mustSucceed(t, run)
	assertSinceEquals(t, run, last.Add(-10*time.Minute))
}

// TestCrossRigDepsLateRunIsCappedAtMaxLookback pins the bound on a very stale
// cursor: a run never reaches back further than 24h.
func TestCrossRigDepsLateRunIsCappedAtMaxLookback(t *testing.T) {
	stateDir := t.TempDir()
	seedCrossRigDepsCursor(t, stateDir, time.Now().UTC().Add(-72*time.Hour))
	run := runCrossRigDepsWithState(t, crossRigDepsGC("[]", ""), stateDir)
	mustSucceed(t, run)
	assertSinceAgo(t, run, 24*time.Hour)
}

// TestCrossRigDepsFutureCursorIsTreatedAsNow pins that a cursor ahead of the
// host's clock cannot hide closes stamped up to now.
func TestCrossRigDepsFutureCursorIsTreatedAsNow(t *testing.T) {
	stateDir := t.TempDir()
	seedCrossRigDepsCursor(t, stateDir, time.Now().UTC().Add(time.Hour))
	run := runCrossRigDepsWithState(t, crossRigDepsGC("[]", ""), stateDir)
	mustSucceed(t, run)
	assertSinceAgo(t, run, 10*time.Minute)
}

// TestCrossRigDepsCursorNeverAheadOfHost pins that a close stamped in the
// future (a writer with a fast clock) does not push the cursor past now.
func TestCrossRigDepsCursorNeverAheadOfHost(t *testing.T) {
	stateDir := t.TempDir()
	run := runCrossRigDepsWithState(t, crossRigDepsGC(closedJSON(map[string]time.Time{"ga-blocker": time.Now().Add(time.Hour)}), ""), stateDir)
	mustSucceed(t, run)
	st, _ := readCrossRigDepsState(t, stateDir)
	if st.Cursor == nil || *st.Cursor > run.after.Unix() {
		t.Fatalf("cursor = %v, want capped at host now (<= %d)", st.Cursor, run.after.Unix())
	}
}

// TestCrossRigDepsCorruptStateFallsBackToLookback pins that an unreadable
// state file is ignored (with a warning) rather than failing the order.
func TestCrossRigDepsCorruptStateFallsBackToLookback(t *testing.T) {
	stateDir := t.TempDir()
	seedCrossRigDepsState(t, stateDir, "not-json\n")
	run := runCrossRigDepsWithState(t, crossRigDepsGC("[]", ""), stateDir)
	mustSucceed(t, run)
	assertSinceAgo(t, run, 15*time.Minute)
	if !strings.Contains(run.out, "ignoring unreadable state file") {
		t.Fatalf("a corrupt state file must be reported, got:\n%s", run.out)
	}
}

// TestCrossRigDepsMalformedEnvFallsBack pins duration parsing: a malformed
// value falls back to its default with a warning, and a bare number keeps
// the old CROSS_RIG_LOOKBACK meaning of minutes.
func TestCrossRigDepsMalformedEnvFallsBack(t *testing.T) {
	run := runCrossRigDepsWithState(t, crossRigDepsGC("[]", ""), t.TempDir(), "CROSS_RIG_LOOKBACK=abc")
	mustSucceed(t, run)
	assertSinceAgo(t, run, 15*time.Minute)
	if !strings.Contains(run.out, `ignoring malformed CROSS_RIG_LOOKBACK="abc"; using 15m`) {
		t.Fatalf("a malformed duration must warn, got:\n%s", run.out)
	}
	bare := runCrossRigDepsWithState(t, crossRigDepsGC("[]", ""), t.TempDir(), "CROSS_RIG_LOOKBACK=10")
	mustSucceed(t, bare)
	assertSinceAgo(t, bare, 10*time.Minute)
}

// TestCrossRigDepsFailedQueryKeepsState pins that a failed query leaves the
// state untouched, so the next run re-covers the same window.
func TestCrossRigDepsFailedQueryKeepsState(t *testing.T) {
	stateDir := t.TempDir()
	seedCrossRigDepsCursor(t, stateDir, time.Now().UTC().Add(-5*time.Minute))
	before, _ := os.ReadFile(filepath.Join(stateDir, crossRigDepsStateFile))
	run := runCrossRigDepsWithState(t, `case "$*" in
bd\ query\ status=closed*) echo "boom" >&2; exit 1 ;;
esac
exit 0
`, stateDir)
	if run.err == nil {
		t.Fatalf("a failed query must fail the order, got success:\n%s", run.out)
	}
	after, _ := os.ReadFile(filepath.Join(stateDir, crossRigDepsStateFile))
	if string(after) != string(before) {
		t.Fatalf("state changed after a failed run:\nbefore %s\nafter  %s", before, after)
	}
}

// TestCrossRigDepsDepRemoveFailureIsRetried pins that a failed `dep remove`
// is neither counted as resolved nor lost when the cursor moves on: the close
// stays pending and the next run, whose window no longer contains it,
// converts it.
func TestCrossRigDepsDepRemoveFailureIsRetried(t *testing.T) {
	stateDir := t.TempDir()
	closes := closedJSON(map[string]time.Time{"ga-blocker": time.Now().Add(-time.Minute)})
	first := runCrossRigDepsWithState(t, crossRigDepsGC(closes, "bd\\ dep\\ remove*) exit 1 ;;\n"), stateDir)
	mustSucceed(t, first)
	if strings.Contains(first.out, "resolved") {
		t.Fatalf("a failed remove must not count as resolved, got:\n%s", first.out)
	}
	if strings.Contains(first.log, "dep add") {
		t.Fatalf("a failed remove must not be followed by the related add, log:\n%s", first.log)
	}
	st, _ := readCrossRigDepsState(t, stateDir)
	if _, ok := st.Pending["ga-blocker"]; !ok {
		t.Fatalf("a failed remove must keep the close pending, state = %+v", st)
	}
	second := runCrossRigDepsWithState(t, crossRigDepsGC("[]", ""), stateDir)
	mustSucceed(t, second)
	if !strings.Contains(second.log, "gc bd dep remove external:dep-1 external:ga-blocker") ||
		!strings.Contains(second.out, "resolved 1 cross-rig dependencies") {
		t.Fatalf("the pending close must be converted on the next run, log:\n%s\nout:\n%s", second.log, second.out)
	}
	st, _ = readCrossRigDepsState(t, stateDir)
	if len(st.Pending) != 0 {
		t.Fatalf("a converted close must leave pending, state = %+v", st)
	}
}

// TestCrossRigDepsSuspendedRigIsDeferredUntilResume pins that a close in a
// suspended rig is not touched (no bd read wakes the rig) but is deferred,
// and is converted once the rig resumes even though the cursor has moved on.
func TestCrossRigDepsSuspendedRigIsDeferredUntilResume(t *testing.T) {
	stateDir := t.TempDir()
	closes := closedJSON(map[string]time.Time{"ga-blocker": time.Now().Add(-time.Minute)})
	suspended := "rig\\ list*) printf '{\"rigs\":[{\"prefix\":\"ga\",\"suspended\":true}]}\\n' ;;\n"
	first := runCrossRigDepsWithState(t, crossRigDepsGC(closes, suspended), stateDir)
	mustSucceed(t, first)
	if strings.Contains(first.log, "dep list") {
		t.Fatalf("a suspended rig's close must not be read, log:\n%s", first.log)
	}
	st, _ := readCrossRigDepsState(t, stateDir)
	if _, ok := st.Pending["ga-blocker"]; !ok {
		t.Fatalf("a suspended rig's close must be deferred, state = %+v", st)
	}
	second := runCrossRigDepsWithState(t, crossRigDepsGC("[]", ""), stateDir)
	mustSucceed(t, second)
	if !strings.Contains(second.out, "resolved 1 cross-rig dependencies") {
		t.Fatalf("the deferred close must be converted after resume, log:\n%s\nout:\n%s", second.log, second.out)
	}
}

// TestCrossRigDepsLateRunDepListFailureOnOldClose pins that in a catch-up run
// a dep list failure on an old close in the gap is retried later, while the
// cursor still advances to the newest close (so the window stays narrow).
func TestCrossRigDepsLateRunDepListFailureOnOldClose(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Now().UTC()
	seedCrossRigDepsCursor(t, stateDir, now.Add(-3*time.Hour))
	newest := now.Add(-time.Minute).Truncate(time.Second)
	closes := closedJSON(map[string]time.Time{"gb-old": now.Add(-150 * time.Minute), "ga-blocker": newest})
	first := runCrossRigDepsWithState(t, crossRigDepsGC(closes, "bd\\ dep\\ list\\ gb-old*) exit 1 ;;\n"), stateDir)
	mustSucceed(t, first)
	st, _ := readCrossRigDepsState(t, stateDir)
	if _, ok := st.Pending["gb-old"]; !ok {
		t.Fatalf("the old close must stay pending, state = %+v", st)
	}
	if st.Cursor == nil || *st.Cursor != newest.Unix() {
		t.Fatalf("cursor = %v, want newest closed_at %d", st.Cursor, newest.Unix())
	}
	second := runCrossRigDepsWithState(t, crossRigDepsGC("[]", "bd\\ dep\\ list\\ gb-old*) printf '[{\"id\":\"external:dep-9\"}]\\n' ;;\n"), stateDir)
	mustSucceed(t, second)
	assertSinceEquals(t, second, newest.Add(-10*time.Minute))
	if !strings.Contains(second.log, "gc bd dep add external:dep-9 external:gb-old --type=related") {
		t.Fatalf("the old close must be converted on retry, log:\n%s", second.log)
	}
}

// TestCrossRigDepsPendingGivesUpAfterMaxLookback pins the bound on retries:
// a close still unresolved after 24h is dropped with a warning.
func TestCrossRigDepsPendingGivesUpAfterMaxLookback(t *testing.T) {
	stateDir := t.TempDir()
	old := time.Now().Add(-25 * time.Hour).Unix()
	seedCrossRigDepsState(t, stateDir, `{"cursor":null,"done":{},"pending":{"ga-blocker":`+strconv.FormatInt(old, 10)+`}}`)
	suspended := "rig\\ list*) printf '{\"rigs\":[{\"prefix\":\"ga\",\"suspended\":true}]}\\n' ;;\n"
	run := runCrossRigDepsWithState(t, crossRigDepsGC("[]", suspended), stateDir)
	mustSucceed(t, run)
	if !strings.Contains(run.out, "giving up on ga-blocker") {
		t.Fatalf("an expired pending close must be reported, got:\n%s", run.out)
	}
	st, _ := readCrossRigDepsState(t, stateDir)
	if len(st.Pending) != 0 {
		t.Fatalf("an expired pending close must be dropped, state = %+v", st)
	}
}

// TestCrossRigDepsUnwritableStateDirStillSucceeds pins that a state dir that
// cannot be written only warns: the conversion still happens and the order
// exits 0 (the next run falls back to the LOOKBACK window).
func TestCrossRigDepsUnwritableStateDirStillSucceeds(t *testing.T) {
	blocker := filepath.Join(t.TempDir(), "a-file")
	if err := os.WriteFile(blocker, nil, 0o644); err != nil {
		t.Fatalf("write blocker: %v", err)
	}
	run := runCrossRigDepsWithState(t, crossRigDepsGC(closedJSON(map[string]time.Time{"ga-blocker": time.Now()}), ""), filepath.Join(blocker, "state"))
	mustSucceed(t, run)
	if !strings.Contains(run.out, "resolved 1 cross-rig dependencies") || !strings.Contains(run.out, "could not write") {
		t.Fatalf("want a conversion plus a write warning, got:\n%s", run.out)
	}
}

// TestCrossRigDepsStateDefaultsUnderCityRuntime pins the fallback location
// when GC_PACK_STATE_DIR is unset: $GC_CITY/.gc/runtime/packs/core.
func TestCrossRigDepsStateDefaultsUnderCityRuntime(t *testing.T) {
	city := t.TempDir()
	run := runCrossRigDepsWithState(t, crossRigDepsGC(closedJSON(map[string]time.Time{"ga-blocker": time.Now()}), ""), "",
		"GC_CITY="+city)
	mustSucceed(t, run)
	if _, ok := readCrossRigDepsState(t, filepath.Join(city, ".gc", "runtime", "packs", "core")); !ok {
		t.Fatalf("state must default to the city runtime dir\n%s", run.out)
	}
}

// TestCrossRigDepsSkippedRunLeavesNoState pins that a non-bd city (skipped
// run) writes no state.
func TestCrossRigDepsSkippedRunLeavesNoState(t *testing.T) {
	stateDir := t.TempDir()
	run := runCrossRigDepsWithState(t, `case "$*" in
bd\ query\ status=closed*)
    echo 'gc bd: only supported for bd-backed beads providers (resolved "file" for /city)' >&2
    exit 1
    ;;
esac
exit 0
`, stateDir)
	mustSucceed(t, run)
	if _, ok := readCrossRigDepsState(t, stateDir); ok {
		t.Fatalf("a skipped run must not write state")
	}
}

// TestCrossRigDepsReopenedCloseInOverlapIsRewalked pins that the done set
// skips a close only at the closed_at it was handled at: a bead reopened and
// closed again inside the overlap band (new closed_at, possibly with new
// cross-rig dependents) is walked again.
func TestCrossRigDepsReopenedCloseInOverlapIsRewalked(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Now().UTC()
	first := runCrossRigDepsWithState(t, crossRigDepsGC(closedJSON(map[string]time.Time{"ga-blocker": now.Add(-5 * time.Minute)}), ""), stateDir)
	mustSucceed(t, first)
	if !strings.Contains(first.out, "resolved 1 cross-rig dependencies") {
		t.Fatalf("first close: expected one resolved dependency, got:\n%s", first.out)
	}
	reclosed := crossRigDepsGC(closedJSON(map[string]time.Time{"ga-blocker": now.Add(-time.Minute)}), "")
	second := runCrossRigDepsWithState(t, reclosed, stateDir)
	mustSucceed(t, second)
	if !strings.Contains(second.log, "gc bd dep list ga-blocker") || !strings.Contains(second.out, "resolved 1 cross-rig dependencies") {
		t.Fatalf("a reclosed bead must be walked again, log:\n%s\nout:\n%s", second.log, second.out)
	}
	third := runCrossRigDepsWithState(t, reclosed, stateDir)
	mustSucceed(t, third)
	if strings.Contains(third.log, "dep list") {
		t.Fatalf("the same close must not be walked twice, log:\n%s", third.log)
	}
}

// closeRow is one bd query row with an explicit dependent_count literal
// (raw JSON: "0", "2", `"x"`, or "" to omit the field).
type closeRow struct {
	id    string
	at    time.Time
	count string
}

// rowsJSON renders a bd query result for the rows, in the given order.
func rowsJSON(rows ...closeRow) string {
	parts := make([]string, 0, len(rows))
	for _, r := range rows {
		count := ""
		if r.count != "" {
			count = `,"dependent_count":` + r.count
		}
		parts = append(parts, `{"id":"`+r.id+`","status":"closed","closed_at":"`+stamp(r.at)+`"`+count+`}`)
	}
	return "[" + strings.Join(parts, ",") + "]"
}

// TestCrossRigDepsSkipsZeroDependentCloses pins filter A: a close whose
// query row proves zero blocks dependents costs no `dep list` fork, while a
// positive, missing or non-numeric count still walks. Filtered rows still
// feed the cursor.
func TestCrossRigDepsSkipsZeroDependentCloses(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	rows := rowsJSON(
		closeRow{"ga-a", now.Add(-time.Minute), "0"},
		closeRow{"ga-b", now.Add(-4 * time.Minute), "2"},
		closeRow{"ga-c", now.Add(-3 * time.Minute), ""},
		closeRow{"ga-d", now.Add(-2 * time.Minute), `"x"`},
	)
	run := runCrossRigDepsWithState(t, crossRigDepsGC(rows, ""), stateDir)
	mustSucceed(t, run)
	if strings.Contains(run.log, "dep list ga-a") {
		t.Fatalf("a zero-dependent close must not be walked, log:\n%s", run.log)
	}
	for _, id := range []string{"ga-b", "ga-c", "ga-d"} {
		if !strings.Contains(run.log, "dep list "+id+" ") {
			t.Fatalf("%s must still be walked, log:\n%s", id, run.log)
		}
	}
	st, _ := readCrossRigDepsState(t, stateDir)
	if st.Cursor == nil || *st.Cursor != now.Add(-time.Minute).Unix() {
		t.Fatalf("filtered rows must still feed the cursor, state = %+v", st)
	}
	if _, ok := st.Done["ga-a"]; ok {
		t.Fatalf("a filtered close must not be recorded as done, state = %+v", st)
	}
}

// TestCrossRigDepsPendingWalksDespiteZeroDependentCount pins that a pending
// retry is always walked: its row's count says nothing about a failed
// conversion in flight.
func TestCrossRigDepsPendingWalksDespiteZeroDependentCount(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	at := now.Add(-time.Minute)
	seedCrossRigDepsState(t, stateDir, `{"cursor":`+strconv.FormatInt(now.Add(-5*time.Minute).Unix(), 10)+
		`,"done":{},"pending":{"ga-p":`+strconv.FormatInt(at.Unix(), 10)+`}}`)
	run := runCrossRigDepsWithState(t, crossRigDepsGC(rowsJSON(closeRow{"ga-p", at, "0"}), ""), stateDir)
	mustSucceed(t, run)
	if !strings.Contains(run.log, "dep list ga-p ") {
		t.Fatalf("a pending close must be walked despite count 0, log:\n%s", run.log)
	}
}

// TestCrossRigDepsStaleCursorAllZeroRowsMakesNoForks pins the spiral
// breaker: a stale cursor with a window full of zero-dependent closes
// makes no `dep list` and no `rig list` call, and the cursor catches up.
func TestCrossRigDepsStaleCursorAllZeroRowsMakesNoForks(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	seedCrossRigDepsCursor(t, stateDir, now.Add(-25*time.Hour))
	newest := now.Add(-time.Minute)
	run := runCrossRigDepsWithState(t, crossRigDepsGC(rowsJSON(
		closeRow{"ga-x", now.Add(-2 * time.Hour), "0"},
		closeRow{"ga-y", newest, "0"},
	), ""), stateDir)
	mustSucceed(t, run)
	if strings.Contains(run.log, "dep list") || strings.Contains(run.log, "rig list") {
		t.Fatalf("an all-zero window must fork nothing, log:\n%s", run.log)
	}
	st, _ := readCrossRigDepsState(t, stateDir)
	if st.Cursor == nil || *st.Cursor != newest.Unix() {
		t.Fatalf("cursor = %v, want newest %d", st.Cursor, newest.Unix())
	}
}

// fixtureRow is one row of the since-honoring fake's backing store. A nil
// ClosedAt renders as JSON null (bd gave no closed_at).
type fixtureRow struct {
	ID         string  `json:"id"`
	Status     string  `json:"status"`
	ClosedAt   *string `json:"closed_at"`
	Dependents int     `json:"dependent_count"`
}

func datedRow(id string, at time.Time, dependents int) fixtureRow {
	s := stamp(at)
	return fixtureRow{ID: id, Status: "closed", ClosedAt: &s, Dependents: dependents}
}

func undatedRow(id string) fixtureRow {
	return fixtureRow{ID: id, Status: "closed", Dependents: 1}
}

// writeFixture stores the rows the since-honoring fake serves.
func writeFixture(t *testing.T, rows []fixtureRow) string {
	t.Helper()
	if rows == nil {
		rows = []fixtureRow{}
	}
	data, err := json.Marshal(rows)
	if err != nil {
		t.Fatalf("encode fixture: %v", err)
	}
	path := filepath.Join(t.TempDir(), "closed.json")
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	return path
}

// crossRigDepsFixtureGC builds a fake gc whose closed-issue query honors
// the window: it returns the fixture rows with closed_at strictly after the
// queried since (and rows with no closed_at). extraArms (shell `case` syntax)
// come first; dep list answers [] and rig list answers no rigs.
func crossRigDepsFixtureGC(fixture, extraArms string) string {
	return "case \"$*\" in\n" +
		extraArms +
		"bd\\ query\\ status=closed*)\n" +
		"    since=$(printf '%s' \"$*\" | sed 's/.*closed>\"\\([^\"]*\\)\".*/\\1/')\n" +
		"    jq -c --arg s \"$since\" '[.[] | select(.closed_at == null or .closed_at > $s)]' " + fixture + " ;;\n" +
		"rig\\ list*) printf '{\"rigs\":[]}\\n' ;;\n" +
		"bd\\ dep\\ list\\ *) printf '[]\\n' ;;\n" +
		"esac\nexit 0\n"
}

var walkedPattern = regexp.MustCompile(`(?m)^gc bd dep list (\S+) `)

// walkedIDs lists the ids the run asked `dep list` about, in order.
func walkedIDs(log string) []string {
	var ids []string
	for _, m := range walkedPattern.FindAllStringSubmatch(log, -1) {
		ids = append(ids, m[1])
	}
	return ids
}

// walkCounts tallies how often each id was walked across runs.
func walkCounts(runs ...crossRigDepsRun) map[string]int {
	counts := map[string]int{}
	for _, run := range runs {
		for _, id := range walkedIDs(run.log) {
			counts[id]++
		}
	}
	return counts
}

func seedCrossRigDepsStatePending(t *testing.T, stateDir string, cursor *time.Time, pending map[string]time.Time) {
	t.Helper()
	cur := "null"
	if cursor != nil {
		cur = strconv.FormatInt(cursor.Unix(), 10)
	}
	parts := make([]string, 0, len(pending))
	for id, at := range pending {
		parts = append(parts, `"`+id+`":`+strconv.FormatInt(at.Unix(), 10))
	}
	sort.Strings(parts)
	seedCrossRigDepsState(t, stateDir, `{"cursor":`+cur+`,"done":{},"pending":{`+strings.Join(parts, ",")+`}}`)
}

// hoursAgo returns n whole hours before now, truncated to the second.
func hoursAgo(now time.Time, n int) time.Time { return now.Add(-time.Duration(n) * time.Hour) }

// TestCrossRigDepsWalkCapAdvancesCursor pins walk B's cap: a run walks at
// most MAX_WALKS oldest closes, exits 0 with a one-line summary, and leaves
// the cursor just before the first unwalked close, so successive runs walk
// every close exactly once.
func TestCrossRigDepsWalkCapAdvancesCursor(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	rows := make([]fixtureRow, 0, 7)
	var times []time.Time
	for i := 1; i <= 7; i++ {
		at := hoursAgo(now, 8-i)
		times = append(times, at)
		rows = append(rows, datedRow(fmt.Sprintf("ga-r%d", i), at, 1))
	}
	seedCrossRigDepsCursor(t, stateDir, hoursAgo(now, 10))
	gc := crossRigDepsFixtureGC(writeFixture(t, rows), "")
	env := []string{"CROSS_RIG_MAX_WALKS=3"}
	first := runCrossRigDepsWithState(t, gc, stateDir, env...)
	mustSucceed(t, first)
	if got := walkedIDs(first.log); strings.Join(got, ",") != "ga-r1,ga-r2,ga-r3" {
		t.Fatalf("run 1 must walk the 3 oldest, got %v", got)
	}
	if !regexp.MustCompile(`walked 3 \(cap\), 4 remaining, cursor at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ`).MatchString(first.out) {
		t.Fatalf("a capped run must print its summary line, got:\n%s", first.out)
	}
	st, _ := readCrossRigDepsState(t, stateDir)
	if st.Cursor == nil || *st.Cursor != times[3].Unix()-1 {
		t.Fatalf("cursor = %v, want t4-1 = %d", st.Cursor, times[3].Unix()-1)
	}
	second := runCrossRigDepsWithState(t, gc, stateDir, env...)
	mustSucceed(t, second)
	third := runCrossRigDepsWithState(t, gc, stateDir, env...)
	mustSucceed(t, third)
	for id, n := range walkCounts(first, second, third) {
		if n != 1 {
			t.Fatalf("%s walked %d times, want exactly once", id, n)
		}
	}
	if got := len(walkCounts(first, second, third)); got != 7 {
		t.Fatalf("walked %d distinct closes, want 7", got)
	}
	st, _ = readCrossRigDepsState(t, stateDir)
	if st.Cursor == nil || *st.Cursor != times[6].Unix() {
		t.Fatalf("after the last run cursor = %v, want newest %d", st.Cursor, times[6].Unix())
	}
}

// TestCrossRigDepsWalkCapTiedClosedAt pins the cursor rule for closes that
// share one second across the cap boundary, under the strict closed> query,
// for the default margin and for a margin of 0.
func TestCrossRigDepsWalkCapTiedClosedAt(t *testing.T) {
	for _, margin := range []string{"10m", "0s"} {
		t.Run("margin="+margin, func(t *testing.T) {
			stateDir := t.TempDir()
			now := time.Now().UTC().Truncate(time.Second)
			seedCrossRigDepsCursor(t, stateDir, hoursAgo(now, 10))
			at := hoursAgo(now, 2)
			rows := []fixtureRow{
				datedRow("ga-t1", at, 1), datedRow("ga-t2", at, 1),
				datedRow("ga-t3", at, 1), datedRow("ga-t4", at, 1),
			}
			gc := crossRigDepsFixtureGC(writeFixture(t, rows), "")
			env := []string{"CROSS_RIG_MAX_WALKS=2", "CROSS_RIG_CURSOR_MARGIN=" + margin}
			first := runCrossRigDepsWithState(t, gc, stateDir, env...)
			mustSucceed(t, first)
			second := runCrossRigDepsWithState(t, gc, stateDir, env...)
			mustSucceed(t, second)
			third := runCrossRigDepsWithState(t, gc, stateDir, env...)
			mustSucceed(t, third)
			counts := walkCounts(first, second, third)
			if len(counts) != 4 {
				t.Fatalf("every tied close must be walked, got %v", counts)
			}
			for id, n := range counts {
				if n != 1 {
					t.Fatalf("%s walked %d times, want exactly once (%v)", id, n, counts)
				}
			}
		})
	}
}

// TestCrossRigDepsNullClosedAtNeverMovesCursor pins that closes with no
// closed_at are walked first and never feed the cursor: after a capped run
// the cursor sits just before the first unwalked dated close, not at now.
func TestCrossRigDepsNullClosedAtNeverMovesCursor(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	rows := []fixtureRow{undatedRow("ga-n1"), undatedRow("ga-n2"), undatedRow("ga-n3")}
	var times []time.Time
	for i := 1; i <= 5; i++ {
		at := hoursAgo(now, 7-i)
		times = append(times, at)
		rows = append(rows, datedRow(fmt.Sprintf("ga-d%d", i), at, 1))
	}
	seedCrossRigDepsCursor(t, stateDir, hoursAgo(now, 10))
	gc := crossRigDepsFixtureGC(writeFixture(t, rows), "")
	env := []string{"CROSS_RIG_MAX_WALKS=4"}
	first := runCrossRigDepsWithState(t, gc, stateDir, env...)
	mustSucceed(t, first)
	if got := walkedIDs(first.log); strings.Join(got, ",") != "ga-n1,ga-n2,ga-n3,ga-d1" {
		t.Fatalf("run 1 must walk the null-dated closes first, got %v", got)
	}
	st, _ := readCrossRigDepsState(t, stateDir)
	if st.Cursor == nil || *st.Cursor != times[1].Unix()-1 {
		t.Fatalf("cursor = %v, want t(d2)-1 = %d", st.Cursor, times[1].Unix()-1)
	}
	second := runCrossRigDepsWithState(t, gc, stateDir, env...)
	mustSucceed(t, second)
	counts := walkCounts(first, second)
	if len(counts) != 8 {
		t.Fatalf("all 8 closes must be walked across runs, got %v", counts)
	}
	for id, n := range counts {
		if n != 1 {
			t.Fatalf("%s walked %d times, want exactly once", id, n)
		}
	}
}

// TestCrossRigDepsNullClosedAtDeferredWhenCapStopsFirst pins that when the
// cap stops the walk inside the null-dated closes, the rest are deferred to
// pending (not lost) and the dated closes are untouched.
func TestCrossRigDepsNullClosedAtDeferredWhenCapStopsFirst(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	d1 := hoursAgo(now, 2)
	rows := []fixtureRow{undatedRow("ga-n1"), undatedRow("ga-n2"), undatedRow("ga-n3"), datedRow("ga-d1", d1, 1)}
	seedCrossRigDepsCursor(t, stateDir, hoursAgo(now, 10))
	gc := crossRigDepsFixtureGC(writeFixture(t, rows), "")
	run := runCrossRigDepsWithState(t, gc, stateDir, "CROSS_RIG_MAX_WALKS=1")
	mustSucceed(t, run)
	st, _ := readCrossRigDepsState(t, stateDir)
	for _, id := range []string{"ga-n2", "ga-n3"} {
		if _, ok := st.Pending[id]; !ok {
			t.Fatalf("%s must be deferred to pending, state = %+v", id, st)
		}
	}
	if st.Cursor == nil || *st.Cursor != d1.Unix()-1 {
		t.Fatalf("cursor = %v, want t(d1)-1 = %d", st.Cursor, d1.Unix()-1)
	}
}

// TestCrossRigDepsCapKeepsUnretriedPending pins that pending entries a
// capped run never reached survive with their original closed_at.
func TestCrossRigDepsCapKeepsUnretriedPending(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	cursor := hoursAgo(now, 5)
	pending := map[string]time.Time{
		"ga-p1": hoursAgo(now, 4), "ga-p2": hoursAgo(now, 3), "ga-p3": hoursAgo(now, 2),
	}
	seedCrossRigDepsStatePending(t, stateDir, &cursor, pending)
	rows := make([]fixtureRow, 0, 5)
	for i := 1; i <= 5; i++ {
		rows = append(rows, datedRow(fmt.Sprintf("ga-w%d", i), now.Add(-time.Duration(60-i)*time.Minute), 1))
	}
	gc := crossRigDepsFixtureGC(writeFixture(t, rows), "")
	run := runCrossRigDepsWithState(t, gc, stateDir, "CROSS_RIG_MAX_WALKS=2")
	mustSucceed(t, run)
	if got := walkedIDs(run.log); strings.Join(got, ",") != "ga-w1,ga-w2" {
		t.Fatalf("window closes walk before pending-only entries, got %v", got)
	}
	st, _ := readCrossRigDepsState(t, stateDir)
	for id, at := range pending {
		if st.Pending[id] != at.Unix() {
			t.Fatalf("%s must stay pending at %d, state = %+v", id, at.Unix(), st)
		}
	}
}

// TestCrossRigDepsPendingStarvationBound pins the accepted bound: always
// failing pending entries are tried oldest first and age out at
// MAX_LOOKBACK with the "giving up" warning, so the next entry gets its turn.
func TestCrossRigDepsPendingStarvationBound(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	old := now.Add(-24*time.Hour - time.Minute)
	p3 := now.Add(-time.Hour)
	seedCrossRigDepsStatePending(t, stateDir, nil, map[string]time.Time{"ga-p1": old, "ga-p2": old, "ga-p3": p3})
	gc := crossRigDepsFixtureGC(writeFixture(t, nil),
		"bd\\ dep\\ list\\ ga-p1*) exit 1 ;;\nbd\\ dep\\ list\\ ga-p2*) exit 1 ;;\n")
	first := runCrossRigDepsWithState(t, gc, stateDir, "CROSS_RIG_MAX_WALKS=2")
	mustSucceed(t, first)
	for _, id := range []string{"ga-p1", "ga-p2"} {
		if !strings.Contains(first.out, "giving up on "+id) {
			t.Fatalf("run 1 must give up on %s, got:\n%s", id, first.out)
		}
	}
	st, _ := readCrossRigDepsState(t, stateDir)
	if len(st.Pending) != 1 || st.Pending["ga-p3"] != p3.Unix() {
		t.Fatalf("only p3 may remain pending, state = %+v", st)
	}
	second := runCrossRigDepsWithState(t, gc, stateDir, "CROSS_RIG_MAX_WALKS=2")
	mustSucceed(t, second)
	if got := walkedIDs(second.log); strings.Join(got, ",") != "ga-p3" {
		t.Fatalf("run 2 must resolve p3, got %v", got)
	}
	st, _ = readCrossRigDepsState(t, stateDir)
	if len(st.Pending) != 0 {
		t.Fatalf("pending must drain, state = %+v", st)
	}
}

// killBarrierArm is a fake `dep list` that counts invocations and, on the
// killAt-th, opens fifo1 for writing (telling the test it is in flight) and
// then blocks reading fifo2, which nobody writes.
func killBarrierArm(counter, fifo1, fifo2 string, killAt int) string {
	return "bd\\ dep\\ list\\ *)\n" +
		"    n=$(cat " + counter + " 2>/dev/null || echo 0); n=$((n + 1)); echo $n > " + counter + "\n" +
		"    if [ $n -eq " + strconv.Itoa(killAt) + " ]; then exec 3>" + fifo1 + "; read x < " + fifo2 + "; fi\n" +
		"    printf '[]\\n' ;;\n"
}

// runCrossRigDepsKilled starts the script in its own process group, waits
// until the fake's killAt-th dep list is in flight (the FIFO handshake, no
// polling), SIGKILLs the whole group, and returns what the run logged. A
// script that exits before the barrier fails the test at once.
func runCrossRigDepsKilled(t *testing.T, gcBody, fifo1, stateDir string, extraEnv ...string) crossRigDepsRun {
	t.Helper()
	binDir, logPath := fakeGCBin(t, gcBody)
	cmd := packScriptCommand(t, crossRigDepsScriptPath, binDir, crossRigDepsEnvKeys,
		append([]string{"GC_PACK_STATE_DIR=" + stateDir}, extraEnv...))
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start script: %v", err)
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	inFlight := make(chan error, 1)
	go func() {
		f, err := os.OpenFile(fifo1, os.O_RDONLY, 0)
		if err == nil {
			err = f.Close()
		}
		inFlight <- err
	}()
	select {
	case err := <-inFlight:
		if err != nil {
			t.Fatalf("wait for barrier: %v", err)
		}
		if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); err != nil {
			t.Fatalf("kill process group: %v", err)
		}
		<-exited
	case waitErr := <-exited:
		if rel, err := os.OpenFile(fifo1, os.O_RDWR, 0); err == nil {
			_ = rel.Close()
		}
		t.Fatalf("script exited before reaching the kill barrier (%v):\n%s", waitErr, out.String())
	}
	logged, readErr := os.ReadFile(logPath)
	if readErr != nil {
		t.Fatalf("read gc log: %v", readErr)
	}
	run := crossRigDepsRun{out: out.String(), log: string(logged)}
	if m := regexp.MustCompile(`closed>"([^"]+)"`).FindStringSubmatch(run.log); m != nil {
		since, err := time.Parse(time.RFC3339, m[1])
		if err != nil {
			t.Fatalf("parse since %q: %v", m[1], err)
		}
		run.since = since
	}
	return run
}

func makeBarrier(t *testing.T) (counter, fifo1, fifo2 string) {
	t.Helper()
	dir := t.TempDir()
	counter, fifo1, fifo2 = filepath.Join(dir, "count"), filepath.Join(dir, "f1"), filepath.Join(dir, "f2")
	for _, f := range []string{fifo1, fifo2} {
		if err := syscall.Mkfifo(f, 0o600); err != nil {
			t.Fatalf("mkfifo %s: %v", f, err)
		}
	}
	return counter, fifo1, fifo2
}

// TestCrossRigDepsKilledRunKeepsCompletedWalks pins invariant 1: a run killed
// mid-walk keeps every completed walk. State is checkpointed after each walk,
// so the cursor sits just before the in-flight close, finished closes are
// done, and an unreached pending entry survives.
func TestCrossRigDepsKilledRunKeepsCompletedWalks(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	cursor := hoursAgo(now, 10)
	seed := hoursAgo(now, 2).Add(30 * time.Minute)
	seedCrossRigDepsStatePending(t, stateDir, &cursor, map[string]time.Time{"ga-seed": seed})
	rows := make([]fixtureRow, 0, 8)
	var times []time.Time
	for i := 1; i <= 8; i++ {
		// A minute apart, so finished closes stay inside the overlap band
		// and are kept in done.
		at := now.Add(-time.Duration(10-i) * time.Minute)
		times = append(times, at)
		rows = append(rows, datedRow(fmt.Sprintf("ga-r%d", i), at, 1))
	}
	counter, fifo1, fifo2 := makeBarrier(t)
	gc := crossRigDepsFixtureGC(writeFixture(t, rows), killBarrierArm(counter, fifo1, fifo2, 5))
	run := runCrossRigDepsKilled(t, gc, fifo1, stateDir)
	st, ok := readCrossRigDepsState(t, stateDir)
	if !ok || st.Cursor == nil || *st.Cursor != times[4].Unix()-1 {
		t.Fatalf("cursor = %v, want t5-1 = %d (state %+v)\n%s", st.Cursor, times[4].Unix()-1, st, run.out)
	}
	for i := 1; i <= 4; i++ {
		if _, ok := st.Done[fmt.Sprintf("ga-r%d", i)]; !ok {
			t.Fatalf("r%d finished before the kill and must be done, state = %+v", i, st)
		}
	}
	if _, ok := st.Done["ga-r5"]; ok {
		t.Fatalf("the in-flight close must not be done, state = %+v", st)
	}
	if st.Pending["ga-seed"] != seed.Unix() {
		t.Fatalf("an unreached pending entry must survive the kill, state = %+v", st)
	}
}

// TestCrossRigDepsInterruptedRunWith24hBacklogConverges is the regression
// for the 12-23 spiral: an interrupted run once widened the window to ~4700
// closes and every run after it timed out without saving. A run killed
// mid-walk must leave a cursor that lets the next runs finish the backlog,
// walking every close with dependents once, none without, and never moving
// the window backwards.
func TestCrossRigDepsInterruptedRunWith24hBacklogConverges(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	seedCrossRigDepsCursor(t, stateDir, now.Add(-25*time.Hour))
	var rows []fixtureRow
	var oneTimes []time.Time
	newest := time.Time{}
	for i := 0; i < 240; i++ {
		at := now.Add(-23 * time.Hour).Add(time.Duration(i*346) * time.Second)
		oneTimes = append(oneTimes, at)
		rows = append(rows, datedRow(fmt.Sprintf("ga-o%03d", i), at, 1))
		if at.After(newest) {
			newest = at
		}
	}
	for j := 0; j < 500; j++ {
		at := now.Add(-22 * time.Hour).Add(time.Duration(j*150) * time.Second)
		rows = append(rows, datedRow(fmt.Sprintf("ga-z%03d", j), at, 0))
		if at.After(newest) {
			newest = at
		}
	}
	fixture := writeFixture(t, rows)
	counter, fifo1, fifo2 := makeBarrier(t)
	env := []string{"CROSS_RIG_MAX_WALKS=100"}
	run1 := runCrossRigDepsKilled(t, crossRigDepsFixtureGC(fixture, killBarrierArm(counter, fifo1, fifo2, 35)), fifo1, stateDir, env...)
	st, _ := readCrossRigDepsState(t, stateDir)
	if st.Cursor == nil || *st.Cursor != oneTimes[34].Unix()-1 {
		t.Fatalf("after the kill cursor = %v, want t35-1 = %d", st.Cursor, oneTimes[34].Unix()-1)
	}
	plain := crossRigDepsFixtureGC(fixture, "")
	runs := []crossRigDepsRun{run1}
	for i := 0; i < 3; i++ {
		run := runCrossRigDepsWithState(t, plain, stateDir, env...)
		mustSucceed(t, run)
		runs = append(runs, run)
	}
	st, _ = readCrossRigDepsState(t, stateDir)
	if st.Cursor == nil || *st.Cursor != newest.Unix() {
		t.Fatalf("after 3 more runs cursor = %v, want newest %d", st.Cursor, newest.Unix())
	}
	last := runCrossRigDepsWithState(t, plain, stateDir, env...)
	mustSucceed(t, last)
	if got := walkedIDs(last.log); len(got) != 0 {
		t.Fatalf("a converged run must walk nothing, got %v", got)
	}
	runs = append(runs, last)
	for id, n := range walkCounts(runs...) {
		if strings.HasPrefix(id, "ga-z") {
			t.Fatalf("zero-dependent close %s must never be walked", id)
		}
		limit := 1
		if id == "ga-o034" {
			limit = 2 // in flight when the first run was killed
		}
		if n > limit {
			t.Fatalf("%s walked %d times, want at most %d", id, n, limit)
		}
	}
	if got := len(walkCounts(runs...)); got != 240 {
		t.Fatalf("walked %d distinct closes, want all 240", got)
	}
	for i := 1; i < len(runs); i++ {
		if runs[i].since.Before(runs[i-1].since) {
			t.Fatalf("since moved backwards: run %d at %s, run %d at %s", i, stamp(runs[i-1].since), i+1, stamp(runs[i].since))
		}
	}
}

// TestCrossRigDepsClampWarns pins that a cursor older than MAX_LOOKBACK
// reports the interval the clamp drops, and a cursor inside it does not.
func TestCrossRigDepsClampWarns(t *testing.T) {
	stale := t.TempDir()
	seedCrossRigDepsCursor(t, stale, time.Now().UTC().Add(-72*time.Hour))
	run := runCrossRigDepsWithState(t, crossRigDepsGC("[]", ""), stale)
	mustSucceed(t, run)
	if got := strings.Count(run.out, "lookback limit"); got != 1 {
		t.Fatalf("want exactly one clamp warning, got %d:\n%s", got, run.out)
	}
	fresh := t.TempDir()
	seedCrossRigDepsCursor(t, fresh, time.Now().UTC().Add(-5*time.Minute))
	quiet := runCrossRigDepsWithState(t, crossRigDepsGC("[]", ""), fresh)
	mustSucceed(t, quiet)
	if strings.Contains(quiet.out, "lookback limit") {
		t.Fatalf("an in-range cursor must not warn, got:\n%s", quiet.out)
	}
}

// TestCrossRigDepsMalformedMaxWalksFallsBack pins that a malformed or zero
// CROSS_RIG_MAX_WALKS warns and falls back to the default of 100.
func TestCrossRigDepsMalformedMaxWalksFallsBack(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	rows := make([]fixtureRow, 0, 101)
	for i := 0; i < 101; i++ {
		rows = append(rows, datedRow(fmt.Sprintf("ga-m%03d", i), now.Add(-time.Duration(200-i)*time.Minute), 1))
	}
	gc := crossRigDepsFixtureGC(writeFixture(t, rows), "")
	for _, bad := range []string{"abc", "0"} {
		stateDir := t.TempDir()
		seedCrossRigDepsCursor(t, stateDir, hoursAgo(now, 10))
		run := runCrossRigDepsWithState(t, gc, stateDir, "CROSS_RIG_MAX_WALKS="+bad)
		mustSucceed(t, run)
		if !strings.Contains(run.out, `ignoring malformed CROSS_RIG_MAX_WALKS="`+bad+`"; using 100`) {
			t.Fatalf("%q must warn, got:\n%s", bad, run.out)
		}
		if got := len(walkedIDs(run.log)); got != 100 {
			t.Fatalf("%q must fall back to 100 walks, got %d", bad, got)
		}
	}
}

// TestCrossRigDepsUnwritableStateWarnsOncePerRun pins that checkpointing
// after every walk does not repeat the write warning on every walk.
func TestCrossRigDepsUnwritableStateWarnsOncePerRun(t *testing.T) {
	blocker := filepath.Join(t.TempDir(), "a-file")
	if err := os.WriteFile(blocker, nil, 0o644); err != nil {
		t.Fatalf("write blocker: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	rows := []fixtureRow{
		datedRow("ga-u1", now.Add(-3*time.Minute), 1), datedRow("ga-u2", now.Add(-2*time.Minute), 1),
		datedRow("ga-u3", now.Add(-time.Minute), 1),
	}
	run := runCrossRigDepsWithState(t, crossRigDepsFixtureGC(writeFixture(t, rows), ""), filepath.Join(blocker, "state"))
	mustSucceed(t, run)
	if got := strings.Count(run.out, "could not write"); got != 1 {
		t.Fatalf("want one write warning per run, got %d:\n%s", got, run.out)
	}
}
