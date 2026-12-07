/** Title cache: only a log whose stamp still matches the TUI index may answer with its cached title. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { freshTitles, readTitleIndex, scanTitle, scanTitles } from '../adapters/dsh/title-cache.mjs'
import { zstdCompressSync } from 'node:zlib'

const LOG = join('.dsh', 'sessions', '--proj--', 's1', 'session.v4.jsonl.zstd')

function stamp(path) {
  const stats = statSync(path, { bigint: true })
  return `${stats.dev}:${stats.ino}:${stats.birthtimeNs}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
}

/** A home with one persisted log and an index document built from `derived` overrides. */
function fixture(derived = {}, { version = 4, document } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dst-titles-'))
  const log = join(root, LOG)
  mkdirSync(dirname(log), { recursive: true })
  writeFileSync(log, 'zstd-bytes')
  const record = { title: 'Отладка даты', titleComplete: true, titleSource: 'auto', artifactStamp: stamp(log), ...derived }
  mkdirSync(join(root, '.dsh-tui'))
  writeFileSync(
    join(root, '.dsh-tui/session-index.json'),
    document ?? JSON.stringify({ version, entries: { s1: { derived: record } } }),
  )
  return root
}

test('a fresh stamp yields the indexed title', () => {
  const home = fixture()
  assert.deepEqual([...freshTitles({ home, ids: ['s1'] })], [['s1', 'Отладка даты']])
})

test('a moved stamp is not trusted', () => {
  const home = fixture({ artifactStamp: '1:2:3:4:5:6' })
  assert.equal(freshTitles({ home, ids: ['s1'] }).size, 0)
})

test('an incomplete title is not trusted', () => {
  const home = fixture({ titleComplete: false })
  assert.equal(freshTitles({ home, ids: ['s1'] }).size, 0)
})

test('a certified fallback is a known-empty answer, not a title', () => {
  const home = fixture({ titleSource: 'fallback', title: 'username' })
  const titles = freshTitles({ home, ids: ['s1'] })
  assert.equal(titles.size, 1)
  assert.equal(titles.get('s1'), null)
})

test('an uncertified fallback still needs a scan or fold', () => {
  const home = fixture({ titleSource: 'fallback', title: 'username', titleComplete: false })
  assert.equal(freshTitles({ home, ids: ['s1'] }).size, 0)
})

test('an unknown schema version yields an empty cache', () => {
  const home = fixture({}, { version: 3 })
  assert.equal(readTitleIndex(home).size, 0)
  assert.equal(freshTitles({ home, ids: ['s1'] }).size, 0)
})

test('damaged json yields an empty cache', () => {
  const home = fixture({}, { document: '{' })
  assert.equal(readTitleIndex(home).size, 0)
})

test('a missing index or an empty id list yields an empty cache', () => {
  const home = fixture()
  assert.equal(freshTitles({ home, ids: [] }).size, 0)
  assert.equal(freshTitles({ home: join(home, 'absent'), ids: ['s1'] }).size, 0)
})

test('the scanner takes the last session/title event', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dst-scan-'))
  const path = join(root, 'session.v4.jsonl')
  writeFileSync(path, [
    JSON.stringify({ type: 'session/banner', data: {} }),
    JSON.stringify({ type: 'session/title', data: { title: 'Первый' } }),
    'not json at all',
    JSON.stringify({ type: 'session/title', data: { title: 'Последний' } }),
  ].join('\n'))
  assert.equal(await scanTitle(path), 'Последний')
})

test('the scanner reads a compressed log and ignores logs without a title', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dst-scan-'))
  const compressed = join(root, 'logged.v4.jsonl.zstd')
  writeFileSync(compressed, zstdCompressSync(Buffer.from([
    JSON.stringify({ type: 'session/title', data: { title: 'Из zstd' } }),
    JSON.stringify({ type: 'turn/end', data: {} }),
  ].join('\n'))))
  assert.equal(await scanTitle(compressed), 'Из zstd')
  const plain = join(root, 'empty.v4.jsonl')
  writeFileSync(plain, JSON.stringify({ type: 'turn/end', data: {} }))
  assert.equal(await scanTitle(plain), undefined)
})
