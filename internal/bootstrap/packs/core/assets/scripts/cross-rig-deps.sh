#!/usr/bin/env bash
# cross-rig-deps — convert satisfied cross-rig blocks to related.
#
# Replaces the deacon patrol cross-rig-deps step. When an issue in one
# rig closes, dependent issues in other rigs stay blocked because
# computeBlockedIDs doesn't resolve across rig boundaries. This script
# converts satisfied cross-rig blocks deps to related, preserving the
# audit trail while removing blocking semantics.
#
# Walks each close about once instead of re-walking a fixed 15m window
# every 5m (~3x). Progress lives in a small state file; see "Window and
# state" below. Idempotent — converting an already-related dep is a no-op —
# which is what makes the deliberate overlap safe.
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

# Window and state
# ----------------
# The order runs on a 5m cooldown. A fixed 15m lookback re-walked every
# close ~3 times (one `gc bd dep list` fork per close per run). Instead the
# state file ($PACK_STATE_DIR/cross-rig-deps-state.json) keeps:
#
#   cursor   newest closed_at seen so far, on the STORE's clock (the
#            closed_at values bd returns), never ahead of this host's now.
#   done     closes fully handled whose closed_at is still inside the
#            overlap band, so a re-returned close is not walked again.
#   pending  closes that could not be fully handled (dep list failed, a
#            dep remove/add failed, or a rig involved is suspended), keyed
#            by id with their closed_at. They are retried by id every run
#            until handled or older than MAX_LOOKBACK.
#
# Query window:
#   since = cursor - MARGIN        (cursor present)
#   since = now - LOOKBACK         (no usable cursor: first run, state lost)
#   since >= now - MAX_LOOKBACK    (always)
#
# Anchoring the cursor on closed_at rather than this host's clock means a
# skewed host clock cannot open a gap; MARGIN only has to cover closes that
# commit out of closed_at order and skew between bd writers. It defaults to
# 10m, close to the old 15m window's tolerance: with the done set, closes the
# overlap re-returns cost no dep list fork, so a wide margin is cheap. A late
# or skipped run covers its whole gap because the window starts at the
# cursor, not at now. Failures are not covered by re-scanning a wide window
# (which re-forks dep list for every close in it) but by `pending`, so one
# stuck close costs one retry per run, not a 24h re-scan.
#
# Zero-dependent filter: the query rows carry bd's dependent_count (the number
# of blocks dependents). A close whose count is the number 0 is not walked,
# which keeps the bulk of a window (mostly wisps with no dependents) free of
# `dep list` forks. Scope: this is the bd v1.3.4 contract, where count 0
# implies an empty `dep list` on the store that answered the query. It is not
# proven when a relocated class binding answers `dep list` in-process, nor
# for HTTP-backed stores whose client may print 0 without computing counts.
# A missing or non-numeric count still walks, and pending ids always walk.
#
# Bounded walk: a run forks `dep list` for at most CROSS_RIG_MAX_WALKS closes
# (default 100), oldest first, and saves state after every walk. A backlog
# therefore drains over several runs instead of one run that is killed at the
# order's timeout before it ever saves. The cursor never moves past a close
# that has not been handled: after a capped or killed run it sits just before
# the oldest unhandled close, so the next window starts there. Closes with no
# parseable closed_at are walked first and never move the cursor; if the cap
# stops the walk before them they are deferred to `pending`. A capped run is a
# plain success (exit 0) that prints one summary line.
#
# Durations accept Ns / Nm / Nh; a bare number means minutes (the old
# CROSS_RIG_LOOKBACK semantics). Malformed values fall back to the default
# with a warning on stderr.

CITY="${GC_CITY:-.}"
LOOKBACK="${CROSS_RIG_LOOKBACK:-15m}"
MARGIN="${CROSS_RIG_CURSOR_MARGIN:-10m}"
MAX_LOOKBACK="${CROSS_RIG_MAX_LOOKBACK:-24h}"
DEFAULT_MAX_WALKS=100
MAX_WALKS="${CROSS_RIG_MAX_WALKS:-$DEFAULT_MAX_WALKS}"

PACK_STATE_DIR="${GC_PACK_STATE_DIR:-${GC_CITY_RUNTIME_DIR:-$CITY/.gc/runtime}/packs/core}"
STATE_FILE="$PACK_STATE_DIR/cross-rig-deps-state.json"

QUERY_ERR_FILE=""
STATE_TMP=""
cleanup() {
    if [ -n "$QUERY_ERR_FILE" ]; then rm -f "$QUERY_ERR_FILE"; fi
    if [ -n "$STATE_TMP" ]; then rm -f "$STATE_TMP"; fi
}
trap cleanup EXIT

warn() { printf 'cross-rig-deps: %s\n' "$*" >&2; }

# Print a duration in whole seconds; fail on a malformed value.
to_seconds() {
    case "$1" in
        ''|*[!0-9smh]*|*[smh]?*|[smh]*) return 1 ;;
        *h) echo $(( 10#${1%h} * 3600 )) ;;
        *m) echo $(( 10#${1%m} * 60 )) ;;
        *s) echo $(( 10#${1%s} )) ;;
        *)  echo $(( 10#$1 * 60 )) ;;
    esac
}

# duration_setting NAME VALUE DEFAULT
duration_setting() {
    local secs
    if secs=$(to_seconds "$2"); then
        echo "$secs"
    else
        warn "ignoring malformed $1=\"$2\"; using $3"
        to_seconds "$3"
    fi
}

LOOKBACK_S=$(duration_setting CROSS_RIG_LOOKBACK "$LOOKBACK" 15m)
MARGIN_S=$(duration_setting CROSS_RIG_CURSOR_MARGIN "$MARGIN" 10m)
MAX_LOOKBACK_S=$(duration_setting CROSS_RIG_MAX_LOOKBACK "$MAX_LOOKBACK" 24h)
case "$MAX_WALKS" in
    ''|*[!0-9]*) MAX_WALKS_OK=0 ;;
    *) if [ $(( 10#$MAX_WALKS )) -gt 0 ]; then MAX_WALKS_OK=1; else MAX_WALKS_OK=0; fi ;;
esac
if [ "$MAX_WALKS_OK" -eq 1 ]; then
    MAX_WALKS=$(( 10#$MAX_WALKS ))
else
    warn "ignoring malformed CROSS_RIG_MAX_WALKS=\"$MAX_WALKS\"; using $DEFAULT_MAX_WALKS"
    MAX_WALKS=$DEFAULT_MAX_WALKS
fi
NOW_EPOCH=$(date -u +%s)

# iso EPOCH — render an epoch as bd renders closed_at.
iso() {
    date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ
}

# Load state. A missing or unreadable file starts fresh (old behaviour).
EMPTY_STATE='{"cursor":null,"done":{},"pending":{}}'
STATE_RAW=$(cat "$STATE_FILE" 2>/dev/null || true)
STATE=""
if [ -n "$STATE_RAW" ]; then
    STATE=$(printf '%s\n' "$STATE_RAW" | jq -c '
        def numobj: if type == "object" then with_entries(select(.value | type == "number")) else {} end;
        if type != "object" then error("not an object") else . end
        | {cursor: (if (.cursor | type) == "number" then (.cursor | floor) else null end),
           done: (.done | numobj),
           pending: (.pending | numobj)}' 2>/dev/null) || STATE=""
    [ -n "$STATE" ] || warn "ignoring unreadable state file $STATE_FILE"
fi
[ -n "$STATE" ] || STATE="$EMPTY_STATE"

CURSOR=$(printf '%s\n' "$STATE" | jq -r '.cursor // empty')
if [ -n "$CURSOR" ] && [ "$CURSOR" -gt "$NOW_EPOCH" ]; then
    # Future-dated cursor (host clock stepped back, or a writer far ahead):
    # never let it hide closes stamped up to now.
    CURSOR=$NOW_EPOCH
fi

if [ -n "$CURSOR" ]; then
    SINCE_EPOCH=$((CURSOR - MARGIN_S))
else
    SINCE_EPOCH=$((NOW_EPOCH - LOOKBACK_S))
fi
if [ "$SINCE_EPOCH" -lt $((NOW_EPOCH - MAX_LOOKBACK_S)) ]; then
    if [ -n "$CURSOR" ]; then
        warn "closes between $(iso $((CURSOR - MARGIN_S))) and $(iso $((NOW_EPOCH - MAX_LOOKBACK_S))) are older than the $MAX_LOOKBACK lookback limit and will not be walked"
    fi
    SINCE_EPOCH=$((NOW_EPOCH - MAX_LOOKBACK_S))
fi
SINCE=$(date -u -d "@$SINCE_EPOCH" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || \
        date -u -r "$SINCE_EPOCH" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null) || exit 0

# Step 1: Find issues closed since the window start.
#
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
# order to do there, so the run is declared skipped. A failed or skipped
# run leaves the state file untouched, so the next run re-covers its window.
QUERY_ERR_FILE=$(mktemp)
QUERY_RC=0
CLOSED=$(gc bd query "status=closed AND closed>\"$SINCE\"" --json --limit 0 2>"$QUERY_ERR_FILE") || QUERY_RC=$?
QUERY_ERR=$(cat "$QUERY_ERR_FILE")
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
[ -n "$CLOSED" ] || CLOSED="[]"

# Step 2: Build the work list: this window's closes plus pending retries,
# minus closes already handled, in walk order. Each line is
# "<id><TAB><closed_at epoch or ->" followed by a group: 0 = window close with
# no parseable closed_at, 1 = dated window close, 2 = pending-only retry.
# Inside a group the order is (closed_at, id) ascending, so the oldest close
# (and the pending entry nearest expiry) goes first. Inputs go through stdin,
# not argv, so a large result cannot hit the argument size limit. Capture jq
# output into variables (instead of piping into the loops) so producer
# failures still trip pipefail+set -e fail-loud, and the loop bodies run in
# the parent shell — counters survive to the summary below.
JQ_EPOCH='def epoch: (if type == "string" then (try (sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601 | floor) catch null) else null end);'
WORK=$(printf '%s\n%s\n' "$STATE" "$CLOSED" | jq -r -s "$JQ_EPOCH"'
    .[0] as $st
    | ([.[1][]
        # A row whose dependent_count is the number 0 has no blocks
        # dependents, so its `dep list` is provably empty. A missing, null or
        # non-numeric count still walks. Pending ids come back in through the
        # second list below, so a retry is never filtered.
        | select(((.dependent_count | type) == "number" and .dependent_count == 0) | not)
        | (.closed_at | epoch) as $t
        | {id, t: $t, g: (if $t == null then 0 else 1 end)}]
       + [$st.pending | to_entries[] | {id: .key, t: .value, g: 2}])
    | unique_by(.id)
    # Skip a close only if it was handled at this same closed_at: a bead
    # reopened and closed again inside the overlap has a new closed_at and
    # is walked again.
    | map(select($st.done[.id] == null or (.t != null and $st.done[.id] != .t)))
    | sort_by([.g, (.t // 0), .id])
    | .[] | "\(.id)\t\(.t // "-")\t\(.g)"')
NEWEST=$(printf '%s\n' "$CLOSED" | jq -r "$JQ_EPOCH"'[.[] | .closed_at | epoch | select(. != null)] | max // empty')
if [ -n "$NEWEST" ] && [ "$NEWEST" -gt "$NOW_EPOCH" ]; then
    NEWEST=$NOW_EPOCH
fi

# The sorted stream is read into arrays so the cursor can look ahead to the
# first close that has not been handled yet (bash 3.2: indexed arrays only).
W_ID=()
W_T=()
W_G=()
WORK_N=0
FIRST_DATED=-1
while IFS=$'\t' read -r w_id w_t w_g; do
    [ -n "$w_id" ] || continue
    [ "$w_t" != "-" ] || w_t=""
    W_ID[WORK_N]=$w_id
    W_T[WORK_N]=$w_t
    W_G[WORK_N]=$w_g
    if [ "$w_g" = 1 ] && [ "$FIRST_DATED" -lt 0 ]; then FIRST_DATED=$WORK_N; fi
    WORK_N=$((WORK_N + 1))
done <<< "$WORK"

RESOLVED=0
WALKS=0
DONE_LINES=""
PENDING_LINES=""
WALKED_LINES=""
# Bead-id prefixes of suspended rigs. A suspended rig is left cold: any bd
# read restarts its retired proxy, so its beads wait for it to resume —
# deferred to `pending`, not dropped. Skipped when there is no work, so an
# idle run costs one query and nothing else.
SUSPENDED_PREFIXES=""
if [ "$WORK_N" -gt 0 ]; then
    SUSPENDED_PREFIXES=$(gc rig list --json 2>/dev/null \
        | jq -r '(.rigs // [])[] | select(.hq != true and .suspended == true) | .prefix' 2>/dev/null) || SUSPENDED_PREFIXES=""
fi

is_suspended() {
    [ -n "$SUSPENDED_PREFIXES" ] && printf '%s\n' "$SUSPENDED_PREFIXES" | grep -qxF "${1%%-*}"
}

# defer ID EPOCH — keep a close for retry, unless it aged past MAX_LOOKBACK.
defer() {
    if [ "$2" -lt $((NOW_EPOCH - MAX_LOOKBACK_S)) ]; then
        warn "giving up on $1: still unresolved after $MAX_LOOKBACK"
        return 0
    fi
    PENDING_LINES="$PENDING_LINES$1	$2
"
}

# first_unhandled_t INDEX — set TFIRST to the closed_at of the oldest dated
# window close at or after INDEX (empty when every dated close is handled).
# The stream is sorted, so this is a lookup, not a rescan.
TFIRST=""
first_unhandled_t() {
    local j=$1
    TFIRST=""
    if [ "$j" -lt "$WORK_N" ] && [ "${W_G[$j]}" = 0 ]; then
        if [ "$FIRST_DATED" -ge 0 ]; then j=$FIRST_DATED; else j=$WORK_N; fi
    fi
    if [ "$j" -lt "$WORK_N" ] && [ "${W_G[$j]}" = 1 ]; then
        TFIRST=${W_T[$j]}
    fi
}

# compute_cursor — set NEW_CURSOR from TFIRST. The cursor only moves forward:
# to just before the oldest unhandled dated close, or, when every dated close
# is handled, to the newest closed_at this run saw (store clock), capped at
# this host's now.
NEW_CURSOR="$CURSOR"
compute_cursor() {
    local cand
    NEW_CURSOR="$CURSOR"
    if [ -n "$TFIRST" ]; then
        cand=$((TFIRST - 1))
        [ "$cand" -le "$NOW_EPOCH" ] || cand=$NOW_EPOCH
    else
        cand=$NEWEST
    fi
    if [ -n "$cand" ] && { [ -z "$NEW_CURSOR" ] || [ "$cand" -gt "$NEW_CURSOR" ]; }; then
        NEW_CURSOR=$cand
    fi
}

# save_state — persist cursor (NEW_CURSOR), done and pending. Done entries
# are kept only while a later query could still return them. Pending is the
# old pending minus every close processed this run, plus this run's
# deferrals, so entries a capped or killed run never reached survive. Called
# after every walk and once at the end; the state file is replaced atomically,
# so a kill between calls leaves the previous checkpoint intact.
STATE_WARNED=0
JQ_LINES='[split("\n")[] | select(length > 0) | split("\t") | {(.[0]): (.[1] | tonumber)}] | add // {}'
save_state() {
    local new_state
    new_state=$( { printf '%s\n' "$STATE"
                   printf '%s' "$DONE_LINES" | jq -R -s "$JQ_LINES"
                   printf '%s' "$PENDING_LINES" | jq -R -s "$JQ_LINES"
                   printf '%s' "$WALKED_LINES" | jq -R -s '[split("\n")[] | select(length > 0)]'; } \
        | jq -c -s --argjson cursor "${NEW_CURSOR:-null}" --argjson floor "$(( ${NEW_CURSOR:-$SINCE_EPOCH} - MARGIN_S ))" '
            .[3] as $walked
            | {cursor: $cursor,
               done: ((.[0].done + .[1]) | with_entries(select(.value >= $floor))),
               pending: ((.[0].pending | with_entries(select(.key as $k | $walked | index($k) | not))) + .[2])}')
    if mkdir -p "$PACK_STATE_DIR" 2>/dev/null \
        && STATE_TMP=$(mktemp "$PACK_STATE_DIR/.cross-rig-deps-state.XXXXXX" 2>/dev/null) \
        && printf '%s\n' "$new_state" > "$STATE_TMP" 2>/dev/null \
        && mv -f "$STATE_TMP" "$STATE_FILE" 2>/dev/null; then
        STATE_TMP=""
    elif [ "$STATE_WARNED" -eq 0 ]; then
        STATE_WARNED=1
        warn "could not write $STATE_FILE; next run falls back to a $LOOKBACK window"
    fi
}

# checkpoint_after INDEX — save state with every close up to INDEX handled.
checkpoint_after() {
    first_unhandled_t $(($1 + 1))
    compute_cursor
    save_state
}

CAPPED=0
for ((i = 0; i < WORK_N; i++)); do
    if [ "$WALKS" -ge "$MAX_WALKS" ]; then
        CAPPED=1
        break
    fi
    closed_id=${W_ID[$i]}
    closed_t=${W_T[$i]}
    WALKED_LINES="$WALKED_LINES$closed_id
"
    # No parseable closed_at: age it from this run so pruning still applies.
    [ -n "$closed_t" ] || closed_t=$NOW_EPOCH
    if is_suspended "$closed_id"; then
        defer "$closed_id" "$closed_t"
        continue
    fi
    # Find beads that have a blocks dep on this closed issue.
    WALKS=$((WALKS + 1))
    if ! DEPS=$(gc bd dep list "$closed_id" --direction=up --type=blocks --json 2>/dev/null); then
        warn "could not list dependents of $closed_id; will retry"
        defer "$closed_id" "$closed_t"
        checkpoint_after "$i"
        continue
    fi

    # Filter for external (cross-rig) deps. The select() filter may yield
    # zero matches, in which case we skip rather than feed an empty
    # here-string into `read` (which would produce one bogus iteration
    # with dep_id="").
    EXTERNAL_DEPS=""
    if [ -n "$DEPS" ] && [ "$DEPS" != "[]" ]; then
        EXTERNAL_DEPS=$(echo "$DEPS" | jq -r '.[] | select(.id | startswith("external:")) | .id' 2>/dev/null)
    fi
    complete=1
    if [ -n "$EXTERNAL_DEPS" ]; then
        while IFS= read -r dep_id; do
            if is_suspended "$dep_id"; then
                complete=0
                continue
            fi
            # Convert blocks → related: remove blocking semantics, keep audit
            # trail. Only a fully converted dep counts as resolved; anything
            # else keeps the close pending so the next run retries it.
            if ! gc bd dep remove "$dep_id" "external:$closed_id" 2>/dev/null; then
                warn "could not remove blocks dep $dep_id -> external:$closed_id; will retry"
                complete=0
                continue
            fi
            if ! gc bd dep add "$dep_id" "external:$closed_id" --type=related 2>/dev/null; then
                # The related add is NOT retried: the blocks dep is already
                # gone, so the dependent is unblocked and a later dep list no
                # longer shows it. Only the related audit link is missing, so
                # log a warning and move on.
                warn "removed blocks dep $dep_id -> external:$closed_id but could not add the related link"
                complete=0
                continue
            fi
            RESOLVED=$((RESOLVED + 1))
        done <<< "$EXTERNAL_DEPS"
    fi
    if [ "$complete" -eq 1 ]; then
        DONE_LINES="$DONE_LINES$closed_id	$closed_t
"
    else
        defer "$closed_id" "$closed_t"
    fi
    checkpoint_after "$i"
done

# Final state. When the cap stopped the walk, closes with no closed_at that it
# did not reach are deferred (they cost no fork), and the cursor stops before
# the oldest dated close left unwalked.
if [ "$CAPPED" -eq 1 ]; then
    for ((j = i; j < WORK_N && ${W_G[$j]} == 0; j++)); do
        defer "${W_ID[$j]}" "$NOW_EPOCH"
        WALKED_LINES="$WALKED_LINES${W_ID[$j]}
"
    done
    first_unhandled_t "$i"
else
    TFIRST=""
fi
compute_cursor
save_state

if [ "$RESOLVED" -gt 0 ]; then
    echo "cross-rig-deps: resolved $RESOLVED cross-rig dependencies"
fi
if [ "$CAPPED" -eq 1 ]; then
    echo "cross-rig-deps: walked $WALKS (cap), $((WORK_N - i)) remaining, cursor at $(iso "${NEW_CURSOR:-$SINCE_EPOCH}")"
fi
