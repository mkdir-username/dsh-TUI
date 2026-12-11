/**
 * Self-heal for drift restart notices written without a producer source
 * (release-restart.ts before ba4101a4). The v4 reader admits only
 * producer-owned sources, so a log carrying such a row cannot resume on any
 * release; every disk-read door heals before the core read. Only rows with
 * the drift signature are rewritten; the pre-repair log is kept beside it.
 * The rewrite holds the session's kernel write lease (the core flocks an
 * always-empty session.lock, so file size is not ownership) and skips on
 * contention; an undecodable log is left alone — heal must never be the
 * first thrower, and never rewrite under an active writer.
 * @module
 */
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { RELEASE_DRIFT_HEADING } from '../release-drift.js'
import { findSessionLogFileAnyEncoding, zstdFrames } from './sessionLog.js'

const BACKUP_SUFFIX = '.bak-drift-repair'
const ZSTD_MAGIC = 0xfd2fb528

/** Logs already found clean in this process, keyed by path + bytes + mtime. */
const cleanLogs = new Set<string>()

/** Non-empty physical lines of one zstd frame. */
const frameLines = (frame: Buffer): string[] =>
  zstdDecompressSync(frame).toString('utf8').split('\n').filter(line => line.length > 0)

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
  return block?.type === 'text' && typeof block.text === 'string' && block.text.startsWith(RELEASE_DRIFT_HEADING)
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

/** Stamp the producer on source-less drift rows; returns the rewritten lines. */
const rewriteLines = (lines: readonly string[]): { out: string[]; repaired: number } => {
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
  return { out, repaired }
}

/** Physical lines per frame; a plaintext body drops its unterminated tail. */
const physicalLines = (buf: Buffer): { frames: Buffer[]; plaintext?: string[] } => {
  if (buf.length >= 4 && buf.readUInt32LE(0) === ZSTD_MAGIC) {
    return { frames: [...zstdFrames([buf])] }
  }
  const text = buf.toString('utf8')
  const segments = text.split('\n')
  if (!text.endsWith('\n')) segments.pop()
  return { frames: [], plaintext: segments.filter(line => line.length > 0) }
}

type Guard = { readonly held: true; readonly close: () => Promise<void> } | { readonly held: false; readonly reason: string }

/**
 * The session directory's kernel write lease, the same flock the core writer
 * holds. Resolved from the persistence package's tree so the addon matches
 * the installed core; unavailable addon or win32 means "cannot prove free".
 */
async function lockGuard(dir: string): Promise<Guard> {
  if (process.platform === 'win32') return { held: false, reason: 'lock unavailable' }
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    const anchor = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-session-persistence-jsonl')
    const flockPath = createRequire(anchor).resolve('@deepseek-ai/node-addon-system/flock')
    const { tryLockExclusive } = await import(flockPath) as { tryLockExclusive(fd: number): Promise<void> }
    handle = await open(join(dir, 'session.lock'), 'w')
    try {
      await tryLockExclusive(handle.fd)
    } catch {
      await handle.close()
      return { held: false, reason: 'live owner' }
    }
    const held = handle
    return { held: true, close: () => held.close() }
  } catch {
    if (handle !== undefined) await handle.close().catch(() => undefined)
    return { held: false, reason: 'lock unavailable' }
  }
}

/** Source-less drift notices in one log, as {seq, index} per inserted slot. */
export function scanDriftSourcesInLog(log: string): { seq: number; index: number }[] {  const found: { seq: number; index: number }[] = []
  let parts: { frames: Buffer[]; plaintext?: string[] }
  try { parts = physicalLines(readFileSync(log)) } catch { return found }
  const lineSets = parts.plaintext !== undefined
    ? [parts.plaintext]
    : parts.frames.map(frame => zstdDecompressSync(frame).toString('utf8').split('\n').filter(line => line.length > 0))
  for (const lines of lineSets) {
    for (const line of lines) {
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
  }
  return found
}

/** Rewrite only the source-less drift rows, under the kernel write lease. */
export async function repairDriftSourcesInLog(log: string): Promise<DriftHealResult> {
  const guard = await lockGuard(dirname(log))
  if (!guard.held) return { repaired: 0, skipped: guard.reason }
  try {
    let buf: Buffer
    try { buf = readFileSync(log) } catch { return { repaired: 0, skipped: 'absent' } }
    // Same bytes as a previous clean pass cannot have grown a drift row, so a
    // second call in one process repeats no decode: resume reaches the healer
    // through three doors and only the first has anything to do.
    const memoKey = `${log}:${buf.length}:${statSync(log).mtimeMs}`
    if (cleanLogs.has(memoKey)) return { repaired: 0, skipped: 'unchanged' }
    let parts: { frames: Buffer[]; plaintext?: string[] }
    try { parts = physicalLines(buf) } catch { return { repaired: 0, skipped: 'undecodable' }
    }
    // Scan before rewriting: recompressing every frame and only then asking
    // `repaired === 0` cost 713 ms of zstd on a healthy 50k-frame log, all of
    // it discarded. The scan keeps the decode, drops the encode.
    const pending = parts.plaintext !== undefined
      ? rewriteLines(parts.plaintext).repaired
      : parts.frames.reduce((n, frame) => n + rewriteLines(frameLines(frame)).repaired, 0)
    if (pending === 0) {
      cleanLogs.add(memoKey)
      return { repaired: 0, skipped: 'clean' }
    }
    let repaired = 0
    const chunks: Buffer[] = []
    if (parts.plaintext !== undefined) {
      const { out, repaired: n } = rewriteLines(parts.plaintext)
      repaired = n
      if (repaired > 0) chunks.push(Buffer.from(out.join('\n') + '\n'))
    } else {
      for (const frame of parts.frames) {
        const text = zstdDecompressSync(frame).toString('utf8')
        const lines = text.split('\n').filter(line => line.length > 0)
        const { out, repaired: n } = rewriteLines(lines)
        repaired += n
        // Frame boundaries survive: the bounded reader caps per-frame output.
        const body = out.join('\n') + (text.endsWith('\n') ? '\n' : '')
        chunks.push(zstdCompressSync(Buffer.from(body)))
      }
    }
    if (repaired === 0) return { repaired: 0 }
    const backup = log + BACKUP_SUFFIX
    if (!existsSync(backup)) writeFileSync(backup, buf)
    const staged = log + '.tmp-drift-repair'
    writeFileSync(staged, Buffer.concat(chunks))
    renameSync(staged, log)
    return { repaired, backup }
  } finally {
    await guard.close()
  }
}

/** Heal one session's located log (any encoding); absent or torn log is a no-op. */
export async function healSessionDriftSources(sessionId: string): Promise<DriftHealResult> {
  try {
    const file = findSessionLogFileAnyEncoding(sessionId)
    if (file === undefined) return { repaired: 0 }
    return await repairDriftSourcesInLog(file.path)
  } catch { return { repaired: 0 } }
}
