/**
 * Stamp the producer source on drift restart notices that reached the durable
 * inbox before ba4101a4: the v4 reader admits only producer-owned sources, so a
 * log carrying a source-less notice cannot resume on any release. The notice
 * text is the producer's signature; only those rows are rewritten, every other
 * byte of the log is preserved, and the pre-repair log is kept beside it.
 *
 * Run with: node scripts/repair-drift-source.mjs [--check] [--all] [log paths…]
 */
import { readFileSync, writeFileSync, renameSync, existsSync, statSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const DRIFT_PREFIX = '## Release drift — MUST'
const BACKUP_SUFFIX = '.bak-drift-repair'

const validSource = source => !!source && typeof source === 'object'
  && typeof source.kind === 'string' && source.kind.length > 0 && source.kind !== 'plugin'

const isDriftMessage = message => !!message && typeof message === 'object' && message.role === 'user'
  && Array.isArray(message.content) && message.content[0]?.type === 'text'
  && typeof message.content[0].text === 'string' && message.content[0].text.startsWith(DRIFT_PREFIX)

function decompress(log) {
  const result = spawnSync('zstd', ['-dc', log], { maxBuffer: 1 << 30 })
  if (result.status !== 0) throw new Error(`${log}: zstd -dc failed: ${result.stderr}`)
  return result.stdout.toString('utf8')
}

/** Source-less drift notices in one log, as {seq, index} per inserted slot. */
export function scanDriftSources(log) {
  const found = []
  for (const line of decompress(log).split('\n')) {
    if (line === '' || !line.includes('agent/inbox/spliced')) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (row.type !== 'agent/inbox/spliced' || !Array.isArray(row.data?.inserted)) continue
    for (const [index, message] of row.data.inserted.entries()) {
      if (isDriftMessage(message) && !validSource(message.source)) found.push({ seq: row.seq, index })
    }
  }
  return found
}

/** Rewrite only the source-less drift rows; a non-empty session lock blocks it. */
export function repairDriftSources(log) {
  const lock = join(dirname(log), 'session.lock')
  if (existsSync(lock) && statSync(lock).size > 0) return { repaired: 0, skipped: 'live owner' }
  let repaired = 0
  const lines = decompress(log).split('\n').map(line => {
    if (line === '' || !line.includes('agent/inbox/spliced')) return line
    let row
    try { row = JSON.parse(line) } catch { return line }
    if (row.type !== 'agent/inbox/spliced' || !Array.isArray(row.data?.inserted)) return line
    let touched = false
    for (const message of row.data.inserted) {
      if (isDriftMessage(message) && !validSource(message.source)) {
        message.source = { kind: 'release-drift' }
        touched = true
        repaired += 1
      }
    }
    return touched ? JSON.stringify(row) : line
  })
  if (repaired === 0) return { repaired: 0 }
  const backup = log + BACKUP_SUFFIX
  if (!existsSync(backup)) writeFileSync(backup, readFileSync(log))
  const staged = log + '.tmp-drift-repair'
  const compressed = spawnSync('zstd', ['-q', '-f', '-o', staged, '-'], { input: lines.join('\n') })
  if (compressed.status !== 0) throw new Error(`${log}: zstd failed: ${compressed.stderr}`)
  renameSync(staged, log)
  return { repaired, backup }
}

const cli = process.argv.slice(2)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const check = cli.includes('--check')
  const paths = cli.filter(arg => !arg.startsWith('--'))
  if (cli.includes('--all')) {
    const walk = dir => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else if (entry.name === 'session.v4.jsonl.zstd') paths.push(path)
      }
    }
    walk(join(homedir(), '.dsh', 'sessions'))
  }
  for (const path of paths) {
    if (check) {
      const found = scanDriftSources(path)
      if (found.length > 0) console.log(`${path}: ${found.map(f => `seq=${f.seq}[${f.index}]`).join(' ')}`)
      continue
    }
    console.log(`${path}: ${JSON.stringify(repairDriftSources(path))}`)
  }
}
