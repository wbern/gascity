package sessionlog

import (
	"io"
	"os"
)

// ExtractAntigravityTailMetaFromSearchPaths reads Antigravity tail metadata
// after verifying path resolves under one of the merged Antigravity roots (the
// defaults plus searchPaths). Its Activity is "idle" when the trajectory's
// newest turn-bearing step is a recorded end (antigravityTurnFormat), and
// empty (unknown) otherwise: while a turn is open, the transcript alone cannot
// tell a running agent from one killed mid-turn, and only the worker's idle
// overlay can, so this read never claims in-turn. The trailing record alone
// cannot say idle either, and the session's terminal activity clock never
// quiets under the TUI's repaints (gcw-x0quw).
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
	f, err := os.Open(safePath)
	if err != nil {
		return meta, nil
	}
	defer f.Close() //nolint:errcheck // read-only file
	if info, err := f.Stat(); err == nil {
		meta.Activity = antigravityTailActivity(f, info.Size(), turnScanBudget)
	}
	return meta, nil
}

// antigravityTailActivity reads the size-byte trajectory r backward, within
// budget bytes, to its newest step that bears on turns. A recorded end there
// is "idle". Steps after an end that start nothing (a model step with no turn
// open, bookkeeping) are passed over, as the turn fold ignores them. An input
// or an undecodable record before the end leaves activity unknown ("").
// Activity is also unknown if the window contains no recorded end.
func antigravityTailActivity(r io.ReaderAt, size, budget int64) string {
	activity := ""
	_, err := collectTurnLines(r, size, budget, func(line []byte) bool {
		p := parseAgyTurnStep(line)
		switch {
		case p.isEnd():
			activity = "idle"
			return true
		case p.kind == agyStepUserInput || p.kind == agyStepSystemInput || p.kind == agyStepMalformed:
			return true
		default:
			// A model step may belong to an open turn or trail an end; the
			// steps before it decide.
			return false
		}
	})
	if err != nil {
		return ""
	}
	return activity
}
