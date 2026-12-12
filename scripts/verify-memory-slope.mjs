#!/usr/bin/env node
/**
 * verify-memory-slope — does resident memory stay flat as the transcript grows?
 *
 * `verify-frame-cost` covers the per-row cost of a frame in CPU. It cannot see
 * the other term a long session pays: the rows themselves. Measured on this
 * tree at 3000 and 12000 rows, peak RSS moved by 44–83 MB, that is roughly
 * 5–9 KB per row — at 150k rows a session would sit at 0.7–1.4 GB.
 *
 * The gate drives the same reproducer as `verify-frame-cost` and judges the
 * SLOPE in KB per 1000 rows, never absolute memory: the runner's own footprint
 * shifts both sizes by the same additive amount and cancels in the difference.
 * Each size is sampled once per pair, interleaved, and the cheapest reading of
 * each size wins — a busy runner only ever adds RSS, never subtracts it.
 *
 * RSS is sampled from outside the child on purpose: instrumenting the frame
 * loop would perturb the very `cpu/frame` number `verify-frame-cost` judges.
 *
 * Run: node scripts/verify-memory-slope.mjs
 * Env: SAMPLES (3), UPDATE_BASELINE=1, TOLERANCE (0.5)
 */
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')
const baselinePath = join(here, 'memory-slope.baseline.json')
const SAMPLES = Number(process.env.SAMPLES ?? '3')
const TOLERANCE = Number(process.env.TOLERANCE ?? '0.5')
const POLL_MS = 100
const RUN_TIMEOUT_MS = 180_000

function refuse(message) {
  console.log(`FAIL ${message}`)
  process.exit(1)
}

if (!Number.isInteger(SAMPLES) || SAMPLES < 1) refuse(`invalid SAMPLES=${process.env.SAMPLES} (need an integer >= 1)`)
if (!Number.isFinite(TOLERANCE) || TOLERANCE < 0) refuse(`invalid TOLERANCE=${process.env.TOLERANCE} (need a number >= 0)`)

const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
for (const field of ['rowsSmall', 'rowsLarge', 'turnsSmall', 'turnsLarge']) {
  if (!Number.isInteger(baseline[field]) || baseline[field] <= 0) {
    refuse(`baseline ${field} is not a positive integer: ${baseline[field]}`)
  }
}
if (baseline.rowsLarge <= baseline.rowsSmall) refuse('baseline rows are not increasing')

/** One reproducer boot: peak RSS sampled from outside, plus the shape it reported. */
async function peakRss(turns, expectedRows) {
  const env = {
    ...process.env,
    N: String(turns),
    WINDOW_MS: '2000',
    FRAME_MS: '32',
    FREEZE_MS: '999',
    DSH_TUI_TASK_NOTIFICATIONS: 'off',
  }
  for (const key of ['PROFILE', 'NOPROJ', 'DSH_TUI_DEBUG', 'DSH_TUI_RENDER_LOG']) delete env[key]
  const child = spawn(process.execPath, ['--import', 'tsx/esm', 'scripts/repro-freeze-stream.tsx'], {
    cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => { out += chunk })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { out += chunk })
  let peak = 0
  const started = Date.now()
  const timer = setInterval(() => {
    // `ps` reports the child's resident set in KB; a race on a reaped pid just
    // yields no line and the sample is skipped.
    const pid = child.pid
    if (pid === undefined) return
    try {
      const text = readFileSync(`/proc/${pid}/statm`, 'utf8')
      const pages = Number(text.split(' ')[1])
      if (Number.isFinite(pages)) peak = Math.max(peak, pages * 4)
    } catch {
      const ps = spawn('ps', ['-o', 'rss=', '-p', String(pid)])
      let text = ''
      ps.stdout.setEncoding('utf8')
      ps.stdout.on('data', chunk => { text += chunk })
      ps.on('close', () => {
        const kb = Number(text.trim())
        if (Number.isFinite(kb)) peak = Math.max(peak, kb)
      })
    }
    if (Date.now() - started > RUN_TIMEOUT_MS) child.kill('SIGKILL')
  }, POLL_MS)
  const code = await new Promise(resolve => child.on('close', resolve))
  clearInterval(timer)
  const shape = /rows=(\d+) turns=(\d+) projection=(on|off)/.exec(out)
  if (shape === null) refuse(`no transcript shape in reproducer output:\n${out}`)
  if (shape[3] !== 'on') refuse(`reproducer measured the projection-free path, not the real one:\n${out}`)
  if (Number(shape[1]) !== expectedRows) refuse(`reproducer measured ${shape[1]} rows, the baseline expects ${expectedRows}:\n${out}`)
  if (code !== 0 && code !== 1) refuse(`reproducer exited with ${code}\n${out}`)
  if (peak === 0) refuse(`no RSS sample for a ${expectedRows}-row run:\n${out}`)
  return peak
}

let small = Number.POSITIVE_INFINITY
let large = Number.POSITIVE_INFINITY
const spanRows = (baseline.rowsLarge - baseline.rowsSmall) / 1000
for (let sample = 0; sample < SAMPLES; sample += 1) {
  const nextSmall = await peakRss(baseline.turnsSmall, baseline.rowsSmall)
  const nextLarge = await peakRss(baseline.turnsLarge, baseline.rowsLarge)
  if (nextSmall < small) small = nextSmall
  if (nextLarge < large) large = nextLarge
}
const slope = (large - small) / spanRows
const ceiling = baseline.slopeKbPer1000Rows * (1 + TOLERANCE)

console.log(`rows ${baseline.rowsSmall}→${baseline.rowsLarge}: ${small.toFixed(0)}KB → ${large.toFixed(0)}KB peak RSS`)
console.log(`slope=${slope.toFixed(2)}KB/1000rows baseline=${baseline.slopeKbPer1000Rows.toFixed(2)} ceiling=${ceiling.toFixed(2)} tolerance=${TOLERANCE}`)

if (process.env.UPDATE_BASELINE === '1') {
  if (!Number.isFinite(slope)) refuse('refusing to write a non-finite baseline')
  writeFileSync(baselinePath, `${JSON.stringify({ ...baseline, slopeKbPer1000Rows: Number(slope.toFixed(2)) }, null, 2)}\n`)
  console.log(`baseline rewritten: ${baselinePath}`)
  process.exit(0)
}
if (!Number.isFinite(slope)) refuse('measurements are not finite: nothing was judged')
if (slope > ceiling) {
  console.log(`FAIL memory grew per row: ${slope.toFixed(2)} > ${ceiling.toFixed(2)} KB per 1000 rows`)
  console.log('a session must not need more memory just because it is longer')
  process.exit(1)
}
console.log('PASS')
