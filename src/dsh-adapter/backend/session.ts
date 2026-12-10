/**
 * DSH backend session: one `Agent` (plus the `AgentHandle` that owns its
 * lifetime, when this process created or resumed it) presented as an
 * `AgentSession`. Each session has its own `createDshTranslator` instance, so
 * translator state (frame fence, open calls) lives as long as the session.
 * Inbox, status and compaction-stream bus events become `pending.changed`,
 * `session.status` and `compaction.progress`.
 *
 * DSH features that have no typed capability yet reach the agent through
 * `capabilities.native.dsh` (only `src/dsh-adapter/**` may read it).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { createUserMessage, MessageId, type ContentBlock, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { AgentEvent, AgentEventMeta, PendingItem } from '../../agent/events.js'
import type { AgentInput, AgentSession, AgentSessionStatus, CancelCause, SubmitPlacement } from '../../agent/session.js'
import type { SessionPhase } from '../../adapter/ports/channel-view.js'
import { t } from '../../i18n.js'
import { isTokenDelta, tokenDeltaChars } from '../channel/usage.js'
import type { ToolsRegistryLike } from '../channel/types.js'
import { snapshotLiveSessionEvents } from '../compat/liveSession.js'
import { createDshTranslator, type DshTranslator } from './translate.js'

declare module '../../agent/capabilities.js' {
  interface DshNative {
    /** The live DSH agent this session drives. */
    readonly agent: Agent
    /** The lifetime handle, when this session owns the agent's lifetime;
     *  absent for a borrowed registry agent (agent-view attachment). */
    readonly handle: AgentHandle | undefined
    /** The plugin context the session's listeners are installed on. */
    readonly ctx: Context
    /** Raw durable events of the main session, in arrival order. Raw
     *  listeners registered before `subscribe` run before the projector sees
     *  the same event. */
    subscribeRaw(listener: (event: SessionEvent) => void): () => void
    /** The durable session log snapshot (`/trace`, fold restore, seeds). */
    rawHistory(): readonly SessionEvent[]
    /**
     * Synchronously translate a durable replay seed with this session's
     * translator. The channel's adoption transactions replay inside a
     * synchronous tail, which the async `history()` cannot serve.
     */
    translateReplay(events: readonly SessionEvent[]): readonly AgentEvent[]
    /** Forget the translator's per-session state (paired with a projector reset). */
    resetTranslation(): void
    /** The dsh-tools presenters, scoped to this session's agent. */
    readonly presentCallView: DshTranslator['presentCallView']
    readonly presentResultView: DshTranslator['presentResultView']
  }
}

/** What a DSH session wraps: an owned handle, or an agent plus the handle
 *  this process holds for it (`undefined` = a borrowed registry agent). */
export type DshSessionTarget = AgentHandle | { readonly agent: Agent; readonly handle: AgentHandle | undefined }

const SYNC: AgentEventMeta = { replay: false, wake: 'sync' }
const FRAME: AgentEventMeta = { replay: false, wake: 'frame' }
const QUIET: AgentEventMeta = { replay: false, wake: 'none' }

// The borrowed form always names its `handle` slot (possibly undefined);
// anything else is the handle itself.
const isHandle = (target: DshSessionTarget): target is AgentHandle => !('handle' in target)

/** Whether a value is an `AgentSession` rather than a raw DSH agent. */
export function isAgentSession(value: unknown): value is AgentSession {
  return typeof value === 'object' && value !== null &&
    typeof (value as { subscribe?: unknown }).subscribe === 'function' &&
    typeof (value as { capabilities?: unknown }).capabilities === 'object'
}

declare module '@deepseek-ai/dsh-agent' {
  interface CancelOptions {
    /**
     * Local `dsh.user-stop` engine patch: the user's own stop. While the latch
     * is armed only a message from the user (`source.kind === 'user'`) may wake
     * the driver; hook verdicts, jobs, goal rounds and subagent settlements stay
     * queued until then. Absent on switch/dispose, which keep waking as before.
     */
    readonly stop?: boolean
  }
}

/**
 * The engine options for one channel cancel cause. `stop` is set only for the
 * user's own gestures (`user`, `interrupt`): the Esc ladder promises that after
 * it nothing continues on its own. A session switch or a rewind is the app's
 * decision, not the user's stop, and must not latch the agent.
 *
 * `maintenance` is neither: it aborts work between turns (a compaction cycle,
 * a host job) where no turn was cancelled, so it keeps the queue and must not
 * arm the user stop — the next human turn would otherwise carry a "you
 * cancelled your last turn" note about a turn that never existed.
 */
export function cancelOptionsFor(cause: CancelCause): { readonly keepInbox?: boolean; readonly stop?: boolean } | undefined {
  if (cause === 'user') return { keepInbox: true, stop: true }
  if (cause === 'interrupt') return { stop: true }
  if (cause === 'maintenance') return { keepInbox: true }
  return undefined
}

/**
 * The driver's live phase, read off the agent object. `phase` is not part of
 * the public `Agent` contract, so this is a defensive read: an unknown shape
 * (a host proxy, a test double) yields `undefined` and the caller falls back to
 * the projected turn. A running phase whose abort has already fired reports
 * `aborting`: its turn is on the way out and a steer cannot join it.
 */
export function dshPhaseOf(agent: Agent, disposed = false): SessionPhase | undefined {
  if (disposed) return 'idle'
  const phase = (agent as {
    readonly phase?: {
      readonly kind?: unknown
      readonly abort?: { readonly signal?: { readonly aborted?: unknown } }
    }
  }).phase
  if (phase === undefined || typeof phase.kind !== 'string') return undefined
  if (phase.kind === 'maintenance') return 'maintenance'
  if (phase.kind !== 'running') return phase.kind === 'idle' ? 'idle' : undefined
  return phase.abort?.signal?.aborted === true ? 'aborting' : 'running'
}

/**
 * Wrap a DSH agent (and the handle that owns it, if any) as an
 * `AgentSession`. Creating the wrapper acquires nothing: listeners exist only
 * while `subscribe`/`subscribeRaw` subscriptions are live, and only `dispose()`
 * releases the handle.
 *
 * `screenOutlivesContext`: the screen showing this session lives longer than
 * `ctx` (the entry's screen over its profile row), so when `ctx` unloads the
 * screen holds this session's queued inputs, and the agent must not run them.
 */
export function createDshSession(ctx: Context, target: DshSessionTarget, options: { readonly screenOutlivesContext?: boolean } = {}): AgentSession {
  const agent = target.agent
  const handle = isHandle(target) ? target : target.handle
  // The tools registry is read lazily, once per session, on the first
  // presenter call, so wrapping an agent touches no host service.
  let tools: { readonly registry: ToolsRegistryLike | undefined } | undefined
  const translatorDeps = {
    tools: () => (tools ??= { registry: ctx.get('tools') as ToolsRegistryLike | undefined }).registry,
    scope: () => agent,
    attachments: () => ctx.get('attachments'),
  }
  const translator = createDshTranslator(translatorDeps)
  let disposed = false
  /** Inputs this session queued that the inbox has not claimed or discarded. */
  const pending = new Map<string, PendingItem>()
  /** Set while this session's own call (a cancel, a retraction) drops queued
   *  inputs: the inbox reports those discards synchronously, inside the call.
   *  Any other discard is the kernel's own (the agent's teardown, a hook or
   *  parent cancel). */
  let dropping = false
  const dropOwn = <T>(drop: () => T): T => {
    dropping = true
    try { return drop() } finally { dropping = false }
  }

  /**
   * One `session/event` listener per subscription period, shared by raw and
   * translated subscribers. Raw subscribers (the DSH extensions) see each
   * main-session event before the translated batch reaches the projector, and
   * the bus only ever sees one foreground listener. A removed install is
   * inert.
   */
  const rawListeners = new Set<(event: SessionEvent) => void>()
  const eventListeners = new Set<(event: SessionEvent) => void>()
  let eventTap: { dispose(): void } | undefined
  const tapEvents = (): void => {
    if (eventTap !== undefined) return
    let live = true
    const dispose = ctx.on('session/event', (subject, event) => {
      if (!live || subject !== agent.session) return
      for (const listener of [...rawListeners]) listener(event)
      for (const listener of [...eventListeners]) listener(event)
    })
    eventTap = { dispose: () => { live = false; dispose() } }
  }
  const untapEvents = (): void => {
    if (rawListeners.size > 0 || eventListeners.size > 0 || eventTap === undefined) return
    const tap = eventTap
    eventTap = undefined
    tap.dispose()
  }

  /** Every listener install is owned at once; a throwing unsubscriber does not
   *  stop the rest (the first failure is rethrown after all ran). */
  const disposeAll = (disposers: (() => void)[]): void => {
    let failure: unknown
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch (error) { failure ??= error }
    }
    if (failure !== undefined) throw failure
  }

  const messageFor = (input: AgentInput): UserMessage => {
    // The channel's DSH input pipeline already built the durable message; its
    // id is the clientMessageId the channel tracks pending/selection/context
    // under. Any other caller gets a fresh message from its blocks.
    const native = input.native as UserMessage | undefined
    if (native !== undefined && native.id === input.clientMessageId) return native
    return createUserMessage({
      content: (input.blocks ?? [{ type: 'text', text: input.text }]) as ContentBlock[],
      source: { kind: 'user' },
    })
  }

  const native = {
    kind: 'dsh' as const,
    agent,
    handle,
    ctx,
    subscribeRaw(listener: (event: SessionEvent) => void): () => void {
      const entry = (event: SessionEvent): void => listener(event)
      rawListeners.add(entry)
      try {
        tapEvents()
      } catch (error) {
        rawListeners.delete(entry)
        throw error
      }
      return () => {
        rawListeners.delete(entry)
        untapEvents()
      }
    },
    rawHistory: (): readonly SessionEvent[] => snapshotLiveSessionEvents(agent.session),
    translateReplay: (events: readonly SessionEvent[]): readonly AgentEvent[] => translator.translateReplay(events),
    resetTranslation: (): void => translator.reset(),
    presentCallView: translator.presentCallView,
    presentResultView: translator.presentResultView,
  }

  const session: AgentSession = {
    get ref() { return { backendId: 'dsh', sessionId: String(agent.session.id) } },
    get cwd(): string {
      return (agent.session as { header?: { cwd?: string } }).header?.cwd ?? ''
    },
    get status(): AgentSessionStatus {
      if (disposed) return 'disposed'
      return agent.status === 'running' ? 'running' : 'idle'
    },
    capabilities: {
      pendingRetraction: {
        remove(clientMessageId: string): boolean {
          const removed = dropOwn(() => agent.inbox.remove(MessageId(clientMessageId)))
          if (removed) pending.delete(clientMessageId)
          return removed
        },
      },
      // Live, not projected: a maintenance phase (a compaction cycle, a host
      // job) opens no turn, so only a read of the driver's own phase can tell
      // the channel that the agent is busy. A host that shapes its agent as a
      // proxy (or a test double) exposes no `phase`: report `undefined` and
      // let the channel fall back to the projection instead of guessing.
      phase: { current: () => dshPhaseOf(agent, disposed) },
      native: { dsh: native },
    },
    // A throwaway translator: `history()` is a read, so it must neither reset
    // the live translator's frame fence nor leave the replay's open calls in
    // the live open-call ledger. (Adoption seeds still go through
    // `native.translateReplay`, which is a deliberate live reset.)
    history: () => Promise.resolve(createDshTranslator(translatorDeps).translateReplay(snapshotLiveSessionEvents(agent.session))),

    subscribe(listener) {
      // A callback the bus retained past unsubscription (a dispatch already
      // in flight, an ABA rebind) is inert: nothing is translated for it.
      let active = true
      const disposers: (() => void)[] = [() => { active = false }]
      const own = (dispose: () => void): void => { disposers.push(dispose) }
      try {
        own(ctx.on('agent/status', ({ agent: subject, status }) => {
          if (!active || subject !== agent) return
          listener([{ type: 'session.status', status }], QUIET)
        }))
        own(ctx.on('agent/disposed', ({ agent: subject }) => {
          if (!active || subject !== agent) return
          disposed = true
          listener([{ type: 'session.status', status: 'disposed' }], QUIET)
        }))
        // Every listener here lives on `ctx`. When its fiber unloads (the
        // dsh-tui row goes with the `agents` service it injects), they go
        // with it, and the agent's closing `agent/status` / `agent/disposed`
        // can no longer arrive: the screen would project the turn forever
        // (#1651). Nothing can reach this agent through this session any
        // more, so report it disposed. An unsubscribe has already cleared
        // `active` when it releases this effect, so it reports nothing.
        // Test doubles that serve only `on` have no fiber to follow.
        own(ctx.effect?.(() => () => {
          if (!active) return
          active = false
          // The agent can outlive the row (a borrowed agent, a row reloaded
          // alone) and would still run what this session queued, while the
          // screen holds those inputs as never sent: take them back, quietly
          // (the screen holds them from the status below). A screen that
          // unloads with `ctx` holds nothing: a surviving agent keeps them.
          if (options.screenOutlivesContext === true) {
            for (const id of [...pending.keys()]) {
              try { if (agent.inbox.remove(MessageId(id))) pending.delete(id) } catch {}
            }
          }
          disposed = true
          listener([{ type: 'session.status', status: 'disposed' }], QUIET)
        }, 'dsh-tui session listeners') ?? (() => undefined))
        /**
         * The inbox removed one message. Both events retire the pending entry;
         * the channel retires attached context only for a discard. A discard
         * this session did not ask for goes out as `dropped`: the input never
         * ran, and the channel keeps it for the user.
         * `agent/inbox/claimed` fires while the loop claims the batch, before
         * the resident `agent/pre-step` listener can append the attachment
         * (dsh-agent-loop: `inbox.claim()` → claimed event → `agent/pre-step`).
         */
        const retire = (payload: { agent: unknown; message: { id?: unknown } }, how: 'claimed' | 'discarded'): void => {
          if (!active || payload.agent !== agent) return
          const messageId = payload.message?.id
          if (typeof messageId !== 'string') return
          pending.delete(messageId)
          const items = [...pending.values()]
          listener([how === 'claimed'
            ? { type: 'pending.changed', items, claimed: [messageId] }
            : dropping
              ? { type: 'pending.changed', items, discarded: [messageId] }
              : { type: 'pending.changed', items, dropped: [messageId] }], QUIET)
        }
        own(ctx.on('agent/inbox/claimed', payload => retire(payload, 'claimed')))
        own(ctx.on('agent/inbox/discarded', payload => retire(payload, 'discarded')))
        const onEvent = (event: SessionEvent): void => {
          if (!active) return
          if (event.type === 'request/context') {
            // A prepared step can still report A after the next route became B.
            // Keep that record in raw history, but do not publish its capacity
            // into B's live view (or warn on it before a later reconciliation).
            const route = event.data as { provider?: unknown; model?: unknown }
            const model = (agent as { readonly model?: { current?(): { provider: string; model: string } | undefined } }).model
            const selected = typeof model?.current === 'function' ? model.current() : undefined
            if (selected !== undefined && typeof route.provider === 'string' && route.provider !== '' &&
                typeof route.model === 'string' && route.model !== '' &&
                (route.provider !== selected.provider || route.model !== selected.model)) return
          }
          // Legacy per-token chunks arrive as session events; they wake the
          // renderer frame-coalesced like live stream frames.
          listener(translator.translateEvent(event), (event as { type: string }).type === 'assistant/chunk' ? FRAME : SYNC)
        }
        eventListeners.add(onEvent)
        own(() => {
          eventListeners.delete(onEvent)
          untapEvents()
        })
        tapEvents()
        // Live streaming (dsh 0.1.5+; older hosts never emit this): per-token
        // chunks are transient attempt frames on this agent-scoped event, and
        // the durable result still arrives through `session/event`. A start
        // frame alone changes nothing visible, so it does not wake the
        // renderer.
        own(ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
          if (!active || subject !== agent) return
          listener(translator.translateFrame(frame), frame.type === 'chunk' ? FRAME : frame.type === 'end' ? SYNC : QUIET)
        }))
        // Live compaction progress. The summarizer is one `ctx.llm.stream()`
        // call, so its chunks are the only sign of work between
        // `compaction/start` and `compaction/end`. dsh-llm tags that call
        // `purpose: 'compaction'`, and a manual compaction runs while the
        // session is idle, so it cannot be mixed up with a turn's stream. Any
        // other purpose or session gets the original iterable back.
        // A summary stream that started while subscribed keeps reporting until
        // it ends; the channel decides what a late report may still touch.
        own(ctx.on('llm/stream', (options, next) => {
          const stream = next()
          if (!active || options.purpose !== 'compaction') return stream
          if (options.sessionId === undefined || String(options.sessionId) !== String(agent.session.id)) return stream
          return (async function* compactionStream() {
            for await (const chunk of stream) {
              if (isTokenDelta(chunk)) listener([{ type: 'compaction.progress', outputChars: tokenDeltaChars(chunk) }], FRAME)
              yield chunk
            }
          })()
        }))
      } catch (error) {
        try { disposeAll(disposers) } catch { /* the install failure stays primary */ }
        throw error
      }
      return () => disposeAll(disposers)
    },

    // Synchronous by contract for DSH: steer/followup run before this returns,
    // and a synchronous throw reaches the caller synchronously (the input
    // pipeline rolls its bookkeeping back on it).
    submit(input: AgentInput, placement: SubmitPlacement) {
      // A disposed agent can neither run nor report this input: refuse it
      // instead of queuing a preview nothing will ever retire.
      if (disposed) return Promise.resolve({ accepted: false, reason: t('input-session-disposed') })
      const message = messageFor(input)
      // A steer joins a live turn. The engine's `send()` silently re-targets it
      // to `next-turn` when the running phase is already aborting — the message
      // then waits for a turn the user believes it joined, and only the caller
      // can say so. Refuse instead (the channel parks the text in the dock with
      // the reason, #1651); a turn that merely ended a moment ago is not a
      // refusal case — it becomes the next turn, which is what the user meant.
      let placementOf = placement
      if (placement === 'steer') {
        const phase = dshPhaseOf(agent, disposed)
        if (phase === 'aborting' || phase === 'maintenance') {
          return Promise.resolve({
            accepted: false,
            dropped: true,
            reason: t(phase === 'maintenance' ? 'input-steer-maintenance' : 'input-steer-aborting'),
          })
        }
        if (phase === 'idle') placementOf = 'followup'
      }
      const queued = placementOf === 'steer' ? 'steer' : 'followup'
      pending.set(message.id, { id: message.id, text: input.text, placement: queued })
      try {
        if (placementOf === 'now') dropOwn(() => agent.cancel({ kind: 'user' }))
        if (placementOf === 'steer') agent.steer(message)
        else agent.followup(message)
      } catch (error) {
        pending.delete(message.id)
        throw error
      }
      return Promise.resolve({ accepted: true })
    },

    cancel(cause: CancelCause) {
      // `user` keeps the queue, so queued/steered inputs run as the next turn.
      // Every other cause drops it: after `interrupt` the channel parks those
      // inputs in a dock and re-delivers nothing until the user sends it, and
      // a switch/dispose never resumes the old queue. keepInbox is only for
      // the user-cancel and normal turn-end paths.
      //
      // `stop` (the local dsh.user-stop engine patch) marks the user's own stop:
      // the engine then holds every automatic wake — Stop-hook follow-ups,
      // background jobs, goal rounds, subagent settlements — until the user
      // writes again. `switch`/`dispose` leave it off, so a session switch or a
      // rewind still wakes the agent exactly as before.
      const options = cancelOptionsFor(cause)
      // Every cancel here is this session's own: the discards the kernel reports
      // inside the call must not read as ones nobody asked for (#1759 F2).
      dropOwn(() => {
        if (options === undefined) agent.cancel({ kind: 'user' })
        else agent.cancel({ kind: 'user' }, options)
      })
      // The kernel cancel settles its bookkeeping synchronously: the answer
      // is definitive either way (kept ids for a 'user' cancel, an emptied
      // queue otherwise).
      return Promise.resolve({ stillQueued: cause === 'user' ? [...pending.keys()] : [], outcome: 'confirmed' })
    },

    dispose(): Promise<void> {
      return handle === undefined ? Promise.resolve() : handle.dispose()
    },
  }
  return session
}

/** The lifetime handle of a DSH session this process created or resumed;
 *  throws when the session borrows its agent (or is not a DSH session). */
export function dshHandleOf(session: AgentSession): AgentHandle {
  const handle = session.capabilities.native.dsh?.handle
  if (handle === undefined) throw new Error(`dsh-tui: session ${session.ref.backendId}:${session.ref.sessionId} owns no DSH handle`)
  return handle
}
