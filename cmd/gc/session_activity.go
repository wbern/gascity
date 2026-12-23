package main

import (
	"time"

	"github.com/gastownhall/gascity/internal/config"
	"github.com/gastownhall/gascity/internal/runtime"
	"github.com/gastownhall/gascity/internal/session"
)

// sessionActivity is the last-activity clock the quiet gates read for the
// session named name whose row metadata is meta. A provider family whose TUI
// repaints continuously (session.RepaintsContinuously) keeps its pane clock
// perpetually fresh, so its clock is the keyed transcript's last write
// instead. When that transcript cannot be resolved the pane clock stands: it
// reads fresh, so the seat is held as not quiet rather than guessed idle.
func sessionActivity(sp runtime.Provider, cfg *config.City, meta map[string]string, name string) (time.Time, error) {
	if session.RepaintsContinuously(session.ProviderFamilyFromMetadata(meta, "")) {
		if last, ok := session.TranscriptActivity(meta, sessionTranscriptSearchPaths(cfg)); ok {
			return last, nil
		}
	}
	return sp.GetLastActivity(name)
}
