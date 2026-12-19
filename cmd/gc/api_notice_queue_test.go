package main

import (
	"testing"

	"github.com/gastownhall/gascity/internal/api"
	"github.com/gastownhall/gascity/internal/beads"
	"github.com/gastownhall/gascity/internal/coordclass"
)

// TestControllerNudgeQueueTakesNotices pins that the queue the controller
// hands the API carries the notice verbs (api.NoticeQueue): the durable
// enqueue that saves the item's shadow and the rollback after a failed wake.
func TestControllerNudgeQueueTakesNotices(t *testing.T) {
	routes := &storageRoutes{stores: map[coordclass.Class]beads.Store{
		coordclass.ClassNudges: beads.NewMemStore(),
	}, binding: "infra"}
	cs := &controllerState{cityName: "c", cityPath: t.TempDir(), cityBeadStore: beads.NewMemStore(), storageRoutes: routes}
	if _, ok := cs.NudgeQueue().(api.NoticeQueue); !ok {
		t.Fatalf("NudgeQueue = %T, which does not implement api.NoticeQueue", cs.NudgeQueue())
	}
}

// TestControllerWakesNudgeDispatcherOverItsSocket pins the API's wake to the
// CLI's: one ping of the city's nudge wake socket after a durable enqueue.
func TestControllerWakesNudgeDispatcherOverItsSocket(t *testing.T) {
	var pinged []string
	prev := pingNudgeWakeSocket
	pingNudgeWakeSocket = func(cityPath string) { pinged = append(pinged, cityPath) }
	t.Cleanup(func() { pingNudgeWakeSocket = prev })

	city := t.TempDir()
	var state api.State = &controllerState{cityPath: city}
	waker, ok := state.(api.NudgeDispatcherWaker)
	if !ok {
		t.Fatal("controllerState does not implement api.NudgeDispatcherWaker")
	}
	waker.WakeNudgeDispatcher()
	if len(pinged) != 1 || pinged[0] != city {
		t.Fatalf("pings = %v, want [%s]", pinged, city)
	}
}
