#!/usr/bin/env node
/**
 * verify-frame-cost — does one painted frame stay flat as the transcript grows?
 *
 * The freeze users report on long sessions is not a deadlock: the main thread
 * keeps doing React work forever. What makes it fatal is that a frame's cost
 * carries a term proportional to the TOTAL transcript length, so the same
 * event stream that a 3k-row session absorbs saturates a 12k-row one. Measured
 * on this tree: 7.8ms/frame at 3000 rows, 10.3 at 6000, 14.2 at 12000 — the
 * 16ms frame budget is gone by ~12k rows.
 *
 * The gate drives the shared reproducer (scripts/repro-freeze-stream.tsx) at
 * two transcript sizes in one run and judges the RATIO, never the absolute
 * milliseconds: a runner's speed cancels out, while a new per-row cost term
 * does not. `scripts/verify-transcript-delta-cost.tsx` covers the depth of a
 * single delta at one fixed size; this covers the slope across sizes.
 *
 * Baseline, not an aspiration: `scripts/frame-cost.baseline.json` records the
 * current ratio so a regression fails the gate today, and `targetRatio` names
 * the contract (near-flat). Lowering the baseline is the job of the fix that
 * removes the per-row term; `UPDATE_BASELINE=1` rewrites it.
 *
 * Run: node scripts/verify-frame-cost.mjs
 * Env: SAMPLES (2), TOLERANCE (0.2), UPDATE_BASELINE=1
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')
const baselinePath = join(here, 'frame-cost.baseline.json')
const SAMPLES = Number(process.env.SAMPLES ?? '2')
const TOLERANCE = Number(process.env.TOLERANCE ?? '0.2')

/** Cheapest frame of `samples` runs: noise from a busy runner only ever adds. */
function cpuPerFrame(turns) {
  let best = Number.POSITIVE_INFINITY
  for (let sample = 0; sample < SAMPLES; sample += 1) {
    // The reproducer's own exit code means "frozen / not frozen" at its
    // threshold, not "the run failed" — read the measurement, not the status.
    const run = spawnSync(process.execPath, ['--import', 'tsx/esm', 'scripts/repro-freeze-stream.tsx'], {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...process.env,
        N: String(turns),
        WINDOW_MS: '2000',
        FREEZE_MS: '999',
        // A booted TUI looks unfocused to the PTY harness and would toast the
        // real desktop on every turn.
        DSH_TUI_TASK_NOTIFICATIONS: 'off',
      },
    })
    const out = run.stdout ?? ''
    const match = /cpu\/frame=([0-9.]+)ms/.exec(out)
    if (match === null) throw new Error(`no measurement in reproducer output:\n${out}`)
    best = Math.min(best, Number(match[1]))
  }
  return best
}

const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
const smallMs = cpuPerFrame(baseline.turnsSmall)
const largeMs = cpuPerFrame(baseline.turnsLarge)
const ratio = largeMs / Math.max(0.1, smallMs)
const ceiling = baseline.ratio * (1 + TOLERANCE)

console.log(`rows ${baseline.rowsSmall}→${baseline.rowsLarge}: ${smallMs.toFixed(1)}ms → ${largeMs.toFixed(1)}ms per frame`)
console.log(`scaling=${ratio.toFixed(2)} baseline=${baseline.ratio.toFixed(2)} ceiling=${ceiling.toFixed(2)} target=${baseline.targetRatio.toFixed(2)}`)

if (process.env.UPDATE_BASELINE === '1') {
  writeFileSync(baselinePath, `${JSON.stringify({ ...baseline, ratio: Number(ratio.toFixed(2)) }, null, 2)}\n`)
  console.log(`baseline rewritten: ${baselinePath}`)
  process.exit(0)
}

if (ratio > ceiling) {
  console.log(`FAIL per-row cost grew: ${ratio.toFixed(2)} > ${ceiling.toFixed(2)}`)
  console.log('a frame must not get more expensive just because the session is longer')
  process.exit(1)
}
console.log('PASS')
