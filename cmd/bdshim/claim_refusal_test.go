package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gastownhall/gascity/internal/beadclient"
)

// TestDispatchClaimSurfacesAnOwnedRowRefusalAsAnError: the controller refuses
// a claim on an owned row with a 422 problem document. The shim reports it
// as a failed claim (exit 1, handled), never falls back to real bd (which
// would write the row), and its stderr is not the "already claimed by" line
// a lost race prints.
func TestDispatchClaimSurfacesAnOwnedRowRefusalAsAnError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/problem+json")
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"title":"Unprocessable Entity","status":422,"detail":"bead gc-1 is an order run record, which only order dispatch writes: the generic bead API never claims one; nothing was written","errors":[{"location":"path.id","message":"an owned order run record","value":"gc-1"}]}`))
	}))
	defer srv.Close()

	var stdout, stderr bytes.Buffer
	code, handled := dispatchClaim(beadclient.NewCityScopedClient(srv.URL, "city"), "gc-1", "worker", &stdout, &stderr)
	if code != 1 || !handled {
		t.Fatalf("dispatchClaim = code %d, handled %t; want 1, true (a refused claim, no fallback to bd)", code, handled)
	}
	if stdout.Len() != 0 {
		t.Fatalf("stdout = %q, want nothing", stdout.String())
	}
	got := stderr.String()
	if !strings.Contains(got, `claiming "gc-1" via API`) || !strings.Contains(got, "order run record") {
		t.Fatalf("stderr = %q, want the claim failure naming the order run record", got)
	}
	if strings.Contains(got, "already claimed by") {
		t.Fatalf("stderr = %q: a refusal must not read as a lost race", got)
	}
}
