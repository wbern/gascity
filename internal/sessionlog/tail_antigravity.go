package sessionlog

// ExtractAntigravityTailMetaFromSearchPaths reads Antigravity tail metadata
// after verifying path resolves under one of the merged Antigravity roots (the
// defaults plus searchPaths). Its Activity is the trajectory's turn state:
// "in-turn" while a turn is open, "idle" once the last one ended, and empty
// (unknown) when the turns cannot be read, a torn last step included. The
// trailing record alone cannot say this, and the session's terminal activity
// clock never quiets under the TUI's repaints (gcw-x0quw).
func ExtractAntigravityTailMetaFromSearchPaths(searchPaths []string, path string) (*TailMeta, error) {
	safePath, err := validateSearchPathFile(mergeAntigravitySearchPaths(searchPaths), path)
	if err != nil {
		return nil, err
	}
	meta, err := ExtractTailMeta(safePath)
	if err != nil {
		return nil, err
	}
	if meta == nil {
		meta = &TailMeta{}
	}
	meta.Activity = ""
	if scan, err := ScanTurns("antigravity", safePath); err == nil {
		meta.Activity = "idle"
		if scan.Open {
			meta.Activity = "in-turn"
		}
	}
	return meta, nil
}
