#!/usr/bin/env node
/**
 * verify-frame-cost — does one painted frame stay flat as the transcript grows?
 *
 * The freeze users report on long sessions is not a deadlock: the main thread
 * keeps doing React work forever. What makes it fatal is that a frame's cost
 * carries a term proportional to the TOTAL transcript length, so the same
 * event stream that a 3k-row session absorbs saturates a 12k-row one. Measured
 * on this tree: 7.8ms/frame at 3000 rows, 10.3 at 6000, 14.2 at 12000 — so the
 * 16ms frame budget is spent somewhere between 12k and 24k rows, and past that
 * every frame of an event stream pins the core.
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
 * The ratio drifts: the same tree measured 12.5ms→16.5ms (1.32) and
 * 7.5ms→14.2ms (1.90) within one hour, because the frame's constant part moves
 * with machine load while the per-row part does not. The ceiling is therefore
 * deliberately loose — this is a regression alarm, not a micrometer; a precise
 * per-frame budget is what `scripts/verify-transcript-delta-cost.tsx` does in a
 * single process.
 *
 * Run: node scripts/verify-frame-cost.mjs
 * Env: SAMPLES (3), TOLERANCE (0.25), UPDATE_BASELINE=1
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')
const baselinePath = join(here, 'frame-cost.baseline.json')
const SAMPLES = Number(process.env.SAMPLES ?? '3')
const TOLERANCE = Number(process.env.TOLERANCE ?? '0.4')

/** Cheapest frame of `samples` runs: noise from a busy runner only ever adds. */
function cpuPerFrame(turns, runs = SAMPLES) {
  let best = Number.POSITIVE_INFINITY
  for (let sample = 0; sample < runs; sample += 1) {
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
// Interleaved, not in two blocks: a load spike that lands on one size would
// otherwise land on one measurement only, and the ratio is what this gate reads.
let smallMs = Number.POSITIVE_INFINITY
let largeMs = Number.POSITIVE_INFINITY
for (let sample = 0; sample < SAMPLES; sample += 1) {
  smallMs = Math.min(smallMs, cpuPerFrame(baseline.turnsSmall, 1))
  largeMs = Math.min(largeMs, cpuPerFrame(baseline.turnsLarge, 1))
}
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
