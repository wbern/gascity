package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/beads/beadstest"
	"github.com/gastownhall/gascity/internal/runtime"
	"github.com/gastownhall/gascity/internal/session"
)

// These are the load-bearing pins for the behavior the read-model Get cutover
// actually introduced: sessionGetEnriched / bridgeSessionGetError carry the
// ErrSessionNotFound->ErrNotSession (400) vs beads.ErrNotFound (404) bridge and
// the re-issued empty-type heal. The retired Manager.GetWithPersistedResponse
// was oracled by the wire test; the real production path is oracled here.

func newSessionFront(store beads.Store) *session.Store {
	return session.NewStore(beads.SessionStore{Store: store})
}

// TestSessionGetEnrichedAbsentIsNotFound: an absent id stays on the
// beads.ErrNotFound chain (NOT ErrNotSession) and maps to 404.
func TestSessionGetEnrichedAbsentIsNotFound(t *testing.T) {
	store := beads.NewMemStore()
	mgr := session.NewManagerWithOptions(beadstest.Sessions(store), runtime.NewFake(), session.WithCityPath(t.TempDir()))

	_, _, err := sessionGetEnriched(newSessionFront(store), mgr, "missing")
	if err == nil {
		t.Fatal("sessionGetEnriched(missing): want error, got nil")
	}
	if !errors.Is(err, beads.ErrNotFound) {
		t.Fatalf("absent id must stay on the beads.ErrNotFound chain, got %v", err)
	}
	if errors.Is(err, session.ErrNotSession) {
		t.Fatalf("absent id must not be bridged to ErrNotSession, got %v", err)
	}
	rec := httptest.NewRecorder()
	writeSessionManagerError(rec, err)
	if rec.Code != 404 {
		t.Fatalf("absent id status = %d, want 404", rec.Code)
	}
}

// TestSessionGetEnrichedNonSessionIsBadRequest: a present-but-non-session bead
// is bridged from ErrSessionNotFound to ErrNotSession and maps to 400.
func TestSessionGetEnrichedNonSessionIsBadRequest(t *testing.T) {
	nonSession := beads.Bead{ID: "task-1", Type: "task", Status: "open", Labels: []string{"work"}}
	store := beads.NewMemStoreFrom(1, []beads.Bead{nonSession}, nil)
	mgr := session.NewManagerWithOptions(beadstest.Sessions(store), runtime.NewFake(), session.WithCityPath(t.TempDir()))

	_, _, err := sessionGetEnriched(newSessionFront(store), mgr, "task-1")
	if err == nil {
		t.Fatal("sessionGetEnriched(non-session): want error, got nil")
	}
	if !errors.Is(err, session.ErrNotSession) {
		t.Fatalf("present non-session bead must bridge to ErrNotSession, got %v", err)
	}
	if errors.Is(err, beads.ErrNotFound) {
		t.Fatalf("present non-session bead must not be on the beads.ErrNotFound chain, got %v", err)
	}
	rec := httptest.NewRecorder()
	writeSessionManagerError(rec, err)
	if rec.Code != 400 {
		t.Fatalf("non-session status = %d, want 400", rec.Code)
	}
}

// TestSessionGetEnrichedHealsTypeLostBead: a type-lost (empty Type, session
// label) bead is healed back to the canonical session type on GET, exactly as
// the retired loadSessionBead RepairEmptyType did — the heal fires on a read,
// not just on the reconciler tick.
func TestSessionGetEnrichedHealsTypeLostBead(t *testing.T) {
	typeLost := beads.Bead{
		ID:       "s-typelost",
		Type:     "", // lost after a partial write / schema migration
		Status:   "open",
		Labels:   []string{session.LabelSession},
		Metadata: map[string]string{"state": "asleep", "session_name": "s-typelost"},
	}
	store := beads.NewMemStoreFrom(1, []beads.Bead{typeLost}, nil)
	mgr := session.NewManagerWithOptions(beadstest.Sessions(store), runtime.NewFake(), session.WithCityPath(t.TempDir()))

	info, _, err := sessionGetEnriched(newSessionFront(store), mgr, "s-typelost")
	if err != nil {
		t.Fatalf("sessionGetEnriched(type-lost): %v", err)
	}
	if info.Type != session.BeadType {
		t.Fatalf("returned Info.Type = %q, want %q", info.Type, session.BeadType)
	}
	healed, err := store.Get("s-typelost")
	if err != nil {
		t.Fatalf("store.Get after heal: %v", err)
	}
	if healed.Type != session.BeadType {
		t.Fatalf("persisted bead Type = %q, want %q (empty-type heal must persist)", healed.Type, session.BeadType)
	}
}

// TestBridgeSessionGetErrorNil: a nil error passes through as nil.
func TestBridgeSessionGetErrorNil(t *testing.T) {
	if got := bridgeSessionGetError("any", nil); got != nil {
		t.Fatalf("bridgeSessionGetError(nil) = %v, want nil", got)
	}
}

type countingLiveSessionStore struct {
	beads.Store
	gets atomic.Int64
	// hookGet, if non-nil, runs around Store.Get for deterministic concurrency tests.
	hookGet func(id string, next func(string) (beads.Bead, error)) (beads.Bead, error)
}

func (s *countingLiveSessionStore) Get(id string) (beads.Bead, error) {
	s.gets.Add(1)
	if s.hookGet != nil {
		return s.hookGet(id, s.Store.Get)
	}
	return s.Store.Get(id)
}

func TestHumaHandleSessionGetLiveBypassesCache(t *testing.T) {
	backing := &countingLiveSessionStore{Store: beads.NewMemStore()}
	created, err := backing.Create(beads.Bead{
		Title:  "live-test",
		Type:   session.BeadType,
		Labels: []string{session.LabelSession},
		Metadata: map[string]string{
			"state":        "creating",
			"session_name": "s-live-test",
			"alias":        "scratch-recorder",
			"template":     "worker",
		},
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	cache := beads.NewCachingStore(backing, nil)
	if err := cache.Prime(context.Background()); err != nil {
		t.Fatalf("Prime: %v", err)
	}

	state := newFakeState(t)
	state.cityBeadStore = cache
	state.stores["myrig"] = cache
	if err := state.sp.Start(context.Background(), "s-live-test", runtime.Config{}); err != nil {
		t.Fatalf("sp.Start: %v", err)
	}
	srv := New(state)

	// Out-of-band backing mutation (bypassing CachingStore).
	if err := backing.SetMetadata(created.ID, "state", "awake"); err != nil {
		t.Fatalf("SetMetadata: %v", err)
	}

	getSession := func(query string) (int, sessionResponse) {
		req := httptest.NewRequest(http.MethodGet, "/v0/city/test-city/session/"+created.ID+query, nil)
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		var out sessionResponse
		if rec.Code == http.StatusOK {
			if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
				t.Fatalf("unmarshal: %v (body=%s)", err, rec.Body.String())
			}
		}
		return rec.Code, out
	}

	// Non-live read still sees stale cached state ("creating").
	code, cachedResp := getSession("?exact_id=true")
	if code != http.StatusOK || cachedResp.State != "creating" {
		t.Fatalf("cached GET = (%d, state=%q), want (200, creating)", code, cachedResp.State)
	}

	// Live read observes out-of-band update immediately (stored "awake" + running -> "active").
	code, liveResp := getSession("?exact_id=true&live=true")
	if code != http.StatusOK || liveResp.State != "active" {
		t.Fatalf("live GET = (%d, state=%q), want (200, active)", code, liveResp.State)
	}

	// Out-of-band close is also observed immediately with ?live=true.
	if err := backing.Close(created.ID); err != nil {
		t.Fatalf("Close: %v", err)
	}
	code, closedResp := getSession("?exact_id=true&live=true")
	if code != http.StatusOK || closedResp.State != string(session.StateClosed) {
		t.Fatalf("live closed GET = (%d, state=%q), want (200, closed)", code, closedResp.State)
	}

	// Alias resolution with ?live=true (without exact_id) still observes live backing state.
	other, err := backing.Create(beads.Bead{
		Title:  "live-alias-test",
		Type:   session.BeadType,
		Labels: []string{session.LabelSession},
		Metadata: map[string]string{
			"state":        "creating",
			"session_name": "s-live-alias",
			"alias":        "live-alias",
			"template":     "worker",
		},
	})
	if err != nil {
		t.Fatalf("Create(other): %v", err)
	}
	if err := cache.Prime(context.Background()); err != nil {
		t.Fatalf("Prime(other): %v", err)
	}
	if err := backing.SetMetadata(other.ID, "state", "awake"); err != nil {
		t.Fatalf("SetMetadata(other): %v", err)
	}
	var aliasResp sessionResponse
	req := httptest.NewRequest(http.MethodGet, "/v0/city/test-city/session/live-alias?live=true", nil)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("alias ?live=true status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &aliasResp); err != nil {
		t.Fatalf("unmarshal alias live: %v", err)
	}
	// With no live runtime process, stored "awake" projects as "asleep" (vs cached "creating").
	if aliasResp.ID != other.ID || aliasResp.State != string(session.StateAsleep) {
		t.Fatalf("alias ?live=true = (%q, state=%q), want (%q, %q)", aliasResp.ID, aliasResp.State, other.ID, session.StateAsleep)
	}

	// Missing ID and non-session bead return 404 with ?exact_id=true&live=true.
	nonSession, err := backing.Create(beads.Bead{Title: "not-a-session", Type: "task"})
	if err != nil {
		t.Fatalf("Create(nonSession): %v", err)
	}
	for _, badID := range []string{"does-not-exist", nonSession.ID} {
		req := httptest.NewRequest(http.MethodGet, "/v0/city/test-city/session/"+badID+"?exact_id=true&live=true", nil)
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("?exact_id=true&live=true on %q status = %d, want 404; body=%s", badID, rec.Code, rec.Body.String())
		}
	}

	// Typed api.Client.GetSessionLive hits ?exact_id=true&live=true cleanly.
	ts := httptest.NewServer(srv)
	defer ts.Close()
	client := NewCityScopedClient(ts.URL, "test-city")
	if err := backing.SetMetadata(other.ID, "state", "suspended"); err != nil {
		t.Fatalf("SetMetadata(other suspended): %v", err)
	}
	liveView, err := client.GetSessionLive(other.ID, true, false, 0)
	if err != nil {
		t.Fatalf("GetSessionLive: %v", err)
	}
	if liveView.Body.ID != other.ID || liveView.Body.State != string(session.StateSuspended) {
		t.Fatalf("GetSessionLive = (%q, state=%q), want (%q, %q)", liveView.Body.ID, liveView.Body.State, other.ID, session.StateSuspended)
	}
}

func TestHumaHandleSessionGetLiveFreshnessAcrossConcurrentExternalWrite(t *testing.T) {
	backing := &countingLiveSessionStore{Store: beads.NewMemStore()}
	created, err := backing.Create(beads.Bead{
		Title:  "race-test",
		Type:   session.BeadType,
		Labels: []string{session.LabelSession},
		Metadata: map[string]string{
			"state":        "creating",
			"session_name": "s-race-test",
			"template":     "worker",
		},
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	cache := beads.NewCachingStore(backing, nil)
	if err := cache.Prime(context.Background()); err != nil {
		t.Fatalf("Prime: %v", err)
	}

	state := newFakeState(t)
	state.cityBeadStore = cache
	state.stores["myrig"] = cache
	if err := state.sp.Start(context.Background(), "s-race-test", runtime.Config{}); err != nil {
		t.Fatalf("sp.Start: %v", err)
	}
	srv := New(state)

	firstCapturedOldRow := make(chan struct{})
	releaseFirst := make(chan struct{})
	var callNum atomic.Int64
	backing.hookGet = func(id string, next func(string) (beads.Bead, error)) (beads.Bead, error) {
		n := callNum.Add(1)
		b, err := next(id)
		if n == 1 {
			// Request 1 has already read the pre-write row ("creating"); hold it
			// before returning so an external write and Request 2 occur while
			// Request 1 is still in-flight.
			close(firstCapturedOldRow)
			<-releaseFirst
		}
		return b, err
	}

	type respResult struct {
		code  int
		state string
	}
	doLiveGet := func() respResult {
		req := httptest.NewRequest(http.MethodGet, "/v0/city/test-city/session/"+created.ID+"?exact_id=true&live=true", nil)
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		var out sessionResponse
		if rec.Code == http.StatusOK {
			if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
				t.Errorf("unmarshal: %v (body=%s)", err, rec.Body.String())
			}
		}
		return respResult{code: rec.Code, state: out.State}
	}

	firstDone := make(chan respResult, 1)
	go func() {
		firstDone <- doLiveGet()
	}()
	<-firstCapturedOldRow

	// External commit lands while Request 1 is still in-flight with the old row.
	if err := backing.SetMetadata(created.ID, "state", "awake"); err != nil {
		t.Fatalf("SetMetadata: %v", err)
	}

	// Request 2 arrives after the external commit: it MUST NOT join Request 1's
	// pre-commit read and must observe the fresh post-commit state ("active").
	secondDone := make(chan respResult, 1)
	go func() {
		secondDone <- doLiveGet()
	}()

	select {
	case r2 := <-secondDone:
		if r2.code != http.StatusOK || r2.state != "active" {
			close(releaseFirst)
			t.Fatalf("second ?live=true after external write = (%d, state=%q), want (200, active)", r2.code, r2.state)
		}
	case <-time.After(2 * time.Second):
		close(releaseFirst)
		t.Fatal("second ?live=true blocked on in-flight first read")
	}

	close(releaseFirst)
	r1 := <-firstDone
	if r1.code != http.StatusOK || r1.state != "creating" {
		t.Fatalf("first ?live=true = (%d, state=%q), want (200, creating)", r1.code, r1.state)
	}
	if got := backing.gets.Load(); got != 2 {
		t.Fatalf("backing Get count = %d, want 2 (independent reads)", got)
	}
}
