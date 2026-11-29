import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import type { ManualCompactionStage } from '../../adapter/ports/channel-view.js'
import { t } from '../../i18n.js'
import { dispatchTuiDecision, normalizeCancelDecision } from '../extension-events.js'
import { serviceForAgent } from '../presets.js'
import type { ChannelOwner } from './owner.js'
import type { ChannelState } from './types.js'
import { isTokenDelta, tokenDeltaChars } from './usage.js'

/** Temporary diagnosis for the live checkpoint probe (T31): the single file the
 *  probe looked for never appeared, so every sink that can fail silently is
 *  written at once. Goes away with the fix that makes the ask visible. */
const rpTrace = (label: string): void => {
  const line = `${new Date().toISOString()} ${label}\n`
  for (const file of [join(homedir(), '.dsh', 'rp-trace.log'), join(process.cwd(), '.rp-trace.log'), '/tmp/dsh-rp-trace.log']) {
    try {
      mkdirSync(dirname(file), { recursive: true })
      appendFileSync(file, line)
    } catch {
      // Diagnosis must never change the cycle.
    }
  }
}

interface ManualCompaction {
  controller: AbortController
  settled: Promise<void>
  row: ChannelState['compaction']
}

/** Who aborted the cycle's preparation: the notice must name the sender, or a
 *  cancelled fork reads as a crash. A stalled fork is not one of these: the
 *  watchdog stops it and lets the compaction continue on the plan written so
 *  far, so it never reaches this list. */
type AbortSource = 'user' | 'switch' | 'disposed'

interface CompactCycle {
  stage: ManualCompactionStage
  preparation: AbortController
  /** The user stopped the cycle from the status row. */
  cancelRequested?: boolean
  abortSource?: AbortSource
  /** Machine messages taken off the inbox on this turn boundary: preserved
   *  for the fork prompt and delivered after the cycle. */
  held: UserMessage[]
  /** Inbox listeners of the wait; detached when the cycle closes. */
  detach?: () => void
  /** The cycle may take machine wakes: true while it waits for the turn. */
  queueing: boolean
}

type CompactionState = Pick<ChannelState, 'agentId' | 'agentBindingGeneration' | 'cwd' | 'working' | 'compaction' | 'manualCompactionStage' | 'emit' | 'emitStream'>
type Notify = ChannelState['notify']

/** The activation result shape the verdict reads (structural: the subagents
 *  service is a host service, not a package dependency). */
interface RestructPlanResult {
  readonly stopReason?: string
  readonly diagnostic?: string
  readonly output?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>
}
interface SubagentsService {
  getProvider(name: string): unknown
  startActivation(request: {
    readonly provider: string
    readonly label: string
    readonly request: { readonly prompt: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>; readonly parent: Agent }
    readonly signal: AbortSignal
    readonly delivery: 'caller'
  }): Promise<{ readonly result: Promise<RestructPlanResult>; readonly childId?: unknown; readonly dispose?: () => Promise<void> }>
  /** Direct children of one parent session. Older hosts serve `listChildren`;
   *  rc.2 dropped it in favour of the recursive `listDescendants`. Either way
   *  the roster is the fallback address for a fork whose receipt names none. */
  listChildren?(parentSessionId: string, signal?: AbortSignal): Promise<readonly { readonly id?: unknown }[]>
  listDescendants?(rootSessionId: string, signal?: AbortSignal): Promise<readonly { readonly id?: unknown; readonly parentId?: unknown }[]>
  /** Best-effort steer to a direct continuable child (host 0.2+). Nullish on an
   *  older host: the fork gets no checkpoint ask, while the hang watchdog still
   *  applies. */
  sendMessage?(sender: Agent, targetId: string, content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>, options?: { readonly signal?: AbortSignal }): Promise<{ readonly messageId: string }>
}

/** `Agent.runMaintenance` (DSH 0.2+): a non-turn phase that keeps waking input
 *  in the inbox until the task settles. Nullish on older hosts. */
type MaintenanceRunner = <T>(task: (signal: AbortSignal) => Promise<T>) => Promise<T>
const maintenanceOf = (agent: Agent): MaintenanceRunner | undefined => {
  const run = (agent as { runMaintenance?: MaintenanceRunner }).runMaintenance
  return typeof run === 'function'
    ? <T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> => Reflect.apply(run, agent, [task])
    : undefined
}

/** A machine wake must not extend the turn a queued /compact is waiting for:
 *  the controller's Stop verdict steers a next-step message AT the turn
 *  boundary, and the loop continues the turn when one is pending (dsh-agent-loop:
 *  `turn-stopping` → `inbox.nextStep.length === 0` decides the break). Take
 *  those messages out of the inbox — at the boundary and, for a wake that
 *  lands between the boundary and the cycle claim, at insertion — and keep
 *  them for the fork prompt and the post-compaction delivery. The user's own
 *  lines are never touched: the composer queue is the input hold's. */
const holdIncoming = (agent: Agent, cycle: CompactCycle): (() => void) => {
  const take = (): void => {
    try {
      for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
        if (message.source.kind === 'user') continue
        if (agent.inbox.remove(message.id)) cycle.held.push(message)
      }
    } catch {
      // This runs inside the loop's boundary/insertion dispatch: a throw here
      // would abort the turn or the insertion. The stash may fail; the cycle
      // may not.
    }
  }
  const detachBoundary = agent.ctx.on('agent/turn-stopping', take)
  const detachInsert = agent.ctx.on('agent/inbox/inserted', ({ message }) => {
    if (!cycle.queueing || message.source.kind === 'user') return
    try {
      if (agent.inbox.remove(message.id)) cycle.held.push(message)
    } catch {
      // Same boundary rule as above.
    }
  })
  return () => { detachBoundary(); detachInsert() }
}
/** The compaction engine claims its own maintenance span before summarizing;
 *  inside the cycle's span that second claim would throw. Forward the whole
 *  agent and run only that method inline in the phase the cycle already owns. */
const heldCompactionAgent = (agent: Agent, signal: AbortSignal): Agent => new Proxy(agent, {
  get(target, property) {
    if (property === 'runMaintenance') {
      return <T>(task: (taskSignal: AbortSignal) => Promise<T>): Promise<T> => task(signal)
    }
    return Reflect.get(target, property, target)
  },
})

/** One manual compaction transaction per live agent, including agents parked
 * by `/bg`. `settle` aborts the transaction of the FOREGROUND binding — the
 * session a switch is leaving — so returning to a compacting background session
 * keeps it running while navigating to a different one still settles it. */
/** One tick of the fork's watchdog, pure so the rule stays testable: growing
 *  output is the only thing that resets the stall window, so a child that keeps
 *  producing is never stopped however long it works. The checkpoint ask is
 *  cadence on top of an alive child — it never ends the pass. */
export interface ForkTickState {
  readonly current: number
  readonly lastActivity: number
  readonly lastActivityAt: number
  readonly lastAskedAt: number
  readonly startedAt: number
  readonly checkpointMs: number
  readonly checkpointEveryMs: number
  readonly hangMs: number
}

/** The cadence alone, for a child that is still working: a busy fork is asked
 *  to keep its finished sections on disk, while the stall frame stays silent
 *  until the work actually stops. The first ask is due at `checkpointMs` — the
 *  repeat interval paces the asks after it, never the first one, so a probe that
 *  compresses the lead-in still sees the ask (a never-asked child passes
 *  `lastAskedAt === startedAt`). */
export const busyCheckpoint = (state: {
  readonly now: number
  readonly startedAt: number
  readonly lastAskedAt: number
  readonly checkpointMs: number
  readonly checkpointEveryMs: number
}): boolean => {
  if (state.now - state.startedAt < state.checkpointMs) return false
  if (state.lastAskedAt <= state.startedAt) return true
  return state.now - state.lastAskedAt >= state.checkpointEveryMs
}

export const forkTick = (state: ForkTickState, now: number): { readonly kind: 'activity' | 'stall' | 'ask' | 'wait'; readonly lastActivityAt: number; readonly lastAskedAt: number } => {
  if (state.current !== state.lastActivity) return { kind: 'activity', lastActivityAt: now, lastAskedAt: state.lastAskedAt }
  if (now - state.lastActivityAt >= state.hangMs) return { kind: 'stall', lastActivityAt: state.lastActivityAt, lastAskedAt: state.lastAskedAt }
  if (now - state.startedAt < state.checkpointMs) return { kind: 'wait', lastActivityAt: state.lastActivityAt, lastAskedAt: state.lastAskedAt }
  if (now - state.lastAskedAt < state.checkpointEveryMs) return { kind: 'wait', lastActivityAt: state.lastActivityAt, lastAskedAt: state.lastAskedAt }
  return { kind: 'ask', lastActivityAt: state.lastActivityAt, lastAskedAt: now }
}

export function createManualCompaction(
  ctx: Context,
  state: CompactionState,
  deps: {
    owner: Pick<ChannelOwner, 'current' | 'signal' | 'own'>
    agent(): Agent
    withDecisionPending<T>(name: string, pending: Promise<T>): Promise<T>
    notify: Notify
    /** Park every model-bound line while the cycle runs (the shared hold). */
    /** Observed child output count: zero means the fork has not produced a token yet. */
    childActivity?(childId: string): number
    /** A tool call of the child is still running: silence is work, not a stall. */
    childBusy?(childId: string): boolean
    holdCompact?(scope: { readonly agentId: string; readonly generation: number }): number
    /** Cycle finished: hand the parked lines over in order. */
    releaseCompact?(): void
    /** Session replaced: keep the rows, deliver nothing. */
    abandonCompact?(): void
  },
) {
  const active = new Map<Agent, ManualCompaction>()
  const cycles = new WeakMap<Agent, CompactCycle>()
  let holdOwner: CompactCycle | undefined

  const closeCycle = (agent: Agent, cycle: CompactCycle): void => {
    if (cycles.get(agent) !== cycle) return
    cycles.delete(agent)
    if (deps.agent() === agent) {
      state.manualCompactionStage = undefined
      state.emit()
    }
  }
  const holdInputs = (cycle: CompactCycle): void => {
    holdOwner = cycle
    deps.holdCompact?.({ agentId: state.agentId, generation: state.agentBindingGeneration })
  }
  const abandonHold = (): void => {
    holdOwner = undefined
    deps.abandonCompact?.()
  }
  deps.owner.own(() => { state.manualCompactionStage = undefined })

  const cancelled = new WeakSet<AbortController>()
  /** Aborts the user asked for (Esc / Ctrl+C) rather than an ownership change:
   *  only those are reported as a cancellation instead of a failure. */
  const userCancelled = new WeakSet<AbortController>()
  deps.owner.own(ctx.on('agent/disposed', ({ agent }) => {
    const cycle = cycles.get(agent)
    if (cycle !== undefined) {
      if (holdOwner === cycle) abandonHold()
      closeCycle(agent, cycle)
      cycle.abortSource = 'disposed'
      cycle.preparation.abort(new Error('agent disposed'))
    }
    const transaction = active.get(agent)
    if (transaction === undefined) return
    active.delete(agent)
    cancelled.add(transaction.controller)
    transaction.controller.abort(new Error('agent disposed'))
  }))

  const settle = async (): Promise<void> => {
    const agent = deps.agent()
    const cycle = cycles.get(agent)
    if (cycle !== undefined) {
      closeCycle(agent, cycle)
      cycle.abortSource = 'switch'
      cycle.preparation.abort(new Error('session switch'))
    }
    abandonHold()
    const transaction = active.get(agent)
    if (cycle !== undefined || transaction !== undefined) {
      deps.notify(t('compact-cancelled-switch'), { color: 'warning', timeoutMs: 4000 })
    }
    if (transaction === undefined) return
    active.delete(agent)
    cancelled.add(transaction.controller)
    transaction.controller.abort(new Error('session switch'))
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        transaction.settled,
        new Promise<void>(resolve => { timeout = setTimeout(resolve, 3000) }),
      ])
    } finally {
      if (timeout !== undefined) clearTimeout(timeout)
    }
  }

  /** Grammar: /compact runs restruct-plan first, /compact --pure is the plain
   *  compaction. */
  function parseCompactInput(rawInput: string | undefined): { kind: 'pure' } | { kind: 'error'; text: string } | { kind: 'restruct' } {
    const args = String(rawInput ?? '').trim()
    if (args === '--pure' || args === '+pure' || args === 'pure') return { kind: 'pure' }
    if (args !== '') return { kind: 'error', text: 'Usage: /compact [--pure]' }
    return { kind: 'restruct' }
  }
  /** The fork must end on a restruct-plan verdict marker; anything else means
   *  the knowledge was not written down, and the compaction is blocked. */
  function restructPlanVerdict(result: RestructPlanResult): { ok: true; notice: string } | { ok: false; reason: string } {
    const text = (result.output ?? [])
      .filter(block => block.type === 'text')
      .map(block => block.text ?? '')
      .join('\n')
      .trim()
    const last = text.split('\n').filter(line => line.trim() !== '').pop() ?? ''
    // Human-shaped markers: `RP_SKIP: reason`, `**RP_DONE x**`, a list item. Requiring
    // one exact space after the token blocked the compaction on a colon.
    if (result.stopReason === 'completed' && /^\s*(?:[*_`>+-]+\s*)?RP_(DONE|SKIP)\b/i.test(last)) return { ok: true, notice: `compact-rp: ${last}` }
    const why = result.stopReason === 'completed'
      ? 'форк закончился без маркера RP_DONE/RP_SKIP'
      : `форк завершился аварийно (${result.stopReason ?? 'unknown'}${result.diagnostic !== undefined ? ': ' + result.diagnostic : ''})`
    return {
      ok: false,
      reason: `compact-rp: ${why}. Сжатие остановлено, знание не потеряно. Без restruct-plan: /compact --pure`,
    }
  }
  /** The child's own terminal error, for the notice: an in-process fork settles
   *  with `stopReason: 'error'` and no diagnostic, and the durable child log is
   *  the one place the provider failure text lives. Read through the session
   *  persistence seam (the live child Agent is released when a continuable run
   *  settles). Missing log/event leaves the notice as before — never worse. */
  async function diagnosticOfChild(ctx: Context, activation: { readonly childId?: unknown }): Promise<string | undefined> {
    const childId = activation.childId
    if (typeof childId !== 'string') return undefined
    type StoredEvent = { readonly type: string; readonly data?: unknown }
    const persistence = ctx.get('sessionPersistence') as {
      open?(id: never, access: 'read'): Promise<{
        read(): Promise<{ readonly events: readonly StoredEvent[] }>
        close(): Promise<void>
      }>
      load?(id: never): Promise<{ readonly events: readonly StoredEvent[] }>
    } | undefined
    if (persistence === undefined) return undefined
    let events: readonly StoredEvent[]
    try {
      if (typeof persistence.open === 'function') {
        const handle = await persistence.open(childId as never, 'read')
        try { events = (await handle.read()).events } finally { await handle.close() }
      } else if (typeof persistence.load === 'function') {
        events = (await persistence.load(childId as never)).events
      } else return undefined
    } catch {
      return undefined
    }
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (event?.type !== 'turn/end') continue
      const reason = (event.data as { reason?: { kind?: string; error?: { message?: string } } } | undefined)?.reason
      return reason?.kind === 'error' && typeof reason.error?.message === 'string' ? reason.error.message : undefined
    }
    return undefined
  }
  /** Test seam only: the behavioural checkpoint regression compresses the windows. */
  const windowMs = (name: string, fallback: number): number => {
    const raw = Number(process.env[name])
    return Number.isFinite(raw) && raw > 0 ? raw : fallback
  }
  /** The fork writes the plan section by section, so its clock asks for a
   *  checkpoint and never ends the pass: at eight minutes, and every four
   *  after that, the child is asked to finish the section in flight and keep
   *  the finished ones on disk. A child that keeps working is a child doing
   *  its job; only one that stopped producing — no tool call, no output, no
   *  token for five minutes — is stopped, and the compaction then runs on the
   *  plan written so far. The hard caps before it (fifteen, fifteen,
   *  twenty-five minutes over 2026-11-26/27, then eight and twelve) cost work
   *  already done and made nothing faster. Esc still ends the cycle, and a
   *  hung model call is ended by the provider's own stream idle timeout. */
  const RP_CHECKPOINT_MS = windowMs('DSH_TUI_RP_CHECKPOINT_MS', 8 * 60_000)
  const RP_CHECKPOINT_EVERY_MS = windowMs('DSH_TUI_RP_CHECKPOINT_EVERY_MS', 4 * 60_000)
  const RP_HANG_MS = windowMs('DSH_TUI_RP_HANG_MS', 10 * 60_000)
  /** The steer reads as a checkpoint, not as a stop: the child answers it with
   *  the marker the verdict already accepts, and keeps the sections on disk. */
  const RP_CHECKPOINT_NOTE = 'Контрольная точка restruct-plan: допиши раздел, который сейчас в работе, и оставь готовые разделы на диске. Новых чтений не начинай; когда план готов — ответь строкой RP_DONE <slug>.'
  /** The plan is the only place these texts survive the compaction: the main
   *  session gets them back afterwards, the log does not. */
  const heldRemarks = (held: readonly UserMessage[]): string => {
    const lines: string[] = []
    let budget = 6000
    for (const message of held) {
      const text = message.content.map(block => block.type === 'text' ? block.text : '').join('\n').trim()
      if (text === '') continue
      const clipped = text.length > 2000 ? `${text.slice(0, 2000)}…` : text
      if (clipped.length > budget) break
      budget -= clipped.length
      lines.push(`- ${clipped}`)
    }
    if (lines.length === 0) return ''
    return '\n\nЗамечания, снятые с входящих на границе хода (агенту они придут после сжатия — сохрани их в плане, не отвечай на них работой):\n' + lines.join('\n')
  }
  const RP_PROMPT = 'Пользователь набрал /compact: это его явная команда выполнить restruct-plan сейчас, до сжатия контекста. Ты — форк этой сессии, запущенный TUI, история диалога тебе видна. Первым делом вызови Skill restruct-plan для плана .dev/<slug>/, над которым шла работа. Твоя работа — только документация: единственные файлы, которые ты меняешь, лежат внутри каталога этого плана (.dev/<slug>/). Код, тесты, хуки, реестры и конфиги не правь даже при недоделанной задаче: незавершённое и незакоммиченное опиши в плане, но не доделывай. Любые входящие уведомления о фоновых задачах, делегированиях и незакрытых хвостах этой сессии — не твоя работа: не отвечай на них и не доделывай их. Запиши всё, что знает только диалог: прогресс, грабли, тупики, проверенные факты. Сначала прочитай journal.md каталога плана: что там уже записано, не перепроверяй. Работу разбей до первого чтения: 4–6 разделов плана, по одному предложению о содержимом каждого, и сразу запиши этот скелет. Затем запусти параллельно 2–4 суб-агента (subagent), каждому — один конкретный вопрос на чтение или сверку фактов, с требованием вернуть file:line и без права писать файлы; жди не всех, а первого готового. Пока дети читают, пиши разделы по порядку и вплетай находки сразу. Записи в каталог плана делаешь сам и только сам. Пиши инкрементально, чтобы обрыв не отнял всю работу. Работай чекпоинтами: каждый готовый раздел сразу на диск, чтобы обрыв не отнял написанное. Примерно через 8 минут придёт просьба дописать раздел, который в работе, — отвечай на неё сразу, без новых чтений, и закрывай план строкой RP_DONE <slug>. Перед записью в .dev/ прочитай каталог плана — его сторожит гейт dev-docs. Вопросов не задавай, ответить некому. Ничего не коммить и не пушить. Последней строкой ответа выведи ровно RP_DONE <slug> или RP_SKIP <причина>.'
  /** The row stays silent about the wait until this delay names it. */
  const RP_MODEL_WAIT_NOTE_MS = 10_000
  /** `activation.result` settles only when the child finishes: a fork that hangs
   *  (or ignores its abort) would otherwise keep the cycle, and with it the whole
   *  agent hold. The cycle's own signals end the wait; the child is released
   *  separately. */
  const settledOrAborted = async <T>(result: Promise<T>, signal: AbortSignal): Promise<T> => {
    let detach = (): void => {}
    try {
      return await Promise.race([
        result,
        new Promise<never>((_, reject) => {
          const fail = (): void => reject(signal.reason instanceof Error ? signal.reason : new Error('restruct-plan aborted'))
          if (signal.aborted) return fail()
          signal.addEventListener('abort', fail, { once: true })
          detach = () => signal.removeEventListener('abort', fail)
        }),
      ])
    } finally {
      detach()
    }
  }
  /** The cycle signal decides when the wait ends; the phrase says who ended it. */
  const abortPhrase = (source: AbortSource | 'signal', reason: unknown): string => {
    switch (source) {
      case 'user': return 'отменён пользователем (Esc)'
      case 'switch': return 'прерван сменой сессии'
      case 'disposed': return 'прерван: агент закрыт'
      default: return reason instanceof Error ? reason.message : 'отмена'
    }
  }
  /** The direct-child roster, when the host serves one. Ids only: the cycle
   *  needs an address for the steer, not a catalog row. */
  async function childRoster(service: SubagentsService, parent: Agent): Promise<ReadonlySet<string> | undefined> {
    const parentId = String(parent.session.id)
    let rows: readonly { readonly id?: unknown }[] | undefined
    try {
      if (typeof service.listChildren === 'function') rows = await service.listChildren(parentId)
      else if (typeof service.listDescendants === 'function') {
        rows = (await service.listDescendants(parentId)).filter(row => row.parentId === parentId)
      }
    } catch {
      return undefined
    }
    if (rows === undefined) return undefined
    const ids = new Set<string>()
    for (const row of rows) if (typeof row.id === 'string') ids.add(row.id)
    return ids
  }

  /** The child that appeared since the pre-activation snapshot. It registers a
   *  moment after the receipt resolves, so the diff is retried briefly. */
  async function childFromRoster(service: SubagentsService, parent: Agent, before: ReadonlySet<string> | undefined): Promise<string | undefined> {
    if (before === undefined) return undefined
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const after = await childRoster(service, parent)
      if (after !== undefined) {
        for (const id of after) if (!before.has(id)) return id
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    return undefined
  }

  async function runRestructPlan(ctx: Context, agent: Agent, cycle: CompactCycle, holdSignal?: AbortSignal): Promise<{ ok: true; notice: string; degraded?: boolean; stalled?: boolean } | { ok: false; reason: string }> {
    rpTrace('entry')
    deps.notify('rp-trace: entry', { color: 'warning', timeoutMs: 12_000 })
    const subagents = (ctx.get('subagents') ?? (agent.ctx as Context).get('subagents')) as SubagentsService | undefined
    if (subagents === undefined) {
      rpTrace('subagents:missing')
      return { ok: false, reason: 'compact-rp: сервис subagents не смонтирован. Без restruct-plan: /compact --pure' }
    }
    rpTrace('subagents:present')
    if (subagents.getProvider('fork') === undefined) {
      rpTrace('provider:missing')
      return { ok: false, reason: 'compact-rp: провайдер «fork» не смонтирован. Без restruct-plan: /compact --pure' }
    }
    rpTrace('provider:present')
    /** The hang watchdog's own controller: its abort stops a silent fork, not
     *  the cycle. */
    const hang = new AbortController()
    const signal = AbortSignal.any([
      deps.owner.signal,
      cycle.preparation.signal,
      hang.signal,
      ...(holdSignal === undefined ? [] : [holdSignal]),
    ])
    let activation: { readonly result: Promise<RestructPlanResult>; readonly dispose?: () => Promise<void>; readonly childId?: unknown } | undefined
    try {
      // Read before the activation: the receipt normally names the child, but a
      // host that answers with `result` alone would leave the cycle blind — no
      // ask, no watchdog — and the roster diff is then the only address.
      const rosterBefore = await childRoster(subagents, agent)
      rpTrace('activation:start')
      deps.notify('rp-trace: activation start', { color: 'warning', timeoutMs: 12_000 })
      activation = await subagents.startActivation({
        provider: 'fork',
        label: 'restruct-plan',
        request: { prompt: [{ type: 'text', text: RP_PROMPT + heldRemarks(cycle.held) }], parent: agent },
        signal,
        delivery: 'caller',
      })
      const receiptId = (activation as { childId?: unknown }).childId
      const childId = typeof receiptId === 'string'
        ? receiptId
        : await childFromRoster(subagents, agent, rosterBefore)
      rpTrace(`activation:resolved childId=${String(childId)} keys=${Object.keys(activation).join(',')}${typeof receiptId === 'string' ? '' : ':roster'}`)
      deps.notify('rp-trace: activation resolved', { color: 'warning', timeoutMs: 12_000 })
      if (childId === undefined) {
        deps.notify('compact-rp: форк без id ребёнка — просьба о контрольной точке и сторож недоступны', { color: 'warning', timeoutMs: 12_000 })
      }
      const produced = (): number => childId === undefined ? 0 : deps.childActivity?.(childId) ?? 0
      let settled = false
      /** The one place that writes the row's note: the model wait never
       *  overwrites a checkpoint or a stall line, while a checkpoint replaces
       *  the wait and a stall replaces both. */
      const showNote = (note: 'model-wait' | 'checkpoint' | 'stalled'): void => {
        if (settled) { rpTrace(`note:dropped:${note}:settled`); return }
        if (cycles.get(agent) !== cycle || cycle.stage.phase !== 'restruct-plan') {
          rpTrace(`note:dropped:${note}:cycle=${cycles.get(agent) === cycle ? 'same' : 'other'} phase=${cycle.stage.phase}`)
          return
        }
        if (cycle.stage.note === 'stalled') { rpTrace(`note:dropped:${note}:stalled`); return }
        if (note === 'model-wait' && cycle.stage.note !== undefined) return
        cycle.stage = { ...cycle.stage, note }
        rpTrace(`note:set:${note} bound=${deps.agent() === agent}`)
        if (deps.agent() !== agent) return
        state.manualCompactionStage = cycle.stage
        state.emit()
      }
      /** A checkpoint ask never ends the pass: the child finishes the section in
       *  flight at the nearest step boundary and keeps writing the rest, so the
       *  plan on disk stays the newest thing it knows. */
      const requestCheckpoint = (id: string): void => {
        rpTrace(`ask:${id}`)
        deps.notify('compact-rp: диагностика — просьба вызвана', { color: 'warning', timeoutMs: 12_000 })
        const send = subagents.sendMessage
        if (typeof send !== 'function') {
          deps.notify('compact-rp: диагностика — у сервиса subagents нет sendMessage', { color: 'warning', timeoutMs: 12_000 })
          return
        }
        void send.call(subagents, agent, id, [{ type: 'text', text: RP_CHECKPOINT_NOTE }], { signal })
          .then(() => { rpTrace('ask:delivered'); showNote('checkpoint') })
          // A swallowed rejection hides whether the host refused the steer or the
          // target was unknown; the row must say which, or the cycle looks healthy
          // while the fork was never asked.
          .catch((error: unknown) => {
            rpTrace(`ask:failed:${String((error as Error)?.message ?? error)}`)
            deps.notify(`compact-rp: просьба о контрольной точке не доставлена — ${String((error as Error)?.message ?? error)}`, { color: 'warning', timeoutMs: 12_000 })
          })
      }
      const startedAt = Date.now()
      let lastActivity = 0
      let lastActivityAt = startedAt
      let lastAskedAt = startedAt
      let noteTimer: ReturnType<typeof setTimeout> | undefined
      let watchTimer: ReturnType<typeof setInterval> | undefined
      let ticks = 0
      if (childId !== undefined) {
        noteTimer = setTimeout(() => {
          if (produced() > 0) return
          showNote('model-wait')
        }, RP_MODEL_WAIT_NOTE_MS)
        // One ticker for both frames: the checkpoint ask is cadence, the stall
        // is the absence of any produced output for RP_HANG_MS. Output counts a
        // tool call, a streamed line and the first tokens alike, so a child
        // that is only thinking looks like a child that is not producing — the
        // window is sized for that and the row names the wait from ten seconds.
        watchTimer = setInterval(() => {
          const now = Date.now()
          const busy = deps.childBusy?.(childId) === true
          // A running tool is progress, not silence: the stall frame has nothing
          // to check while the child works.
          if (busy) lastActivityAt = now
          const current = produced()
          ticks += 1
          if (ticks <= 3) rpTrace(`tick:${ticks} busy=${busy} current=${current} lastActivity=${lastActivity}`)
          const tick = forkTick({
            current,
            lastActivity,
            lastActivityAt,
            lastAskedAt,
            startedAt,
            checkpointMs: Number.POSITIVE_INFINITY,
            checkpointEveryMs: RP_CHECKPOINT_EVERY_MS,
            hangMs: RP_HANG_MS,
          }, now)
          if (tick.kind === 'activity') {
            lastActivity = current
            lastActivityAt = tick.lastActivityAt
          }
          if (tick.kind === 'stall') {
            if (busy) return
            rpTrace(`stall:busy=${busy} current=${current} lastActivityAt=${lastActivityAt}`)
            showNote('stalled')
            hang.abort(new Error('restruct-plan stopped producing output'))
            return
          }
          // The ask is cadence, not a symptom: it fires on the clock whatever the
          // child is doing — streaming, calling a tool, or already thinking. Only
          // the stall above waits for silence.
          if (busyCheckpoint({
            now,
            startedAt,
            lastAskedAt,
            checkpointMs: RP_CHECKPOINT_MS,
            checkpointEveryMs: RP_CHECKPOINT_EVERY_MS,
          })) {
            lastAskedAt = now
            requestCheckpoint(childId)
          }
        }, Math.min(30_000, Math.max(50, Math.floor(RP_HANG_MS / 4))))
        noteTimer.unref?.()
        watchTimer.unref?.()
      }
      try {
        const result = await settledOrAborted(activation.result, signal)
        settled = true
        const diagnostic = result.diagnostic ?? await diagnosticOfChild(ctx, activation)
        rpTrace(`verdict:ok stopReason=${String(result.stopReason)}`)
        return restructPlanVerdict({ ...result, diagnostic })
      } finally {
        settled = true
        if (noteTimer !== undefined) clearTimeout(noteTimer)
        if (watchTimer !== undefined) clearInterval(watchTimer)
      }
    } catch (error: unknown) {
      rpTrace(`catch:${String((error as Error)?.message ?? error)}`)
      deps.notify(`diag activation failed: ${String((error as Error)?.message ?? error)}`, { color: 'warning', timeoutMs: 12_000 })
      // The stall stop is the only one the fork's own watchdog makes: the child
      // produced nothing for RP_HANG_MS, so the plan on disk is all there is
      // and the compaction still runs. Checked before the cancel branch because
      // the stall abort also sets `signal.aborted`.
      if (activation !== undefined && hang.signal.aborted && !cycle.preparation.signal.aborted && !deps.owner.signal.aborted) {
        void activation.dispose?.().catch(() => {})
        const minutes = Math.max(1, Math.round(RP_HANG_MS / 60_000))
        rpTrace('verdict:stall')
        return {
          ok: true,
          stalled: true,
          notice: `compact-rp: форк не подавал признаков работы ${minutes} мин — план сохранён в последнем записанном виде, сжатие продолжается`,
        }
      }
      if (activation !== undefined && signal.aborted) {
        // The fork kept its own request after the abort (live probe 2026-11-12),
        // so stop it: the cycle is over and `dispose` is the only handle left.
        void activation.dispose?.().catch(() => {})
        const why = abortPhrase(cycle.abortSource ?? 'signal', signal.reason)
        return { ok: false, reason: `compact-rp: restruct-plan прерван (${why}). Сжатие НЕ выполнено. Без restruct-plan: /compact --pure` }
      }
      return {
        ok: false,
        reason: `compact-rp: restruct-plan не запустился (${error instanceof Error ? error.message : String(error)}). Сжатие остановлено. Без restruct-plan: /compact --pure`,
      }
    }
  }  /** A turn may start while the fork runs: the compaction waits for idle
   *  instead of being thrown away. */
  const IDLE_WAIT_MS = 5 * 60 * 1000
  const IDLE_POLL_MS = 250
  const waitUntilIdle = (current: () => boolean): Promise<boolean> => new Promise((resolve) => {
    const deadline = Date.now() + IDLE_WAIT_MS
    const tick = (): void => {
      if (!current()) return resolve(false)
      if (!state.working) return resolve(true)
      if (Date.now() >= deadline) return resolve(false)
      setTimeout(tick, IDLE_POLL_MS).unref?.()
    }
    tick()
  })
  /** Wait for the agent's activity to settle. Resolves false only when the
   *  cycle was aborted (Esc / switch / dispose). No deadline: a queued
   *  /compact waits for the turn the user accepted to wait for. */
  const waitForIdle = (agent: Agent, cycle: CompactCycle): Promise<boolean> => new Promise(resolve => {
    const signal = cycle.preparation.signal
    const finish = (value: boolean): void => {
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = (): void => finish(false)
    if (signal.aborted) return finish(false)
    signal.addEventListener('abort', onAbort, { once: true })
    // A rejecting whenIdle is still "nothing is running": the maintenance
    // claim below re-checks and retries.
    agent.whenIdle().then(() => finish(true), () => finish(true))
  })

  const compact = (rawInput = ''): void => {
    const input = parseCompactInput(rawInput)
    if (input.kind === 'error') {
      deps.notify(input.text, { color: 'warning', timeoutMs: 8000 })
      return
    }
    if (!deps.owner.current() || deps.owner.signal.aborted) return
    const originAgent = deps.agent()
    if (cycles.has(originAgent)) {
      deps.notify('compact-rp: /compact уже выполняется', { color: 'warning', timeoutMs: 4000 })
      return
    }
    // A /compact typed mid-turn is a QUEUE item, never a refusal: the hold is
    // installed at once, so every line typed after it parks, and the cycle
    // waits for the running turn. While the turn owns the keyboard, Esc is the
    // turn's interrupt, so the row must not advertise a cancel it cannot
    // deliver.
    const busy = state.working || originAgent.status === 'running'
    const cycle: CompactCycle = {
      preparation: new AbortController(),
      stage: {
        phase: busy ? 'wait-idle' : (input.kind === 'pure' ? 'checking' : 'restruct-plan'),
        startedAt: Date.now(),
        cancellable: !busy,
      },
      held: [],
      queueing: true,
    }
    cycles.set(originAgent, cycle)
    cycle.detach = holdIncoming(originAgent, cycle)
    holdInputs(cycle)
    state.manualCompactionStage = cycle.stage
    state.emit()
    if (busy) deps.notify(t('compact-queued'), { timeoutMs: 4000 })

    const current = () => deps.owner.current() && deps.agent() === originAgent && cycles.get(originAgent) === cycle
    const finish = (): void => {
      cycle.detach?.()
      cycle.detach = undefined
      const kept = cycle.held.splice(0)
      const returned = cycle.cancelRequested === true || cycle.abortSource === 'switch'
        || cycle.abortSource === 'disposed' || !deps.owner.current()
      closeCycle(originAgent, cycle)
      // A cancelled or switched cycle must not start work: the remarks go back
      // to the inbox without a wake, and the next turn claims them. A cycle
      // that ran hands its queue over in the compacted session.
      for (const message of kept) {
        try {
          if (returned) originAgent.inbox.append('next-turn', message)
          else originAgent.followup(message)
        } catch {
          // A disposed agent has no inbox left to keep the message.
        }
      }
      if (holdOwner !== cycle) return
      holdOwner = undefined
      try { deps.releaseCompact?.() } catch {}
    }
    const noteCancelled = (): void => {
      deps.notify(input.kind === 'restruct'
        ? 'compact-rp: restruct-plan отменён пользователем (Esc). Сжатие НЕ выполнено — /compact или /compact --pure'
        : t('compact-cancelled'), input.kind === 'restruct' ? { color: 'warning', timeoutMs: 8000 } : undefined)
    }
    /** True when the cycle must stop before the next step: the binding moved
     *  or the user cancelled the wait/preparation. */
    const stopped = (): boolean => {
      if (!current()) return true
      if (cycle.cancelRequested === true) {
        noteCancelled()
        return true
      }
      return cycle.preparation.signal.aborted
    }
    const cycleTask = async (holdSignal: AbortSignal | undefined): Promise<void> => {
      if (input.kind === 'restruct') {
        const verdict = await runRestructPlan(ctx, originAgent, cycle, holdSignal)
        if (stopped()) return
        if (!verdict.ok) {
          deps.notify(verdict.reason, { color: 'error', timeoutMs: 12000 })
          return
        }
        deps.notify(verdict.notice, verdict.degraded === true || verdict.stalled === true ? { color: 'warning', timeoutMs: 12000 } : undefined)
        // A host without runMaintenance: a turn that started while the fork
        // ran still has to finish before the summary. Esc and Ctrl+C hand the
        // key to the running turn first, so this row must not advertise a
        // cancel it cannot deliver.
        //
        // The inverted guard is deliberate: this path WAITS for the turn
        // instead of refusing it, so it is not one of the mid-turn refusals
        // whose notice owes itself to WORKING_GATE_NOTICES.
        const waitForTurnBeforeSummary = async (): Promise<boolean> => {
          if (holdSignal !== undefined || !state.working) return true
          cycle.stage = { ...cycle.stage, phase: 'wait-idle', cancellable: false }
          state.manualCompactionStage = cycle.stage
          state.emit()
          if (!await waitUntilIdle(() => current() && !cycle.preparation.signal.aborted)) {
            if (cycle.cancelRequested === true) deps.notify(t('compact-cancelled'))
            else if (current()) deps.notify(`compact-rp: ход не освободился за ${IDLE_WAIT_MS / 60000} минут — сжатие отменено. Повтори /compact`, { color: 'warning', timeoutMs: 12000 })
            return false
          }
          return !stopped()
        }
        if (!await waitForTurnBeforeSummary()) return
        // The note survives into the next phase on purpose: it is the only
        // record of why the fork stopped, and a note that lives one
        // microtask never reaches a rendered frame.
        cycle.stage = { ...cycle.stage, phase: 'checking', cancellable: true }
        state.manualCompactionStage = cycle.stage
        state.emit()
      }
      if (stopped()) return
      await compactNow(originAgent, cycle, holdSignal)
    }
    const run = async (): Promise<void> => {
      if (originAgent.status === 'running' || state.working) {
        if (!await waitForIdle(originAgent, cycle)) {
          if (cycle.cancelRequested === true) noteCancelled()
          return
        }
        if (!current()) return
        cycle.stage = { ...cycle.stage, phase: input.kind === 'pure' ? 'checking' : 'restruct-plan', cancellable: true }
        state.manualCompactionStage = cycle.stage
        state.emit()
      }
      // The decision gates the WHOLE cycle: the restruct-plan fork writes to
      // disk, so a vetoed /compact must not start it. Asking before the agent
      // is held also keeps a slow dialog from freezing the session.
      const decision = await deps.withDecisionPending('tui/compact', dispatchTuiDecision(ctx, 'tui/compact', {
        sessionId: state.agentId,
        cwd: state.cwd,
      }, normalizeCancelDecision))
      if (!current()) return
      if (decision !== undefined) {
        deps.notify(decision.reason ?? t('ext-action-cancelled'), { color: 'warning', timeoutMs: 4000 })
        return
      }
      // A turn may start between the idle wait and the maintenance claim (a
      // job notice, a goal round). The cycle waits for that one too: a command
      // the user already gave is never refused. Only a synchronous claim
      // failure is retried — an error inside the job propagates.
      for (let attempt = 0; ; attempt += 1) {
        if (stopped()) return
        if (originAgent.status === 'running' || (deps.agent() === originAgent && state.working)) {
          if (!await waitForIdle(originAgent, cycle)) {
            if (cycle.cancelRequested === true) noteCancelled()
            return
          }
          continue
        }
        const maintenance = maintenanceOf(originAgent)
        if (maintenance === undefined) {
          // An older host: no maintenance span to own the agent, but the
          // cycle still waits for the turn instead of refusing.
          if (!await waitForIdle(originAgent, cycle)) {
            if (cycle.cancelRequested === true) noteCancelled()
            return
          }
          cycle.queueing = false
          await cycleTask(undefined)
          return
        }
        let held: Promise<void>
        cycle.queueing = false
        try {
          // Throws synchronously while a turn or another maintenance owns the
          // agent; nothing was started in that case.
          held = maintenance(cycleTask)
        } catch {
          cycle.queueing = true
          if (attempt >= 3) {
            deps.notify('compact-rp: агент занят, цикл сжатия не стартовал. Повтори /compact', { color: 'warning', timeoutMs: 8000 })
            return
          }
          if (!await waitForIdle(originAgent, cycle)) {
            if (cycle.cancelRequested === true) noteCancelled()
            return
          }
          continue
        }
        await held
        return
      }
    }
    void run().catch((error: unknown) => {
      if (current()) {
        deps.notify(`compact-rp: ${error instanceof Error ? error.message : String(error)}`, { color: 'error', timeoutMs: 12000 })
      }
    }).finally(finish)
  }

  const compactNow = (originAgent: Agent, cycle: CompactCycle, holdSignal?: AbortSignal): Promise<void> => {
    if (active.has(originAgent)) return Promise.resolve()
    const compactService = serviceForAgent<{
      compactNow(agent: unknown, signal: AbortSignal): Promise<unknown>
    }>(ctx, originAgent, 'compaction')
    if (!compactService) {
      deps.notify(t('compact-unavailable'), { color: 'warning' })
      return Promise.resolve()
    }
    const controller = new AbortController()
    const operationSignal = holdSignal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, holdSignal])
    const transaction: ManualCompaction = { controller, settled: Promise.resolve(), row: undefined }
    const isLive = () => deps.owner.current()
      && !deps.owner.signal.aborted
      && cycles.get(originAgent) === cycle
      && !cancelled.has(controller)
    const isCurrent = () => isLive() && deps.agent() === originAgent
    let disposeStream: (() => void) | undefined
    let disposeEnd: (() => void) | undefined
    const releaseOwner = deps.owner.own(() => {
      cancelled.add(controller)
      controller.abort(new Error('channel lifetime ended'))
      try { disposeStream?.() } finally { disposeEnd?.() }
    })
    let finished = false
    const settled = (async () => {
      try {
        const row = {
          startedAt: cycle.stage.startedAt,
          phase: 'prefill' as const,
          outputChars: 0,
          cancellable: true,
        }
        transaction.row = row
        // The native row masks this stage until the bracket closes. The
        // service still has to flush the checkpoint after compaction/end.
        cycle.stage = { ...cycle.stage, phase: 'finalizing' }
        if (isCurrent()) {
          state.manualCompactionStage = cycle.stage
          state.compaction = row
          state.emit()
        }
        // Unlike the foreground stream subscription, this observer stays with
        // the transaction across rebinds. The feed delegates manual progress
        // here so a chunk is counted once, including after returning from /bg.
        disposeStream = ctx.on('llm/stream', (options, next) => {
          const stream = next()
          if (!isLive() || options.purpose !== 'compaction' || options.sessionId === undefined
            || String(options.sessionId) !== String(originAgent.session.id)) return stream
          return (async function* () {
            for await (const chunk of stream) {
              if (isLive() && transaction.row !== undefined && isTokenDelta(chunk)) {
                transaction.row = { ...transaction.row, phase: 'summary', outputChars: transaction.row.outputChars + tokenDeltaChars(chunk) }
                if (isCurrent()) {
                  state.compaction = transaction.row
                  state.emitStream()
                }
              }
              yield chunk
            }
          })()
        })
        disposeEnd = ctx.on('session/event', (session, event) => {
          // Older hosts carry the bracket as legacy events outside the
          // current SessionEvent union, just like the DSH translator accepts.
          if (session !== originAgent.session || (event as { type: string }).type !== 'compaction/end') return
          // Retire the row HERE as well. Clearing only the transaction row
          // would defeat the identity check in the `finally` below and leave a
          // stale cancellable row whenever the projector does not also fold
          // this event (a host whose translator drops the legacy bracket).
          if (isCurrent() && state.compaction === transaction.row) {
            state.compaction = undefined
            state.emit()
          }
          transaction.row = undefined
        })
        try {
          // Compact the entry agent, never a later binding read after await.
          const result = await compactService.compactNow(
            holdSignal === undefined ? originAgent : heldCompactionAgent(originAgent, operationSignal),
            operationSignal,
          )
          if (!isCurrent()) return
          deps.notify(result ? t('compact-done') : t('compact-nothing'))
        } catch (error: unknown) {
          if (userCancelled.has(controller)) {
            if (isCurrent()) deps.notify(t('compact-cancelled'))
            return
          }
          if (!isCurrent() || cancelled.has(controller)) return
          if ((error as { code?: unknown }).code === 'persistence') {
            deps.notify(t('compact-flush-failed'), { color: 'warning', timeoutMs: 12000 })
            return
          }
          deps.notify(
            t('compact-failed', { err: error instanceof Error ? error.message : String(error) }),
            { color: 'error', timeoutMs: 8000 },
          )
        }
      } catch (error: unknown) {
        // dispatch is normally isolated, but do not create an unhandled
        // rejection if an embedder's pending wrapper fails.
        if (!isCurrent()) return
        deps.notify(
          t('compact-failed', { err: error instanceof Error ? error.message : String(error) }),
          { color: 'error', timeoutMs: 8000 },
        )
      } finally {
        finished = true
        // The durable `compaction/end` event already cleared the row on every
        // path that reached the host; this covers the ones that never did
        // (vetoed decision, unavailable service, a throw before the bracket).
        if (deps.agent() === originAgent && state.compaction !== undefined && state.compaction === transaction.row) {
          state.compaction = undefined
          state.emit()
        }
        if (active.get(originAgent) === transaction) active.delete(originAgent)
        releaseOwner()
      }
    })()
    // Install before the decision await so a switch/fork settles a pending
    // decision too, rather than letting it start compaction after its seed.
    // A synchronous embedder failure is already handled by the IIFE above.
    transaction.settled = settled
    if (!finished) active.set(originAgent, transaction)
    // The /compact chain waits for the END of the compaction, not for the
    // moment its transaction was installed.
    return transaction.settled
  }

  /** Abort the in-flight manual compaction the user asked to stop. */
  const cancel = (): void => {
    const agent = deps.agent()
    const transaction = active.get(agent)
    if (transaction !== undefined) {
      userCancelled.add(transaction.controller)
      transaction.controller.abort(new Error('user cancelled compaction'))
      return
    }
    const cycle = cycles.get(agent)
    if (cycle === undefined) return
    // The fork and the pre-transaction prefill are stopped through the
    // cycle's own signal; the summary has its transaction branch above.
    cycle.cancelRequested = true
    cycle.abortSource = 'user'
    cycle.preparation.abort(new Error('user cancelled compaction'))
  }

  /** Rebinding restores only the foreground agent's live work. */
  const restore = (): void => {
    const agent = deps.agent()
    const cycle = cycles.get(agent)
    const stage = cycle?.stage
    const transaction = active.get(agent)
    if (cycle !== undefined) holdInputs(cycle)
    if (state.manualCompactionStage === stage && transaction === undefined) return
    state.manualCompactionStage = stage
    if (transaction !== undefined) state.compaction = transaction.row
    state.emit()
  }

  return { compact, settle, cancel, restore, ownsProgress: () => active.get(deps.agent())?.row !== undefined }
}
