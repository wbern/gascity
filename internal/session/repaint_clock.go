package session

import (
	"os"
	"time"
)

// RepaintsContinuously reports whether a provider family's interactive TUI
// repaints its pane continuously, so the runtime's pane-activity clock stays
// fresh even while the agent sits idle and cannot tell an idle seat from a
// working one. Families that do are measured from their transcript instead
// (TranscriptActivity).
func RepaintsContinuously(family string) bool {
	return family == "antigravity"
}

// TranscriptActivity reads the last-write time of the transcript that the
// session described by meta keys to, resolved with searchPaths. The write
// time moves only when the agent records a turn, so unlike a pane clock it is
// not defeated by repaints. ok is false when the session carries no stable
// session key or its transcript cannot be resolved or read; callers must not
// treat that as idleness.
func TranscriptActivity(meta map[string]string, searchPaths []string) (last time.Time, ok bool) {
	info := Info{
		ID:              "transcript-activity",
		Provider:        meta["provider"],
		ProviderKind:    meta["provider_kind"],
		BuiltinAncestor: meta["builtin_ancestor"],
		WorkDir:         meta["work_dir"],
		SessionKey:      meta["session_key"],
	}
	path := ResolveKeyedTranscriptPath(info, searchPaths)
	if path == "" {
		return time.Time{}, false
	}
	st, err := os.Stat(path)
	if err != nil {
		return time.Time{}, false
	}
	return st.ModTime(), true
}
