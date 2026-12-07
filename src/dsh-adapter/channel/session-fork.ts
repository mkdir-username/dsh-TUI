import type { AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import type { SessionSummary } from '../../adapter/ports/channel-session.js'
import { t } from '../../i18n.js'
import { WORKING_GATE_NOTICES } from '../../commands.js'
import { resolveDshProfileName } from '../../update.js'
import { recordedModelRoute, type ModelRoute } from '../../modelRoute.js'
import { appendSessionTitle, liveSessionCreateOptions, sliceLiveSessionSeed, snapshotLiveSessionEvents } from '../compat/index.js'
import { readStoredSession, type SessionReader, type StoredSession } from '../compat/persistence.js'
import { createFreshAgent, isUnstoredFreshSession } from '../fresh-agent.js'
import { resolveRecordedPreset } from '../preset-resolution.js'
import { composePreset, runningPresetOf } from '../presets.js'
import { holdsNoConversation, latestPolicyFacts, replayPolicyFacts } from '../session-seed.js'
import { attachSessionToWorkspace } from '../workspace.js'
import { reserveMount, type MountReservation } from '../../sessionMounts.js'
import { mountFailureText } from '../../sessions/resumeFailure.js'
import { resumeCommand } from '../resume-hint.js'
import { parseForkArgument, resolveForkSource, splitCompletedTurns } from './fork-source.js'
import type { ChannelOwner } from './owner.js'
import type { ChannelState } from './types.js'

type ForkState = Pick<ChannelState, 'working' | 'cwd' | 'provider' | 'model' | 'modelDisplay' | 'sessionTitle'>

/** Resolution is cached-then-local on purpose: the global catalog reads every log (minutes). */
const LOCAL_LIST_TIMEOUT_MS = 5000

/** The prompt row the report shares: 80 columns minus the input insets. */
const NOTICE_COLUMNS = 77

/** What a fork copies: one session's identity, recorded settings and log prefix. */
interface ForkSource {
  readonly sessionId: SessionId
  readonly title: string
  readonly cwd: string
  /** Preset recorded by the source; absent means "whatever this terminal composes". */
  readonly preset: string | undefined
  /** Route recorded in the copied prefix; absent means "whatever this terminal uses". */
  readonly route: ModelRoute | undefined
  readonly neverStored: boolean
  readonly cut: readonly SessionEvent[]
}

/**
 * Read the catalog, but never let the full pass gate the command: an id answers
 * from any partial batch, while a name waits — a twin that has not been read yet
 * looks exactly like a unique name, and forking the wrong session is worse than a
 * retry. `complete` tells the caller whether the name was settled on the whole list.
 *
 * The first batch carries a fallback title (the workspace name) for rows whose
 * log has not been read yet; the real title arrives row by row through the
 * enrichment callback, so a title query must watch both streams.
 */
async function listedRows(
  list: (
    onEnriched?: (row: SessionSummary) => void,
    onPartial?: (rows: readonly SessionSummary[]) => void,
  ) => Promise<readonly SessionSummary[]>,
  query: string,
  cwd: string | undefined,
  selfId: string | undefined,
  timeoutMs: number,
): Promise<{ rows: readonly SessionSummary[]; complete: boolean }> {
  return await new Promise((resolve) => {
    let settled = false
    let latest: readonly SessionSummary[] = []
    const settle = (rows: readonly SessionSummary[], complete: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ rows, complete })
    }
    const consider = (rows: readonly SessionSummary[]): void => {
      latest = rows
      const match = resolveForkSource(rows, query, cwd, selfId)
      if (match.kind === 'match' && match.via === 'id') settle(rows, false)
    }
    const timer = setTimeout(() => settle(latest, false), timeoutMs)
    void list(
      row => consider(latest.map(previous => previous.id === row.id ? row : previous)),
      rows => consider(rows),
    ).then(all => settle(all, true), () => settle(latest, false))
  })
}

/** Create a detached `/fork` copy without adopting it into the foreground. */
export function createForkSessionAction(
  ctx: Context,
  state: ForkState,
  deps: {
    owner: Pick<ChannelOwner, 'current'>
    settleCompaction(): Promise<void>
    notify: ChannelState['notify']
    source(): Session
    createDetachedHandle(create: () => Promise<AgentHandle>): Promise<{ handle: AgentHandle; release(): Promise<void> }>
    listSessions(
      onEnriched?: (row: SessionSummary) => void,
      onPartial?: (rows: readonly SessionSummary[]) => void,
    ): Promise<readonly SessionSummary[]>
    /** Overrides the catalog wait; tests lower it rather than sleeping 5 s. */
    listTimeoutMs?: number
  },
) {
  return async (rawSource?: string): Promise<boolean> => {
    const agents = ctx.get('agents') as
      | { create(options: CreateAgentOptions): Promise<AgentHandle> }
      | undefined
    if (!agents) {
      deps.notify(t('fork-unavailable'), { color: 'error' })
      return false
    }
    const entrySession = deps.source()
    const named = rawSource === undefined ? undefined : parseForkArgument(rawSource)
    if (rawSource !== undefined && named === undefined) {
      deps.notify(t('fork-session-empty'), { color: 'warning', timeoutMs: 8000 })
      return false
    }

    /** This session at its tip — the default `/fork`, and the named-to-self case. */
    const liveSource = async (): Promise<ForkSource | undefined> => {
      if (state.working) {
        deps.notify(t(WORKING_GATE_NOTICES.fork), { color: 'warning' })
        return undefined
      }
      await deps.settleCompaction()
      const neverStored = isUnstoredFreshSession(entrySession)
      try {
        return {
          sessionId: entrySession.id,
          title: state.sessionTitle,
          cwd: state.cwd,
          preset: runningPresetOf(entrySession),
          route: undefined,
          neverStored,
          cut: neverStored ? snapshotLiveSessionEvents(entrySession) : sliceLiveSessionSeed(entrySession),
        }
      } catch (error) {
        deps.notify(t('fork-failed', { err: error instanceof Error ? error.message : String(error) }), { color: 'error' })
        return undefined
      }
    }

    /**
     * A stored session named by title or id. Read WITHOUT healing: the promise
     * of this command is that the source is copied, not repaired in place.
     */
    const namedSource = async (query: string): Promise<ForkSource | undefined> => {
      let listing: { rows: readonly SessionSummary[]; complete: boolean }
      try {
        listing = await listedRows(deps.listSessions, query, state.cwd, String(entrySession.id), deps.listTimeoutMs ?? LOCAL_LIST_TIMEOUT_MS)
      } catch (error) {
        deps.notify(t('fork-failed', { err: error instanceof Error ? error.message : String(error) }), { color: 'error', timeoutMs: 8000 })
        return undefined
      }
      const match = resolveForkSource(listing.rows, query, state.cwd, String(entrySession.id))
      if (match.kind === 'missing') {
        deps.notify(t('fork-session-not-found', { name: query }), { color: 'error', timeoutMs: 8000 })
        return undefined
      }
      // An id prefix names an id; two sessions sharing one need more characters,
      // and nothing here can tell which of them the user typed towards.
      if (match.kind === 'ambiguous') {
        deps.notify(t('fork-session-ambiguous', { count: match.rows.length }), { color: 'warning', timeoutMs: 8000 })
        return undefined
      }
      // A name is only a name over the whole list: its twin may still be unread.
      if (match.via === 'title' && !listing.complete) {
        deps.notify(t('fork-session-incomplete'), { color: 'warning', timeoutMs: 8000 })
        return undefined
      }
      const row = match.row
      if (row.id === String(entrySession.id)) return liveSource()
      const persistence = ctx.get('sessionPersistence') as SessionReader | undefined
      if (!persistence || (typeof persistence.open !== 'function' && typeof persistence.load !== 'function')) {
        deps.notify(t('fork-unavailable'), { color: 'error' })
        return undefined
      }
      let loaded: StoredSession
      try {
        loaded = await readStoredSession(persistence, SessionId(row.id))
      } catch (error) {
        deps.notify(t('fork-session-unreadable', { name: query, err: error instanceof Error ? error.message : String(error) }), { color: 'error', timeoutMs: 8000 })
        return undefined
      }
      const { cut, openTail } = splitCompletedTurns(loaded.events)
      // A turn still open in the source is copied only when nothing human is
      // waiting in it: half a prompt would fork into a conversation nobody had.
      if (openTail.length > 0 && !holdsNoConversation(openTail)) {
        deps.notify(t('fork-session-open-turn', { name: query }), { color: 'warning', timeoutMs: 10000 })
        return undefined
      }
      return {
        sessionId: SessionId(row.id),
        title: row.title.text,
        cwd: loaded.meta.cwd ?? (row.cwd === '' ? state.cwd : row.cwd),
        preset: resolveRecordedPreset({ header: loaded.meta, events: cut }) ?? runningPresetOf(entrySession),
        route: recordedModelRoute(cut),
        neverStored: false,
        cut,
      }
    }

    const fork = named === undefined ? await liveSource() : await namedSource(named)
    if (fork === undefined) return false
    // A policy-only cut starts fresh; seeded creation would publish it immediately.
    const seed: readonly SessionEvent[] = fork.neverStored || holdsNoConversation(fork.cut) ? [] : [...fork.cut]
    const cutHoldsNoConversation = seed.length === 0
    const policyFacts = cutHoldsNoConversation ? latestPolicyFacts(fork.cut) : []
    const childId = SessionId(randomUUID())
    const forkComposed = await composePreset(ctx, fork.preset)
    const route = { provider: fork.route?.provider ?? state.provider, model: fork.route?.model ?? state.model }
    // Reserve BEFORE the factory, and hold it past `detached.release()`.
    //
    // A forked child is driven by this process for the whole creation and then
    // written to once more AFTER the handle is gone (`appendSessionTitle`
    // below), so "the handle was disposed" is not the moment this process stops
    // touching the log. The reservation covers both, and is given back at the
    // end: a fork is a standalone session the user resumes separately, not one
    // this terminal keeps mounted.
    const reserved = await reserveMount(String(childId))
    if (!reserved.ok && reserved.reason !== 'occupied') deps.notify(mountFailureText(reserved), { color: 'warning', timeoutMs: 8000 })
    const reservation: MountReservation = reserved.ok ? reserved.reservation : { settle: () => {}, abandon: () => {} }
    let detached: { handle: AgentHandle; release(): Promise<void> }
    try {
      detached = await deps.createDetachedHandle(() => cutHoldsNoConversation
        ? createFreshAgent(ctx, agents, {
          sessionId: childId,
          meta: { cwd: fork.cwd, ...(forkComposed.agentPreset === undefined ? {} : { agentPreset: forkComposed.agentPreset }) },
          agentOptions: route,
          setup: forkComposed.setup,
        })
        : agents.create(liveSessionCreateOptions({
          sessionId: childId,
          seed,
          // A format probe, not provenance: the copied log comes from `seed`.
          runtimeSession: entrySession,
          inheritedCount: seed.length,
          cwd: fork.cwd,
          parentSession: fork.sessionId,
          agentPreset: forkComposed.agentPreset,
          agentOptions: route,
          setup: forkComposed.setup,
        })))
    } catch {
      reservation.abandon()
      deps.notify(t('fork-create-failed'), { color: 'error' })
      return false
    }
    if (cutHoldsNoConversation) replayPolicyFacts(detached.handle.agent.session, policyFacts)
    if (!deps.owner.current()) { await detached.release(); reservation.abandon(); return false }
    try {
      await attachSessionToWorkspace(ctx, fork.cwd, childId)
    } catch (error) {
      deps.notify(t('fork-attach-failed', { err: error instanceof Error ? error.message : String(error) }), { color: 'warning', timeoutMs: 8000 })
    }
    if (!deps.owner.current()) { await detached.release(); reservation.abandon(); return false }
    try {
      await detached.release()
    } catch (error: unknown) {
      ctx.logger.warn('dsh-tui: forked session dispose failed: %o', error)
    }
    try {
      const sourceTitle = fork.title.trim()
      appendSessionTitle(String(childId), `Fork: ${sourceTitle === '' ? String(fork.sessionId).slice(0, 8) : sourceTitle}`)
    } finally {
      // The offline title write is the last touch; from here the fork is the
      // user's to resume somewhere else.
      reservation.abandon()
    }
    // The same command a giving-up restart prints: the launcher owns how the
    // copy is entered, so the notice never promises a form this launch lacks.
    // No title is passed: the copy is entered by id, and a name would put
    // user-typed text back into the one line that must render under the prompt.
    const command = resumeCommand(resolveDshProfileName(), String(childId))
    const report = t('fork-done', { command })
    // A command wider than the prompt row is not printed half-cut: the in-TUI
    // entry names the same copy and always fits. The id is full — a short id of
    // a copy made a moment ago is not in the session index yet and resolves to
    // nothing, so the fallback would name a session `/resume` cannot open.
    deps.notify(cutHoldsNoConversation
      ? t('fork-done-unstored')
      : [...report].length <= NOTICE_COLUMNS
        ? report
        : t('fork-done-inline', { id: String(childId) }), { timeoutMs: 8000 })
    return true
  }
}
