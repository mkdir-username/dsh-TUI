#!/usr/bin/env node
/**
 * verify-frame-cost — does one painted frame stay flat as the transcript grows?
 *
 * The freeze users report on long sessions is not a deadlock: the main thread
 * keeps doing React work forever. What makes it fatal is that a frame's cost
 * carries a term proportional to the TOTAL transcript length, so the same
 * event stream that a 3k-row session absorbs saturates a 12k-row one. Measured
 * on this tree at a 32ms driver cadence: 10.0ms/frame at 3000 rows and 17.5 at
 * 12000, so every frame of an event stream spends the 16ms budget twice over on
 * a session that size, and the input queue never drains.
 *
 * The gate drives the shared reproducer (scripts/repro-freeze-stream.tsx) at
 * two transcript sizes and judges the SLOPE in milliseconds per 1000 rows,
 * never the absolute milliseconds: a runner's speed shifts both measurements
 * by the same additive amount, so it cancels in the difference. Each size is
 * sampled `SAMPLES` times interleaved and the cheapest frame of each size is
 * used — a busy runner only ever adds time. The ratio between the two sizes is
 * printed but not judged: it compresses as the constant part of a frame grows,
 * so on a loaded runner the same per-row term hides behind a smaller ratio.
 * `verify-transcript-delta-cost` covers the depth of a single delta at one
 * fixed size; this covers the slope across sizes.
 *
 * Baseline, not an aspiration: `scripts/frame-cost.baseline.json` records the
 * current slope so a regression fails the gate today, and
 * `targetSlopePer1000Rows` names the contract the O(rows) work has to reach.
 * The two are printed separately and only the regression ceiling is judged:
 * the target is where the fix is going, not a state the tree is already in.
 * `ratio` is printed as a diagnostic and never judged — it rises when the
 * constant part of a frame falls, so a ratio threshold and a slope target
 * contradict each other. `UPDATE_BASELINE=1` rewrites the slope.
 *
 * The reproducer runs at a 32ms cadence here, not its default 16ms: at 12k
 * rows a frame costs about the 16ms budget, so a paint straddles a driver tick
 * and `cpu/frame` jumps by a whole frame. The frame's own work is unchanged —
 * only the period is — and one paint per tick keeps the two sizes comparable.
 *
 * Run: node scripts/verify-frame-cost.mjs
 * Env: SAMPLES (3), TOLERANCE (0.5), UPDATE_BASELINE=1
 * Takes about 30s: six reproducer boots, each with a 2s measurement window.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')
const baselinePath = join(here, 'frame-cost.baseline.json')
const SAMPLES = Number(process.env.SAMPLES ?? '3')
const TOLERANCE = Number(process.env.TOLERANCE ?? '0.5')
/** A run that hung is the freeze this gate exists for: never wait on it. */
const RUN_TIMEOUT_MS = 180_000

function refuse(message) {
  console.log(`FAIL ${message}`)
  process.exit(1)
}

if (!Number.isInteger(SAMPLES) || SAMPLES < 1) refuse(`invalid SAMPLES=${process.env.SAMPLES} (need an integer >= 1)`)
if (!Number.isFinite(TOLERANCE) || TOLERANCE < 0) refuse(`invalid TOLERANCE=${process.env.TOLERANCE} (need a number >= 0)`)

/** Variables that would silently redirect the measurement away from the real path. */
const FORENSIC_ENV = ['NOPROJ', 'PROFILE', 'PROFILE_PATH', 'DSH_TUI_GEOMETRY_TRACE', 'DSH_TUI_RENDER_LOG', 'DSH_TUI_DEBUG']

/** Cheapest frame of `runs` runs: noise from a busy runner only ever adds. */
function cpuPerFrame(turns, expectedRows, runs = SAMPLES) {
  let best = { ms: Number.POSITIVE_INFINITY, frames: 0, core: 0 }
  for (let sample = 0; sample < runs; sample += 1) {
    // 32ms cadence, not the 16ms the reproducer defaults to: at 12k rows a
    // frame costs about the 16ms budget, so a paint sometimes straddles a tick
    // and cpu/frame jumps by a whole frame. The frame's own work is unchanged,
    // only the driver's period is, and one paint per tick keeps the ratio
    // between the two sizes readable.
    const env = { ...process.env, N: String(turns), WINDOW_MS: '2000', FRAME_MS: '32', FREEZE_MS: '999' }
    // A booted TUI looks unfocused to the PTY harness and would toast the real
    // desktop on every turn.
    env.DSH_TUI_TASK_NOTIFICATIONS = 'off'
    for (const key of FORENSIC_ENV) delete env[key]
    // The reproducer's own exit code means "frozen / not frozen" at its
    // threshold, not "the run failed" (FREEZE_MS=999 keeps it at 1) — read the
    // measurement, but never ignore a signal, a timeout or a spawn error.
    const run = spawnSync(process.execPath, ['--import', 'tsx/esm', 'scripts/repro-freeze-stream.tsx'], {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: RUN_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      env,
    })
    const out = run.stdout ?? ''
    if (run.error !== undefined) {
      refuse(`reproducer did not run: ${run.error.message}\n${out}${run.stderr ?? ''}`)
    }
    if (run.status !== 0 && run.status !== 1) {
      refuse(`reproducer exited with ${run.status ?? `signal ${run.signal}`}\n${out}${run.stderr ?? ''}`)
    }
    const frame = /cpu\/frame=([0-9.]+)ms/.exec(out)
    const summary = /frames=(\d+) wall=([0-9.]+)s cpu=([0-9]+)ms → (\d+)% of a core/.exec(out)
    const shape = /rows=(\d+) turns=(\d+) projection=(on|off)/.exec(out)
    if (frame === null) refuse(`no measurement in reproducer output:\n${out}${run.stderr ?? ''}`)
    if (summary === null) refuse(`no frame summary in reproducer output:\n${out}${run.stderr ?? ''}`)
    // Trusting the env scrub is not the same as checking it: a run that
    // measured another size, or the projection-free path, is not this gate.
    if (shape === null) refuse(`no transcript shape in reproducer output:\n${out}${run.stderr ?? ''}`)
    if (shape[3] !== 'on') refuse(`reproducer measured the projection-free path, not the real one:\n${out}`)
    if (Number(shape[1]) !== expectedRows) {
      refuse(`reproducer measured ${shape[1]} rows, the baseline expects ${expectedRows}:\n${out}`)
    }
    const ms = Number(frame[1])
    // A renderer that drops its cadence can look cheap per frame while the
    // window is barely painted; that is not a pass.
    if (Number(summary[1]) < 10) refuse(`reproducer painted only ${summary[1]} frames: the cadence itself stalled`)
    if (ms < best.ms) best = { ms, frames: Number(summary[1]), core: Number(summary[4]) }
  }
  return best
}

const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
if (!Number.isFinite(baseline.slopePer1000Rows) || baseline.slopePer1000Rows < 0) {
  refuse(`baseline has no usable slopePer1000Rows: ${baselinePath}`)
}
for (const field of ['rowsSmall', 'rowsLarge', 'turnsSmall', 'turnsLarge']) {
  if (!Number.isInteger(baseline[field]) || baseline[field] <= 0) {
    refuse(`baseline ${field} is not a positive integer: ${baseline[field]}`)
  }
}
if (baseline.rowsLarge <= baseline.rowsSmall) {
  refuse(`baseline rows are not increasing: ${baseline.rowsSmall} → ${baseline.rowsLarge}`)
}
// The aspiration lives in the file beside the regression ceiling, not in prose:
// the ceiling answers "did today get worse", the target answers "is the per-row
// term gone". They are different questions and used to be one number.
const target = baseline.targetSlopePer1000Rows
if (!Number.isFinite(target) || target < 0) {
  refuse(`baseline has no usable targetSlopePer1000Rows: ${baselinePath}`)
}

// Interleaved pairs, one size after the other: whatever the machine is doing
// while a pair runs lands on both halves, so the pair is comparable even when
// the absolute milliseconds are not.
let small = { ms: Number.POSITIVE_INFINITY }
let large = { ms: Number.POSITIVE_INFINITY }
const spanRows = (baseline.rowsLarge - baseline.rowsSmall) / 1000
const slopes = []
for (let sample = 0; sample < SAMPLES; sample += 1) {
  const nextSmall = cpuPerFrame(baseline.turnsSmall, baseline.rowsSmall, 1)
  const nextLarge = cpuPerFrame(baseline.turnsLarge, baseline.rowsLarge, 1)
  if (nextSmall.ms < small.ms) small = nextSmall
  if (nextLarge.ms < large.ms) large = nextLarge
  slopes.push((nextLarge.ms - nextSmall.ms) / spanRows)
}
// The judged number is the cheapest frame of EACH size, not the cheapest pair:
// measured on this tree, the pair minima wandered between 0.18 and 0.68 while
// the two separate minima stayed within 0.811–0.911, and an estimator that
// dips to a third of the real slope would hide the regression this gate
// exists for. The per-pair slopes are printed for the reader.
const slope = (large.ms - small.ms) / spanRows
const ratio = large.ms / Math.max(0.1, small.ms)
const ceiling = baseline.slopePer1000Rows * (1 + TOLERANCE)

console.log(`rows ${baseline.rowsSmall}→${baseline.rowsLarge}: ${small.ms.toFixed(1)}ms → ${large.ms.toFixed(1)}ms per frame`)
console.log(`slope=${slope.toFixed(3)}ms/1000rows baseline=${baseline.slopePer1000Rows.toFixed(3)} ceiling=${ceiling.toFixed(3)} target=${target.toFixed(3)} tolerance=${TOLERANCE}`)
console.log(`pairs=${slopes.map(value => value.toFixed(2)).join(' ')} (each pair's slope, not judged: the large half drifts)`)
console.log(`ratio=${ratio.toFixed(2)} (diagnostic only: it rises when the frame constant falls, so it cannot be a threshold)`)
console.log(`frames=${small.frames}→${large.frames} core=${small.core}%→${large.core}%`)
if (slope <= target) console.log(`target met: ${slope.toFixed(3)} ≤ ${target.toFixed(3)} ms per 1000 rows`)
else console.log(`target missed: ${slope.toFixed(3)} > ${target.toFixed(3)} ms per 1000 rows (still a regression gate, not yet the contract)`)

if (!Number.isFinite(slope) || !Number.isFinite(ratio)) refuse('measurements are not finite: nothing was judged')

if (process.env.UPDATE_BASELINE === '1') {
  if (!Number.isFinite(slope) || !Number.isFinite(ratio)) refuse('refusing to write a non-finite baseline')
  writeFileSync(baselinePath, `${JSON.stringify({
    ...baseline,
    slopePer1000Rows: Number(slope.toFixed(3)),
    ratio: Number(ratio.toFixed(2)),
  }, null, 2)}\n`)
  console.log(`baseline rewritten: ${baselinePath}`)
  process.exit(0)
}

if (slope > ceiling) {
  console.log(`FAIL per-row cost grew: ${slope.toFixed(3)} > ${ceiling.toFixed(3)} ms per 1000 rows`)
  console.log('a frame must not get more expensive just because the session is longer')
  process.exit(1)
}
console.log('PASS')
