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
