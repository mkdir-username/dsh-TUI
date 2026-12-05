/**
 * The drift restart notice once reached the durable inbox without a producer
 * source (fixed in ba4101a4), and every log carrying such a row is unresumable:
 * the v4 reader admits only producer-owned sources. The repair stamps the
 * missing source on exactly those rows; this probe pins what it may touch.
 *
 * Run with: node scripts/verify-drift-source-repair.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { assertV4RowAdmission } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { scanDriftSources, repairDriftSources } from './repair-drift-source.mjs'

const DRIFT_TEXT = '## Release drift — MUST\n\nThis session\'s process booted runtime release `a`; `~/.dsh/runtime/current` is `b`.'

const message = (id, text, source) => ({
  id, role: 'user', content: [{ type: 'text', text }], ...(source === undefined ? {} : { source }),
})
const spliced = (seq, inserted) => ({ type: 'agent/inbox/spliced', seq, time: 1796490000000 + seq, data: { target: 'next-step', start: 0, removedCount: 0, inserted } })

const cleanUser = { type: 'user/message', seq: 0, time: 1796490000000, data: message('m0', 'привет', { kind: 'user' }) }
const poisonedDrift = spliced(1, [message('m1', DRIFT_TEXT, undefined)])
const cleanSpliced = spliced(2, [message('m2', 'очередь', { kind: 'user' })])
const foreignSourceless = spliced(3, [message('m3', 'не drift, тоже без source', undefined)])
const rows = [cleanUser, poisonedDrift, cleanSpliced, foreignSourceless]

const dir = mkdtempSync(join(tmpdir(), 'drift-repair-'))
const log = join(dir, 'session.v4.jsonl.zstd')
const plain = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
const compress = spawnSync('zstd', ['-q', '-f', '-o', log, '-'], { input: plain })
assert.equal(compress.status, 0, 'the fixture log compresses')
const original = readFileSync(log)

const decompress = path => spawnSync('zstd', ['-dc', path], { maxBuffer: 1 << 30 }).stdout.toString('utf8')
const strictSourceOk = m => {
  const s = m.source
  return !!s && typeof s === 'object' && typeof s.kind === 'string' && s.kind.length > 0 && s.kind !== 'plugin'
}

// --- the scan names only the drift rows --------------------------------------

{
  const found = scanDriftSources(log)
  assert.deepEqual(found, [{ seq: 1, index: 0 }], 'only the source-less drift notice is reported')
}

// --- the repair stamps the producer and nothing else -------------------------

{
  const result = repairDriftSources(log)
  assert.equal(result.repaired, 1, 'exactly the drift row is repaired')
  const lines = decompress(log).split('\n').filter(line => line !== '')
  assert.equal(lines.length, rows.length, 'no row is added or dropped')
  assert.equal(lines[0], JSON.stringify(cleanUser), 'untouched rows keep their exact bytes')
  assert.equal(lines[2], JSON.stringify(cleanSpliced), 'a sourced splice keeps its exact bytes')
  assert.equal(lines[3], JSON.stringify(foreignSourceless), 'a source-less message of another producer is not rewritten')
  const repaired = JSON.parse(lines[1])
  assert.deepEqual(repaired.data.inserted[0].source, { kind: 'release-drift' }, 'the drift notice names its producer')
  assert.deepEqual(repaired.data.inserted[0].content, poisonedDrift.data.inserted[0].content, 'the instruction text is preserved')
  for (const line of lines) assertV4RowAdmission(JSON.parse(line))
  assert.ok(strictSourceOk(repaired.data.inserted[0]), 'the repaired row passes native source admission')
  const backup = join(dir, 'session.v4.jsonl.zstd.bak-drift-repair')
  assert.ok(existsSync(backup), 'the pre-repair log is kept beside the repaired one')
  assert.deepEqual(readFileSync(backup), original, 'the backup is the untouched original')
}

// --- a second pass is a no-op -------------------------------------------------

{
  const before = readFileSync(log)
  const result = repairDriftSources(log)
  assert.equal(result.repaired, 0, 'an already repaired log is not rewritten')
  assert.deepEqual(readFileSync(log), before, 'and its bytes stay put')
  assert.deepEqual(scanDriftSources(log), [], 'the scan agrees the log is clean')
}

// --- a live owner blocks the rewrite -----------------------------------------

{
  const live = join(dir, 'live')
  const liveLog = join(live, 'session.v4.jsonl.zstd')
  spawnSync('mkdir', ['-p', live])
  writeFileSync(join(live, 'session.lock'), 'pid 424242\n')
  const compressLive = spawnSync('zstd', ['-q', '-f', '-o', liveLog, '-'], { input: plain })
  assert.equal(compressLive.status, 0)
  const result = repairDriftSources(liveLog)
  assert.equal(result.repaired, 0, 'a non-empty lock means a live owner: no rewrite')
  assert.deepEqual(readFileSync(liveLog), original, 'the owned log keeps its bytes')
  assert.deepEqual(readdirSync(live).sort(), ['session.lock', 'session.v4.jsonl.zstd'], 'no backup appears for an owned log')
}

console.log('verify-drift-source-repair: ok')
