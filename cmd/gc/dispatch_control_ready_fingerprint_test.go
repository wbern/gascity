package main

import (
	"strings"
	"testing"
)

// bdShapedSchema mirrors the table/column shape of a bd 1.x scope database
// (as read from GC3's crm rig), trimmed to the columns the fingerprint plan
// looks at plus a few it must carry through untouched.
func bdShapedSchema() controlReadySchema {
	columns := map[string][]string{
		"issues":               {"id", "status", "assignee", "metadata", "is_blocked", "defer_until"},
		"dependencies":         {"id", "issue_id", "type", "depends_on_issue_id", "depends_on_wisp_id", "depends_on_external"},
		"wisp_dependencies":    {"id", "issue_id", "depends_on_issue_id", "depends_on_wisp_id", "depends_on_external", "type"},
		"labels":               {"issue_id", "label"},
		"wisps":                {"id", "status", "assignee", "metadata", "is_blocked", "defer_until", "updated_at"},
		"wisp_labels":          {"issue_id", "label"},
		"wisp_events":          {"id", "issue_id", "event_type"},
		"events":               {"id", "issue_id", "event_type"},
		"local_metadata":       {"key", "value"},
		"bd_events_journal":    {"seq", "payload"},
		"custom_statuses":      {"name", "category"},
		"__gc_read_only_probe": {"k"},
	}
	schema := controlReadySchema{columns: columns}
	for table := range columns {
		schema.tables = append(schema.tables, table)
	}
	return schema
}

func TestControlReadyFingerprintQueryNarrowsWispsAndSkipsLogTables(t *testing.T) {
	query, ok := controlReadyFingerprintQuery(bdShapedSchema())
	if !ok {
		t.Fatal("a bd-shaped schema must admit the narrowed fingerprint")
	}
	for _, hashed := range []string{"issues", "dependencies", "wisp_dependencies", "labels", "custom_statuses"} {
		if !strings.Contains(query, "DOLT_HASHOF_TABLE('"+hashed+"')") {
			t.Errorf("readiness table %q is not hashed:\n%s", hashed, query)
		}
	}
	for _, skipped := range []string{"wisps", "wisp_labels", "wisp_events", "events", "local_metadata", "bd_events_journal", "__gc_read_only_probe"} {
		if strings.Contains(query, "DOLT_HASHOF_TABLE('"+skipped+"')") {
			t.Errorf("table %q must not be whole-table hashed:\n%s", skipped, query)
		}
	}
	// The wisp relevance test: assigned, routed, or on either end of an edge
	// in either dependency table.
	for _, term := range []string{
		"COALESCE(w.`assignee`, '') <> ''",
		`'$."gc.routed_to"'`,
		`'$."gc.run_target"'`,
		"SELECT `issue_id` FROM `dependencies`",
		"SELECT `depends_on_wisp_id` FROM `dependencies`",
		"SELECT `issue_id` FROM `wisp_dependencies`",
		"SELECT `depends_on_wisp_id` FROM `wisp_dependencies`",
		"FROM `wisp_labels` l WHERE l.`issue_id` IN",
	} {
		if !strings.Contains(query, term) {
			t.Errorf("fingerprint query lacks %q:\n%s", term, query)
		}
	}
	// Every wisp column is digested, not a chosen subset.
	for _, column := range bdShapedSchema().columns["wisps"] {
		if !strings.Contains(query, "w.`"+column+"`") {
			t.Errorf("wisp column %q is not digested", column)
		}
	}
}

func TestControlReadyFingerprintQueryIsDeterministic(t *testing.T) {
	first, _ := controlReadyFingerprintQuery(bdShapedSchema())
	for i := 0; i < 20; i++ {
		next, _ := controlReadyFingerprintQuery(bdShapedSchema())
		if next != first {
			t.Fatal("the fingerprint query depends on map/table order")
		}
	}
}

func TestControlReadyFingerprintQueryHashesUnknownTables(t *testing.T) {
	schema := bdShapedSchema()
	schema.tables = append(schema.tables, "some_future_bd_table")
	schema.columns["some_future_bd_table"] = []string{"id"}
	query, ok := controlReadyFingerprintQuery(schema)
	if !ok || !strings.Contains(query, "DOLT_HASHOF_TABLE('some_future_bd_table')") {
		t.Fatalf("a table the plan does not know must still invalidate the gate: ok=%t\n%s", ok, query)
	}
}

func TestControlReadyFingerprintQueryHashesWispsWholeWhenRelevanceIsUnprovable(t *testing.T) {
	cases := map[string]func(controlReadySchema){
		"wisps without assignee": func(s controlReadySchema) { s.columns["wisps"] = []string{"id", "status", "metadata"} },
		"wisps without metadata": func(s controlReadySchema) { s.columns["wisps"] = []string{"id", "status", "assignee"} },
		"dependency table without edge columns": func(s controlReadySchema) {
			s.columns["wisp_dependencies"] = []string{"id", "issue_id", "type"}
		},
		"dependency table without issue_id": func(s controlReadySchema) {
			s.columns["dependencies"] = []string{"id", "depends_on_wisp_id"}
		},
		"wisp_labels without issue_id": func(s controlReadySchema) { s.columns["wisp_labels"] = []string{"label"} },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			schema := bdShapedSchema()
			mutate(schema)
			query, ok := controlReadyFingerprintQuery(schema)
			if !ok {
				t.Fatal("expected a whole-table fingerprint, got none")
			}
			if !strings.Contains(query, "DOLT_HASHOF_TABLE('wisps')") || !strings.Contains(query, "DOLT_HASHOF_TABLE('wisp_labels')") {
				t.Fatalf("unprovable relevance must hash wisps and wisp_labels whole:\n%s", query)
			}
			if strings.Contains(query, "SHA2(") {
				t.Fatalf("unprovable relevance must not digest a wisp subset:\n%s", query)
			}
		})
	}
}

func TestControlReadyFingerprintQueryWithoutDependencyTablesHashesWispsWhole(t *testing.T) {
	schema := bdShapedSchema()
	for _, table := range []string{"dependencies", "wisp_dependencies"} {
		delete(schema.columns, table)
		for i, name := range schema.tables {
			if name == table {
				schema.tables = append(schema.tables[:i], schema.tables[i+1:]...)
				break
			}
		}
	}
	query, ok := controlReadyFingerprintQuery(schema)
	if !ok || !strings.Contains(query, "DOLT_HASHOF_TABLE('wisps')") {
		t.Fatalf("no dependency tables: wisps must be hashed whole: ok=%t\n%s", ok, query)
	}
}

func TestControlReadyFingerprintQueryRefusesUnsafeIdentifiers(t *testing.T) {
	for _, bad := range []string{"weird`table", "it's", "a b", ""} {
		schema := bdShapedSchema()
		schema.tables = append(schema.tables, bad)
		schema.columns[bad] = []string{"id"}
		if query, ok := controlReadyFingerprintQuery(schema); ok {
			t.Errorf("table %q: expected the DOLT_HASHOF_DB fallback, got\n%s", bad, query)
		}
	}
	schema := bdShapedSchema()
	schema.columns["wisps"] = append(schema.columns["wisps"], "bad`col")
	if _, ok := controlReadyFingerprintQuery(schema); ok {
		t.Error("an unsafe column name must fall back to DOLT_HASHOF_DB")
	}
}

func TestControlReadyFingerprintQueryEmptySchemaFallsBack(t *testing.T) {
	if _, ok := controlReadyFingerprintQuery(controlReadySchema{}); ok {
		t.Fatal("an empty schema must fall back to DOLT_HASHOF_DB")
	}
}
