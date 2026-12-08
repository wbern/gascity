package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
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
		out, handled, runErr := runDefaultWorkQueryInProcess(ctx, result.Store, result.Diagnostic.NativeStoreEligible, a, envMap)
		if !handled {
			return fallback(command, dir, env)
		}
		return out, runErr
	}
}

func runDefaultWorkQueryInProcess(ctx context.Context, store beads.Store, nativeEligible bool, a *config.Agent, envMap map[string]string) (string, bool, error) {
	if store == nil || a == nil {
		return "", false, nil
	}
	legs := []readywork.Leg{{Store: store}}
	live := beads.LiveFor(store)
	identities := defaultWorkQueryIdentities(envMap)
	target := agentPoolDemandTarget(a)
	legacyTarget := legacyWorkflowControlTarget(target)

	hasAssigned, err := hasAssignedWorkPresence(live, nativeEligible, identities, legacyTarget != "")
	if err != nil {
		// Fail-open to full Tier 1 + Tier 2 evaluation if the bounded probe errors.
		hasAssigned = true
	}

	var assignedWorkflowAnchor *readywork.ReadyBead
	if hasAssigned {
		// Tier 1: assigned in_progress (crash recovery), deferring graph.v2 workflow anchor.
		for _, id := range identities {
			for _, cand := range expandedWorkQueryIdentities(id, legacyTarget != "") {
				rows, err := readywork.ReadUntilUnblocked(ctx, legs, readywork.Query{
					Assignee:         cand,
					Status:           readywork.StatusInProgress,
					ExcludeLabels:    beadmeta.DispatchHoldLabels,
				})
				if err != nil {
					return "", true, err
				}
				if len(rows) > 0 && !isReadyBeadBlocked(rows[0]) {
					if isGraphWorkflowAnchorReadyBead(rows[0]) {
						if assignedWorkflowAnchor == nil {
							anchor := rows[0]
							assignedWorkflowAnchor = &anchor
						}
						// Check for a non-anchor in_progress candidate for this identity.
						allInProg, err := readywork.ReadContext(ctx, legs, readywork.Query{
							Assignee:         cand,
							Status:           readywork.StatusInProgress,
							ExcludeLabels:    beadmeta.DispatchHoldLabels,
								})
						if err != nil {
							return "", true, err
						}
						for _, r := range allInProg {
							if !isGraphWorkflowAnchorReadyBead(r) && !isReadyBeadBlocked(r) {
								return marshalReadyBeadsJSON([]readywork.ReadyBead{r})
							}
						}
					} else {
						return marshalReadyBeadsJSON([]readywork.ReadyBead{rows[0]})
					}
				}
			}
		}

		// Tier 2: assigned ready work.
		for _, id := range identities {
			for _, cand := range expandedWorkQueryIdentities(id, legacyTarget != "") {
				rows, err := readywork.ReadContext(ctx, legs, readywork.Query{
					Assignee:         cand,
					ExcludeLabels:    beadmeta.DispatchHoldLabels,
					Limit:            1,
				})
				if err != nil {
					return "", true, err
				}
				if len(rows) > 0 {
					return marshalReadyBeadsJSON([]readywork.ReadyBead{rows[0]})
				}
			}
		}
	}

	// Tier 3 origin gate: non-ephemeral sessions only proceed if GC_ALIAS matches target.
	origin := strings.TrimSpace(envMap["GC_SESSION_ORIGIN"])
	alias := strings.TrimSpace(envMap["GC_ALIAS"])
	if origin != "" && origin != "ephemeral" {
		if alias == "" || (alias != target && (legacyTarget == "" || alias != legacyTarget)) {
			if assignedWorkflowAnchor != nil {
				return marshalReadyBeadsJSON([]readywork.ReadyBead{*assignedWorkflowAnchor})
			}
			return "[]", true, nil
		}
	}

	// Assigned graph.v2 workflow anchor ready probe before general pool demand.
	for _, tgt := range nonEmptyTargets(target, legacyTarget) {
		rows, err := readywork.ReadContext(ctx, legs, readywork.Query{
			Assignee: tgt,
			MetadataFields: []string{
				beadmeta.KindMetadataKey + "=" + beadmeta.KindWorkflow,
				beadmeta.FormulaContractMetadataKey + "=" + beadmeta.FormulaContractGraphV2,
			},
			ExcludeLabels:    beadmeta.DispatchHoldLabels,
			Limit:            1,
		})
		if err != nil {
			return "", true, err
		}
		if len(rows) > 0 {
			return marshalReadyBeadsJSON([]readywork.ReadyBead{rows[0]})
		}
	}

	if assignedWorkflowAnchor != nil {
		return marshalReadyBeadsJSON([]readywork.ReadyBead{*assignedWorkflowAnchor})
	}

	// Pool demand (routed ready) for target, then legacyTarget.
	for _, tgt := range nonEmptyTargets(target, legacyTarget) {
		rows, err := probePoolDemandInProcess(ctx, legs, live, tgt, origin == "named")
		if err != nil {
			return "", true, err
		}
		if len(rows) > 0 {
			return marshalReadyBeadsJSON(rows)
		}
	}

	return "[]", true, nil
}

func probePoolDemandInProcess(ctx context.Context, legs []readywork.Leg, live beads.LiveReader, target string, named bool) ([]readywork.ReadyBead, error) {
	rules := config.PoolDemandServeRulesForQuery()
	var rows []readywork.ReadyBead
	if named {
		var err error
		rows, err = readywork.ReadContext(ctx, legs, readywork.Query{
			MetadataFields: []string{
				beadmeta.RoutedToMetadataKey + "=" + target,
				beadmeta.FormulaContractMetadataKey + "=" + beadmeta.FormulaContractGraphV2,
			},
			Unassigned:       rules.RequireUnassigned,
			ExcludeTypes:     rules.ExcludeTypes,
			ExcludeLabels:    rules.ExcludeLabels,
			Limit:            config.RoutedReadyClaimWindow,
		})
		if err != nil {
			return nil, err
		}
		if len(rows) == 0 {
			allRouted, err := readywork.ReadContext(ctx, legs, readywork.Query{
				MetadataFields:   []string{beadmeta.RoutedToMetadataKey + "=" + target},
				Unassigned:       rules.RequireUnassigned,
				ExcludeTypes:     rules.ExcludeTypes,
				ExcludeLabels:    rules.ExcludeLabels,
				})
			if err != nil {
				return nil, err
			}
			for _, r := range allRouted {
				rootID := strings.TrimSpace(r.Metadata[beadmeta.RootBeadIDMetadataKey])
				stepRef := strings.TrimSpace(r.Metadata[beadmeta.StepRefMetadataKey])
				if rootID == "" || stepRef == "" {
					continue
				}
				root, err := live.Get(rootID)
				if err == nil && strings.TrimSpace(root.Metadata[beadmeta.FormulaContractMetadataKey]) == beadmeta.FormulaContractGraphV2 {
					rows = []readywork.ReadyBead{r}
					break
				}
			}
		}
	} else {
		var err error
		rows, err = readywork.ReadContext(ctx, legs, readywork.Query{
			MetadataFields:   []string{beadmeta.RoutedToMetadataKey + "=" + target},
			Unassigned:       rules.RequireUnassigned,
			ExcludeTypes:     rules.ExcludeTypes,
			ExcludeLabels:    rules.ExcludeLabels,
			Limit:            config.RoutedReadyClaimWindow,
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

	// Legacy gc.run_target migration fallback.
	legacyRows, err := readywork.ReadContext(ctx, legs, readywork.Query{
		MetadataFields:   []string{beadmeta.RunTargetMetadataKey + "=" + target},
		Unassigned:       rules.RequireUnassigned,
		ExcludeTypes:     rules.ExcludeTypes,
		ExcludeLabels:  rules.ExcludeLabels,
		Limit:          config.RoutedReadyClaimWindow,
	})
	if err != nil {
		return nil, err
	}
	for _, r := range legacyRows {
		if strings.TrimSpace(r.Metadata[beadmeta.RoutedToMetadataKey]) == "" &&
			strings.TrimSpace(r.Metadata[beadmeta.WorkflowExpandedMetadataKey]) != "true" {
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

func defaultWorkQueryIdentities(envMap map[string]string) []string {
	var out []string
	for _, key := range []string{"GC_SESSION_ID", "GC_SESSION_NAME", "GC_ALIAS"} {
		val := envMap[key]
		if strings.TrimSpace(val) == "" {
			continue
		}
		dup := false
		for _, existing := range out {
			if existing == val {
				dup = true
				break
			}
		}
		if !dup {
			out = append(out, val)
		}
	}
	return out
}

func expandedWorkQueryIdentities(id string, hasLegacy bool) []string {
	if hasLegacy && strings.HasSuffix(id, "control-dispatcher") {
		return []string{id, strings.TrimSuffix(id, "control-dispatcher") + "workflow-control"}
	}
	return []string{id}
}

func agentPoolDemandTarget(a *config.Agent) string {
	return a.QualifiedName()
}

func legacyWorkflowControlTarget(target string) string {
	if strings.HasSuffix(target, "control-dispatcher") {
		return strings.TrimSuffix(target, "control-dispatcher") + "workflow-control"
	}
	return ""
}

func nonEmptyTargets(a, b string) []string {
	if b == "" || b == a {
		return []string{a}
	}
	return []string{a, b}
}

func isGraphWorkflowAnchorReadyBead(b readywork.ReadyBead) bool {
	return strings.TrimSpace(b.Metadata[beadmeta.KindMetadataKey]) == beadmeta.KindWorkflow &&
		strings.TrimSpace(b.Metadata[beadmeta.FormulaContractMetadataKey]) == beadmeta.FormulaContractGraphV2
}

func isReadyBeadBlocked(b readywork.ReadyBead) bool {
	return len(b.BlockedBy) > 0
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
