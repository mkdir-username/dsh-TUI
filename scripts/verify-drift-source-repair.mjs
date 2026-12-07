/**
 * The drift restart notice once reached the durable inbox without a producer
 * source (fixed in ba4101a4), and every log carrying such a row is unresumable:
 * the v4 reader admits only producer-owned sources. The repair stamps the
 * missing source on exactly those rows; this probe pins what it may touch.
 *
 * Run with: node --import tsx/esm scripts/verify-drift-source-repair.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { assertV4RowAdmission } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { SessionWriteLease } from '@deepseek-ai/dsh-session-persistence-jsonl/src/lease.ts'
import { scanDriftSourcesInLog as scanDriftSources, repairDriftSourcesInLog as repairDriftSources, healSessionDriftSources } from '../src/dsh-adapter/compat/driftSourceRepair.ts'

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
writeFileSync(log, zstdCompressSync(Buffer.from(plain)))
const original = readFileSync(log)

const decompress = path => zstdDecompressSync(readFileSync(path)).toString('utf8')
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
  const result = await repairDriftSources(log)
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
  const result = await repairDriftSources(log)
  assert.equal(result.repaired, 0, 'an already repaired log is not rewritten')
  assert.deepEqual(readFileSync(log), before, 'and its bytes stay put')
  assert.deepEqual(scanDriftSources(log), [], 'the scan agrees the log is clean')
}

// --- a live owner blocks the rewrite -----------------------------------------

{
  const live = join(dir, 'live')
  const liveLog = join(live, 'session.v4.jsonl.zstd')
  mkdirSync(live, { recursive: true })
  writeFileSync(liveLog, zstdCompressSync(Buffer.from(plain)))
  // The core lease flocks an ALWAYS-EMPTY session.lock: size is not ownership.
  const lease = await SessionWriteLease.acquire(live, 'live-session')
  try {
    const result = await repairDriftSources(liveLog)
    assert.equal(result.repaired, 0, 'a held kernel lease means a live owner: no rewrite')
    assert.deepEqual(readFileSync(liveLog), original, 'the owned log keeps its bytes')
    assert.deepEqual(readdirSync(live).sort(), ['session.lock', 'session.v4.jsonl.zstd'], 'no backup appears for an owned log')
  } finally { await lease.release() }
  const after = await repairDriftSources(liveLog)
  assert.equal(after.repaired, 1, 'once the lease is released the heal proceeds')
}

// --- sessionId layout: heal находит журнал сам ------------------------------

{
  const home = mkdtempSync(join(tmpdir(), 'drift-repair-home-'))
  process.env.DSH_HOME = home
  const sid = '11111111-2222-3333-4444-555555555555'
  const sdir = join(home, 'sessions', 'ws', sid)
  mkdirSync(sdir, { recursive: true })
  const slog = join(sdir, 'session.v4.jsonl.zstd')
  writeFileSync(slog, zstdCompressSync(Buffer.from(plain)))
  writeFileSync(join(sdir, 'session.lock'), '')
  const found = await healSessionDriftSources(sid)
  assert.equal(found.repaired, 1, 'heal locates the log by session id alone')
  assert.deepEqual(scanDriftSources(slog), [], 'and the located log is clean afterwards')
  delete process.env.DSH_HOME
}

// --- plaintext encoding survives --------------------------------------------

{
  const plainLog = join(dir, 'plain.jsonl')
  writeFileSync(plainLog, plain)
  const result = await repairDriftSources(plainLog)
  assert.equal(result.repaired, 1)
  assert.ok(readFileSync(plainLog, 'utf8').startsWith('{'), 'plaintext stays plaintext')
  assert.deepEqual(scanDriftSources(plainLog), [])
}

// --- multi-frame zstd keeps every frame's rows -------------------------------

{
  const frameLog = join(dir, 'frames.jsonl.zstd')
  const half = Math.ceil(rows.length / 2)
  const part = rs => rs.map(r => JSON.stringify(r)).join('\n') + '\n'
  const f1 = zstdCompressSync(Buffer.from(part(rows.slice(0, half))))
  const f2 = zstdCompressSync(Buffer.from(part(rows.slice(half))))
  writeFileSync(frameLog, Buffer.concat([f1, f2]))
  const result = await repairDriftSources(frameLog)
  assert.equal(result.repaired, 1)
  const lines = decompress(frameLog).split('\n').filter(l => l !== '')
  assert.equal(lines.length, rows.length, 'every frame row survives the rewrite')
  const frameCount = buf => {
    let n = 0
    for (let i = 0; i + 4 <= buf.length; i++) if (buf.readUInt32LE(i) === 0xfd2fb528) n += 1
    return n
  }
  assert.equal(frameCount(readFileSync(frameLog)), 2, 'frame boundaries survive: the bounded reader caps per-frame output')
}

// --- torn plaintext tail is not committed ------------------------------------

{
  const tornPlain = join(dir, 'torn-plain.jsonl')
  writeFileSync(tornPlain, plain + '{"type":"user/message","seq":9')
  const result = await repairDriftSources(tornPlain)
  assert.equal(result.repaired, 1, 'the committed poisoned row is healed')
  const text = readFileSync(tornPlain, 'utf8')
  assert.ok(text.endsWith('\n'), 'the rewrite is newline-terminated')
  assert.equal(text.split('\n').filter(l => l !== '').length, rows.length, 'the unterminated partial record is dropped, not committed')
}

// --- torn final frame: heal is a no-op, never the first thrower -------------

{
  const tornLog = join(dir, 'torn.jsonl.zstd')
  const full = zstdCompressSync(Buffer.from(plain))
  writeFileSync(tornLog, full.subarray(0, Math.floor(full.length / 2)))
  const before = readFileSync(tornLog)
  const result = await repairDriftSources(tornLog)
  assert.equal(result.repaired, 0, 'a torn log is not rewritten')
  assert.deepEqual(readFileSync(tornLog), before, 'a torn log keeps its bytes')
}

console.log('verify-drift-source-repair: ok')
