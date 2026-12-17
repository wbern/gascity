package main

import (
	"context"
	"database/sql"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gastownhall/gascity/internal/beadmeta"
	"github.com/gastownhall/gascity/internal/beads/contract"
)

// The idle gate (dispatch_control_ready_idle_gate.go) used DOLT_HASHOF_DB() as
// its "nothing changed" signal. That hash moves on every write to the
// database, and on a busy rig most writes cannot change a control-ready
// answer: on GC3's crm rig every hash change sampled over 2.5 minutes came
// from order-tracking wisps (`order:<name>:rig:crm`, ~75/hour) and their
// wisp_events/wisp_labels/local_metadata rows. Those wisps are neither
// assigned nor routed to anyone and sit on no dependency edge, yet each one
// cost the crm dispatcher a full ~0.8s `bd ready` scan: 80% of crm's live
// scans followed such a hash change, and none of them found work.
//
// The control-ready fingerprint narrows the signal to what the answer can
// depend on, and is a superset of it:
//
//   - every base table's DOLT_HASHOF_TABLE(), except the audit/log tables
//     bd's ready path never reads (controlReadyFingerprintIgnoredTables), so
//     issues, dependencies, wisp_dependencies, labels, custom_statuses and
//     any table a future bd adds all still invalidate on any write;
//   - instead of the wisps table hash, a digest of every column of every
//     wisp the scan could select or that sits on a dependency edge, plus a
//     digest of those wisps' wisp_labels rows.
//
// Why a wisp outside that set cannot change the answer: the control scan
// only selects beads that are assigned (to a dispatcher candidate) or carry
// a gc.run_target / gc.routed_to route (controlReadySelectable), and bd
// decides readiness from the bead's own row (status, is_blocked, pinned,
// defer_until) and its dependency edges -- blockers and parents are both
// dependency rows, and a dependency row names both of its ends. An
// unassigned, unrouted wisp with no edge is therefore neither a candidate
// nor an input to one, and a write that makes it one (an assignment, a
// route, a new edge) changes it into the set or changes a hashed table.
//
// Anything the plan cannot prove -- a wisps table without the columns the
// relevance test needs, a dependency table without edge columns, a query
// error -- falls back to DOLT_HASHOF_DB(), exactly the previous behavior.
// Readiness inputs outside the database (defer_until passing, external
// dependencies) keep the gate's controlReadyIdleRescanInterval bound, as
// before.

// controlReadyFingerprintIgnoredTables are written on every bead mutation but
// never read when bd computes ready work or when gc selects from it: event
// journals, comments, and bd's local bookkeeping.
var controlReadyFingerprintIgnoredTables = map[string]bool{
	"events":              true,
	"wisp_events":         true,
	"comments":            true,
	"wisp_comments":       true,
	"interactions":        true,
	"bd_events_journal":   true,
	"bd_events_seq":       true,
	"local_metadata":      true,
	managedDoltProbeTable: true,
}

const (
	controlReadyFingerprintWispTable      = "wisps"
	controlReadyFingerprintWispLabelTable = "wisp_labels"
)

// controlReadyFingerprintDependencyTables are the tables whose rows are
// dependency edges; controlReadyFingerprintEdgeColumns are the columns that
// can name a wisp at either end of one.
var (
	controlReadyFingerprintDependencyTables = []string{"dependencies", "wisp_dependencies"}
	controlReadyFingerprintEdgeColumns      = []string{"issue_id", "depends_on_id", "depends_on_wisp_id"}
)

// controlReadySchema is the shape of one scope database: its base tables and
// each table's columns in ordinal order.
type controlReadySchema struct {
	tables  []string
	columns map[string][]string
}

func (s controlReadySchema) has(table string) bool {
	_, ok := s.columns[table]
	return ok
}

func (s controlReadySchema) hasColumn(table, column string) bool {
	for _, c := range s.columns[table] {
		if c == column {
			return true
		}
	}
	return false
}

// controlReadyFingerprintQuery builds the single SELECT that returns the
// scope's control-ready fingerprint. ok=false means the schema does not admit
// a narrowed fingerprint and the caller must use DOLT_HASHOF_DB().
func controlReadyFingerprintQuery(schema controlReadySchema) (string, bool) {
	if len(schema.tables) == 0 {
		return "", false
	}
	tables := append([]string(nil), schema.tables...)
	sort.Strings(tables)
	for _, table := range tables {
		if !controlReadySafeIdent(table) {
			return "", false
		}
		for _, column := range schema.columns[table] {
			if !controlReadySafeIdent(column) {
				return "", false
			}
		}
	}

	relevance, rowLevel := controlReadyWispRelevance(schema)
	parts := make([]string, 0, len(tables)+2)
	for _, table := range tables {
		if controlReadyFingerprintIgnoredTables[table] {
			continue
		}
		if rowLevel && (table == controlReadyFingerprintWispTable || table == controlReadyFingerprintWispLabelTable) {
			continue
		}
		parts = append(parts, fmt.Sprintf("CONCAT('%s=', COALESCE(DOLT_HASHOF_TABLE('%s'), '-'))", table, table))
	}
	if rowLevel {
		parts = append(parts, fmt.Sprintf("CONCAT('%s=', COALESCE(%s, '-'))",
			controlReadyFingerprintWispTable,
			controlReadyRowDigest(controlReadyFingerprintWispTable, schema.columns[controlReadyFingerprintWispTable], "w", relevance)))
		if schema.has(controlReadyFingerprintWispLabelTable) {
			labelFilter := fmt.Sprintf("l.`issue_id` IN (SELECT w.`id` FROM `%s` w WHERE %s)", controlReadyFingerprintWispTable, relevance)
			parts = append(parts, fmt.Sprintf("CONCAT('%s=', COALESCE(%s, '-'))",
				controlReadyFingerprintWispLabelTable,
				controlReadyRowDigest(controlReadyFingerprintWispLabelTable, schema.columns[controlReadyFingerprintWispLabelTable], "l", labelFilter)))
		}
	}
	if len(parts) == 0 {
		return "", false
	}
	return "SELECT CONCAT_WS('|', " + strings.Join(parts, ", ") + ")", true
}

// controlReadyWispRelevance returns the SQL predicate (over alias w) for "this
// wisp could be selected by a control scan or is on a dependency edge", and
// whether the schema lets the fingerprint hash wisps row-by-row at all. When it
// does not, the wisps table is hashed whole like every other table.
func controlReadyWispRelevance(schema controlReadySchema) (string, bool) {
	wisps := controlReadyFingerprintWispTable
	if !schema.has(wisps) {
		return "", false
	}
	for _, required := range []string{"id", "assignee", "metadata"} {
		if !schema.hasColumn(wisps, required) {
			return "", false
		}
	}
	if schema.has(controlReadyFingerprintWispLabelTable) && !schema.hasColumn(controlReadyFingerprintWispLabelTable, "issue_id") {
		return "", false
	}
	terms := []string{"COALESCE(w.`assignee`, '') <> ''"}
	for _, key := range []string{beadmeta.RunTargetMetadataKey, beadmeta.RoutedToMetadataKey} {
		if !controlReadySafeIdent(key) {
			return "", false
		}
		terms = append(terms, fmt.Sprintf(`JSON_EXTRACT(w.`+"`metadata`"+`, '$."%s"') IS NOT NULL`, key))
	}
	depTables := 0
	for _, table := range controlReadyFingerprintDependencyTables {
		if !schema.has(table) {
			continue
		}
		depTables++
		if !schema.hasColumn(table, "issue_id") {
			return "", false
		}
		edges := 0
		for _, column := range controlReadyFingerprintEdgeColumns {
			if !schema.hasColumn(table, column) {
				continue
			}
			if column != "issue_id" {
				edges++
			}
			terms = append(terms, fmt.Sprintf("w.`id` IN (SELECT `%s` FROM `%s` WHERE `%s` IS NOT NULL)", column, table, column))
		}
		if edges == 0 {
			return "", false
		}
	}
	if depTables == 0 {
		// A bd schema with no dependency tables is not one this proof covers.
		return "", false
	}
	return "(" + strings.Join(terms, " OR ") + ")", true
}

// controlReadyRowDigest renders a scalar subquery digesting every column of
// the rows of table (alias) that match filter: the row count plus a sum and
// an xor of two disjoint 60-bit slices of each row's SHA-256, so the digest is
// independent of row order and any insert, delete or column change moves it.
func controlReadyRowDigest(table string, columns []string, alias, filter string) string {
	cols := make([]string, 0, len(columns))
	for _, c := range columns {
		cols = append(cols, fmt.Sprintf("COALESCE(CAST(%s.`%s` AS CHAR), 0x00)", alias, c))
	}
	return fmt.Sprintf(
		"(SELECT CONCAT(COUNT(*), ':', COALESCE(SUM(CAST(CONV(SUBSTR(h, 1, 15), 16, 10) AS UNSIGNED)), 0), ':', COALESCE(BIT_XOR(CAST(CONV(SUBSTR(h, 16, 15), 16, 10) AS UNSIGNED)), 0)) "+
			"FROM (SELECT SHA2(CONCAT_WS(0x1f, %s), 256) AS h FROM `%s` %s WHERE %s) AS digest_rows)",
		strings.Join(cols, ", "), table, alias, filter)
}

// controlReadySafeIdent admits the identifier shapes bd uses for tables,
// columns and metadata keys, so they can be inlined into the query without
// escaping.
func controlReadySafeIdent(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '_', r == '.':
		default:
			return false
		}
	}
	return true
}

// controlReadyFingerprintPlans caches each target's fingerprint query for
// controlReadyVersionTargetTTL: a schema change (a bd migration) is picked up
// within the same bound the gate's forced rescan already gives, and a query
// that starts failing drops its plan immediately.
var controlReadyFingerprintPlans = struct {
	mu       sync.Mutex
	byTarget map[string]controlReadyFingerprintPlan
}{byTarget: make(map[string]controlReadyFingerprintPlan)}

type controlReadyFingerprintPlan struct {
	query   string
	ok      bool
	builtAt time.Time
}

func controlReadyFingerprintTargetKey(target contract.DoltConnectionTarget) string {
	return strings.Join([]string{target.Socket, target.Host, target.Port, target.Database}, "\x00")
}

func controlReadyFingerprintPlanFor(ctx context.Context, db *sql.DB, target contract.DoltConnectionTarget) (string, bool) {
	key := controlReadyFingerprintTargetKey(target)
	now := controlReadyNow()
	controlReadyFingerprintPlans.mu.Lock()
	plan, cached := controlReadyFingerprintPlans.byTarget[key]
	controlReadyFingerprintPlans.mu.Unlock()
	if cached && now.Sub(plan.builtAt) < controlReadyVersionTargetTTL {
		return plan.query, plan.ok
	}
	schema, err := controlReadyLoadSchema(ctx, db)
	plan = controlReadyFingerprintPlan{builtAt: now}
	if err == nil {
		plan.query, plan.ok = controlReadyFingerprintQuery(schema)
	} else {
		workflowTracef("control-ready fingerprint schema-error db=%s err=%v", target.Database, err)
	}
	controlReadyFingerprintPlans.mu.Lock()
	controlReadyFingerprintPlans.byTarget[key] = plan
	controlReadyFingerprintPlans.mu.Unlock()
	return plan.query, plan.ok
}

func controlReadyForgetFingerprintPlan(target contract.DoltConnectionTarget) {
	controlReadyFingerprintPlans.mu.Lock()
	delete(controlReadyFingerprintPlans.byTarget, controlReadyFingerprintTargetKey(target))
	controlReadyFingerprintPlans.mu.Unlock()
}

func controlReadyLoadSchema(ctx context.Context, db *sql.DB) (controlReadySchema, error) {
	schema := controlReadySchema{columns: make(map[string][]string)}
	rows, err := db.QueryContext(ctx, "SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'")
	if err != nil {
		return schema, fmt.Errorf("listing tables: %w", err)
	}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			_ = rows.Close()
			return schema, fmt.Errorf("scanning table name: %w", err)
		}
		schema.tables = append(schema.tables, name)
		schema.columns[name] = nil
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return schema, fmt.Errorf("listing tables: %w", err)
	}
	rows, err = db.QueryContext(ctx, "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = DATABASE() ORDER BY table_name, ordinal_position")
	if err != nil {
		return schema, fmt.Errorf("listing columns: %w", err)
	}
	defer rows.Close() //nolint:errcheck // read-only cursor
	for rows.Next() {
		var table, column string
		if err := rows.Scan(&table, &column); err != nil {
			return schema, fmt.Errorf("scanning column: %w", err)
		}
		if _, base := schema.columns[table]; base {
			schema.columns[table] = append(schema.columns[table], column)
		}
	}
	return schema, rows.Err()
}

// controlReadyReadFingerprint returns the narrowed fingerprint, or ok=false
// when the caller must fall back to DOLT_HASHOF_DB().
func controlReadyReadFingerprint(ctx context.Context, db *sql.DB, target contract.DoltConnectionTarget) (string, bool) {
	query, ok := controlReadyFingerprintPlanFor(ctx, db, target)
	if !ok {
		return "", false
	}
	var fingerprint sql.NullString
	if err := db.QueryRowContext(ctx, query).Scan(&fingerprint); err != nil || strings.TrimSpace(fingerprint.String) == "" {
		workflowTracef("control-ready fingerprint query-error db=%s err=%v", target.Database, err)
		controlReadyForgetFingerprintPlan(target)
		return "", false
	}
	return fingerprint.String, true
}
