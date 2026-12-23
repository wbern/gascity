//go:build unix

package gastown_test

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// orphanSweepNamedAliasFakeGC fakes a city shaped like the one where
// gci-6kyu4o was observed: HQ "gc2" plus the rig "gas-city-wbern" (bead prefix
// gcw), the configured agent gas-city-wbern/gas-city-architect, and the
// [[named_session]] architect (dir gas-city-wbern) built from it. The named
// session claims work under its public identity gas-city-wbern/architect,
// which `gc config explain` never prints; only `gc config show` carries it.
//
// ORPHAN_SWEEP_HQ_SESSIONS and ORPHAN_SWEEP_RIG_SESSIONS pick what `gc session
// list --json` answers in HQ and in rig context:
//
//	healthy   the keepalive session and the live architect session
//	short     the keepalive session only (a lagging read: architect missing)
//	empty     exit 0 with no rows
//	fail      exit 1
//	truncated both rows, but a summary that counts five
//	large     both rows plus four more live sessions
//
// ORPHAN_SWEEP_CONFIG_JSON_EXIT makes `gc config show --json` fail with that
// exit code, so the sweep falls back to the TOML `gc config show`. Bead rows,
// the federated read and the gate answer as in orphanSweepSharedRigFakeGC.
const orphanSweepNamedAliasFakeGC = `#!/bin/sh
printf '%s\n' "$*" >> "$GC_CALL_LOG"
` + orphanSweepGateStubArm + `mode="${ORPHAN_SWEEP_HQ_SESSIONS:-healthy}"
if [ "$1" = "--rig" ]; then
  mode="${ORPHAN_SWEEP_RIG_SESSIONS:-healthy}"
  shift 2
fi
keep='{"id":"gc2-keep1","session_name":"orphan-sweep-test-keepalive","template":"mayor","state":"active","closed":false}'
arch='{"id":"gc2-40k96s","session_name":"gas-city-wbern--architect","alias":"gas-city-wbern/architect","agent_name":"gas-city-wbern/architect","template":"gas-city-wbern/gas-city-architect","state":"active","closed":false}'
extra='{"id":"gc2-x1","session_name":"x1","closed":false},{"id":"gc2-x2","session_name":"x2","closed":false},{"id":"gc2-x3","session_name":"x3","closed":false},{"id":"gc2-x4","session_name":"x4","closed":false}'
case "$1" in
  mail)
    exit 0
    ;;
  config)
    if [ "$2" = "explain" ]; then
      printf 'Agent: mayor\n  source: city.toml\n\nAgent: gas-city-wbern/gas-city-architect\n  source: city.toml\n'
      exit 0
    fi
    if [ "$2" = "show" ] && [ "$3" = "--json" ]; then
      if [ -n "${ORPHAN_SWEEP_CONFIG_JSON_EXIT:-}" ]; then
        echo '{"schema_version":"1","ok":false,"error":{"code":"command_failed","message":"command failed; see stderr for diagnostics","exit_code":1}}'
        exit "$ORPHAN_SWEEP_CONFIG_JSON_EXIT"
      fi
      echo '{"schema_version":"1","config":{"Agents":[],"NamedSessions":[{"Name":"architect","Template":"gas-city-architect","Scope":"rig","Dir":"gas-city-wbern","Mode":"always"}]}}'
      exit 0
    fi
    if [ "$2" = "show" ]; then
      cat <<'EOF'
[workspace]
name = "gc2"

[[agent]]
name = "mayor"

[[agent]]
name = "gas-city-architect"
dir = "gas-city-wbern"

[[named_session]]
name = "architect"
template = "gas-city-architect"
scope = "rig"
dir = "gas-city-wbern"
mode = "always"

[[rigs]]
name = "gas-city-wbern"
EOF
      exit 0
    fi
    ;;
  rig)
    if [ "$2" = "list" ] && [ "$3" = "--json" ]; then
      printf '{"rigs":[{"name":"gc2","hq":true,"prefix":"gc2"},{"name":"gas-city-wbern","hq":false,"prefix":"gcw"}]}\n'
      exit 0
    fi
    ;;
  session)
    if [ "$2" = "list" ] && [ "$3" = "--json" ]; then
      case "$mode" in
        fail)
          echo "gc session list: opening bead store failed" >&2
          exit 1
          ;;
        empty) rows=""; total=0 ;;
        short) rows="$keep"; total=1 ;;
        truncated) rows="$keep,$arch"; total=5 ;;
        large) rows="$keep,$arch,$extra"; total=6 ;;
        *) rows="$keep,$arch"; total=2 ;;
      esac
      printf '{"schema_version":"1","filters":{},"sessions":[%s],"summary":{"total":%s,"active":%s,"suspended":0,"closed":0}}\n' "$rows" "$total" "$total"
      exit 0
    fi
    ;;
  bd)
    if [ "$2" = "list" ]; then
      if [ "$3" = "--rig" ] && [ "$4" = "gas-city-wbern" ]; then
        printf '%s\n' "${ORPHAN_SWEEP_RIG_BEADS_JSON:-[]}"
      else
        printf '%s\n' "${ORPHAN_SWEEP_HQ_BEADS_JSON:-[]}"
      fi
      exit 0
    fi
    if [ "$2" = "show" ] && [ "$4" = "--json" ]; then
      row=$(printf '%s\n%s\n%s\n%s\n' "${ORPHAN_SWEEP_HQ_BEADS_JSON:-[]}" "${ORPHAN_SWEEP_RIG_BEADS_JSON:-[]}" "${ORPHAN_SWEEP_FEDERATED_BEADS_JSON:-[]}" "${ORPHAN_SWEEP_SESSION_BEADS_JSON:-[]}" | jq -c --arg id "$3" '.[] | select(.id == $id)' | head -n 1)
      if [ -n "$row" ]; then
        printf '[%s]\n' "$row"
        exit 0
      fi
      exit 1
    fi
    if [ "$2" = "release-if-current" ]; then
      echo released
      exit 0
    fi
    if [ "$2" = "update" ]; then
      exit 0
    fi
    ;;
esac
exit 1
`

const (
	// The named session's claim, as observed on gcw-4cn8t: assignee is the
	// public identity, and the claim carries no session metadata.
	aliasClaimID   = "gcw-4cn8t"
	aliasAssignee  = "gas-city-wbern/architect"
	deadClaimID    = "gcw-dead1"
	deadAssignee   = "gas-city-wbern/polecat-gc-x9dead"
	aliasSweepSets = "agents=2 named_session_aliases=1 live_identities=7"
)

// runNamedAliasSweep runs one sweep over orphanSweepNamedAliasFakeGC. rig is
// the rig store's in-progress rows; the federated read returns the same rows
// unless extraEnv overrides it, as `gc ready --status in_progress` does on a
// city whose rig store it can read.
func runNamedAliasSweep(t *testing.T, rig []orphanSweepGateRow, extraEnv map[string]string, args ...string) orphanSweepGateRun {
	t.Helper()
	cityDir := t.TempDir()
	binDir := t.TempDir()
	gcLog := filepath.Join(t.TempDir(), "gc.log")
	outcomeFile := filepath.Join(t.TempDir(), "outcome.json")
	writeExecutable(t, filepath.Join(binDir, "gc"), orphanSweepNamedAliasFakeGC)
	env := map[string]string{
		"GC_CITY":                           cityDir,
		"GC_CITY_PATH":                      cityDir,
		"GC_CALL_LOG":                       gcLog,
		"GC_ORDER_OUTCOME_FILE":             outcomeFile,
		"GC_ORPHAN_SWEEP_DRY_RUN":           "",
		"ORPHAN_SWEEP_HQ_BEADS_JSON":        "[]",
		"ORPHAN_SWEEP_RIG_BEADS_JSON":       orphanSweepGateJSON(t, rig),
		"ORPHAN_SWEEP_FEDERATED_BEADS_JSON": orphanSweepGateJSON(t, rig),
		"ORPHAN_SWEEP_SESSION_BEADS_JSON": orphanSweepGateJSON(t, []orphanSweepGateRow{{
			ID: "gc2-40k96s", Status: "open", IssueType: "session",
			Metadata: map[string]string{"alias": aliasAssignee, "agent_name": aliasAssignee, "session_name": "gas-city-wbern--architect", "state": "active"},
		}}),
		"ORPHAN_SWEEP_FOREIGN_IDENTITIES": "",
		"ORPHAN_SWEEP_HQ_SESSIONS":        "healthy",
		"ORPHAN_SWEEP_RIG_SESSIONS":       "healthy",
		"ORPHAN_SWEEP_CONFIG_JSON_EXIT":   "",
		"PATH":                            binDir + string(os.PathListSeparator) + os.Getenv("PATH"),
	}
	for k, v := range extraEnv {
		env[k] = v
	}
	// scriptCmd is the package's one counted subprocess helper; the sweep's
	// flags ride on its argv.
	cmd := scriptCmd("", coreScriptPath("orphan-sweep.sh"), env)
	cmd.Args = append(cmd.Args, args...)
	out, err := cmd.CombinedOutput()
	logData, readErr := os.ReadFile(gcLog)
	if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
		t.Fatalf("ReadFile(gc log): %v", readErr)
	}
	return orphanSweepGateRun{out: string(out), err: err, log: string(logData), outcomeFile: outcomeFile, gcLog: gcLog}
}

func aliasClaim() orphanSweepGateRow { return inProgress(aliasClaimID, aliasAssignee) }

func deadClaim() orphanSweepGateRow { return inProgress(deadClaimID, deadAssignee) }

// TestOrphanSweepKeepsNamedSessionAliasClaimWhenASessionListFails is the
// gci-6kyu4o regression for a failed liveness read. A claim held under a
// configured named session's public identity survives whichever read fails:
// a failed rig read used to skip only the rig's own listing, and the same
// claim re-entered through the federated read and was judged against an HQ
// read that lagged behind the live session.
func TestOrphanSweepKeepsNamedSessionAliasClaimWhenASessionListFails(t *testing.T) {
	for _, tc := range []struct {
		name    string
		env     map[string]string
		wantLog string
	}{
		{"rig read fails while HQ lags", map[string]string{"ORPHAN_SWEEP_HQ_SESSIONS": "short", "ORPHAN_SWEEP_RIG_SESSIONS": "fail"}, "holding every claim of rig gas-city-wbern this pass"},
		{"HQ read fails", map[string]string{"ORPHAN_SWEEP_HQ_SESSIONS": "fail"}, "orphan-sweep: resetting nothing this pass: the HQ session list is unusable"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := runNamedAliasSweep(t, []orphanSweepGateRow{aliasClaim()}, tc.env)
			if run.err != nil {
				t.Fatalf("orphan-sweep failed: %v\n%s", run.err, run.context())
			}
			if run.released(aliasClaimID) {
				t.Fatalf("live named-session alias claim was released after a failed session list read\n%s", run.context())
			}
			if !strings.Contains(run.out, tc.wantLog) {
				t.Fatalf("output does not say why the pass held back (%q):\n%s", tc.wantLog, run.out)
			}
		})
	}
}

// TestOrphanSweepKeepsNamedSessionAliasClaimWhenASessionListIsEmpty: an exit-0
// session list with no rows is as unusable as a failed one, in a rig as in HQ.
func TestOrphanSweepKeepsNamedSessionAliasClaimWhenASessionListIsEmpty(t *testing.T) {
	for _, tc := range []struct {
		name    string
		env     map[string]string
		wantLog string
	}{
		{"rig read empty while HQ lags", map[string]string{"ORPHAN_SWEEP_HQ_SESSIONS": "short", "ORPHAN_SWEEP_RIG_SESSIONS": "empty"}, "reported zero sessions"},
		{"HQ read empty", map[string]string{"ORPHAN_SWEEP_HQ_SESSIONS": "empty"}, "orphan-sweep: resetting nothing this pass: the HQ session list is unusable"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := runNamedAliasSweep(t, []orphanSweepGateRow{aliasClaim()}, tc.env)
			if run.err != nil {
				t.Fatalf("orphan-sweep failed: %v\n%s", run.err, run.context())
			}
			if run.released(aliasClaimID) {
				t.Fatalf("live named-session alias claim was released after an empty session list read\n%s", run.context())
			}
			if !strings.Contains(run.out, tc.wantLog) {
				t.Fatalf("output does not say why the pass held back (%q):\n%s", tc.wantLog, run.out)
			}
		})
	}
}

// TestOrphanSweepKeepsNamedSessionAliasClaimWhenEveryListLags: every read
// succeeds but none lists the live architect session yet. Nothing about the
// reads looks wrong, so only config can vouch for the claimant: its public
// identity is a configured named session, read from `gc config show --json`
// or, from a gc whose JSON form fails, the TOML `gc config show`.
func TestOrphanSweepKeepsNamedSessionAliasClaimWhenEveryListLags(t *testing.T) {
	for _, tc := range []struct {
		name string
		env  map[string]string
	}{
		{"config show --json", nil},
		{"config show TOML fallback", map[string]string{"ORPHAN_SWEEP_CONFIG_JSON_EXIT": "1"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := map[string]string{"ORPHAN_SWEEP_HQ_SESSIONS": "short", "ORPHAN_SWEEP_RIG_SESSIONS": "short"}
			for k, v := range tc.env {
				env[k] = v
			}
			run := runNamedAliasSweep(t, []orphanSweepGateRow{aliasClaim(), deadClaim()}, env)
			if run.err != nil {
				t.Fatalf("orphan-sweep failed: %v\n%s", run.err, run.context())
			}
			if run.released(aliasClaimID) {
				t.Fatalf("named-session alias claim was released while its session was missing from a lagging list\n%s", run.context())
			}
			if !run.released(deadClaimID) {
				t.Fatalf("dead claim was not released alongside the kept alias claim\n%s", run.context())
			}
		})
	}
}

// TestOrphanSweepResetsDeadAssigneeWithHealthyLists: the fail-closed guards
// and the alias set do not stop a genuinely dead claim from being released
// when every list is healthy, and each reset is logged with the bead, the
// assignee and the sizes of the sets it was judged against.
func TestOrphanSweepResetsDeadAssigneeWithHealthyLists(t *testing.T) {
	run := runNamedAliasSweep(t, []orphanSweepGateRow{aliasClaim(), deadClaim()}, nil)
	if run.err != nil {
		t.Fatalf("orphan-sweep failed: %v\n%s", run.err, run.context())
	}
	if !strings.Contains(run.log, "bd release-if-current "+deadClaimID+" "+deadAssignee+" --rig gas-city-wbern") {
		t.Fatalf("dead claim was not released in its rig\n%s", run.context())
	}
	if run.released(aliasClaimID) {
		t.Fatalf("live named-session alias claim was released\n%s", run.context())
	}
	want := "orphan-sweep: reset " + deadClaimID + " from assignee " + deadAssignee + " (rig gas-city-wbern; " + aliasSweepSets + ")"
	if !strings.Contains(run.out, want) {
		t.Fatalf("output lacks the per-reset line %q:\n%s", want, run.out)
	}
	if !strings.Contains(run.out, "orphan-sweep: reset 1 orphaned beads") {
		t.Fatalf("output lacks the summary:\n%s", run.out)
	}
}

// TestOrphanSweepDryRunMutatesNothing: --dry-run (or GC_ORPHAN_SWEEP_DRY_RUN=1)
// judges the same claims but releases none, records no reset cause and sends
// no mail, and names each claim it would have reset.
func TestOrphanSweepDryRunMutatesNothing(t *testing.T) {
	for _, tc := range []struct {
		name string
		env  map[string]string
		args []string
	}{
		{"flag", nil, []string{"--dry-run"}},
		{"env", map[string]string{"GC_ORPHAN_SWEEP_DRY_RUN": "1"}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := runNamedAliasSweep(t, []orphanSweepGateRow{aliasClaim(), deadClaim()}, tc.env, tc.args...)
			if run.err != nil {
				t.Fatalf("orphan-sweep failed: %v\n%s", run.err, run.context())
			}
			for _, line := range nonEmptyLogLines(run.log) {
				if strings.HasPrefix(line, "bd release-if-current ") || strings.HasPrefix(line, "bd update ") || strings.HasPrefix(line, "mail ") {
					t.Fatalf("dry run mutated: %q\n%s", line, run.context())
				}
			}
			want := "orphan-sweep: dry-run: would reset " + deadClaimID + " from assignee " + deadAssignee + " (rig gas-city-wbern; " + aliasSweepSets + ")"
			if !strings.Contains(run.out, want) {
				t.Fatalf("output lacks the would-reset line %q:\n%s", want, run.out)
			}
			if strings.Contains(run.out, aliasClaimID) {
				t.Fatalf("dry run would reset the live alias claim:\n%s", run.out)
			}
			if !strings.Contains(run.out, "orphan-sweep: dry-run: would reset 1 orphaned beads") {
				t.Fatalf("output lacks the dry-run summary:\n%s", run.out)
			}
		})
	}
}

// TestOrphanSweepHoldsFederatedRowsOfARigWhoseSessionListFailed pins the
// guard gap gci-6kyu4o closed for every claimant, not only named sessions: a
// rig whose liveness read failed had its own listing skipped, but the
// federated read returned the same rig claims under HQ scope and they were
// judged and released anyway. They are now held and declared.
func TestOrphanSweepHoldsFederatedRowsOfARigWhoseSessionListFailed(t *testing.T) {
	run := runNamedAliasSweep(t, []orphanSweepGateRow{deadClaim()}, map[string]string{"ORPHAN_SWEEP_RIG_SESSIONS": "fail"})
	if run.err != nil {
		t.Fatalf("orphan-sweep failed: %v\n%s", run.err, run.context())
	}
	if run.released(deadClaimID) {
		t.Fatalf("claim of a rig whose session list failed was released through the federated read\n%s", run.context())
	}
	outcome, ok := run.outcome(t)
	if !ok || outcome.Outcome != "partial" {
		t.Fatalf("outcome = %+v (written %v), want partial\n%s", outcome, ok, run.context())
	}
	var sawRig, sawBead bool
	for _, s := range outcome.Scopes {
		sawRig = sawRig || s.Scope == "rig:gas-city-wbern"
		sawBead = sawBead || s.Scope == deadClaimID
	}
	if !sawRig || !sawBead {
		t.Fatalf("outcome scopes = %+v, want rig:gas-city-wbern and %s", outcome.Scopes, deadClaimID)
	}
}

// TestOrphanSweepTreatsATruncatedSessionListAsUnusable: a read whose rows
// disagree with its own summary, or that holds less than half the rows of
// another read of the same city-wide list this pass, is not liveness evidence.
func TestOrphanSweepTreatsATruncatedSessionListAsUnusable(t *testing.T) {
	for _, tc := range []struct {
		name    string
		env     map[string]string
		wantLog string
	}{
		{"HQ summary mismatch", map[string]string{"ORPHAN_SWEEP_HQ_SESSIONS": "truncated"}, "summary.total 5 but 2 rows (truncated)"},
		{"HQ read short against a rig read", map[string]string{"ORPHAN_SWEEP_RIG_SESSIONS": "large"}, "orphan-sweep: resetting nothing this pass: the HQ session list is unusable (a session list read returned 2 rows against 6"},
		{"rig read short against HQ", map[string]string{"ORPHAN_SWEEP_HQ_SESSIONS": "large"}, "holding every claim of rig gas-city-wbern this pass: a session list read returned 2 rows against 6"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := runNamedAliasSweep(t, []orphanSweepGateRow{deadClaim()}, tc.env)
			if run.err != nil {
				t.Fatalf("orphan-sweep failed: %v\n%s", run.err, run.context())
			}
			if run.released(deadClaimID) {
				t.Fatalf("claim was released on a truncated session list\n%s", run.context())
			}
			if !strings.Contains(run.out, tc.wantLog) {
				t.Fatalf("output does not say why (%q):\n%s", tc.wantLog, run.out)
			}
		})
	}
}

// orphanSweepWithoutResetLines is the sweep's output without its per-claim
// "orphan-sweep: reset <bead> from assignee ..." lines, trimmed, for tests
// that pin the summary alone.
func orphanSweepWithoutResetLines(out []byte) string {
	var kept []string
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if strings.HasPrefix(line, "orphan-sweep: reset ") && strings.Contains(line, " from assignee ") {
			continue
		}
		kept = append(kept, line)
	}
	return strings.Join(kept, "\n")
}
