#!/usr/bin/env node
/**
 * watch-freeze — catch a dsh-tui freeze while it happens.
 *
 * Two modes:
 *
 *   Watchdog. Polls a live TUI process' CPU time and, when the process starts
 *   burning a core, attaches V8's inspector (SIGUSR1, localhost only) and
 *   records a CPU profile of the hot window, then prints the functions that
 *   own the time with `file:line`. The freeze is a continuous stream of React
 *   commits — a native `sample` shows only JIT addresses, so a V8 profile is
 *   the only way to name the code.
 *
 *   Trace summary. Reads a `DSH_TUI_GEOMETRY_TRACE` file (one JSON line per
 *   painted frame) and counts the frames by their trigger: `animation`,
 *   `measure`, `react-commit`, `scroll`, `resize`, `reanchor`, `immediate`.
 *   The cause answers "who keeps asking for frames" — the question a profile
 *   alone cannot answer.
 *
 * Run:
 *   node scripts/watch-freeze.mjs --pid <pid> [--threshold 60] [--window 6000]
 *   node scripts/watch-freeze.mjs --trace ~/.dsh-tui/frames.jsonl
 *
 * Env: OUT (profile dir, default `/tmp/dsh-freeze`), PORT (inspector, 9229).
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 && args[at + 1] !== undefined ? args[at + 1] : fallback
}
const pid = arg('pid')
const tracePath = arg('trace')
const threshold = Number(arg('threshold', '60'))
const windowMs = Number(arg('window', '6000'))
const pollMs = Number(arg('poll', '5000'))
const outDir = process.env.OUT ?? '/tmp/dsh-freeze'
const port = Number(process.env.PORT ?? '9229')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Cumulative CPU time of the process, in seconds (`ps -o time`). */
function cpuSeconds(target) {
  const text = execFileSync('ps', ['-p', target, '-o', 'time='], { encoding: 'utf8' }).trim()
  const [day, clock] = text.includes('-') ? text.split('-') : [undefined, text]
  const parts = clock.split(':').map(Number)
  const seconds = parts.length === 3
    ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0]
  return (day === undefined ? 0 : Number(day) * 86400) + seconds
}

function summarizeTrace(file) {
  const lines = readFileSync(file, 'utf8').split('\n').filter(line => line.trim() !== '')
  const causes = new Map()
  let first = null
  let last = null
  for (const line of lines) {
    let frame
    try { frame = JSON.parse(line) } catch { continue }
    const cause = frame.cause ?? 'none'
    causes.set(cause, (causes.get(cause) ?? 0) + 1)
    first ??= frame
    last = frame
  }
  const span = first?.time !== undefined && last?.time !== undefined
    ? ((last.time - first.time) / 1000).toFixed(1)
    : '?'
  console.log(`frames=${lines.length} span=${span}s  ${file}`)
  for (const [cause, count] of [...causes].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(count).padStart(6)}  ${(100 * count / lines.length).toFixed(1).padStart(5)}%  ${cause}`)
  }
  if (causes.size === 1) console.log('  one cause only: this is the frame driver')
}

function topFunctions(profile, limit) {
  const byId = new Map(profile.nodes.map(node => [node.id, node]))
  const parent = new Map()
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id)
  const self = new Map()
  const inclusive = new Map()
  let elapsedUs = 0
  for (let i = 0; i < profile.samples.length; i += 1) {
    const delta = profile.timeDeltas[i] ?? 0
    elapsedUs += delta
    const start = profile.samples[i]
    self.set(start, (self.get(start) ?? 0) + delta)
    const seen = new Set()
    for (let cursor = start; cursor !== undefined && !seen.has(cursor); cursor = parent.get(cursor)) {
      seen.add(cursor)
      inclusive.set(cursor, (inclusive.get(cursor) ?? 0) + delta)
    }
  }
  const label = nodeId => {
    const frame = byId.get(nodeId).callFrame
    const url = String(frame.url ?? '').replace('file://', '')
    return `${frame.functionName || '(anonymous)'}  ${url.split('/').slice(-3).join('/')}:${frame.lineNumber + 1}`
  }
  const merge = map => {
    const out = new Map()
    for (const [nodeId, us] of map) out.set(label(nodeId), (out.get(label(nodeId)) ?? 0) + us)
    return [...out].sort((a, b) => b[1] - a[1])
  }
  const rows = merge(inclusive)
  console.log(`window=${(elapsedUs / 1000).toFixed(0)}ms samples=${profile.samples.length}`)
  for (const [text, us] of rows) {
    if (us / elapsedUs < 0.02) continue
    console.log(`  ${(us / 1000).toFixed(1).padStart(8)}ms ${(100 * us / elapsedUs).toFixed(1).padStart(5)}%  ${text}`)
    if (--limit <= 0) break
  }
  console.log('--- self ---')
  for (const [text, us] of merge(self).slice(0, 12)) {
    console.log(`  ${(us / 1000).toFixed(1).padStart(8)}ms ${(100 * us / elapsedUs).toFixed(1).padStart(5)}%  ${text}`)
  }
}

async function capture(target) {
  let targets
  try {
    targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  } catch {
    execFileSync('kill', ['-USR1', String(target)])
    await sleep(1500)
    targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  }
  const hit = targets.find(entry => typeof entry.webSocketDebuggerUrl === 'string')
  if (hit === undefined) throw new Error('no debuggable target')
  const ws = new WebSocket(hit.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  let id = 0
  const pending = new Map()
  ws.onmessage = event => {
    const msg = JSON.parse(event.data)
    if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg.result ?? msg.error); pending.delete(msg.id) }
  }
  const send = (method, params = {}) => new Promise(resolve => {
    const next = ++id
    pending.set(next, resolve)
    ws.send(JSON.stringify({ id: next, method, params }))
  })
  await send('Profiler.enable')
  await send('Profiler.setSamplingInterval', { interval: 250 })
  await send('Profiler.start')
  await sleep(windowMs)
  const { profile } = await send('Profiler.stop')
  ws.close()
  mkdirSync(outDir, { recursive: true })
  const file = join(outDir, `freeze-${Date.now()}.cpuprofile`)
  writeFileSync(file, JSON.stringify(profile))
  console.log(`profile=${file}`)
  topFunctions(profile, 14)
}

if (tracePath !== undefined) {
  summarizeTrace(tracePath)
} else if (pid === undefined) {
  console.error('usage: watch-freeze.mjs --pid <pid> | --trace <frames.jsonl>')
  process.exit(2)
} else {
  const target = Number(pid)
  console.log(`watching pid=${target} threshold=${threshold}% poll=${pollMs}ms window=${windowMs}ms`)
  let previous = cpuSeconds(target)
  let hot = 0
  for (;;) {
    await sleep(pollMs)
    let now
    try { now = cpuSeconds(target) } catch { console.log('process gone'); break }
    const percent = 100 * (now - previous) / (pollMs / 1000)
    previous = now
    console.log(`cpu=${percent.toFixed(0)}%`)
    hot = percent >= threshold ? hot + 1 : 0
    if (hot < 2) continue
    console.log('hot for two polls: capturing a profile')
    await capture(target)
    hot = 0
  }
}
