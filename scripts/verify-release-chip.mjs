/**
 * The version chip's consumer: `tuiStatus.setField` must be written with the
 * release state, updated when the state flips, and released with the plugin.
 *
 * The probe stands where the host stands — a fake `tuiStatus` service and a fake
 * context — because the claim being checked is behavioural: a window that boots
 * current and later falls behind repaints without a restart, and a disposed
 * plugin leaves nothing behind. Reading the source would prove none of that.
 *
 * Run with: node --import tsx/esm scripts/verify-release-chip.mjs
 */
import assert from 'node:assert/strict'

import { installedTuiVersion, installedTuiDisplayVersion } from '../src/update.ts'
import { mountReleaseChip, RELEASE_CHIP_KEY, RELEASE_CHIP_INTERVAL_MS } from '../src/dsh-adapter/release-chip.ts'

const version = installedTuiVersion()
assert.ok(typeof version === 'string' && version !== '', 'the running version must be readable')

/** One host stand-in: records field writes and the cleanups the plugin owns. */
function host(options = {}) {
  const writes = []
  const released = []
  const cleanups = []
  const status = options.missingStatus === true ? undefined : {
    setField(key, text, fieldOptions) {
      const record = { key, text, ...fieldOptions }
      writes.push(record)
      return () => released.push(record)
    },
  }
  const ctx = {
    get: name => (name === 'tuiStatus' ? status : undefined),
    effect: fn => {
      cleanups.push(fn)
      return () => {}
    },
  }
  return { ctx, writes, released, dispose: () => { for (const fn of cleanups) fn()() } }
}

// --- a current window publishes the quiet chip ---------------------------------

{
  const { ctx, writes } = host()
  mountReleaseChip(ctx, { readDrift: () => undefined, intervalMs: 50 })
  assert.equal(writes.length, 1, 'mount publishes once')
  assert.equal(writes[0].key, RELEASE_CHIP_KEY)
  assert.equal(writes[0].text, `v${version}`, 'a current window shows the version')
  assert.equal(writes[0].tone, 'dim', 'and stays quiet')
  assert.equal(writes[0].slot, 'right-tail')
  assert.equal(writes[0].detail, undefined, 'nothing to explain while current')
}

// --- falling behind repaints the same cell ------------------------------------

{
  const { ctx, writes, released } = host()
  let drift
  mountReleaseChip(ctx, { readDrift: () => drift, intervalMs: 20 })
  assert.equal(writes.length, 1)
  drift = { booted: 'aaaaaaaa', current: 'bbbbbbbb' }
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(writes.length, 2, 'the flip publishes a second time')
  assert.equal(writes[1].text, `⚠️ v${version}`, 'the warning keeps the version')
  assert.equal(writes[1].tone, 'warning')
  assert.match(writes[1].detail, /aaaaaaaa.*bbbbbbbb.*\/restart/, 'the hover names both and the way out')
  assert.deepEqual(released, [writes[0]], 'the previous cell is released, not leaked')

  // The same state again must not repaint the footer every tick.
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(writes.length, 2, 'an unchanged state publishes nothing')
}

// --- dispose leaves the footer clean ------------------------------------------

{
  const { ctx, writes, released, dispose } = host()
  mountReleaseChip(ctx, { readDrift: () => ({ booted: 'aaaaaaaa', current: 'bbbbbbbb' }), intervalMs: 20 })
  assert.equal(writes.length, 1)
  dispose()
  assert.deepEqual(released, [writes[0]], 'the last cell is released on dispose')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(writes.length, 1, 'a disposed plugin publishes nothing more')
}

// --- a composition without the service stays quiet ----------------------------

{
  const { ctx, writes } = host({ missingStatus: true })
  mountReleaseChip(ctx, { readDrift: () => ({ booted: 'aaaaaaaa', current: 'bbbbbbbb' }) })
  assert.equal(writes.length, 0, 'no service, no chip')
}

// --- a throwing reader is not a crash -----------------------------------------

{
  const { ctx, writes } = host()
  mountReleaseChip(ctx, { readDrift: () => { throw new Error('boom') }, intervalMs: 20 })
  assert.equal(writes[0].text, `v${version}`, 'an unreadable runtime reads as current')
}

// --- the chip identifies the process's own build, even after another publish ---

{
  const previousRelease = process.env.DSH_RUNTIME_RELEASE
  const previousBoot = process.env.DSH_RUNTIME_BOOT_ID
  const previousEntry = process.argv[1]
  const release = '/tmp/releases/aaaaaaaa-1111-2222-3333-444444444444'
  process.env.DSH_RUNTIME_RELEASE = release
  process.env.DSH_RUNTIME_BOOT_ID = 'boot-id'
  process.argv[1] = `${release}/boot.mjs`
  const { ctx, writes, dispose } = host()
  let drift
  try {
    mountReleaseChip(ctx, { readDrift: () => drift, intervalMs: 20 })
    assert.equal(writes[0].text, `v${version}+aaaaaaaa`)
    assert.equal(installedTuiDisplayVersion(), `${version}+aaaaaaaa`)
    assert.equal(installedTuiVersion(), version)
    assert.match(writes[0].detail, /aaaaaaaa-1111/)
    drift = { booted: 'aaaaaaaa', current: 'bbbbbbbb' }
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(writes[1].text, `⚠️ v${version}+aaaaaaaa`)
    drift = { booted: 'aaaaaaaa', current: 'cccccccc' }
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.match(writes[2].detail, /cccccccc/)
    process.argv[1] = '/unrelated/standalone.js'
    assert.equal(installedTuiDisplayVersion(), version)
    const standalone = host()
    mountReleaseChip(standalone.ctx, { readDrift: () => undefined, intervalMs: 20 })
    assert.equal(standalone.writes[0].text, `v${version}`)
    standalone.dispose()
  } finally {
    dispose()
    process.argv[1] = previousEntry
    if (previousRelease === undefined) delete process.env.DSH_RUNTIME_RELEASE
    else process.env.DSH_RUNTIME_RELEASE = previousRelease
    if (previousBoot === undefined) delete process.env.DSH_RUNTIME_BOOT_ID
    else process.env.DSH_RUNTIME_BOOT_ID = previousBoot
  }
}

assert.ok(RELEASE_CHIP_INTERVAL_MS >= 1000, 'the production period is a timer, not a spin')
console.log('verify-release-chip: ok')
