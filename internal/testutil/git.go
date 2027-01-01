package testutil

import (
	"bytes"
	"crypto/sha1"
	"encoding/binary"
	"encoding/hex"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// InitGitRepo creates a test-owned repository with one commit and returns its
// path and initial branch.
func InitGitRepo(t testing.TB) (string, string) {
	t.Helper()
	dir := t.TempDir()
	RunGit(t, dir, "init")
	RunGit(t, dir, "config", "user.email", "test@test.com")
	RunGit(t, dir, "config", "user.name", "Test")
	RunGit(t, dir, "commit", "--allow-empty", "-m", "init")
	return dir, RunGit(t, dir, "rev-parse", "--abbrev-ref", "HEAD")
}

// RunGit runs git with repository-locating environment variables removed so
// ambient Git state cannot redirect a test command.
func RunGit(t testing.TB, dir string, args ...string) string {
	t.Helper()
	var env []string
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		switch key {
		case "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR":
			continue
		}
		env = append(env, entry)
	}
	out, err := RunGitWithEnv(dir, env, args...)
	if err != nil {
		t.Fatalf("git %s: %s: %v", strings.Join(args, " "), out, err)
	}
	return strings.TrimSpace(string(out))
}

// RunGitWithEnv runs git in dir with exactly env and returns its combined
// output and process error. The caller owns environment isolation and error
// assertions, including commands whose failure is part of the contract.
func RunGitWithEnv(dir string, env []string, args ...string) ([]byte, error) {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = env
	return cmd.CombinedOutput()
}

// PoisonIndexEntry writes content to the tracked file path under dir and
// leaves the index claiming that file's current stat data for the blob HEAD
// records. Git trusts matching stat data under default settings, so status
// reports the file clean on every run, with no weakened core.trustctime or
// core.checkStat setting and no assume-unchanged or skip-worktree flag.
//
// The index entry is rewritten directly because stale stat data cannot be
// staged reliably: a content write moves ctime, which Git compares at second
// resolution, so a refresh-then-write fixture flakes whenever a second
// boundary falls between the two. The helper fails the test unless the index
// is version 2 or 3 in a SHA-1 repository and holds exactly one stage-0 entry
// for path.
func PoisonIndexEntry(t testing.TB, dir, path string, content []byte) {
	t.Helper()
	committed := decodeSHA1(t, RunGit(t, dir, "rev-parse", "HEAD:"+path))
	source := filepath.Join(dir, filepath.FromSlash(path))
	if err := os.WriteFile(source, content, 0o644); err != nil {
		t.Fatal(err)
	}
	// An aged mtime keeps the entry out of Git's racy-clean window, so status
	// trusts the recorded stat instead of re-hashing.
	aged := time.Now().Add(-time.Hour).Truncate(time.Second)
	if err := os.Chtimes(source, aged, aged); err != nil {
		t.Fatal(err)
	}
	RunGit(t, dir, "update-index", "--", path)
	staged := decodeSHA1(t, RunGit(t, dir, "rev-parse", ":"+path))

	indexPath := RunGit(t, dir, "rev-parse", "--git-path", "index")
	if !filepath.IsAbs(indexPath) {
		indexPath = filepath.Join(dir, indexPath)
	}
	data, err := os.ReadFile(indexPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) < 12+sha1.Size || string(data[:4]) != "DIRC" {
		t.Fatalf("unrecognized index %s", indexPath)
	}
	if version := binary.BigEndian.Uint32(data[4:8]); version != 2 && version != 3 {
		t.Fatalf("index version %d, want 2 or 3", version)
	}
	// A version 2 or 3 entry stores the blob ID, then 16-bit flags whose low
	// bits hold the name length (stage 0), then the NUL-terminated path.
	record := append([]byte{}, staged...)
	record = binary.BigEndian.AppendUint16(record, uint16(len(path)))
	record = append(record, path...)
	record = append(record, 0)
	if n := bytes.Count(data, record); n != 1 {
		t.Fatalf("index entry for %s matched %d times, want 1", path, n)
	}
	at := bytes.Index(data, record)
	if at < 0 {
		t.Fatalf("index entry for %s not found", path)
	}
	copy(data[at:], committed)
	body := data[:len(data)-sha1.Size]
	checksum := sha1.Sum(body)
	copy(data[len(body):], checksum[:])
	if err := os.WriteFile(indexPath, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func decodeSHA1(t testing.TB, id string) []byte {
	t.Helper()
	raw, err := hex.DecodeString(id)
	if err != nil || len(raw) != sha1.Size {
		t.Fatalf("%q is not a SHA-1 object ID: %v", id, err)
	}
	return raw
}
