import type { ResumeResult } from '../adapter/ports/channel-view.js'
import { t } from '../i18n.js'

/**
 * Reopen the session the screen shows when it ended under it.
 *
 * A DSH session reports `disposed` in two cases: its agent closed, or the
 * context its listeners were installed on unloaded — the `dsh-tui` row that
 * opened the startup session (#1651), or any fiber the runtime was composed
 * under. In the second case nothing about the conversation is over: the agent
 * still runs here, or its log is still on disk. The screen, however, treats
 * `disposed` as final: every input is refused and held, and the only way back
 * is a manual `/restart` (or that row applying again, which owns its own
 * reopen) — so a session that outlived its context sits unusable until the
 * user gives up and restarts the process.
 *
 * This watcher closes that gap from the channel's side: when the bound session
 * reports `disposed`, it reopens it the way `/restart` would — adopt the live
 * agent, or resume its log — and says so. It is deliberately narrow:
 *
 *  - one attempt per ending, never a retry loop (a reopen that fails is
 *    remembered for that session id; a later ending may try again);
 *  - nothing while the process is leaving, or before the channel is ready;
 *  - silent while a rival action owns the session (`cancelled`): that action
 *    reports its own outcome;
 *  - no more than {@link MAX_REOPENS} per session id in one process: a session
 *    that cannot stay attached would otherwise replay its whole log forever.
 *
 * The inputs held while the session was ended stay in the dock, and sending
 * them after the reopen is a decision the user keeps (⏎), never automatic.
 */

/** Successful reopens per session before the watcher gives up: a session that
 *  keeps detaching would churn its projection (each reopen replays the log). */
const MAX_REOPENS = 3

export interface SessionHealDeps {
  /** The channel's status as the screen sees it ('disposed' is the ending). */
  status(): string
  /** The session the channel is bound to. */
  sessionId(): string
  /** The channel can run a session switch at all. */
  ready(): boolean
  /** Channel change notifications (status, binding, rows). */
  subscribe(listener: () => void): () => void
  /** The process is leaving: nothing may be reopened. */
  leaving(): boolean
  /** Reopen the ended session — the channel's own `resumeTo`. */
  reopen(sessionId: string): Promise<ResumeResult>
  /** Tell the user the session came back. */
  notify(text: string): void
  /** Diagnostics (never the UI). */
  log(message: string): void
}

/**
 * Install the watcher; the returned function stops it.
 * @param deps - Channel reads and the reopen action.
 * @returns The unsubscribe.
 */
export function watchEndedSession(deps: SessionHealDeps): () => void {
  let active = true
  let inFlight = false
  /** Sessions whose reopen failed (or that cannot stay attached). */
  const spent = new Set<string>()
  /** Successful reopens per session id, capped by {@link MAX_REOPENS}. */
  const reopened = new Map<string, number>()

  const attempt = (): void => {
    if (!active || inFlight || deps.leaving()) return
    if (!deps.ready() || deps.status() !== 'disposed') {
      // The session is healthy again (a manual resume, a switch back): the
      // marks belong to endings that are over, and a later ending is a new one.
      spent.clear()
      return
    }
    const sessionId = deps.sessionId()
    if (sessionId === '') return
    if (spent.has(sessionId)) return
    if ((reopened.get(sessionId) ?? 0) >= MAX_REOPENS) return
    inFlight = true
    // One microtask: an adoption publishes several synchronous updates before
    // its binding generation, and the reopen must start from a settled state.
    queueMicrotask(() => {
      if (!active) { inFlight = false; return }
      deps.reopen(sessionId).then(result => {
        if (!active) return
        inFlight = false
        if (result.ok) {
          if (deps.status() === 'disposed') {
            // Adopted something that was already closing: no session to show.
            spent.add(sessionId)
            deps.log(`dsh-tui: the reopened session "${sessionId}" is disposed again; leaving it ended`)
            return
          }
          reopened.set(sessionId, (reopened.get(sessionId) ?? 0) + 1)
          deps.notify(t('session-reattached'))
          return
        }
        if (result.reason === 'cancelled') {
          // A rival action (a manual /resume, /new) owns the screen now; it
          // reports its own outcome, and the next change re-reads the status.
          return
        }
        spent.add(sessionId)
        deps.log(`dsh-tui: reopening the ended session "${sessionId}" failed (${result.reason}${'error' in result && result.error !== undefined ? `: ${result.error}` : ''})`)
      }, error => {
        if (!active) return
        inFlight = false
        spent.add(sessionId)
        deps.log(`dsh-tui: reopening the ended session "${sessionId}" threw (${error instanceof Error ? error.message : String(error)})`)
      })
    })
  }

  const stop = deps.subscribe(attempt)
  // A session that ended before this watcher was installed (a row that unloaded
  // while the screen was still composing) is owed the same reopen.
  attempt()
  return () => {
    active = false
    stop()
  }
}
