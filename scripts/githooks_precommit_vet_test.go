package scripts_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A Go commit already gets scoped nogo from `make lint-changed`. The
// repository-wide `make vet` is the full //... Bazel build that exhausts
// memory on small hosts, so the hook must leave it to CI, say so, and run it
// only on request.
func TestPreCommitGoCommitSkipsFullVet(t *testing.T) {
	const scoped = "lint-changed LINT_CHANGED_SCOPE=staged"
	for _, tc := range []struct {
		name, fullVet string
		wantMake      []string
		wantNotice    bool
	}{
		{name: "default skips full vet loudly", wantMake: []string{scoped}, wantNotice: true},
		{name: "opt-in runs full vet", fullVet: "1", wantMake: []string{scoped, "vet"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, _ := newPreCommitDocsFixture(t, false, 0, 0)
			if err := os.MkdirAll(filepath.Join(f.repo, "scripts"), 0o755); err != nil {
				t.Fatal(err)
			}
			writeExecutable(t, filepath.Join(f.repo, "scripts/precommit-format-staged-go"), "#!/usr/bin/env bash\nexit 0\n")
			for _, generated := range []string{
				"internal/api/openapi.json", "docs/reference/schema/openapi.json", "docs/reference/schema/openapi.txt",
				"internal/api/genclient/client_gen.go", "docs/reference/schema/city-schema.json", "docs/reference/schema/city-schema.txt",
				"docs/reference/config.md", "docs/reference/cli.md",
			} {
				writeTestFile(t, filepath.Join(f.repo, generated), "generated\n")
			}
			f.git(t, "add", "-A")
			f.git(t, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--no-verify", "-m", "baseline")
			writeTestFile(t, filepath.Join(f.repo, "x.go"), "package x\n")
			f.git(t, "add", "x.go")
			bin := restrictedPathWithoutNpm(t, map[string]string{
				"go":   "#!/usr/bin/env bash\nexit 0\n",
				"make": "#!/usr/bin/env bash\nprintf '%s\\n' \"$*\" >> \"$MAKE_RECORD\"\n",
			})
			f.env = append(f.env, "PATH="+bin, "GC_PRECOMMIT_FULL_VET="+tc.fullVet)
			cmd := testCommand("bash", filepath.Join(f.repo, ".githooks/pre-commit"))
			cmd.Dir, cmd.Env = f.repo, f.env
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("pre-commit failed: %v\n%s", err, out)
			}
			if got := strings.Split(strings.TrimSpace(f.read(t, f.makeRuns)), "\n"); strings.Join(got, "|") != strings.Join(tc.wantMake, "|") {
				t.Errorf("make runs = %q, want %q\n%s", got, tc.wantMake, out)
			}
			if has := strings.Contains(string(out), "full-repo nogo (make vet) SKIPPED"); has != tc.wantNotice {
				t.Errorf("skip notice present = %v, want %v\n%s", has, tc.wantNotice, out)
			}
		})
	}
}
