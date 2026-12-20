---
status: proposed
date: 2026-12-20
applies_to:
  - "examples/gc-mcp/src/briefing.ts"
  - "examples/gc-mcp/src/voice.ts"
  - "examples/gc-mcp/src/tools.ts"
  - "internal/api/**"
  - "cmd/gc/cmd_citystatus.go"
  - "cmd/gc/cmd_ready.go"
  - "internal/readywork/**"
pre_filter:
  - "what_is_working_on"
  - "session_state"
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

gc-mcp does not follow this today. Its summary tools compute their answers in
TypeScript from raw API reads, while the nearest `gc` commands compute their own
answers in Go. The same question therefore has two or three implementations that
can drift.

### Inventory

| gc-mcp tool | Current TS source | Closest CLI command | Existing API operation | Proposed API operation |
| --- | --- | --- | --- | --- |
| `briefing` | `examples/gc-mcp/src/briefing.ts` (`buildBriefingTools`, handler at the `briefing` tool): fans out over `/status`, `/sessions`, `/pending`, gates, `/events?type=bead.closed`, `/mail?status=unread`, `/beads?status=in_progress`, then ranks and phrases; mail flagging is `isFlaggedMail` (`briefing.ts:87`) and finished-work filtering is `AUTOMATED_TITLE` (`briefing.ts:94`) | none; the nearest are `gc status` (`cmd/gc/cmd_citystatus.go`, `cmdCityStatus`) and `gc ready` (`cmd/gc/cmd_ready.go`, `cmdReady`) | none as a unit; the parts are `GET /status`, `/pending`, `/events`, `/mail`, `/beads` (`internal/api/supervisor_city_routes.go`) | `GET /v0/city/{cityName}/summary/briefing` (facts only, see Decision 1) |
| `what_is_working_on` | handler in `examples/gc-mcp/src/briefing.ts` (`briefing.ts:351`); it calls `deriveState` and `stateSource`, which are defined in `examples/gc-mcp/src/voice.ts:70,79` and only imported by `briefing.ts:10`. Reads `/session/{id}`, `/pending`, `/session/{id}/pending`, `/bead/{id}` | `gc session list` and `gc session peek` (`cmd/gc/cmd_session.go`) show sessions but derive no state | `GET /session/{id}`, `/session/{id}/pending`, `/pending`, `/bead/{id}` | `GET /v0/city/{cityName}/session/{id}/summary` (facts only; singular `/session/{id}` matches `supervisor_city_routes.go:404`) |
| `session_state` (the busy / idle / waiting tool described at `examples/gc-mcp/src/voice.ts:186`) | `examples/gc-mcp/src/voice.ts` (`buildVoiceTools`, handler `session_state`): the same `deriveState` over `/session/{id}` and `/session/{id}/pending`; `deriveState` also serves `anything-back.ts:115` and `turnState` | `gc session peek` | `GET /session/{id}`, `/session/{id}/pending` | the same session facts operation as `what_is_working_on` |
| `whats_new` | `examples/gc-mcp/src/tools.ts` (`whats_new`): pages `/events` up to three times and counts by type | `gc events` (`cmd/gc/cmd_events.go`) | `GET /events?since=` | none; it stays a client-side count over `/events` (see Decision 5) |
| `city_status` | `examples/gc-mcp/src/tools.ts` (`city_status`): reads `/status` and `/usage`, joins the counts into one line | `gc status` (`cmd/gc/cmd_citystatus.go`; `snapshotFromStatusView` projects `api.StatusView`) | `GET /status` (`humaHandleStatus`, `StatusBody`), `GET /usage` | none; `StatusBody` already returns the structured facts |
| `ready_work` (adjacent) | `examples/gc-mcp/src/tools.ts:193` (`ready_work`) | `gc ready` (`cmd/gc/cmd_ready.go`) | gc-mcp calls `GET /beads/ready/summary` (`humaHandleBeadReadySummary`); the one-reader endpoint is `GET /work/ready` | none; see below |

`ready_work` is only partly the model this ADR generalises. `internal/readywork`
is "the one reader behind two surfaces" (its package doc): `gc ready` and
`GET /work/ready` produce the same rows by construction. gc-mcp does not call
that endpoint. It calls `/beads/ready/summary`, which reaches
`humaHandleBeadReady` and `internal/readywork/doc.go` calls "a separate
reader". So the CLI and gc-mcp are not yet one projection for ready work either;
Migration step 3 closes that.

`city_status` is mostly there already: gc-mcp projects `StatusBody`, and `gc
status` projects the same `StatusView` when the API answers. That sharing holds
only on the API route: `cmdCityStatusLocalFallback`
(`cmd/gc/cmd_citystatus.go:232`) builds its own view directly from the stores
when no API is reachable, so the two can still differ there. The real gaps are
`briefing`, `what_is_working_on` and `session_state`, where ranking and state
derivation live only in TypeScript.

## Decision

1. **One domain package would own summary facts, and Go returns raw facts
   only.** A package (provisionally `internal/summary`, see Open questions)
   assembles typed observed facts from the existing domain packages (`beads`,
   `mail`, `session`, `events`): for mail, sender, subject and timestamps; for
   decisions (gate beads), the gate's `await_type`, status and title; for a
   session, `program_status`, turn state, lifecycle state,
   activity, running flag and pending-interaction facts; for finished work, the
   bead's id, title, type and closed time. It performs no ranking, no flagging,
   no filtering by heuristic, no state classification and no rendering, and
   imports nothing from `cmd/gc` or `internal/api`.
2. **The API exposes typed facts, one endpoint per summary.** Each summary has
   its own Huma-registered operation with its own typed response (no
   `map[string]any`, no `json.RawMessage`), so the generated OpenAPI spec and
   the generated TS types describe each shape exactly. One parameterised
   endpoint is rejected: the briefing and a single session's facts share no
   fields, so a union type would trade type precision for fewer routes.
3. **The CLI and gc-mcp both project the same facts.** `gc` renders them as
   terminal text and `--json`; gc-mcp renders them as spoken or written text.
   Neither side re-reads the raw domain for the same question.
4. **Voice-friendliness is a client concern.** The API returns structured facts
   (ids, states, counts, timestamps) and never a sentence. gc-mcp keeps
   spoken-name shortening, clipping to `BRIEFING_MAX`, the `voice`/`text`
   formats, `untrusted(...)` wrapping of bead titles, and the per-client "since
   your last briefing" memory.
5. **What stays in gc-mcp.** All judgment stays in the client or the prompt:
   which mail is worth interrupting for (`isFlaggedMail` matches the role names
   `mayor` and `owner` and phrases such as "decision needed"), which finished
   beads are noise (`AUTOMATED_TITLE`), how needs-owner-first items rank, and
   whether a session is "stuck" (`deriveState` matches `strand|fail|error|crash|stuck|quarantin|dead`
   in the raw state). Moving any of these into Go would put a role name in Go,
   which `AGENTS.md` forbids, and a judgment call in Go, which the Primitive
   Test rejects. `whats_new` stays a client-side count over `/events`, and
   `city_status` stays a client-side sentence over `StatusBody` plus `/usage`,
   including the step-up unlock line. Both are revisited only if a second client
   needs the same aggregation.
6. **No Go threshold judgments.** Facts carry the observed values and their
   source (for a session, the field `stateSource` names today). A fact is never
   a conclusion such as "looks stuck", and Go applies no threshold to produce
   one. Where a client wants a conclusion it derives it from the facts.

### Migration order

Each item is its own PR, and each must pass the Primitive Test
(`engdocs/contributors/primitive-test.md`: Atomicity; becomes more useful as
models improve; transport rather than cognition) before implementation starts.
An item that fails stays in gc-mcp.

1. `briefing`: land the raw-facts briefing operation and
   `GET /v0/city/{cityName}/summary/briefing`, with a `gc briefing` CLI
   projection as its second consumer; reduce `briefing.ts` to ranking,
   flagging and rendering over those facts. (Held until this ADR is ratified.)
2. `what_is_working_on` and `session_state`: session facts and
   `GET /v0/city/{cityName}/session/{id}/summary`; `gc session` gains the same
   view; `deriveState` in `voice.ts` classifies from those facts.
3. `ready_work`: move gc-mcp from `/beads/ready/summary` to `/work/ready` so it
   shares the `internal/readywork` reader with `gc ready`.
4. `gc status` adopts any shared fact types introduced by 1 and 2 where they
   overlap, and `cmdCityStatusLocalFallback` is checked against the API view;
   no behavior change.
5. Re-evaluate `whats_new` and `city_status` against Decision 5.

## Open questions for the ratifier

1. Should any classification live in Go at all? This ADR says no: Go returns
   observed facts and every flag, rank, filter and "stuck" call stays in the
   client.
2. Is `internal/summary` justified before a second consumer exists? With no CLI
   briefing today it would have one consumer, which conflicts with the
   no-premature-abstraction rule. Migration step 1 resolves this by adding
   `gc briefing` in the same change; the alternative is to land the package only
   when a second consumer does.
3. Should `ready_work` move to `/work/ready` (step 3), or is the federation
   difference between the two readers intended for remote clients?
4. Is `GET /summary/...` new SDK surface that needs the Primitive Test run at
   ratification rather than per item?

## Consequences

**Positive:**
- One implementation of fact gathering; the CLI and gc-mcp cannot disagree about
  the underlying state of mail, sessions and finished work.
- Typed generated clients replace hand-shaped `any` reads in gc-mcp.
- Spoken text and ranking heuristics can change without a Go release.

**Negative:**
- A new package and new API operations to maintain, plus spec regeneration
  (`TestOpenAPISpecInSync`) and `make dashboard-check` for each.
- gc-mcp is coupled to a newer controller for the migrated tools.
- Ranking and classification stay in TypeScript, so a second client that wants
  them must reimplement them.

**Neutral:**
- No code changes with this ADR; status stays `proposed` until William ratifies
  it.

## References

- `AGENTS.md` (Architecture, typed-wire and object-model invariants)
- `engdocs/architecture/api-control-plane.md`
- `engdocs/contributors/primitive-test.md`
- [ADR-0009](0009-agents-work-from-evidence.md)
- `internal/readywork/doc.go`
