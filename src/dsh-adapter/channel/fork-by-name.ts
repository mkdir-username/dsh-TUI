import type { SessionSummary } from '../../adapter/ports/channel-session.js'
import { t } from '../../i18n.js'
import { matchSessionByName } from './core/session-match.js'
import { nextForkTitle } from './fork-title.js'

/** Resolution is cached-then-local on purpose: the global catalog reads every log (minutes). */
const LOCAL_LIST_TIMEOUT_MS = 5000

export function createForkByNameAction(deps: {
  sessions(): readonly SessionSummary[] | undefined
  listSessions(onPartial?: (rows: readonly SessionSummary[]) => void): Promise<readonly SessionSummary[]>
  forkAtTip(sessionId: string): Promise<{ childId: string; text: string } | null>
  renameSession(title: string): void
  notify: (text: string, options?: { color?: 'error' | 'warning'; timeoutMs?: number }) => void
  current(): boolean
  working(): boolean
}) {
  /** Wait for a match, but never for the global pass: a miss answers at the timeout. */
  const rowsFor = async (name: string): Promise<readonly SessionSummary[]> => {
    const cached = deps.sessions()
    if (cached !== undefined && matchSessionByName(name, cached).kind !== 'none') return cached
    return await new Promise<readonly SessionSummary[]>((resolve) => {
      let settled = false
      const settle = (rows: readonly SessionSummary[]): void => {
        if (settled) return
        settled = true
        resolve(rows)
      }
      const timer = setTimeout(() => settle(cached ?? []), LOCAL_LIST_TIMEOUT_MS)
      void deps.listSessions((partial) => {
        if (matchSessionByName(name, partial).kind !== 'none') {
          clearTimeout(timer)
          settle(partial)
        }
      }).then((all) => {
        clearTimeout(timer)
        settle(all)
      }).catch(() => {
        clearTimeout(timer)
        settle(cached ?? [])
      })
    })
  }

  return async (argument: string): Promise<boolean> => {
    const name = argument.trim()
    if (name === '') {
      deps.notify(t('fork-name-usage'))
      return false
    }
    if (deps.working()) {
      deps.notify(t('fork-while-working'), { color: 'warning' })
      return false
    }
    const rows = await rowsFor(name)
    const match = matchSessionByName(name, rows)
    if (match.kind === 'none') {
      deps.notify(t('fork-name-not-found', { name }), { color: 'error', timeoutMs: 8000 })
      return false
    }
    if (match.kind === 'many') {
      deps.notify(t('fork-name-ambiguous', { name, ids: match.ids.map(id => id.slice(0, 8)).join(', ') }), { color: 'error', timeoutMs: 10000 })
      return false
    }
    const row = rows.find(entry => entry.id === match.id)
    if (row === undefined) {
      deps.notify(t('fork-name-not-found', { name }), { color: 'error', timeoutMs: 8000 })
      return false
    }
    const base = row.title.text.trim() === '' ? row.id.slice(0, 8) : row.title.text
    const title = nextForkTitle(base, rows.map(entry => entry.title.text))
    const forked = await deps.forkAtTip(match.id)
    if (forked === null) return false
    if (!deps.current()) return true
    deps.renameSession(title)
    deps.notify(t('fork-named-done', { title }), { timeoutMs: 8000 })
    return true
  }
}
