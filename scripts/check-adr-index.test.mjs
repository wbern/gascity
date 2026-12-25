import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const checker = path.join(root, 'scripts/check-adr-index.mjs')
const check = (dir) => spawnSync(process.execPath, [checker, dir], { encoding: 'utf8', timeout: 20000 })

// A fixture is a copy of this repo's real ADR corpus plus both scripts, so every
// case starts from a state the checker must accept and breaks exactly one fact.
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gascity-adr-index-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(path.join(dir, 'scripts'))
  mkdirSync(path.join(dir, 'doc/adr'), { recursive: true })
  for (const f of ['adr-for-files.mjs', 'check-adr-index.mjs']) copyFileSync(path.join(root, 'scripts', f), path.join(dir, 'scripts', f))
  for (const f of readdirSync(path.join(root, 'doc/adr')).filter((f) => f.endsWith('.md'))) {
    copyFileSync(path.join(root, 'doc/adr', f), path.join(dir, 'doc/adr', f))
  }
  return dir
}
const edit = (dir, file, fn) => {
  const p = path.join(dir, 'doc/adr', file)
  writeFileSync(p, fn(readFileSync(p, 'utf8')))
}
const firstAdr = (dir) => readdirSync(path.join(dir, 'doc/adr')).filter((f) => /^\d{4}-/.test(f)).sort()[0]

test('the real corpus and index are in sync', () => {
  const result = check(root)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /index in sync/)
})

test('an ADR missing from the index fails', (t) => {
  const dir = fixture(t)
  const file = firstAdr(dir)
  edit(dir, 'README.md', (s) => s.split('\n').filter((l) => !l.includes(`](${file})`)).join('\n'))
  const result = check(dir)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /must index ADR-0001 exactly once/)
})

test('an index status that disagrees with the frontmatter fails', (t) => {
  const dir = fixture(t)
  edit(dir, firstAdr(dir), (s) => s.replace(/^status: accepted$/m, 'status: deprecated'))
  const result = check(dir)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /ADR-0001 status "accepted" != frontmatter "deprecated"/)
})

test('a numbering gap fails', (t) => {
  const dir = fixture(t)
  writeFileSync(path.join(dir, 'doc/adr/0099-gap.md'), '---\nstatus: proposed\napplies_to:\n  - "x/**"\n---\n\n# 99. Gap\n')
  const result = check(dir)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /contiguous from 0001/)
})

test('a superseded ADR without an existing successor fails', (t) => {
  const dir = fixture(t)
  edit(dir, firstAdr(dir), (s) => s.replace(/^status: accepted$/m, 'status: superseded\nsuperseded_by: "0098"'))
  const result = check(dir)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /superseded_by 0098 does not exist/)
})

test('an ADR the review resolver cannot parse fails', (t) => {
  const dir = fixture(t)
  edit(dir, firstAdr(dir), (s) => s.replace(/^applies_to:\n(\s+- .*\n)+/m, ''))
  const result = check(dir)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /resolver refused the ADR corpus/)
})
