package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gastownhall/gascity/internal/bazeltest"
)

// Dependency-footprint guards for the bd shim. The shim is a hot-path thin
// client (one process per `bd` call), so it must not link the control-plane
// server or the OTLP/grpc telemetry exporter. The compiler and golangci-lint do
// not flag dependency growth, so these guard it explicitly:
//
//   - TestBdshimForbiddenImports (hard gate): forbids the server and OTLP
//     exporter packages anywhere in the import graph, failing with the exact
//     import chain.
//   - TestBdshimBinaryStaysSmall (advisory): reports the built binary size and
//     warns past a soft budget without failing.

// bdshimPkg is the import path of the shim's main package, the root of the
// dependency walk below.
const bdshimPkg = "github.com/gastownhall/gascity/cmd/bdshim"

// forbiddenImports lists packages that must never appear in the shim's import
// graph, each mapped to the reason it is banned (printed on failure). grpc
// itself is not listed: it is pulled transitively via github.com/steveyegge/
// beads but linker-eliminated because nothing reachable calls it. The realistic
// ways it becomes reachable are importing the server or the OTLP exporter, both
// forbidden here.
var forbiddenImports = map[string]string{
	"github.com/gastownhall/gascity/internal/api":                  "the huma control-plane SERVER; the shim talks to the controller via internal/beadclient (a leaf client), never the server package",
	"github.com/gastownhall/gascity/internal/telemetry/otlpexport": "the OTLP/HTTP exporter, which links ~160 grpc packages; only telemetry-exporting binaries (gc) may import it, never record-only tools",
}

// shimSoftBudgetBytes is the advisory size budget for the stripped shim. The
// floor for a Go binary that makes an HTTPS request is ~5.5MB (runtime, TLS, the
// FIPS crypto module); the shim's own code adds ~1.9MB. Crossing this budget
// does not fail the build; it flags that a heavy dependency may have become
// reachable.
const shimSoftBudgetBytes = 10 << 20

// TestBdshimForbiddenImports fails if the shim's transitive import graph
// contains any package in forbiddenImports, printing the exact import chain that
// pulled it in. Under Bazel the sandbox has no module graph for `go list`, so
// the test reads the genquery deps(//cmd/bdshim:bdshim_lib) set instead; that
// set names the forbidden target but not the chain.
func TestBdshimForbiddenImports(t *testing.T) {
	if depsFile := bazeltest.DataPath(t, "GC_TEST_BDSHIM_DEPS_FILE"); depsFile != "" {
		labels := readBazelDepLabels(t, depsFile)
		// Positive control: a package the shim does import must appear under
		// the mapped label, or the mapping no longer matches the target names
		// and every forbidden check below would pass vacuously.
		if control := mustBazelLabelForImport(t, bdshimKnownDependency); !labels[control] {
			t.Fatalf("known dependency %s is not in deps(//cmd/bdshim:bdshim_lib) as %s; bazelLabelForImport no longer matches the library target names", bdshimKnownDependency, control)
		}
		for pkg, why := range forbiddenImports {
			if label := mustBazelLabelForImport(t, pkg); labels[label] {
				t.Errorf("bd shim must not import %s\n  reason: %s\n  found:  %s in deps(//cmd/bdshim:bdshim_lib); run `bazel query 'somepath(//cmd/bdshim:bdshim_lib, %s)'` for the chain",
					pkg, why, label, label)
			}
		}
		return
	}
	graph := loadImportGraph(t)
	for pkg, why := range forbiddenImports {
		if chain := shortestImportChain(graph, bdshimPkg, pkg); chain != nil {
			t.Errorf("bd shim must not import %s\n  reason: %s\n  chain:  %s",
				pkg, why, strings.Join(chain, "\n       → "))
		}
	}
}

// TestBdshimBinaryStaysSmall is advisory: it builds the shim as production does
// (CGO_ENABLED=0, -ldflags "-s -w"), logs the size, and warns past
// shimSoftBudgetBytes without failing. Skipped in -short (it links a binary)
// and under Bazel, whose sandbox has no module graph for `go build`.
func TestBdshimBinaryStaysSmall(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping binary-size build in -short mode")
	}
	if bazeltest.IsBazel() {
		t.Skip("advisory size check builds with `go build`, which the Bazel sandbox cannot; run it with go test")
	}
	out := filepath.Join(t.TempDir(), "bdshim")
	cmd := exec.Command("go", "build", "-ldflags", "-s -w", "-o", out, ".")
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if buildOut, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("building shim: %v\n%s", err, buildOut)
	}
	info, err := os.Stat(out)
	if err != nil {
		t.Fatalf("stat built shim: %v", err)
	}
	sizeMiB := float64(info.Size()) / (1 << 20)
	t.Logf("stripped bd shim: %.1f MiB (soft budget %.0f MiB, floor ~5.5 MiB)", sizeMiB, float64(shimSoftBudgetBytes)/(1<<20))
	if info.Size() > shimSoftBudgetBytes {
		// Advisory only: report, do not fail. A heavy dependency likely became
		// reachable; `make deadcode` and a size analyzer show what grew.
		t.Logf("ADVISORY: bd shim is %.1f MiB, over the %.0f MiB soft budget — check for a heavy dependency regression.",
			sizeMiB, float64(shimSoftBudgetBytes)/(1<<20))
	}
}

// readBazelDepLabels returns the target labels a genquery output file lists,
// one per line.
func readBazelDepLabels(t *testing.T, path string) map[string]bool {
	t.Helper()
	data, err := os.ReadFile(path) //nolint:gosec // a declared runfile
	if err != nil {
		t.Fatalf("reading Bazel deps file: %v", err)
	}
	labels := make(map[string]bool)
	for _, line := range strings.Split(string(data), "\n") {
		if line = strings.TrimSpace(line); line != "" {
			labels[line] = true
		}
	}
	if !labels["//cmd/bdshim:bdshim_lib"] {
		t.Fatalf("Bazel deps file %s does not list //cmd/bdshim:bdshim_lib; is it the genquery output?", path)
	}
	return labels
}

// bdshimModulePrefix is this module's import-path prefix; only its packages
// have a gazelle library label in this workspace.
const bdshimModulePrefix = "github.com/gastownhall/gascity/"

// bdshimKnownDependency is a package the shim imports directly, the positive
// control for the Bazel label mapping.
const bdshimKnownDependency = bdshimModulePrefix + "internal/beadclient"

// bazelLabelForImport maps a module import path to the gazelle-named library
// label that builds it, e.g. .../internal/api to //internal/api:api. It
// reports false for a path outside this module, which has no such label.
func bazelLabelForImport(importPath string) (string, bool) {
	rel, ok := strings.CutPrefix(importPath, bdshimModulePrefix)
	if !ok || rel == "" {
		return "", false
	}
	return "//" + rel + ":" + filepath.Base(rel), true
}

// mustBazelLabelForImport is bazelLabelForImport for a path the Bazel check
// must be able to see; a path outside the module fails the test instead of
// mapping to a label that can never appear.
func mustBazelLabelForImport(t *testing.T, importPath string) string {
	t.Helper()
	label, ok := bazelLabelForImport(importPath)
	if !ok {
		t.Fatalf("%s is outside %s, so the Bazel dependency check cannot see it; extend bazelLabelForImport before forbidding it", importPath, bdshimModulePrefix)
	}
	return label
}

func TestBazelLabelForImport(t *testing.T) {
	for _, tc := range []struct {
		in, want string
		ok       bool
	}{
		{bdshimModulePrefix + "internal/api", "//internal/api:api", true},
		{bdshimModulePrefix + "internal/telemetry/otlpexport", "//internal/telemetry/otlpexport:otlpexport", true},
		{"google.golang.org/grpc", "", false},
		{bdshimModulePrefix, "", false},
	} {
		got, ok := bazelLabelForImport(tc.in)
		if got != tc.want || ok != tc.ok {
			t.Errorf("bazelLabelForImport(%q) = %q, %v; want %q, %v", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}

// loadImportGraph returns each package in the shim's dependency closure mapped
// to its direct imports, via `go list -deps -json`.
func loadImportGraph(t *testing.T) map[string][]string {
	t.Helper()
	out, err := exec.Command("go", "list", "-deps", "-json", ".").Output()
	if err != nil {
		t.Fatalf("go list -deps: %v", err)
	}
	graph := make(map[string][]string)
	dec := json.NewDecoder(strings.NewReader(string(out)))
	for dec.More() {
		var pkg struct {
			ImportPath string
			Imports    []string
		}
		if err := dec.Decode(&pkg); err != nil {
			t.Fatalf("decoding go list output: %v", err)
		}
		graph[pkg.ImportPath] = pkg.Imports
	}
	return graph
}

// shortestImportChain returns the shortest import path from → to within graph
// (inclusive of both endpoints), or nil if to is unreachable. Breadth-first, so
// the chain shown on failure is the most direct route the dependency crept in.
func shortestImportChain(graph map[string][]string, from, to string) []string {
	if from == to {
		return []string{from}
	}
	prev := map[string]string{from: ""}
	queue := []string{from}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, next := range graph[cur] {
			if _, seen := prev[next]; seen {
				continue
			}
			prev[next] = cur
			if next == to {
				return buildChain(prev, from, to)
			}
			queue = append(queue, next)
		}
	}
	return nil
}

// buildChain reconstructs the from→to path from the BFS predecessor map.
func buildChain(prev map[string]string, from, to string) []string {
	var chain []string
	for at := to; at != ""; at = prev[at] {
		chain = append(chain, at)
		if at == from {
			break
		}
	}
	for i, j := 0, len(chain)-1; i < j; i, j = i+1, j-1 {
		chain[i], chain[j] = chain[j], chain[i]
	}
	return chain
}
