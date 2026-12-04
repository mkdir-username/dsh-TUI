/**
 * Release-drift chip: the footer's version field must stay neutral while this
 * window runs the release the launcher points at, and flip to a warning marker
 * the moment a newer release lands on disk.
 *
 * Two halves are pinned here. The reader is checked against a throwaway runtime
 * directory (`releases/<id>` directories with real mtimes, an append-only
 * lifecycle log, a `current` symlink), because the interesting cases are order
 * and absence, not the happy path. The formatter is checked as a pure function:
 * the warning must name the running version, never invent one.
 *
 * Plain node:assert, no framework — the repository has no test runner.
 * Run with: node --import tsx/esm scripts/verify-release-drift.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  bootReleaseOf,
  currentReleaseOf,
  releaseChip,
  releaseDrift,
  resolveReleaseDrift,
  shortReleaseId,
} from '../src/dsh-adapter/release-drift.ts'

/** One throwaway runtime root with two releases of different ages. */
function runtime() {
  const root = mkdtempSync(join(tmpdir(), 'release-drift-'))
  const old = join(root, 'releases', 'aaaaaaaa-1111-2222-3333-444444444444')
  const fresh = join(root, 'releases', 'bbbbbbbb-5555-6666-7777-888888888888')
  mkdirSync(old, { recursive: true })
  mkdirSync(fresh, { recursive: true })
  const hourAgo = Date.now() / 1000 - 3600
  utimesSync(old, hourAgo, hourAgo)
  const lifecycle = join(root, 'lifecycle.jsonl')
  writeFileSync(lifecycle, [
    // The window this process would be: booted an hour ago from the older release.
    JSON.stringify({ event: 'boot', time: 'T1', release: old, bootId: 'b1', pid: 4242, ppid: 1, tty: 'attached' }),
    JSON.stringify({ event: 'exit', code: 0, time: 'T2', release: old, bootId: 'b1', pid: 4242, ppid: 1, tty: 'attached' }),
    // Another window, booted from the fresh release.
    JSON.stringify({ event: 'boot', time: 'T3', release: fresh, bootId: 'b2', pid: 4343, ppid: 1, tty: 'attached' }),
    '',
  ].join('\n'))
  const pointer = join(root, 'current')
  symlinkSync(fresh, pointer)
  return { root, old, fresh, lifecycle, pointer }
}

// --- short ids ---------------------------------------------------------------

assert.equal(shortReleaseId('/x/releases/abc-123'), 'abc-123')
assert.equal(shortReleaseId('/x/.managed/deadbeef/release'), 'deadbeef', 'a managed pointer names its hash segment')
assert.equal(currentReleaseOf(join(tmpdir(), 'definitely-missing')), undefined, 'a dead pointer has no id')
{
  const { pointer } = runtime()
  assert.equal(currentReleaseOf(pointer), 'bbbbbbbb-5555-6666-7777-888888888888', 'the pointer resolves through its symlink')
}

// --- boot records ------------------------------------------------------------

{
  const { lifecycle } = runtime()
  const text = readFileSync(lifecycle, 'utf8')
  assert.equal(bootReleaseOf(text, 4242), 'aaaaaaaa-1111-2222-3333-444444444444')
  assert.equal(bootReleaseOf(text, 4343), 'bbbbbbbb-5555-6666-7777-888888888888')
  assert.equal(bootReleaseOf(text, 9999), undefined, 'an unknown pid has no release')
  assert.equal(bootReleaseOf(text, 0), undefined, 'pid 0 is not a window')
  // The newest record wins: an in-place restart re-execs under the same pid.
  const restarted = `${text}${JSON.stringify({ event: 'boot', time: 'T4', release: '/x/releases/cccccccc-9999', bootId: 'b3', pid: 4242, ppid: 1 })}\n`
  assert.equal(bootReleaseOf(restarted, 4242), 'cccccccc-9999', 'the last boot record of a pid answers')
  // A record whose pid is the last field carries no trailing comma.
  const last = `${text}${'{"event":"boot","time":"T5","release":"/x/releases/dddddddd-0000","pid":5555}\n'}`
  assert.equal(bootReleaseOf(last, 5555), 'dddddddd-0000', 'pid as the closing field still matches')
}

// --- order, not inequality ---------------------------------------------------

assert.equal(releaseDrift('same', 'same', 1, 2), undefined, 'equal releases are never drift')
assert.deepEqual(releaseDrift('old', 'new', 100, 200), { booted: 'old', current: 'new' })
assert.equal(releaseDrift('new', 'old', 200, 100), undefined, 'a rollback is not this window being stale')
assert.equal(releaseDrift(undefined, 'new', 100, 200), undefined, 'an unreadable boot side says nothing')
assert.equal(releaseDrift('old', 'new', undefined, 200), undefined, 'an unmeasurable order says nothing')

// --- the reader against a real runtime directory -----------------------------

{
  const { lifecycle, pointer } = runtime()
  const drift = resolveReleaseDrift({ pid: 4242, lifecycle, pointer })
  assert.deepEqual(drift, { booted: 'aaaaaaaa-1111-2222-3333-444444444444', current: 'bbbbbbbb-5555-6666-7777-888888888888' })
  assert.equal(resolveReleaseDrift({ pid: 4343, lifecycle, pointer }), undefined, 'the fresh window is current')
  assert.equal(resolveReleaseDrift({ pid: 4242, lifecycle: join(lifecycle, 'missing'), pointer }), undefined, 'a missing log is not evidence')
  assert.equal(resolveReleaseDrift({ pid: 4242, lifecycle, pointer: join(pointer, 'missing') }), undefined, 'a missing pointer is not evidence')
}

// --- the chip ----------------------------------------------------------------

assert.equal(releaseChip(undefined, undefined), undefined, 'no version, no chip')
assert.deepEqual(releaseChip('0.0.0', undefined), { text: 'v0.0.0', tone: 'dim' }, 'a current window is quiet')
{
  const chip = releaseChip('0.0.0', { booted: 'aaaaaaaa', current: 'bbbbbbbb' })
  assert.equal(chip.text, '⚠️ v0.0.0', 'the warning keeps the running version')
  assert.equal(chip.tone, 'warning', 'the warning is painted, not shouted')
  assert.match(chip.detail, /aaaaaaaa.*bbbbbbbb.*\/restart/, 'the detail names both releases and the way out')
}

{
  const booted = 'aaaaaaaa-1111-2222-3333-444444444444'
  assert.deepEqual(releaseChip('0.20.2', undefined, booted), {
    text: 'v0.20.2+aaaaaaaa', tone: 'dim', detail: `running release ${booted}`,
  })
  const chip = releaseChip('0.20.2', { booted, current: 'bbbbbbbb-5555-6666-7777-888888888888' }, booted)
  assert.equal(chip.text, '⚠️ v0.20.2+aaaaaaaa')
  assert.match(chip.detail, /aaaaaaaa.*bbbbbbbb.*\/restart/)
  assert.notEqual(releaseChip('0.20.2', undefined, booted).text,
    releaseChip('0.20.2', undefined, 'bbbbbbbb-5555-6666-7777-888888888888').text)
}

console.log('verify-release-drift: ok')
