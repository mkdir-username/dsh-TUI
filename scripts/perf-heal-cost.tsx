/**
 * perf-heal-cost — what the drift heal costs on a real session log.
 *
 * Resume reaches the healer three times (directly, and through the preset and
 * route lookups). Before the early-out it recompressed every zstd frame and
 * discarded the result; this probe times a first and a second call so the
 * scan-only path and the same-bytes memo are both visible.
 *
 * Run: node --import tsx/esm scripts/perf-heal-cost.tsx [log]
 */
import { copyFileSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { repairDriftSourcesInLog } from '../src/dsh-adapter/compat/driftSourceRepair.js'

/** The heaviest session log under the data home — the resume case that hurts. */
function heaviestLog(): string | undefined {
  const root = join(homedir(), '.dsh', 'sessions')
  let best: { file: string; size: number } | undefined
  for (const workspace of readdirSync(root, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue
    for (const session of readdirSync(join(root, workspace.name), { withFileTypes: true })) {
      if (!session.isDirectory()) continue
      for (const entry of readdirSync(join(root, workspace.name, session.name), { withFileTypes: true })) {
        if (!entry.name.startsWith('session.v4') || !entry.name.endsWith('.zstd')) continue
        const file = join(root, workspace.name, session.name, entry.name)
        const size = statSync(file).size
        if (best === undefined || size > best.size) best = { file, size }
      }
    }
  }
  return best?.file
}

const src = process.argv[2] ?? heaviestLog()
if (src === undefined) {
  console.error('perf-heal-cost: no session log found; pass one as the first argument')
  process.exit(2)
}
const dir = mkdtempSync(join(tmpdir(), 'heal-'))
const log = join(dir, 'session.v4.jsonl.zstd')
copyFileSync(src, log)
const sizeMb = (statSync(log).size / 1024 / 1024).toFixed(1)
console.log(`log ${sizeMb} MB`)

try {
  let total = 0
  for (const label of ['first', 'second', 'third']) {
    const t0 = performance.now()
    const res = await repairDriftSourcesInLog(log)
    const ms = performance.now() - t0
    total += ms
    console.log(`${label.padEnd(6)} ${ms.toFixed(0).padStart(5)} ms  ${JSON.stringify(res)}`)
  }
  console.log(`resume (3 doors) total ${total.toFixed(0)} ms, bytes ${statSync(log).size}`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
