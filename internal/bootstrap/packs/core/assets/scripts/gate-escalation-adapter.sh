#!/usr/bin/env bash
# Beads calls this adapter only from Core's scoped GitHub gate sweep.
set -euo pipefail

receipt=${GC_GATE_ESCALATION_FAILURE_FILE:-}
helper=${GC_GATE_ESCALATION_HELPER:-}
[ -n "$receipt" ] && [ -f "$receipt" ] && [ -x "$helper" ] || exit 2
if [ "$#" -ne 6 ] || [ "$1" != escalate ] || [ "$3" != -s ] ||
    [ "$4" != HIGH ] || [ "$5" != -m ] ||
    [[ ! "$2" =~ ^Gate\ escalation:\ ([[:alnum:]_.-]+)$ ]]; then
    printf '%s\n' 'gate escalation adapter: unsupported Beads invocation' >>"$receipt"
    exit 2
fi
gate=${BASH_REMATCH[1]}
if ! "$helper" --subject "$2" --severity "$4" \
    --message "$6" --incident-key "gate-sweep:$gate" </dev/null; then
    printf 'gate escalation adapter: delivery failed for %s\n' "$gate" >>"$receipt"
    exit 1
fi
