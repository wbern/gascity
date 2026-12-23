package session

import (
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/beads/beadstest"
)

// TestExactMetadataSessionCandidatesInfoMatchesRawProjection pins the new
// Info-projecting sibling: for every filter set it returns exactly
// InfoFromPersistedBead of each ExactMetadataSessionCandidates result, in the
// same order — the codec is applied once at this edge and nothing else changes.
// The fixture covers a match, a non-session non-match (dropped by both), and a
// closed row (included only when includeClosed is set), so the order + membership
// equivalence is load-bearing.
func TestExactMetadataSessionCandidatesInfoMatchesRawProjection(t *testing.T) {
	store := beads.NewMemStore()
	openMatch, err := store.Create(beads.Bead{
		Type:   BeadType,
		Labels: []string{LabelSession},
		Metadata: map[string]string{
			"session_name":        "sky",
			"alias":               "sky-alias",
			"state":               "active",
			"continuity_eligible": "true",
		},
	})
	if err != nil {
		t.Fatalf("Create(open match): %v", err)
	}
	if _, err := store.Create(beads.Bead{
		Type:     "task", // non-session: excluded by IsSessionBeadOrRepairable
		Metadata: map[string]string{"session_name": "sky"},
	}); err != nil {
		t.Fatalf("Create(task): %v", err)
	}
	closedMatch, err := store.Create(beads.Bead{
		Type:     BeadType,
		Labels:   []string{LabelSession},
		Metadata: map[string]string{"session_name": "sky"},
	})
	if err != nil {
		t.Fatalf("Create(closed match): %v", err)
	}
	if err := store.Close(closedMatch.ID); err != nil {
		t.Fatalf("Close(%s): %v", closedMatch.ID, err)
	}

	for _, includeClosed := range []bool{false, true} {
		filter := map[string]string{"session_name": "sky"}
		raw, err := ExactMetadataSessionCandidates(beadstest.Sessions(store), includeClosed, filter)
		if err != nil {
			t.Fatalf("ExactMetadataSessionCandidates(includeClosed=%v): %v", includeClosed, err)
		}
		infos, err := ExactMetadataSessionCandidatesInfo(beadstest.Sessions(store), includeClosed, filter)
		if err != nil {
			t.Fatalf("ExactMetadataSessionCandidatesInfo(includeClosed=%v): %v", includeClosed, err)
		}
		if len(infos) != len(raw) {
			t.Fatalf("includeClosed=%v: len(infos)=%d len(raw)=%d", includeClosed, len(infos), len(raw))
		}
		for i := range raw {
			if !reflect.DeepEqual(infos[i], infoFromPersistedBead(raw[i])) {
				t.Errorf("includeClosed=%v: infos[%d] (id %q) != infoFromPersistedBead(raw[%d] id %q)", includeClosed, i, infos[i].ID, i, raw[i].ID)
			}
		}
	}

	// Membership sanity: the open match is always present; the closed match only
	// appears with includeClosed; the task bead never appears.
	openOnly, _ := ExactMetadataSessionCandidatesInfo(beadstest.Sessions(store), false, map[string]string{"session_name": "sky"})
	if len(openOnly) != 1 || openOnly[0].ID != openMatch.ID {
		t.Fatalf("includeClosed=false: got %d infos, want only open %s", len(openOnly), openMatch.ID)
	}
	withClosed, _ := ExactMetadataSessionCandidatesInfo(beadstest.Sessions(store), true, map[string]string{"session_name": "sky"})
	if len(withClosed) != 2 {
		t.Fatalf("includeClosed=true: got %d infos, want open + closed", len(withClosed))
	}
}

func TestExactMetadataSessionCandidatesDeduplicatesAndFiltersSessions(t *testing.T) {
	store := beads.NewMemStore()
	sessionBead, err := store.Create(beads.Bead{
		Type:   BeadType,
		Labels: []string{LabelSession},
		Metadata: map[string]string{
			"session_name": "sky",
			"alias":        "sky",
		},
	})
	if err != nil {
		t.Fatalf("Create(session): %v", err)
	}
	if _, err := store.Create(beads.Bead{
		Type: "task",
		Metadata: map[string]string{
			"session_name": "sky",
		},
	}); err != nil {
		t.Fatalf("Create(task): %v", err)
	}

	candidates, err := ExactMetadataSessionCandidates(beadstest.Sessions(store), false,
		map[string]string{"session_name": "sky"},
		map[string]string{"alias": "sky"},
		map[string]string{"session_name": ""},
		map[string]string{"": "sky"},
		map[string]string{"session_name": "sky", "alias": "sky"},
	)
	if err != nil {
		t.Fatalf("ExactMetadataSessionCandidates: %v", err)
	}
	if len(candidates) != 1 || candidates[0].ID != sessionBead.ID {
		t.Fatalf("candidates = %#v, want only %s", candidates, sessionBead.ID)
	}
}

func TestExactMetadataSessionCandidatesWithStatusReturnsOnlyStatus(t *testing.T) {
	store := beads.NewMemStore()
	open, err := store.Create(beads.Bead{
		Type:   BeadType,
		Labels: []string{LabelSession},
		Metadata: map[string]string{
			"session_name": "sky",
		},
	})
	if err != nil {
		t.Fatalf("Create(open): %v", err)
	}
	closed, err := store.Create(beads.Bead{
		Type:   BeadType,
		Labels: []string{LabelSession},
		Metadata: map[string]string{
			"session_name": "sky",
		},
	})
	if err != nil {
		t.Fatalf("Create(closed): %v", err)
	}
	if err := store.Close(closed.ID); err != nil {
		t.Fatalf("Close(%s): %v", closed.ID, err)
	}

	candidates, err := ExactMetadataSessionCandidatesWithStatus(beadstest.Sessions(store), "closed",
		map[string]string{"session_name": "sky"},
	)
	if err != nil {
		t.Fatalf("ExactMetadataSessionCandidatesWithStatus: %v", err)
	}
	if len(candidates) != 1 || candidates[0].ID != closed.ID {
		t.Fatalf("candidates = %#v, want closed %s and not open %s", candidates, closed.ID, open.ID)
	}
}

// listCountingSessionStore records store.List calls so the tests below can
// pin how many reads, and which kinds, a session-name check costs.
type listCountingSessionStore struct {
	beads.Store
	queries []beads.ListQuery
}

func (s *listCountingSessionStore) List(q beads.ListQuery) ([]beads.Bead, error) {
	s.queries = append(s.queries, q)
	return s.Store.List(q)
}

// metadataScans counts the per-field metadata queries (full scans of issue
// metadata on bd/Dolt) and closedSessionScans the broad type/label reads over
// closed session history.
func (s *listCountingSessionStore) metadataScans() int {
	n := 0
	for _, q := range s.queries {
		if len(q.Metadata) > 0 {
			n++
		}
	}
	return n
}

func (s *listCountingSessionStore) closedSessionScans() int {
	n := 0
	for _, q := range s.queries {
		if len(q.Metadata) == 0 && q.IncludeClosed && (q.Type == BeadType || q.Label == LabelSession) {
			n++
		}
	}
	return n
}

// sessionNameFieldFixture builds one store holding a session bead per
// identity field, open and closed, plus non-session and repairable rows, so
// the per-field and one-read lookups can be compared row for row.
func sessionNameFieldFixture(t *testing.T) beads.Store {
	t.Helper()
	store := beads.NewMemStore()
	create := func(b beads.Bead, closed bool) {
		t.Helper()
		created, err := store.Create(b)
		if err != nil {
			t.Fatalf("Create: %v", err)
		}
		if closed {
			if err := store.Close(created.ID); err != nil {
				t.Fatalf("Close(%s): %v", created.ID, err)
			}
		}
	}
	session := func(meta map[string]string) beads.Bead {
		return beads.Bead{Type: BeadType, Labels: []string{LabelSession}, Metadata: meta}
	}
	for _, closed := range []bool{false, true} {
		for _, field := range []string{"session_name", "alias", "agent_name", "template", "common_name"} {
			create(session(map[string]string{field: "sky"}), closed)
		}
		// One bead matching several fields: listed once, under its first field.
		create(session(map[string]string{"common_name": "sky", "alias": "sky", "session_name": "other"}), closed)
		// Whitespace in the stored value does not match: the store compares exactly.
		create(session(map[string]string{"session_name": " sky "}), closed)
		// Non-session rows never become candidates.
		create(beads.Bead{Type: "task", Metadata: map[string]string{"session_name": "sky"}}, closed)
		create(beads.Bead{Type: "task", Labels: []string{LabelSession}, Metadata: map[string]string{"alias": "sky"}}, closed)
		// A session bead that lost its gc:session label still counts.
		create(beads.Bead{Type: BeadType, Metadata: map[string]string{"template": "sky"}}, closed)
		// Unrelated session.
		create(session(map[string]string{"session_name": "cloud", "alias": "cloud"}), closed)
	}
	// A repairable bead (empty type, gc:session label), created last so its
	// position is the same in both lookups.
	// MemStore.Create defaults an empty Type to "task", so clear it afterwards.
	repairable, err := store.Create(beads.Bead{Title: "repairable", Labels: []string{LabelSession}, Metadata: map[string]string{"agent_name": "sky"}})
	if err != nil {
		t.Fatalf("Create(repairable): %v", err)
	}
	empty := ""
	if err := store.Update(repairable.ID, beads.UpdateOpts{Type: &empty}); err != nil {
		t.Fatalf("clear type on repairable bead: %v", err)
	}
	return store
}

func sessionNameFieldFilters(value string) []map[string]string {
	return []map[string]string{
		{"session_name": value},
		{"alias": value},
		{"agent_name": value},
		{"template": value},
		{"common_name": value},
	}
}

func candidateIDs(items []beads.Bead) []string {
	ids := make([]string, 0, len(items))
	for _, b := range items {
		ids = append(ids, b.ID+":"+b.Type+":"+b.Status)
	}
	return ids
}

// TestExactMetadataSessionCandidatesOneReadMatchesPerFieldQueries is the
// equivalence oracle for the one-read lookup: over the same store it returns
// the same rows, in the same order, with the same type repair, as the
// per-field queries it replaces — with and without closed beads, including
// duplicate and malformed filters.
func TestExactMetadataSessionCandidatesOneReadMatchesPerFieldQueries(t *testing.T) {
	for _, includeClosed := range []bool{false, true} {
		filters := append(sessionNameFieldFilters("sky"),
			map[string]string{"alias": "sky"},
			map[string]string{"alias": ""},
			map[string]string{"": "sky"},
			map[string]string{"alias": "sky", "agent_name": "sky"},
		)
		perField, err := ExactMetadataSessionCandidates(beadstest.Sessions(sessionNameFieldFixture(t)), includeClosed, filters...)
		if err != nil {
			t.Fatalf("ExactMetadataSessionCandidates(includeClosed=%v): %v", includeClosed, err)
		}
		oneReadStore := sessionNameFieldFixture(t)
		oneRead, err := exactMetadataSessionCandidatesOneRead(beadstest.Sessions(oneReadStore), includeClosed, filters...)
		if err != nil {
			t.Fatalf("exactMetadataSessionCandidatesOneRead(includeClosed=%v): %v", includeClosed, err)
		}
		if got, want := candidateIDs(oneRead), candidateIDs(perField); !reflect.DeepEqual(got, want) {
			t.Fatalf("includeClosed=%v:\n one read  = %v\n per field = %v", includeClosed, got, want)
		}
		wantRows := 8 // five single-field beads + multi-field + unlabeled + repairable
		if includeClosed {
			wantRows = 15
		}
		if len(oneRead) != wantRows {
			t.Fatalf("includeClosed=%v: %d candidates, want %d: %v", includeClosed, len(oneRead), wantRows, candidateIDs(oneRead))
		}
		// The repairable bead was persisted as a session, as before.
		var repaired beads.Bead
		for _, b := range oneRead {
			if b.Title == "repairable" {
				repaired = b
			}
		}
		if repaired.ID == "" || repaired.Type != BeadType {
			t.Fatalf("includeClosed=%v: repairable candidate = %+v, want returned with type %q", includeClosed, repaired, BeadType)
		}
		stored, err := oneReadStore.Get(repaired.ID)
		if err != nil {
			t.Fatalf("Get(%s): %v", repaired.ID, err)
		}
		if stored.Type != BeadType {
			t.Fatalf("repairable bead %s stored type = %q, want %q", repaired.ID, stored.Type, BeadType)
		}
	}
}

func TestExactMetadataSessionCandidatesOneReadSkipsReadWithoutUsableFilter(t *testing.T) {
	store := &listCountingSessionStore{Store: sessionNameFieldFixture(t)}
	got, err := exactMetadataSessionCandidatesOneRead(beadstest.Sessions(store), true,
		map[string]string{"alias": " "}, map[string]string{"": "sky"})
	if err != nil || len(got) != 0 {
		t.Fatalf("got %v, %v; want no candidates", candidateIDs(got), err)
	}
	if len(store.queries) != 0 {
		t.Fatalf("store.List calls = %d, want 0", len(store.queries))
	}
}

// TestSessionNameChecksReadSessionsOnce pins the read cost of the name and
// alias checks. Each used to issue one metadata query per identity field
// (five for names, three for aliases), every one a full scan of issue
// metadata on bd/Dolt, the name checks closed beads included. Now the open
// session beads are read once (the type+label union, two indexed
// store.List calls) and only the session_name check that needs closed
// history keeps its own targeted query. No check reads the closed session
// history wholesale.
func TestSessionNameChecksReadSessionsOnce(t *testing.T) {
	cases := []struct {
		name          string
		check         func(beads.SessionStore)
		metadataScans int
	}{
		{"ensureSessionNameAvailableForSelfAndOwner", func(s beads.SessionStore) {
			_ = ensureSessionNameAvailableForSelfAndOwner(s, "free", "", "")
		}, 1},
		{"noLiveSessionNameCollisions", func(s beads.SessionStore) {
			_ = noLiveSessionNameCollisions(s, "free", "", "")
		}, 0},
		{"ensureSessionAliasAvailable", func(s beads.SessionStore) {
			_ = ensureSessionAliasAvailable(s, nil, "free", "", "")
		}, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := &listCountingSessionStore{Store: sessionNameFieldFixture(t)}
			tc.check(beadstest.Sessions(store))
			if got := store.metadataScans(); got != tc.metadataScans {
				t.Errorf("metadata queries = %d, want %d: %+v", got, tc.metadataScans, store.queries)
			}
			if got, want := len(store.queries), tc.metadataScans+2; got != want {
				t.Errorf("store.List calls = %d, want %d (one open type+label session read): %+v", got, want, store.queries)
			}
			if got := store.closedSessionScans(); got != 0 {
				t.Errorf("broad closed session reads = %d, want 0: %+v", got, store.queries)
			}
		})
	}
}

// TestSessionNameHolderCandidatesMatchesPerFieldQueries pins the row set the
// name check judges against the five closed-inclusive per-field queries it
// replaces: identical except for closed beads matched only through a field
// other than session_name, which that check always skips.
func TestSessionNameHolderCandidatesMatchesPerFieldQueries(t *testing.T) {
	perField, err := ExactMetadataSessionCandidates(beadstest.Sessions(sessionNameFieldFixture(t)), true, sessionNameFieldFilters("sky")...)
	if err != nil {
		t.Fatalf("ExactMetadataSessionCandidates: %v", err)
	}
	var want []beads.Bead
	for _, b := range perField {
		if b.Status == "closed" && b.Metadata["session_name"] != "sky" {
			continue
		}
		want = append(want, b)
	}
	got, err := sessionNameHolderCandidates(beadstest.Sessions(sessionNameFieldFixture(t)), "sky")
	if err != nil {
		t.Fatalf("sessionNameHolderCandidates: %v", err)
	}
	if !reflect.DeepEqual(candidateIDs(got), candidateIDs(want)) {
		t.Fatalf("holder candidates:\n got  = %v\n want = %v", candidateIDs(got), candidateIDs(want))
	}
	closedHolders := 0
	for _, b := range got {
		if b.Status == "closed" {
			closedHolders++
		}
	}
	if closedHolders != 1 {
		t.Fatalf("closed session_name holders = %d, want 1: %v", closedHolders, candidateIDs(got))
	}
}

// TestSessionNameAvailabilityPerField pins the collision verdict for each
// identity field, open and closed: a session_name is a permanent identity
// (closed holders still block), every other field blocks only while live.
func TestSessionNameAvailabilityPerField(t *testing.T) {
	for _, field := range []string{"session_name", "alias", "agent_name", "template", "common_name"} {
		for _, closed := range []bool{false, true} {
			store := beads.NewMemStore()
			holder, err := store.Create(beads.Bead{
				Type:     BeadType,
				Labels:   []string{LabelSession},
				Metadata: map[string]string{field: "sky"},
			})
			if err != nil {
				t.Fatalf("Create: %v", err)
			}
			if closed {
				if err := store.Close(holder.ID); err != nil {
					t.Fatalf("Close: %v", err)
				}
			}
			sessions := beadstest.Sessions(store)
			err = ensureSessionNameAvailableForSelfAndOwner(sessions, "sky", "", "")
			wantBlocked := !closed || field == "session_name"
			if gotBlocked := errors.Is(err, ErrSessionNameExists); gotBlocked != wantBlocked {
				t.Errorf("%s closed=%v: ensureSessionNameAvailable err = %v, want blocked=%v", field, closed, err, wantBlocked)
			}
			if err != nil && !strings.Contains(err.Error(), holder.ID) {
				t.Errorf("%s closed=%v: err %v does not name holder %s", field, closed, err, holder.ID)
			}
			if err := ensureSessionNameAvailableForSelfAndOwner(sessions, "sky", holder.ID, ""); err != nil {
				t.Errorf("%s closed=%v: self holder must not collide: %v", field, closed, err)
			}
			if got, want := noLiveSessionNameCollisions(sessions, "sky", "", ""), closed; got != want {
				t.Errorf("%s closed=%v: noLiveSessionNameCollisions = %v, want %v", field, closed, got, want)
			}
			aliasErr := ensureSessionAliasAvailable(sessions, nil, "sky", "", "")
			aliasBlocked := !closed && (field == "session_name" || field == "alias" || field == "agent_name")
			if got := errors.Is(aliasErr, ErrSessionAliasExists); got != aliasBlocked {
				t.Errorf("%s closed=%v: ensureSessionAliasAvailable err = %v, want blocked=%v", field, closed, aliasErr, aliasBlocked)
			}
		}
	}
}

// TestSessionNameCollisionReportsFirstFieldHolder pins the tie-break: when
// several beads hold the name through different fields, the session_name
// holder is reported, as the per-field scan order (session_name first) did.
func TestSessionNameCollisionReportsFirstFieldHolder(t *testing.T) {
	store := beads.NewMemStore()
	mk := func(meta map[string]string) beads.Bead {
		b, err := store.Create(beads.Bead{Type: BeadType, Labels: []string{LabelSession}, Metadata: meta})
		if err != nil {
			t.Fatalf("Create: %v", err)
		}
		return b
	}
	mk(map[string]string{"common_name": "sky"})
	mk(map[string]string{"alias": "sky"})
	owner := mk(map[string]string{"session_name": "sky"})
	err := ensureSessionNameAvailableForSelfAndOwner(beadstest.Sessions(store), "sky", "", "")
	if !errors.Is(err, ErrSessionNameExists) || !strings.Contains(err.Error(), "already belongs to "+owner.ID) {
		t.Fatalf("err = %v, want session_name holder %s reported", err, owner.ID)
	}
}
