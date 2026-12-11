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
 *   painted frame: `t` ISO timestamp, `frame`, `cause`, `ms`) and counts the
 *   frames by their trigger: `react-commit`, `animation`, `scroll`,
 *   `scroll-drain`, `overlay-shrink`, `measure`, `resize`, `reanchor`,
 *   `immediate`. The cause answers "who keeps asking for frames" — the
 *   question a profile alone cannot answer.
 *
 * The inspector stays open on the watched process until it exits: Node cannot
 * close it from another process, so the script says so instead of pretending
 * the port is gone. Before attaching it checks who owns the port, because a
 * profile of the wrong process would be worse than no profile.
 *
 * Run:
 *   node scripts/watch-freeze.mjs --pid <pid> [--threshold 60] [--window 6000] [--poll 5000]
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
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const outDir = process.env.OUT ?? '/tmp/dsh-freeze'
const port = Number(process.env.PORT ?? '9229')

function usage(message) {
  console.error(`watch-freeze: ${message}`)
  console.error('usage: watch-freeze.mjs --pid <pid> [--threshold 60] [--window 6000] [--poll 5000]')
  console.error('       watch-freeze.mjs --trace <frames.jsonl>')
  process.exit(2)
}

/** Cumulative CPU time of the process, in seconds (`ps -o time`, 1s granularity). */
function cpuSeconds(target) {
  const text = execFileSync('ps', ['-p', String(target), '-o', 'time='], { encoding: 'utf8', timeout: 5000 }).trim()
  if (text === '') throw new Error(`no such process: ${target}`)
  const [day, clock] = text.includes('-') ? text.split('-') : [undefined, text]
  const parts = clock.split(':').map(Number)
  const seconds = parts.length === 3
    ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0]
  if (!Number.isFinite(seconds)) throw new Error(`unreadable ps time: ${text}`)
  return (day === undefined ? 0 : Number(day) * 86400) + seconds
}

/** PID listening on the inspector port, if any: only one process can hold it. */
function portOwner(portNumber) {
  let out
  try {
    out = execFileSync('lsof', ['-nP', `-tiTCP:${portNumber}`, '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 5000 })
  } catch (error) {
    // lsof exits 1 when nothing listens; anything else (missing tool, no
    // permission to see a foreign listener) means "cannot tell", and a profile
    // of somebody else's process is worse than no profile.
    if (error.status === 1 && (error.stdout ?? '').trim() === '') return undefined
    throw new Error(`cannot tell who owns inspector port ${portNumber}: ${error.message}`)
  }
  const first = out.split('\n').find(line => line.trim() !== '')
  return first === undefined ? undefined : Number(first)
}

function summarizeTrace(file) {
  const lines = readFileSync(file, 'utf8').split('\n').filter(line => line.trim() !== '')
  const causes = new Map()
  let parsed = 0
  let first = null
  let last = null
  let slowest = 0
  for (const line of lines) {
    let frame
    try { frame = JSON.parse(line) } catch { continue }
    parsed += 1
    const cause = frame.cause ?? 'none'
    causes.set(cause, (causes.get(cause) ?? 0) + 1)
    if (typeof frame.ms === 'number' && frame.ms > slowest) slowest = frame.ms
    first ??= frame
    last = frame
  }
  if (parsed === 0) {
    console.log(`no parsable frames in ${file} (${lines.length} lines)`)
    return
  }
  const from = Date.parse(first.t ?? '')
  const to = Date.parse(last.t ?? '')
  const span = Number.isFinite(from) && Number.isFinite(to) ? ((to - from) / 1000).toFixed(1) : '?'
  const skipped = lines.length - parsed
  console.log(`frames=${parsed}${skipped > 0 ? ` (+${skipped} unparsable)` : ''} span=${span}s slowest=${slowest}ms  ${file}`)
  for (const [cause, count] of [...causes].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(count).padStart(6)}  ${(100 * count / parsed).toFixed(1).padStart(5)}%  ${cause}`)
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
  if (elapsedUs === 0) {
    console.log('empty profile: no samples were taken in the window')
    return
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

async function listTargets() {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })
  const targets = await response.json()
  return targets.filter(entry => typeof entry.webSocketDebuggerUrl === 'string' && entry.type !== 'worker')
}

async function capture(target, windowMs) {
  const owner = portOwner(port)
  if (owner !== undefined && owner !== target) {
    throw new Error(`inspector port ${port} belongs to pid ${owner}, not to the watched pid ${target}`)
  }
  if (owner === target) {
    console.log(`inspector already open on pid ${target}: reusing it`)
  } else {
    // Exactly one signal: a repeated SIGUSR1 would hit a process we do not own.
    try {
      execFileSync('kill', ['-USR1', String(target)], { timeout: 5000 })
    } catch (error) {
      throw new Error(`cannot signal pid ${target}: ${error.message}`)
    }
    let lastError = new Error('no debuggable target after SIGUSR1')
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await sleep(250)
      try {
        if ((await listTargets()).length > 0) { lastError = undefined; break }
      } catch (error) {
        lastError = error
      }
    }
    if (lastError !== undefined) throw lastError
  }
  const targets = await listTargets()
  const hit = targets[0]
  if (hit === undefined) throw new Error('no debuggable target')
  const ws = new WebSocket(hit.webSocketDebuggerUrl)
  const pending = new Map()
  let nextId = 0
  const settle = (requestId, outcome) => {
    const entry = pending.get(requestId)
    if (entry === undefined) return
    pending.delete(requestId)
    clearTimeout(entry.timer)
    if (outcome.error !== undefined) entry.reject(outcome.error)
    else entry.resolve(outcome.result)
  }
  const failAll = reason => {
    for (const [requestId] of pending) settle(requestId, { error: reason })
  }
  ws.onmessage = event => {
    let msg
    try { msg = JSON.parse(event.data) } catch { return }
    if (msg.id !== undefined) settle(msg.id, msg.error !== undefined ? { error: msg.error } : { result: msg.result })
  }
  ws.onclose = () => failAll(new Error('inspector socket closed'))
  ws.onerror = () => failAll(new Error('inspector socket error'))
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    nextId += 1
    const requestId = nextId
    const timer = setTimeout(() => settle(requestId, { error: new Error(`${method} timed out`) }), 10_000)
    pending.set(requestId, { resolve, reject, timer })
    ws.send(JSON.stringify({ id: requestId, method, params }))
  })
  let started = false
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('inspector socket did not open')), 5000)
      ws.onopen = () => { clearTimeout(timer); resolve() }
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('cannot open inspector socket')) })
    })
    await send('Profiler.enable')
    await send('Profiler.setSamplingInterval', { interval: 250 })
    await send('Profiler.start')
    started = true
    await sleep(windowMs)
    const { profile } = await send('Profiler.stop')
    started = false
    if (profile === undefined || !Array.isArray(profile.nodes)) throw new Error('inspector returned no profile')
    mkdirSync(outDir, { recursive: true })
    const file = join(outDir, `freeze-${Date.now()}.cpuprofile`)
    writeFileSync(file, JSON.stringify(profile))
    console.log(`profile=${file}`)
    topFunctions(profile, 14)
    console.log(`note: the inspector stays open on pid ${target} until that process exits`)
  } finally {
    // A profile still running on an already hot process adds the overhead we
    // are there to measure, so stopping it is worth one best-effort attempt.
    if (started) {
      try { await send('Profiler.stop') } catch { /* the socket may be gone */ }
    }
    ws.close()
  }
}

if (arg('trace') !== undefined) {
  const traceFile = String(arg('trace'))
  try {
    summarizeTrace(traceFile)
  } catch (error) {
    usage(`cannot read ${traceFile}: ${error.message}`)
  }
} else if (arg('pid') === undefined) {
  usage('either --pid or --trace is required')
} else {
  const target = Number(arg('pid'))
  const threshold = Number(arg('threshold', '60'))
  const windowMs = Number(arg('window', '6000'))
  const pollMs = Number(arg('poll', '5000'))
  if (!Number.isInteger(target) || target <= 0) usage(`invalid --pid ${arg('pid')}`)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) usage(`invalid PORT ${process.env.PORT}`)
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 100) usage(`invalid --threshold ${arg('threshold')}`)
  if (!Number.isFinite(windowMs) || windowMs < 1000) usage(`invalid --window ${arg('window')}`)
  if (!Number.isFinite(pollMs) || pollMs < 500) usage(`invalid --poll ${arg('poll')}`)
  if (pollMs < 2000) console.log(`note: ps reports whole seconds, so --poll ${pollMs} is noisy; 5000 is sane`)
  console.log(`watching pid=${target} threshold=${threshold}% poll=${pollMs}ms window=${windowMs}ms`)
  let previousCpu
  try {
    previousCpu = cpuSeconds(target)
  } catch (error) {
    usage(error.message)
  }
  let previousAt = performance.now()
  let hot = 0
  for (;;) {
    await sleep(pollMs)
    let cpu
    try { cpu = cpuSeconds(target) } catch { console.log('process gone'); break }
    const nowAt = performance.now()
    const percent = 100 * (cpu - previousCpu) / ((nowAt - previousAt) / 1000)
    previousCpu = cpu
    previousAt = nowAt
    console.log(`cpu=${percent.toFixed(0)}%`)
    hot = percent >= threshold ? hot + 1 : 0
    if (hot < 2) continue
    console.log('hot for two polls: capturing a profile')
    try {
      await capture(target, windowMs)
    } catch (error) {
      console.log(`capture failed: ${error.message}`)
    }
    hot = 0
  }
}
