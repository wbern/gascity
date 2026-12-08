package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/gastownhall/gascity/internal/beadmeta"
	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/config"
	"github.com/gastownhall/gascity/internal/pathutil"
	"github.com/gastownhall/gascity/internal/readywork"
	"github.com/gastownhall/gascity/internal/rollout/gate"
)

// openHookWorkQueryStore opens the backing store for one work_query leg,
// reusing invocationStoreMemo when active (so `gc hook` / `gc hook --claim`
// shares one ProxiedStore connection across work_query and claim reads).
var openHookWorkQueryStore = func(dir, cityPath string, cfg *config.City) (beads.StoreOpenResult, error) {
	return openStoreResultAtForCityScoped(dir, cityPath, cfg, gate.ModeUnset, false, false, false, false, nil)
}

// inProcessWorkQueryRunner replaces the default built-in shell work_query
// (`agent.WorkQuery == ""`) with an in-process Go reader over beads.LiveFor
// and a bounded assignment presence check. Custom work_query overrides,
// federated multi-store topologies, exec stores, redirected BEADS_DIRs, and
// GC_WORK_QUERY_SHELL=1 fall straight through to fallback unchanged.
func inProcessWorkQueryRunner(ctx context.Context, cityPath string, cfg *config.City, a *config.Agent, topo config.QueryTopology, defaultWorkQuery string, fallback hookStoreRunner) hookStoreRunner {
	if a == nil || strings.TrimSpace(a.WorkQuery) != "" || topo.FederatedReady || strings.TrimSpace(os.Getenv("GC_WORK_QUERY_SHELL")) == "1" {
		return fallback
	}
	return func(command, dir string, env []string) (string, error) {
		if command != defaultWorkQuery || dir == "" {
			return fallback(command, dir, env)
		}
		envMap := hookClaimEnvMap(env, dir, "")
		if strings.HasPrefix(strings.TrimSpace(envMap["GC_BEADS"]), "exec:") {
			return fallback(command, dir, env)
		}
		if beadsDir := strings.TrimSpace(envMap["BEADS_DIR"]); beadsDir != "" && !pathutil.SamePath(beadsDir, filepath.Join(dir, ".beads")) {
			return fallback(command, dir, env)
		}
		result, err := openHookWorkQueryStore(dir, cityPath, cfg)
		if err != nil || result.Store == nil {
			return fallback(command, dir, env)
		}
		if !result.Diagnostic.NativeStoreEligible {
			closeBeadStoreHandle(result.Store)
			return fallback(command, dir, env)
		}
		out, handled, runErr := runDefaultWorkQueryInProcessFor(ctx, result.Store, result.Diagnostic.NativeStoreEligible, a, envMap, topo)
		// A failed in-process read is not the shell's answer: the shell query
		// reads the store its own way and reports its own failure.
		if !handled || runErr != nil {
			return fallback(command, dir, env)
		}
		return out, nil
	}
}

// errWorkQueryNeedsShell reports a store state whose shell answer this reader
// does not reproduce; the caller runs the shell query instead.
var errWorkQueryNeedsShell = errors.New("work query needs the shell form")

// runDefaultWorkQueryInProcess is runDefaultWorkQueryInProcessFor on the
// zero topology: a single-store city at the default bd-1.0.4 compatibility.
func runDefaultWorkQueryInProcess(ctx context.Context, store beads.Store, nativeEligible bool, a *config.Agent, envMap map[string]string) (string, bool, error) {
	return runDefaultWorkQueryInProcessFor(ctx, store, nativeEligible, a, envMap, config.QueryTopology{})
}

// runDefaultWorkQueryInProcessFor answers the default work_query
// (buildWorkQuery for topo) in process, tier for tier in the shell form's
// order. handled=false means the caller must run the shell query instead: this
// reader only answers the cases it reproduces.
//
// Its reads merge the issues and wisps tiers in readywork's canonical order
// (priority, created_at oldest, id). The shell's do not always:
//
//   - The crash-recovery tier reads one `bd list --status in_progress` row per
//     identity in bd list order (priority, then NEWEST first) and the wisp tier
//     in a later jq step. With at most one servable in_progress row per
//     identity order and sequencing cannot matter; with more the shell decides.
//   - At the default bd-1.0.4 compatibility the ready reads carry no
//     --include-ephemeral, so `bd ready` answers from the issues table and the
//     wisps come from later jq probes. A merged answer with no wisp in it is
//     the issues-only answer; one with a wisp goes to the shell. At bd-1.0.5
//     compatibility `bd ready --include-ephemeral` merges the tiers itself,
//     in the same default order (see routedReadyTierCommand), so the merged
//     answer is used as is.
func runDefaultWorkQueryInProcessFor(ctx context.Context, store beads.Store, nativeEligible bool, a *config.Agent, envMap map[string]string, topo config.QueryTopology) (string, bool, error) {
	out, handled, err := runDefaultWorkQueryTiers(ctx, store, nativeEligible, a, envMap, topo.Beads.UsesBD105ReadySemantics())
	if errors.Is(err, errWorkQueryNeedsShell) {
		return "", false, nil
	}
	return out, handled, err
}

func runDefaultWorkQueryTiers(ctx context.Context, store beads.Store, nativeEligible bool, a *config.Agent, envMap map[string]string, mergedReady bool) (string, bool, error) {
	if store == nil || a == nil {
		return "", false, nil
	}
	identities, ok := defaultWorkQueryIdentities(envMap)
	if !ok {
		return "", false, nil
	}
	legs := []readywork.Leg{{Store: store}}
	live := beads.LiveFor(store)
	readReady := func(q readywork.Query) ([]readywork.ReadyBead, error) {
		rows, err := readywork.ReadContext(ctx, legs, q)
		if err != nil {
			return nil, err
		}
		if !mergedReady && slices.ContainsFunc(rows, func(r readywork.ReadyBead) bool { return r.Ephemeral }) {
			return nil, errWorkQueryNeedsShell
		}
		return rows, nil
	}
	// $1 and $2 of the shell form, from the same builder.
	target, legacyTarget := a.WorkQueryTargets()
	hasLegacy := legacyTarget != ""

	hasAssigned, err := hasAssignedWorkPresence(live, nativeEligible, identities, hasLegacy)
	if err != nil {
		// Fail-open to full Tier 1 + Tier 2 evaluation if the bounded probe errors.
		hasAssigned = true
	}

	var assignedWorkflowAnchor *readywork.ReadyBead
	if hasAssigned {
		// Tier 1: assigned in_progress (crash recovery), deferring a graph.v2
		// workflow anchor (standardAssignedInProgressWorkQueryScriptDeferringGraphAnchor).
		for _, id := range identities {
			for _, cand := range expandedWorkQueryIdentities(id, hasLegacy) {
				// Two rows are enough to know the shell must decide.
				rows, err := readywork.ReadContext(ctx, legs, assignedInProgressWorkQuery(cand, 2))
				if err != nil {
					return "", true, err
				}
				if len(rows) > 1 {
					return "", true, errWorkQueryNeedsShell
				}
				// With one row the shell's one-row read, its wisp probe and the
				// window read behind a remembered anchor
				// (serveOrdinaryInProgressCandidateScript) all see that row:
				// served when unblocked and not an anchor, remembered when an
				// unblocked anchor.
				if len(rows) == 1 && !isReadyBeadBlocked(rows[0]) {
					if !isGraphWorkflowAnchorReadyBead(rows[0]) {
						return marshalReadyBeadsJSON(rows)
					}
					if assignedWorkflowAnchor == nil {
						anchor := rows[0]
						assignedWorkflowAnchor = &anchor
					}
				}
			}
		}

		// Tier 2: assigned ready work.
		for _, id := range identities {
			for _, cand := range expandedWorkQueryIdentities(id, hasLegacy) {
				rows, err := readReady(readywork.Query{
					Assignee:      cand,
					ExcludeLabels: beadmeta.DispatchHoldLabels,
					Limit:         1,
				})
				if err != nil {
					return "", true, err
				}
				if len(rows) > 0 {
					return marshalReadyBeadsJSON(rows[:1])
				}
			}
		}
	}

	// Origin gate (poolDemandOriginGateScriptWithGraphAnchorFallback): a
	// session whose origin is neither "ephemeral" nor empty continues only when
	// GC_ALIAS is set and equals $1. Values compare raw, as the shell does.
	origin := envMap["GC_SESSION_ORIGIN"]
	alias := envMap["GC_ALIAS"]
	if origin != "" && origin != "ephemeral" {
		if alias == "" || alias != target {
			if assignedWorkflowAnchor != nil {
				return marshalReadyBeadsJSON([]readywork.ReadyBead{*assignedWorkflowAnchor})
			}
			// The shell gate exits 0 printing nothing.
			return "", true, nil
		}
	}

	// probe_assigned_graph_anchor_ready: the ready, unassigned child steps of
	// the remembered anchor routed to each target, oldest first.
	if assignedWorkflowAnchor != nil && assignedWorkflowAnchor.ID != "" {
		rules := config.PoolDemandServeRulesForQuery()
		for _, tgt := range nonEmptyTargets(target, legacyTarget) {
			rows, err := readReady(readywork.Query{
				MetadataFields: []string{
					beadmeta.RootBeadIDMetadataKey + "=" + assignedWorkflowAnchor.ID,
					beadmeta.RoutedToMetadataKey + "=" + tgt,
				},
				Unassigned:    rules.RequireUnassigned,
				ExcludeTypes:  rules.ExcludeTypes,
				ExcludeLabels: rules.ExcludeLabels,
				Sort:          readywork.SortOldest,
				Limit:         config.RoutedReadyClaimWindow,
			})
			if err != nil {
				return "", true, err
			}
			if len(rows) > 0 {
				return marshalReadyBeadsJSON(rows)
			}
		}
		// graphWorkflowAnchorFallbackBeforeFreshPoolScript.
		return marshalReadyBeadsJSON([]readywork.ReadyBead{*assignedWorkflowAnchor})
	}

	// Pool demand (routed ready) for target, then legacyTarget.
	for _, tgt := range nonEmptyTargets(target, legacyTarget) {
		rows, err := probePoolDemandInProcess(readReady, live, tgt, origin == "named")
		if err != nil {
			return "", true, err
		}
		if len(rows) > 0 {
			return marshalReadyBeadsJSON(rows)
		}
	}

	return "[]", true, nil
}

// mailMessageBeadType is the issue type every mail bead carries; the
// crash-recovery reads drop it as the shell's do (bd list's native exclusion,
// the federated read's --exclude-type=message, the wisp probe's jq).
const mailMessageBeadType = "message"

// assignedInProgressWorkQuery is the crash-recovery read for one identity,
// bounded to limit rows (assignedInProgressRead).
func assignedInProgressWorkQuery(cand string, limit int) readywork.Query {
	return readywork.Query{
		Assignee:      cand,
		Status:        readywork.StatusInProgress,
		ExcludeTypes:  []string{mailMessageBeadType},
		ExcludeLabels: beadmeta.DispatchHoldLabels,
		Limit:         limit,
	}
}

// probePoolDemandInProcess is probe_pool_demand for one target. readReady is
// the caller's ready read, which refuses an answer the shell would read
// differently (errWorkQueryNeedsShell).
func probePoolDemandInProcess(readReady func(readywork.Query) ([]readywork.ReadyBead, error), live beads.LiveReader, target string, named bool) ([]readywork.ReadyBead, error) {
	if target == "" {
		return nil, nil
	}
	rules := config.PoolDemandServeRulesForQuery()
	var rows []readywork.ReadyBead
	if named {
		var err error
		rows, err = readReady(readywork.Query{
			MetadataFields: []string{
				beadmeta.RoutedToMetadataKey + "=" + target,
				beadmeta.FormulaContractMetadataKey + "=" + beadmeta.FormulaContractGraphV2,
			},
			Unassigned:    rules.RequireUnassigned,
			ExcludeTypes:  rules.ExcludeTypes,
			ExcludeLabels: rules.ExcludeLabels,
			Limit:         config.RoutedReadyClaimWindow,
		})
		if err != nil {
			return nil, err
		}
		if len(rows) == 0 {
			allRouted, err := readReady(readywork.Query{
				MetadataFields: []string{beadmeta.RoutedToMetadataKey + "=" + target},
				Unassigned:     rules.RequireUnassigned,
				ExcludeTypes:   rules.ExcludeTypes,
				ExcludeLabels:  rules.ExcludeLabels,
			})
			if err != nil {
				return nil, err
			}
			for _, r := range allRouted {
				rootID := r.Metadata[beadmeta.RootBeadIDMetadataKey]
				if rootID == "" || r.Metadata[beadmeta.StepRefMetadataKey] == "" {
					continue
				}
				root, err := live.Get(rootID)
				if err == nil && root.Metadata[beadmeta.FormulaContractMetadataKey] == beadmeta.FormulaContractGraphV2 {
					rows = []readywork.ReadyBead{r}
					break
				}
			}
		}
	} else {
		var err error
		rows, err = readReady(readywork.Query{
			MetadataFields: []string{beadmeta.RoutedToMetadataKey + "=" + target},
			Unassigned:     rules.RequireUnassigned,
			ExcludeTypes:   rules.ExcludeTypes,
			ExcludeLabels:  rules.ExcludeLabels,
			Limit:          config.RoutedReadyClaimWindow,
		})
		if err != nil {
			return nil, err
		}
	}

	preferred := preferExecutablePoolDemand(rows)
	if len(preferred) > 0 {
		return preferred, nil
	}
	if named {
		return nil, nil
	}

	// Legacy gc.run_target migration fallback (bdReadyPoolDemandMigrationShell
	// + poolDemandMigrationFilterJQ): unexpanded workflow roots only, oldest
	// first, first surviving row.
	legacyRows, err := readReady(readywork.Query{
		MetadataFields: []string{
			beadmeta.RunTargetMetadataKey + "=" + target,
			beadmeta.KindMetadataKey + "=" + beadmeta.KindWorkflow,
		},
		Unassigned:    rules.RequireUnassigned,
		ExcludeTypes:  rules.ExcludeTypes,
		ExcludeLabels: rules.ExcludeLabels,
		Sort:          readywork.SortOldest,
		Limit:         config.RoutedReadyClaimWindow,
	})
	if err != nil {
		return nil, err
	}
	for _, r := range legacyRows {
		if r.Metadata[beadmeta.RoutedToMetadataKey] == "" &&
			r.Metadata[beadmeta.WorkflowExpandedMetadataKey] != "true" {
			return []readywork.ReadyBead{r}, nil
		}
	}
	return nil, nil
}

func hasAssignedWorkPresence(live beads.LiveReader, nativeEligible bool, identities []string, hasLegacyTarget bool) (bool, error) {
	if len(identities) == 0 {
		return false, nil
	}
	cands := make([]string, 0, len(identities)*2)
	seen := make(map[string]struct{}, len(identities)*2)
	for _, id := range identities {
		for _, cand := range expandedWorkQueryIdentities(id, hasLegacyTarget) {
			if _, ok := seen[cand]; ok {
				continue
			}
			seen[cand] = struct{}{}
			cands = append(cands, cand)
		}
	}
	if nativeEligible {
		rows, err := live.List(beads.ListQuery{
			Assignees: cands,
			TierMode:  beads.TierBoth,
			AllowScan: true,
		})
		if err != nil {
			return false, err
		}
		for _, b := range rows {
			if b.Type != "message" && b.Status != "closed" {
				return true, nil
			}
		}
		return false, nil
	}
	for _, cand := range cands {
		rows, err := live.List(beads.ListQuery{
			Assignee: cand,
			Limit:    1,
			TierMode: beads.TierIssues,
		})
		if err != nil {
			return false, err
		}
		for _, b := range rows {
			if b.Type != "message" && b.Status != "closed" {
				return true, nil
			}
		}
	}
	for _, status := range []string{"in_progress", "open"} {
		rows, err := live.List(beads.ListQuery{
			Status:    status,
			TierMode:  beads.TierWisps,
			AllowScan: true,
		})
		if err != nil {
			return false, err
		}
		for _, b := range rows {
			if b.Type == "message" {
				continue
			}
			if _, ok := seen[b.Assignee]; ok {
				return true, nil
			}
		}
	}
	return false, nil
}

// defaultWorkQueryIdentities is identityLoopHead's identity list: GC_SESSION_ID,
// GC_SESSION_NAME, GC_ALIAS, skipping an unset one, one made only of ASCII
// whitespace (the shell's [:space:] class) and an exact repeat. ok=false when
// an identity is blank only under strings.TrimSpace's wider class: the shell
// keeps such an identity and reads it as no filter, a case this reader does
// not reproduce, so the caller runs the shell form.
func defaultWorkQueryIdentities(envMap map[string]string) ([]string, bool) {
	var out []string
	for _, key := range []string{"GC_SESSION_ID", "GC_SESSION_NAME", "GC_ALIAS"} {
		val := envMap[key]
		if strings.Trim(val, " \t\n\v\f\r") == "" {
			continue
		}
		if strings.TrimSpace(val) == "" {
			return nil, false
		}
		if !slices.Contains(out, val) {
			out = append(out, val)
		}
	}
	return out, true
}

func expandedWorkQueryIdentities(id string, hasLegacy bool) []string {
	if hasLegacy && strings.HasSuffix(id, "control-dispatcher") {
		return []string{id, strings.TrimSuffix(id, "control-dispatcher") + "workflow-control"}
	}
	return []string{id}
}

func nonEmptyTargets(a, b string) []string {
	if a == "" {
		if b == "" {
			return nil
		}
		return []string{b}
	}
	if b == "" || b == a {
		return []string{a}
	}
	return []string{a, b}
}

// isGraphWorkflowAnchorReadyBead is graphWorkflowAnchorJQPredicate: raw,
// untrimmed metadata equality.
func isGraphWorkflowAnchorReadyBead(b readywork.ReadyBead) bool {
	return b.Metadata[beadmeta.KindMetadataKey] == beadmeta.KindWorkflow &&
		b.Metadata[beadmeta.FormulaContractMetadataKey] == beadmeta.FormulaContractGraphV2
}

// isReadyBeadBlocked reports whether b carries a blocker that is not closed,
// the crash-recovery gate's open-blocker count.
func isReadyBeadBlocked(b readywork.ReadyBead) bool {
	for _, blocker := range b.BlockedBy {
		if !strings.EqualFold(blocker.Status, readywork.StatusClosed) {
			return true
		}
	}
	return false
}

func isExecutableWorkflowTopologyReadyBead(b readywork.ReadyBead) bool {
	kind := strings.TrimSpace(b.Metadata[beadmeta.KindMetadataKey])
	expanded := strings.TrimSpace(b.Metadata[beadmeta.WorkflowExpandedMetadataKey])
	for _, topologyKind := range beadmeta.WorkflowTopologyKinds {
		if kind == topologyKind {
			if topologyKind == beadmeta.KindWorkflow && expanded != "true" {
				continue
			}
			return false
		}
	}
	return true
}

func preferExecutablePoolDemand(rows []readywork.ReadyBead) []readywork.ReadyBead {
	if len(rows) == 0 {
		return nil
	}
	nonAnchor := make([]readywork.ReadyBead, 0, len(rows))
	anchors := make([]readywork.ReadyBead, 0)
	for _, r := range rows {
		if !isExecutableWorkflowTopologyReadyBead(r) {
			continue
		}
		if isGraphWorkflowAnchorReadyBead(r) {
			anchors = append(anchors, r)
		} else {
			nonAnchor = append(nonAnchor, r)
		}
	}
	return append(nonAnchor, anchors...)
}

func marshalReadyBeadsJSON(rows []readywork.ReadyBead) (string, bool, error) {
	if len(rows) == 0 {
		return "[]", true, nil
	}
	data, err := json.Marshal(rows)
	if err != nil {
		return "", true, err
	}
	return string(data), true, nil
}
