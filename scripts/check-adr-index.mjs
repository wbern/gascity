#!/usr/bin/env node
// Deterministic ADR corpus check (ADR-0012). Runs in CI (fork-verify `verify`).
// The model-backed adr-lint stays local and advisory (ADR-0001); this checks
// only facts a script can decide with no judgment:
//   - ADR files are numbered NNNN-slug.md, unique and contiguous from 0001;
//   - every ADR parses (status + applies_to), via the review gate's resolver;
//   - a superseded ADR names an existing successor in superseded_by;
//   - doc/adr/README.md indexes every ADR exactly once, every index link
//     resolves, and the index status agrees with the ADR's frontmatter.
// The review gate (gas-city-infra pr-review) attaches the ADRs a diff touches
// by applies_to, and this index to every review, so a stale index or a broken
// ADR silently changes what the reviewer grades against.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'))
const adrDir = path.join(root, 'doc/adr')
const problems = []

const files = fs.readdirSync(adrDir).filter((f) => f.endsWith('.md') && f !== 'README.md').sort()
const adrs = []
for (const file of files) {
  const match = file.match(/^(\d{4})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/)
  if (!match) { problems.push(`${file}: ADR files must be named NNNN-lowercase-slug.md`); continue }
  const text = fs.readFileSync(path.join(adrDir, file), 'utf8')
  const lines = text.split(/\r?\n/)
  const end = lines[0] === '---' ? lines.indexOf('---', 1) : -1
  const front = end > 0 ? lines.slice(1, end) : []
  const field = (name) => {
    const line = front.find((l) => l.startsWith(`${name}:`))
    return line ? line.slice(name.length + 1).trim().replace(/^["']|["']$/g, '') : ''
  }
  adrs.push({ file, id: match[1], status: field('status'), supersededBy: field('superseded_by') })
}

const ids = adrs.map((a) => a.id)
const expected = ids.map((_, i) => String(i + 1).padStart(4, '0'))
if (new Set(ids).size !== ids.length) problems.push(`duplicate ADR numbers: ${ids.join(', ')}`)
if (ids.join() !== expected.join()) problems.push(`ADR numbers must be contiguous from 0001; found ${ids.join(', ')}`)

// Parse with the exact resolver the review gate runs, so "parses here" means
// "the reviewer can bind it". A path no ADR governs makes it parse every file.
const resolver = path.join(root, 'scripts/adr-for-files.mjs')
const parsed = spawnSync(process.execPath, [resolver, 'no/such/path.adr-index-check'], { cwd: root, encoding: 'utf8', timeout: 20000 })
if (parsed.status !== 0) problems.push(`resolver refused the ADR corpus: ${(parsed.stderr || parsed.stdout).trim()}`)

for (const adr of adrs) {
  if (adr.status === 'superseded') {
    if (!/^\d{4}$/.test(adr.supersededBy)) problems.push(`${adr.file}: superseded ADR must name its successor in superseded_by`)
    else if (!ids.includes(adr.supersededBy)) problems.push(`${adr.file}: superseded_by ${adr.supersededBy} does not exist`)
  } else if (adr.supersededBy) {
    problems.push(`${adr.file}: superseded_by is set but status is ${adr.status || 'missing'}`)
  }
}

const readme = fs.readFileSync(path.join(adrDir, 'README.md'), 'utf8')
const rows = [...readme.matchAll(/^\|\s*\[(\d{4})\]\(([^)]+)\)\s*\|\s*([^|]+?)\s*\|/gm)]
  .map((m) => ({ id: m[1], link: m[2], status: m[3].trim() }))
for (const adr of adrs) {
  const hits = rows.filter((r) => r.id === adr.id)
  if (hits.length !== 1) { problems.push(`README.md must index ADR-${adr.id} exactly once (found ${hits.length})`); continue }
  const row = hits[0]
  if (row.link !== adr.file) problems.push(`README.md ADR-${adr.id} links ${row.link}, file is ${adr.file}`)
  const want = adr.status === 'superseded' ? `superseded by ${adr.supersededBy}` : adr.status
  if (row.status !== want) problems.push(`README.md ADR-${adr.id} status "${row.status}" != frontmatter "${want}"`)
}
for (const row of rows) {
  if (!ids.includes(row.id)) problems.push(`README.md indexes ADR-${row.id}, which has no file`)
  if (!fs.existsSync(path.join(adrDir, row.link))) problems.push(`README.md link ${row.link} does not resolve`)
}

if (problems.length) {
  for (const p of problems) console.error(`check-adr-index: ${p}`)
  process.exit(1)
}
console.log(`check-adr-index: ok (${adrs.length} ADRs, index in sync)`)
