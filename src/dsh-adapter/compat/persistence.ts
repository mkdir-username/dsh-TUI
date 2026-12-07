import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { healSessionDriftSources } from './driftSourceRepair.js'
import { ensureLegacySessionEventTypes } from './sessionLog.js'

export interface StoredSession {
  readonly meta: SessionHeader
  readonly events: readonly SessionEvent[]
  readonly inheritedEventCount?: number
}

/** Read-only persistence seam for legacy services and per-session handles. */
export interface SessionReader {
  load?(id: SessionId): Promise<StoredSession>
  open?(id: SessionId, access: 'read'): Promise<{
    readonly header: SessionHeader
    readonly inheritedEventCount?: number
    read(): Promise<{ readonly events: readonly SessionEvent[] }>
    close(): Promise<void>
  }>
}

export async function readPersistedSession(source: SessionReader, id: SessionId): Promise<StoredSession> {
  ensureLegacySessionEventTypes()
  await healSessionDriftSources(String(id))
  if (typeof source.open === 'function') {
    const handle = await source.open(id, 'read')
    try {
      const { events } = await handle.read()
      return { meta: handle.header, events, inheritedEventCount: handle.inheritedEventCount }
    } finally {
      await handle.close()
    }
  }
  if (typeof source.load === 'function') return source.load(id)
  throw new Error('dsh-tui: session persistence has no read API')
}

/**
 * Read a stored session WITHOUT healing it. `readPersistedSession` repairs
 * drift rows by rewriting the log — right for resume, which opens its own
 * session, and forbidden for `/fork "<name>"`, which promises the source stays
 * untouched. Legacy event-type registration is process-global and writes nothing.
 */
export async function readStoredSession(source: SessionReader, id: SessionId): Promise<StoredSession> {
  ensureLegacySessionEventTypes()
  if (typeof source.open === 'function') {
    const handle = await source.open(id, 'read')
    try {
      const { events } = await handle.read()
      return { meta: handle.header, events, inheritedEventCount: handle.inheritedEventCount }
    } finally {
      await handle.close()
    }
  }
  if (typeof source.load === 'function') return source.load(id)
  throw new Error('dsh-tui: session persistence has no read API')
}
