---
status: proposed
date: 2026-12-20
applies_to:
  - "examples/gc-mcp/src/briefing.ts"
  - "examples/gc-mcp/src/tools.ts"
  - "internal/api/**"
  - "cmd/gc/cmd_citystatus.go"
  - "cmd/gc/cmd_ready.go"
  - "internal/readywork/**"
pre_filter:
  - "what_is_working_on"
  - "briefing"
  - "whats_new"
  - "city_status"
---

# 13. The CLI and remote clients project one shared summary from a domain package

## Context

`AGENTS.md` makes the object model the center: `internal/{beads, mail, convoy,
session, ...}` is the canonical domain, and the CLI (`cmd/gc/`) and the
HTTP+SSE API (`internal/api/`) are projections over it. Neither re-implements
domain logic.

gc-mcp does not follow this today. Four of its summary tools compute their
answers in TypeScript from raw API reads, while the nearest `gc` commands
compute their own answers in Go. The same question therefore has two or three
implementations that can drift.

### Inventory

| gc-mcp tool | Current TS source | Closest CLI command | Existing API operation | Proposed API operation |
| --- | --- | --- | --- | --- |
| `briefing` | `examples/gc-mcp/src/briefing.ts` (`buildBriefingTools`, handler at the `briefing` tool): fans out over `/status`, `/sessions`, `/pending`, gates, `/events?type=bead.closed`, `/mail?status=unread`, `/beads?status=in_progress`, then ranks and phrases | none; the nearest are `gc status` (`cmd/gc/cmd_citystatus.go`, `cmdCityStatus`) and `gc ready` (`cmd/gc/cmd_ready.go`, `cmdReady`) | none as a unit; the parts are `GET /status`, `/pending`, `/events`, `/mail`, `/beads` (`internal/api/supervisor_city_routes.go`) | `GET /v0/city/{cityName}/summary/briefing` |
| `what_is_working_on` | `examples/gc-mcp/src/briefing.ts` (handler at the `what_is_working_on` tool; `deriveState`, `stateSource`): reads `/session/{id}`, `/pending`, `/session/{id}/pending`, `/bead/{id}` and derives working, waiting, stuck, idle | `gc session list` and `gc session peek` (`cmd/gc/cmd_session.go`) show sessions but derive no state sentence | `GET /session/{id}`, `/session/{id}/pending`, `/pending`, `/bead/{id}` | `GET /v0/city/{cityName}/summary/sessions/{id}/activity` |
| `whats_new` | `examples/gc-mcp/src/tools.ts` (`whats_new`): pages `/events` up to three times and counts by type | `gc events` (`cmd/gc/cmd_events.go`) | `GET /events?since=` | none; it stays a client-side count over `/events` (see Decision 5) |
| `city_status` | `examples/gc-mcp/src/tools.ts` (`city_status`): reads `/status` and `/usage`, joins the counts into one line | `gc status` (`cmd/gc/cmd_citystatus.go`; `snapshotFromStatusView` already projects `api.StatusView`) | `GET /status` (`humaHandleStatus`, `StatusBody`), `GET /usage` | none; `StatusBody` already returns the structured facts |
| `ready_work` (adjacent) | `examples/gc-mcp/src/tools.ts` (`ready_work`) | `gc ready` (`cmd/gc/cmd_ready.go`) | `GET /beads/ready/summary`, `GET /work/ready` | none; already shared through `internal/readywork` |

`ready_work` is the model this ADR generalises. `internal/readywork` is "the
one reader behind two surfaces" (its package doc): the CLI and the API produce
the same rows by construction, and gc-mcp projects the API. `city_status` is
mostly there already: the CLI and gc-mcp both project `StatusBody`, and only
the sentence differs. The real gaps are `briefing` and `what_is_working_on`,
where ranking and state derivation live only in TypeScript.

## Decision

1. **One domain package owns summary facts.** A new `internal/summary` package
   computes typed facts (needs-owner-first items, per-session activity state,
   recently finished work, unread mail that matters) from the existing domain
   packages (`beads`, `mail`, `session`, `events`). It performs no rendering
   and imports nothing from `cmd/gc` or `internal/api`.
2. **The API exposes typed facts, one endpoint per summary.** Each summary has
   its own Huma-registered operation with its own typed response (no
   `map[string]any`, no `json.RawMessage`), so the generated OpenAPI spec and
   the generated TS types describe each shape exactly. One parameterised
   endpoint is rejected: the briefing and a single session's activity share no
   fields, so a union type would trade type precision for fewer routes.
3. **The CLI and gc-mcp both project the same facts.** `gc` renders them as
   terminal text and `--json`; gc-mcp renders them as spoken or written text.
   Neither recomputes ranking or state derivation.
4. **Voice-friendliness is a client concern.** The API returns structured
   facts (ids, states, counts, timestamps, reasons) and never a sentence. gc-mcp
   keeps spoken-name shortening, clipping to `BRIEFING_MAX`, the `voice`/`text`
   formats, `untrusted(...)` wrapping of bead titles, and the per-client
   "since your last briefing" memory.
5. **What stays in gc-mcp.** `whats_new` stays a client-side count over
   `/events`: counting by type is rendering, not domain judgment, and `/events`
   is already typed and paged. `city_status` stays a client-side sentence over
   `StatusBody` plus `/usage`, including the step-up unlock line. Both are
   revisited only if a second client needs the same aggregation.
6. **Judgment stays out of Go.** Facts report observed state and the evidence
   for it. They do not decide that an agent "looks stuck"; where gc-mcp says so
   today, the derivation is moved only if it can be stated as a threshold over
   observed fields that the CLI would also show, otherwise the decision stays
   with the client or the prompt (ZFC).

### Migration order

Each item is its own PR, and each must pass the Primitive Test
(`engdocs/contributors/primitive-test.md`: Atomicity, Bitter Lesson, ZFC)
before implementation starts. An item that fails stays in gc-mcp.

1. `briefing`: introduce `internal/summary` briefing facts and
   `GET .../summary/briefing`; reduce `briefing.ts` to rendering. (Held until
   this ADR is ratified.)
2. `what_is_working_on`: session activity facts and
   `GET .../summary/sessions/{id}/activity`; `gc session` gains the same view.
3. `gc status` and `gc ready` adopt any shared fact types introduced by 1 and 2
   where they overlap; no behavior change.
4. Re-evaluate `whats_new` and `city_status` against Decision 5.

## Consequences

**Positive:**
- One implementation of ranking and state derivation; the CLI and gc-mcp
  cannot disagree about what needs the owner first.
- Typed generated clients replace hand-shaped `any` reads in gc-mcp.
- Spoken text can change without a Go release.

**Negative:**
- A new package and two new API operations to maintain, plus spec regeneration
  (`TestOpenAPISpecInSync`) and `make dashboard-check` for each.
- gc-mcp is coupled to a newer controller for the migrated tools.

**Neutral:**
- No code changes with this ADR; status stays `proposed` until William ratifies
  it.

## References

- `AGENTS.md` (Architecture, typed-wire and object-model invariants)
- `engdocs/architecture/api-control-plane.md`
- `engdocs/contributors/primitive-test.md`
- [ADR-0009](0009-agents-work-from-evidence.md)
- `internal/readywork/doc.go`
