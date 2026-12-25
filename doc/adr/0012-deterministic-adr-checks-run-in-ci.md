---
status: accepted
date: 2026-12-25
applies_to:
  - "doc/adr/**/*.md"
  - "scripts/adr-for-files*.mjs"
  - "scripts/check-adr-index*.mjs"
  - ".github/workflows/fork-verify.yml"
pre_filter:
  - "adr"
  - "ADR"
---

# 12. Deterministic ADR checks run in CI; model-backed adr-lint stays local

## Context

ADR-0001 keeps `adr-lint` local and advisory, and says why: it is
model-backed, so the same diff can pass once and fail once, and running it in CI
would need a maintainer's model credentials as a repo secret.

Since then the ADRs became load-bearing in a second place. The fork's PR review
gate (gas-city-infra's `pr-review-patrol.sh`, the `gas-city-wbern-pr-review`
order on GC3) resolves the ADRs a diff touches with `scripts/adr-for-files.mjs`
and attaches them, with `doc/adr/README.md`, to every review; its verdict is the
required `code-review` status on `develop`. A malformed ADR makes the resolver
fail and the review fail closed. A stale index or a wrong status silently
changes what the reviewer grades against. CRM's pipeline, which the fork now
mirrors (gas-city-infra gci-ns8nou), checks its ADR corpus in its required CI.
Nothing checked this repo's corpus: the resolver's own test ran nowhere.

## Decision

Run the **deterministic** ADR checks in the required `verify` job of
`fork-verify.yml`:

- `scripts/check-adr-index.mjs`: ADR files are `NNNN-slug.md`, unique and
  contiguous; every ADR parses with the review gate's resolver; a superseded ADR
  names an existing successor; `README.md` indexes each ADR exactly once with
  a resolving link and a status that matches the frontmatter.
- `node --test` over `scripts/adr-for-files.test.mjs` and
  `scripts/check-adr-index.test.mjs`.

These are pure functions of the repository: no model, no secret, no network,
the same answer every run. They are the half of ADR checking that ADR-0001's
reasons do not apply to.

`adr-lint` itself is unchanged: local, advisory, never in CI. Judging whether a
diff honours a decision stays with the model, in the review gate and the
author's pre-submit audit (the fork worker formula's `adr-self-audit` step).

## Consequences

A PR that adds, renames, supersedes or edits an ADR without keeping the index
and frontmatter consistent fails `verify` instead of quietly changing review
scope. New ADRs must be added to `README.md` in the same PR.

ADRs, `adr-for-files`, `check-adr-index` and the fork-verify steps are
fork-only. They are excluded from upstream contributions to
`gastownhall/gascity`, which has no `doc/adr`.

This refines ADR-0001; it does not supersede it.
