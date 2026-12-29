package bdshim

import "testing"

// TestClassifyConditionalReleaseNeverRoutes pins that the conditional release
// and transfer argv BdStore sends (--if-assignee/--if-status with --status
// and --assignee) reach real bd, never the controller's API. The release
// path's authoritative doors bypass the generic API on purpose: routing them
// would make a run root's release a generic write, which the API refuses on
// owned rows.
func TestClassifyConditionalReleaseNeverRoutes(t *testing.T) {
	for _, args := range [][]string{
		// BdStore.releaseIfCurrentViaBdVerb
		{"gcw-1", "--if-assignee", "worker", "--if-status", "in_progress", "--status", "open", "--assignee", ""},
		// BdStore transfer-if-current
		{"gcw-1", "--if-assignee", "worker", "--if-status", "in_progress", "--assignee", "other"},
	} {
		for _, split := range []bool{false, true} {
			if got := ClassifyVerb("update", args, split); got != Passthrough {
				t.Errorf("ClassifyVerb(update, %v, split=%v) = %v, want Passthrough", args, split, got)
			}
		}
	}
}
