package beads_test

import (
	"errors"
	"testing"

	"github.com/gastownhall/gascity/internal/beads"
)

func TestGetOverlayStoreServesGetFromOverlayAndWritesThroughBase(t *testing.T) {
	base := beads.NewMemStore()
	b, err := base.Create(beads.Bead{Title: "step", Type: "task"})
	if err != nil {
		t.Fatal(err)
	}
	var overlayGets []string
	overlay := beads.NewGetOverlayStore(base, func(id string) (beads.Bead, error) {
		overlayGets = append(overlayGets, id)
		return beads.Bead{ID: id, Title: "from overlay"}, nil
	}, nil)

	got, err := overlay.Get(b.ID)
	if err != nil || got.Title != "from overlay" {
		t.Fatalf("Get = (%+v, %v), want the overlay's answer", got, err)
	}
	if len(overlayGets) != 1 || overlayGets[0] != b.ID {
		t.Fatalf("overlay gets = %v, want [%s]", overlayGets, b.ID)
	}

	// A nil beforeCloseAll is allowed; the close lands on base.
	if _, err := overlay.CloseAll([]string{b.ID}, map[string]string{"close_reason": "done"}); err != nil {
		t.Fatalf("CloseAll: %v", err)
	}
	closed, err := base.Get(b.ID)
	if err != nil || closed.Status != "closed" {
		t.Fatalf("base Get after CloseAll = (%+v, %v), want closed", closed, err)
	}

	// Every other method is base's.
	list, err := overlay.List(beads.ListQuery{AllowScan: true, IncludeClosed: true})
	if err != nil || len(list) != 1 || list[0].ID != b.ID {
		t.Fatalf("List = (%v, %v), want base's one bead", list, err)
	}
}

func TestGetOverlayStoreRunsBeforeCloseAllFirst(t *testing.T) {
	base := beads.NewMemStore()
	b, err := base.Create(beads.Bead{Title: "step", Type: "task"})
	if err != nil {
		t.Fatal(err)
	}
	var order []string
	overlay := beads.NewGetOverlayStore(&closeRecordingStore{Store: base, order: &order}, base.Get, func() {
		order = append(order, "before")
	})
	if _, err := overlay.CloseAll([]string{b.ID}, nil); err != nil {
		t.Fatalf("CloseAll: %v", err)
	}
	if len(order) != 2 || order[0] != "before" || order[1] != "close" {
		t.Fatalf("order = %v, want [before close]", order)
	}
}

func TestGetOverlayStorePassesGetErrorsThrough(t *testing.T) {
	want := errors.New("read lane down")
	overlay := beads.NewGetOverlayStore(beads.NewMemStore(), func(string) (beads.Bead, error) {
		return beads.Bead{}, want
	}, nil)
	if _, err := overlay.Get("gc-1"); !errors.Is(err, want) {
		t.Fatalf("Get error = %v, want %v", err, want)
	}
}

type closeRecordingStore struct {
	beads.Store
	order *[]string
}

func (s *closeRecordingStore) CloseAll(ids []string, metadata map[string]string) (int, error) {
	*s.order = append(*s.order, "close")
	return s.Store.CloseAll(ids, metadata)
}
