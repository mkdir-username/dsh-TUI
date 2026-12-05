/**
 * Self-heal for drift restart notices written without a producer source
 * (release-restart.ts before ba4101a4). The v4 reader admits only
 * producer-owned sources, so a log carrying such a row cannot resume on any
 * release; every disk-read door heals before the core read. Only rows with
 * the drift signature are rewritten; the pre-repair log is kept beside it.
 * An undecodable log is left alone: heal must never be the first thrower.
 * @module
 */
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { findSessionLogFileAnyEncoding, readLogLines } from './sessionLog.js'

const DRIFT_PREFIX = '## Release drift — MUST'
const BACKUP_SUFFIX = '.bak-drift-repair'
const ZSTD_MAGIC = 0xfd2fb528

export interface DriftHealResult {
  readonly repaired: number
  readonly backup?: string
  readonly skipped?: string
}

const validSource = (source: unknown): boolean =>
  source !== null && typeof source === 'object'
  && typeof (source as { kind?: unknown }).kind === 'string'
  && (source as { kind: string }).kind.length > 0
  && (source as { kind: string }).kind !== 'plugin'

const isDriftMessage = (message: unknown): boolean => {
  if (message === null || typeof message !== 'object') return false
  const m = message as { role?: unknown; content?: unknown }
  if (m.role !== 'user' || !Array.isArray(m.content)) return false
  const block = m.content[0] as { type?: unknown; text?: unknown } | undefined
  return block?.type === 'text' && typeof block.text === 'string' && block.text.startsWith(DRIFT_PREFIX)
}

const driftSlots = (row: Record<string, unknown>): { message: Record<string, unknown>; index: number }[] => {
  if (row['type'] !== 'agent/inbox/spliced') return []
  const data = row['data'] as { inserted?: unknown } | undefined
  if (!Array.isArray(data?.inserted)) return []
  return data.inserted
    .map((message, index) => ({ message, index }))
    .filter((slot): slot is { message: Record<string, unknown>; index: number } =>
      slot.message !== null && typeof slot.message === 'object')
}

const logLines = (log: string): string[] | undefined => {
  try { return readLogLines(readFileSync(log), true) } catch { return undefined }
}

/** Source-less drift notices in one log, as {seq, index} per inserted slot. */
export function scanDriftSourcesInLog(log: string): { seq: number; index: number }[] {
  const found: { seq: number; index: number }[] = []
  for (const line of logLines(log) ?? []) {
    if (!line.includes('agent/inbox/spliced')) continue
    let row: unknown
    try { row = JSON.parse(line) } catch { continue }
    if (row === null || typeof row !== 'object') continue
    const envelope = row as Record<string, unknown>
    for (const { message, index } of driftSlots(envelope)) {
      if (isDriftMessage(message) && !validSource(message['source'])) {
        found.push({ seq: envelope['seq'] as number, index })
      }
    }
  }
  return found
}

/** Rewrite only the source-less drift rows; live owner or torn log blocks it. */
export function repairDriftSourcesInLog(log: string): DriftHealResult {
  const lock = join(dirname(log), 'session.lock')
  if (existsSync(lock) && statSync(lock).size > 0) return { repaired: 0, skipped: 'live owner' }
  const buf = readFileSync(log)
  const lines = logLines(log)
  if (lines === undefined) return { repaired: 0, skipped: 'undecodable' }
  const compressed = buf.length >= 4 && buf.readUInt32LE(0) === ZSTD_MAGIC
  let repaired = 0
  const out = lines.map(line => {
    if (!line.includes('agent/inbox/spliced')) return line
    let row: unknown
    try { row = JSON.parse(line) } catch { return line }
    if (row === null || typeof row !== 'object') return line
    const envelope = row as Record<string, unknown>
    let touched = false
    for (const { message } of driftSlots(envelope)) {
      if (isDriftMessage(message) && !validSource(message['source'])) {
        message['source'] = { kind: 'release-drift' }
        touched = true
        repaired += 1
      }
    }
    return touched ? JSON.stringify(envelope) : line
  })
  if (repaired === 0) return { repaired: 0 }
  const backup = log + BACKUP_SUFFIX
  if (!existsSync(backup)) writeFileSync(backup, buf)
  const staged = log + '.tmp-drift-repair'
  const body = Buffer.from(out.join('\n') + '\n')
  writeFileSync(staged, compressed ? zstdCompressSync(body) : body)
  renameSync(staged, log)
  return { repaired, backup }
}

/** Heal one session's located log (any encoding); absent or torn log is a no-op. */
export function healSessionDriftSources(sessionId: string): DriftHealResult {
  try {
    const file = findSessionLogFileAnyEncoding(sessionId)
    if (file === undefined) return { repaired: 0 }
    return repairDriftSourcesInLog(file.path)
  } catch { return { repaired: 0 } }
}
