# Architecture Decision Records

Decisions that constrain code in this repository, and the files each one
governs. See [ADR-0001](0001-record-architectural-decisions-with-adr-lint.md)
for why this exists and how it is enforced.

| ADR | Status | Decision | Governs |
| --- | --- | --- | --- |
| [0001](0001-record-architectural-decisions-with-adr-lint.md) | accepted | Record decisions as ADRs under `doc/adr/`, linted by `adr-lint`, advisory, local-only | `doc/adr/**`, `.githooks/**` |
| [0002](0002-bdshim-stays-gc-bd-does-not-become-standalone.md) | superseded by 0008 | bdshim stays; `gc bd` reaches `bd` by exec, not in-process | `cmd/bdshim/**`, `internal/bdshim/**`, `internal/bddispatch/**`, `cmd/gc/cmd_bd.go` |
| [0003](0003-worktree-removal-must-check-ignored-files.md) | accepted | Automated worktree removal must check ignored files; `git worktree remove` is not a backstop | the three `cmd/gc` worktree-removal paths, `internal/git/**` |
| [0004](0004-assignee-holds-a-session-name-not-a-qualified-identity.md) | superseded by 0007 | A bead's `assignee` holds a session name, not a qualified identity | `internal/dispatch/control.go`, `internal/graphroute/graphroute.go`, `internal/agent/session_name.go` |
| [0005](0005-session-destruction-guards-operator-initiated-paths-only.md) | accepted | Session-destruction guards cover operator-initiated paths only; self-handoff is deliberately unguarded | `cmd/gc/subagent_kill_guard.go`, `cmd/gc/cmd_handoff.go`, `cmd/gc/cmd_session.go`, `internal/worker/subagent_guard.go` |
| [0006](0006-attended-session-self-recycle-requires-explicit-handoff-opt-in.md) | accepted | Attended sessions recycle only through an explicit self-handoff opt-in | `cmd/gc/cmd_handoff.go` |
| [0007](0007-assignee-holds-the-claiming-sessions-claim-identity.md) | accepted | `assignee` holds the claim identity: session bead id (direct-session dispatch/graph routing), alias else session bead id (`gc hook --claim`) | `internal/dispatch/control.go`, `internal/graphroute/graphroute.go`, `internal/agent/session_name.go`, `cmd/gc/build_desired_state.go`, `cmd/gc/cmd_hook_claim*.go`, `cmd/gc/pool*.go` |
| [0008](0008-retire-bdshim-real-bd-on-path.md) | accepted | Retire bdshim: `bd` on PATH is real bd, fleet runs `bd_shim = "off"`; shim code stays dormant one release as rollback | `cmd/bdshim/**`, `internal/bdshim/**`, `internal/bddispatch/**`, `cmd/gc/cmd_bd.go`, `cmd/gc/bd_*.go` |
| [0009](0009-agents-work-from-evidence.md) | accepted | Agents work from evidence: observe before concluding; reproduce, fix, re-observe; name the evidence and its limits; proportion, not ceremony; confirm the target before destructive or outward-facing actions | `AGENTS.md`, `CLAUDE.md`, `TESTING.md`, `engdocs/contributors/**`, `internal/bootstrap/packs/**` (md/toml), `examples/**/*.md` |
| [0010](0010-reaper-releases-only-provably-disposable-ignored-content.md) | accepted | Closed-bead reaper releases only provably disposable ignored content (symlinks, gc-written files, configured patterns; nested `.git` vetoes); refines 0003 | `cmd/gc/bead_worktree_reaper*.go`, `internal/git/**` |
| [0011](0011-qualified-task-artifacts-are-archived-before-retirement.md) | accepted | Preserve qualified task artifacts in a verified private archive before guarded checkout retirement | `cmd/gc/worktree_archive*.go`, scoped reaper guards, `internal/worktree/archive*.go` |
| [0012](0012-deterministic-adr-checks-run-in-ci.md) | accepted | Deterministic ADR checks (index, numbering, frontmatter, resolver tests) run in the required `verify` job; model-backed `adr-lint` stays local (refines 0001) | `doc/adr/**`, `scripts/adr-for-files*.mjs`, `scripts/check-adr-index*.mjs`, `.github/workflows/fork-verify.yml` |
| [0013](0013-cli-and-remote-clients-share-summary-projections.md) | proposed | The CLI and remote clients (gc-mcp) project one shared summary from a domain package; the API returns structured facts and clients render text | `examples/gc-mcp/src/briefing.ts`, `examples/gc-mcp/src/voice.ts`, `examples/gc-mcp/src/tools.ts`, `internal/api/**`, `cmd/gc/cmd_citystatus.go`, `cmd/gc/cmd_ready.go`, `internal/readywork/**`, `internal/summary/**` |
| [0014](0014-gc-mcp-configuration-and-lifecycle.md) | proposed | Run gc-mcp as a pack-declared controller-supervised service with file config and a secret-free effective-config view; avoid the `mcp` noun (clashes with `gc mcp`) | `examples/gc-mcp/**`, `cmd/gc/cmd_mcp.go`, `cmd/gc/cmd_service.go`, `internal/config/service*.go`, `internal/workspacesvc/**` |

## Writing one

Copy [`templates/template.md`](templates/template.md) — it documents every
frontmatter field. The two that matter most:

- **`applies_to`** — doublestar globs for the files this decision governs.
  This is the load-bearing field. An ADR without accurate `applies_to` is
  documentation: `adr-lint` will never surface it against the change that
  violates it. Negation works (`"!vendor/**"`).
- **`pre_filter`** — cheap substring gate. If none of these strings appear in
  the diff, the model call is skipped entirely. Use it for ADRs that forbid
  specific symbols or libraries.

Set `status: proposed` when the decision is not yours to make. ADR-0002 was
filed that way — it recorded a choice already taken in code so it could be
ratified or reversed explicitly rather than remaining implicit. It was ratified
the same day, which closed an epic that had been blocked for weeks on a
decision nobody had written down.

## Superseding

Do not delete or silently edit an accepted ADR. Write a new one and mark the
old `superseded` with `superseded_by`. The failure this whole mechanism exists
to prevent is a decision reversed in code with no retraction — measured twice
in this fleet on 2026-08-08, once costing five days and a nearly-deployed
repair that would have re-armed something a rig had deliberately disabled.

## Running the linter

```bash
go install github.com/wbern/adr-lint/go/cmd/adr-lint@latest
adr-lint            # validates staged changes against doc/adr/
```

It runs automatically from `.githooks/pre-commit`, **advisory** — it reports
and never blocks, because the analysis is model-backed and non-deterministic.
It is not wired into CI, by adr-lint's own ADR-0003.

Requires the Claude Code CLI on PATH and logged in. Without it the hook prints
that it skipped and the commit proceeds; the skip is never silent.
