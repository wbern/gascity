#!/usr/bin/env bash
# cross-rig-deps — convert satisfied cross-rig blocks to related.
#
# Replaces the deacon patrol cross-rig-deps step. When an issue in one
# rig closes, dependent issues in other rigs stay blocked because
# computeBlockedIDs doesn't resolve across rig boundaries. This script
# converts satisfied cross-rig blocks deps to related, preserving the
# audit trail while removing blocking semantics.
#
# Finds issues closed since the last successful run (a persisted cursor,
# minus a small overlap margin) rather than a fixed window, so each close
# is walked about once instead of ~3 times. Idempotent — converting an
# already-related dep is a no-op — which is what makes the overlap safe.
# See "Step 1" below for the window rules.
#
# Becomes unnecessary when beads supports cross-rig computeBlockedIDs.
#
# Runs as an exec order (no LLM, no agent, no wisp).
set -euo pipefail

# Trace bd invocations to $GC_BD_TRACE when set (no-op otherwise).
__SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
. "$__SCRIPT_DIR/_bd_trace.sh" "cross-rig-deps"
# shellcheck disable=SC1091
. "$__SCRIPT_DIR/order_outcome.sh"

CITY="${GC_CITY:-.}"
# Window used when there is no usable cursor (first run, state wiped or
# unwritable). This was the old fixed window, so a cursor-less run behaves
# exactly as before.
LOOKBACK="${CROSS_RIG_LOOKBACK:-15m}"
# Overlap re-scanned before the last successful run's start. Covers closes
# whose closed_at was stamped just before that run's query but committed
# just after it, plus small clock skew against an HTTP-backed store.
MARGIN="${CROSS_RIG_CURSOR_MARGIN:-2m}"
# Upper bound on how far back a late run reaches. A city that was down for
# longer than this only re-scans the last MAX_LOOKBACK of closes.
MAX_LOOKBACK="${CROSS_RIG_MAX_LOOKBACK:-24h}"

PACK_STATE_DIR="${GC_PACK_STATE_DIR:-${GC_CITY_RUNTIME_DIR:-$CITY/.gc/runtime}/packs/core}"
CURSOR_FILE="$PACK_STATE_DIR/cross-rig-deps-last-success"

# Convert a simple Go-style duration (Ns/Nm/Nh, bare = seconds) to whole
# seconds; print the fallback when the value is malformed.
duration_to_seconds() {
    case "$1" in
        ''|*[!0-9smh]*|*[smh]?*|[smh]*) echo "$2" ;;
        *h) echo $(( 10#${1%h} * 3600 )) ;;
        *m) echo $(( 10#${1%m} * 60 )) ;;
        *s) echo $(( 10#${1%s} )) ;;
        *)  echo $(( 10#$1 )) ;;
    esac
}

# Persist where the next run should resume: the epoch it may treat as
# fully covered. Best-effort — if the state dir is unwritable the next run
# simply falls back to LOOKBACK.
write_cursor() {
    mkdir -p "$PACK_STATE_DIR" 2>/dev/null || return 0
    local tmp
    tmp=$(mktemp "$PACK_STATE_DIR/.cross-rig-deps-last-success.XXXXXX" 2>/dev/null) || return 0
    if printf '%s\n' "$1" > "$tmp" 2>/dev/null; then
        mv -f "$tmp" "$CURSOR_FILE" 2>/dev/null || rm -f "$tmp"
    else
        rm -f "$tmp"
    fi
}

# Step 1: Find issues closed since the last successful run.
#
# The order runs on a 5m cooldown. A fixed 15m window re-walked every close
# ~3 times (one `bd dep list` fork per close per run). Instead:
#
#   since = last_success_start - MARGIN        (cursor present)
#   since = now - LOOKBACK                     (no usable cursor)
#   since >= now - MAX_LOOKBACK                (always)
#
# In steady state the window is cadence + MARGIN (~7m), so a close is walked
# ~1.4 times. A late or skipped run still covers the whole gap because the
# window is anchored to the last success, not to now. The cursor records
# the run's START time and is only written after the query succeeded, so a
# failed run is re-covered by the next one.
LOOKBACK_S=$(duration_to_seconds "$LOOKBACK" 900)
MARGIN_S=$(duration_to_seconds "$MARGIN" 120)
MAX_LOOKBACK_S=$(duration_to_seconds "$MAX_LOOKBACK" 86400)
NOW_EPOCH=$(date -u +%s)
SINCE_EPOCH=$((NOW_EPOCH - LOOKBACK_S))
LAST_SUCCESS=$(cat "$CURSOR_FILE" 2>/dev/null || true)
case "$LAST_SUCCESS" in
    ''|*[!0-9]*) LAST_SUCCESS="" ;;
esac
if [ -n "$LAST_SUCCESS" ]; then
    # A cursor in the future (clock stepped back) is treated as "now".
    [ "$LAST_SUCCESS" -le "$NOW_EPOCH" ] || LAST_SUCCESS=$NOW_EPOCH
    SINCE_EPOCH=$((LAST_SUCCESS - MARGIN_S))
fi
if [ "$SINCE_EPOCH" -lt $((NOW_EPOCH - MAX_LOOKBACK_S)) ]; then
    SINCE_EPOCH=$((NOW_EPOCH - MAX_LOOKBACK_S))
fi
SINCE=$(date -u -d "@$SINCE_EPOCH" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || \
        date -u -r "$SINCE_EPOCH" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null) || exit 0

# Use the query language rather than --closed-after: HTTP-backed stores
# (e.g. maintainer-city) don't serve the listIssues ClosedAfter filter, but
# they do serve bd query. Dolt/local rigs support both; query gives one
# shape that works everywhere. --limit 0 asks for every match: bd before
# v1.3.1 caps an unflagged query at 50 rows even when piped, and the
# cross-rig dependents of any close past the cap would stay blocked with
# nothing logged.
#
# No `|| exit 0` here: a real bd refusal must fail the order with bd's own
# exit code (and its message must reach stderr), not look like "nothing
# closed recently". The one refusal that is not a failure is a city whose
# beads provider is not bd (file- or exec-backed): there is nothing for this
# order to do there, so the run is declared skipped. Only a genuine empty
# result exits 0 otherwise.
QUERY_ERR_FILE=$(mktemp)
QUERY_RC=0
CLOSED=$(gc bd query "status=closed AND closed>\"$SINCE\"" --json --limit 0 2>"$QUERY_ERR_FILE") || QUERY_RC=$?
QUERY_ERR=$(cat "$QUERY_ERR_FILE")
rm -f "$QUERY_ERR_FILE"
if [ "$QUERY_RC" -ne 0 ]; then
    case "$QUERY_ERR" in
        *"only supported for bd-backed beads providers"*)
            echo "cross-rig-deps: city is not a bd bead store; nothing to resolve there"
            order_outcome_scope_skipped city "not a bd bead store"
            order_outcome_set skipped "not a bd bead store"
            order_outcome_write
            exit 0
            ;;
    esac
fi
[ -z "$QUERY_ERR" ] || printf '%s\n' "$QUERY_ERR" >&2
[ "$QUERY_RC" -eq 0 ] || exit "$QUERY_RC"
if [ -z "$CLOSED" ] || [ "$CLOSED" = "[]" ]; then
    write_cursor "$NOW_EPOCH"
    exit 0
fi

# Step 2: For each closed issue, check for cross-rig dependents.
# Capture jq output into variables (instead of piping into the loops) so
# producer failures still trip pipefail+set -e fail-loud, and the loop
# bodies run in the parent shell — RESOLVED is incremented in scope and
# survives to the summary echo below. CLOSED is pre-validated as a
# non-empty array above, so CLOSED_IDS is non-empty here.
RESOLVED=0
# Set when a close's dependents could not be read, so this run did not
# fully cover its window (see the cursor write at the end).
INCOMPLETE=0
CLOSED_IDS=$(echo "$CLOSED" | jq -r '.[].id' 2>/dev/null)
# Bead-id prefixes of suspended rigs. A suspended rig is left cold: any bd
# read restarts its retired proxy, so its beads wait for it to resume.
SUSPENDED_PREFIXES=$(gc rig list --json 2>/dev/null \
    | jq -r '(.rigs // [])[] | select(.hq != true and .suspended == true) | .prefix' 2>/dev/null) || SUSPENDED_PREFIXES=""
while IFS= read -r closed_id; do
    if [ -n "$SUSPENDED_PREFIXES" ] && printf '%s\n' "$SUSPENDED_PREFIXES" | grep -qxF "${closed_id%%-*}"; then
        continue
    fi
    # Find beads that have a blocks dep on this closed issue.
    DEPS=$(gc bd dep list "$closed_id" --direction=up --type=blocks --json 2>/dev/null) || { INCOMPLETE=1; continue; }
    if [ -z "$DEPS" ] || [ "$DEPS" = "[]" ]; then
        continue
    fi

    # Filter for external (cross-rig) deps. The select() filter may yield
    # zero matches, in which case we skip rather than feed an empty
    # here-string into `read` (which would produce one bogus iteration
    # with dep_id="").
    EXTERNAL_DEPS=$(echo "$DEPS" | jq -r '.[] | select(.id | startswith("external:")) | .id' 2>/dev/null)
    if [ -z "$EXTERNAL_DEPS" ]; then
        continue
    fi
    while IFS= read -r dep_id; do
        if [ -n "$SUSPENDED_PREFIXES" ] && printf '%s\n' "$SUSPENDED_PREFIXES" | grep -qxF "${dep_id%%-*}"; then
            continue
        fi
        # Convert blocks → related: remove blocking semantics, keep audit trail.
        gc bd dep remove "$dep_id" "external:$closed_id" 2>/dev/null || true
        gc bd dep add "$dep_id" "external:$closed_id" --type=related 2>/dev/null || true
        RESOLVED=$((RESOLVED + 1))
    done <<< "$EXTERNAL_DEPS"
done <<< "$CLOSED_IDS"

# Advance the cursor. A fully covered run resumes from its own start. If
# any close's dependents could not be read, the next run instead reaches
# back LOOKBACK from this run's start (since = cursor - MARGIN), giving those
# closes the same bounded retry the old fixed window gave them. Holding the
# cursor still instead would let one persistently unreadable bead grow every
# later window to MAX_LOOKBACK.
if [ "$INCOMPLETE" -eq 0 ]; then
    write_cursor "$NOW_EPOCH"
else
    write_cursor "$((NOW_EPOCH - LOOKBACK_S + MARGIN_S))"
fi

if [ "$RESOLVED" -gt 0 ]; then
    echo "cross-rig-deps: resolved $RESOLVED cross-rig dependencies"
fi
