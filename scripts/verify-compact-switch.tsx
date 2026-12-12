/**
 * 压缩 × 会话切换生命周期回归（真实 channel.compact / switchModel + 可控
 * fake compaction 服务）：
 *
 *  1. 压缩进行中 /model：只改后续请求路由，不取消压缩（摘要按已记录路由
 *     执行）；不读取 fork seed、不创建新会话，也不提示取消。
 *  2. persistence 分类——checkpoint 已提交但落盘失败（code:'persistence'）
 *     的拒绝必须与通用失败分开提示（含「压缩已生效」语义，不再裸报失败）。
 *  3. 已落定不阻塞——压缩正常完成后切换不触发取消路径。
 *  4. /fork 与逐行 rewind 也必须在快照前取消同一压缩事务。
 *  5. 压缩事务归属 live Agent：/bg 转后台与返回只换前台视图，原会话的压缩
 *     继续且可取消；切到别的会话则落定被离开会话的压缩。
 *
 * 背景：长会话 /compact 的摘要 LLM 很慢，用户等不及直接 /model；旧实现
 * fork 快照先走、旧压缩事务在后台照常提交 checkpoint，新会话从"只剩摘要"
 * 的日志开始——用户视角即"压缩失败换了模型，上下文直接丢失"。
 *
 * 运行：node --import tsx/esm scripts/verify-compact-switch.tsx
 */
// 隔离家目录：switchModel 会把选择写进 ~/.dsh-tui/model.json（modelPrefs
// 在模块加载时按 homedir() 解析）。必须在 import src 之前；HOME 与
// USERPROFILE 成对设置，两个平台都隔离。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const reproHome = mkdtempSync(join(tmpdir(), 'dshtui-compact-switch-'))
process.env.HOME = reproHome
process.env.USERPROFILE = reproHome
process.env.DSH_TUI_LANG = 'zh' // 中文通知断言必须在 i18n import 前固定语言。

const [{ createChannel }, { settled }] = await Promise.all([
  import('../src/dsh-adapter/channel.js'),
  import('./lib/term-test.mjs'),
])

let failed = 0
function check(name: string, ok: boolean, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
// 轮询到条件成立后返回终值（term-test 的 settled 就是这条语义）。
function settle(cond: () => boolean, ms = 3000): Promise<boolean> {
  return settled(cond, { timeoutMs: ms })
}

// ---- 事件与 agent 桩 --------------------------------------------------------
let seq = 0
let now = Date.now()
function ev(type: string, data: Record<string, unknown>): Record<string, unknown> {
  return { seq: seq++, time: (now += 5), type, data }
}
function makeEvents(turns = 2): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = []
  for (let turn = 0; turn < turns; turn++) {
    events.push(ev('turn/start', { turn }))
    events.push(ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: `问题 ${turn}` }] }))
    events.push(ev('assistant/message', {
      turn, step: 0,
      message: { role: 'assistant', content: [{ type: 'text', text: `回答 ${turn}` }] },
      usage: { inputTokens: 100, outputTokens: 50 },
    }))
    events.push(ev('turn/end', { turn, reason: { kind: 'completed' } }))
  }
  return events
}
const stubAgentCtx = { on: () => () => {} }
function makeAgent(id: string, sessionEvents: readonly unknown[] = [], onSnapshot?: () => void) {
  // Quiescence follows the same signal the channel reads: a stub that is not
  // running has nothing to settle, and one that is running settles when the
  // scenario parks it. `whenIdle` is a real Agent surface the compaction cycle
  // awaits, so a stub without it fails the whole cycle on a TypeError.
  let status = 'idle'
  const idleWaiters = new Set<() => void>()
  return {
    id,
    get status() { return status },
    set status(next: string) {
      status = next
      if (next === 'running') return
      for (const resolve of [...idleWaiters]) resolve()
      idleWaiters.clear()
    },
    whenIdle(): Promise<void> {
      if (status !== 'running') return Promise.resolve()
      return new Promise<void>(resolve => { idleWaiters.add(resolve) })
    },
    session: {
      id,
      seq: sessionEvents.length,
      get events() {
        onSnapshot?.()
        return sessionEvents
      },
      header: {},
    },
    ctx: stubAgentCtx,
    followup() {},
    steer() {},
    cancel() {},
    inbox: { remove: () => true },
  }
}

/**
 * Append events to a live stub session the way a real host would: the session's
 * exclusive seq must match its snapshot length, or the fork/rewind seed slice
 * rejects the whole log ("live Session contract violation: snapshot length N
 * does not match exclusive seq M").
 */
function appendLiveEvents(session: { events: readonly unknown[]; seq: number }, events: readonly unknown[]): void {
  const log = session.events as unknown[]
  log.push(...events)
  session.seq = log.length
}

// ---- 可控 compaction 服务：记录 abort 时机，由剧本决定落定方式 ---------------
type Script = { kind: 'hang-until-abort' } | { kind: 'reject'; code?: string; message: string } | { kind: 'resolve' }
function makeCompaction(script: Script) {
  const calls: Array<{ agentId: string; abortedAt: number | undefined; finished: boolean; finish(): void }> = []
  return {
    calls,
    async compactNow(agent: { id: string }, signal: AbortSignal): Promise<unknown> {
      let finish!: () => void
      const completion = new Promise<void>(resolve => { finish = resolve })
      const call = { agentId: agent.id, abortedAt: undefined as number | undefined, finished: false, finish }
      calls.push(call)
      if (script.kind === 'resolve') {
        await sleep(30) // 固定窗:pacing 桩内模拟压缩耗时，不是在等可观测状态
        return { shadowedSeqs: [1, 2] }
      }
      if (script.kind === 'reject') {
        await sleep(30) // 固定窗:pacing 桩内模拟压缩耗时，不是在等可观测状态
        throw Object.assign(new Error(script.message), script.code === undefined ? {} : { code: script.code })
      }
      // 慢摘要由场景显式结束，或以宿主 signal 的 abort 原因拒绝。
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          call.abortedAt = Date.now()
          reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
        }
        void completion.then(() => { signal.removeEventListener('abort', onAbort); resolve() })
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }).finally(() => { call.finished = true })
      return { shadowedSeqs: [1, 2] }
    },
  }
}

function holdRestructPlan() {
  let finish!: (result: unknown) => void
  const result = new Promise(resolve => { finish = resolve })
  let signal: AbortSignal | undefined
  let disposed = false
  return {
    finish,
    get signal() { return signal },
    get disposed() { return disposed },
    service: {
      getProvider: (name: string) => name === 'fork' ? {} : undefined,
      async startActivation(request: { signal: AbortSignal }) {
        signal = request.signal
        return {
          result,
          dispose() {
            disposed = true
            return Promise.resolve()
          },
        }
      },
    },
  }
}

// ---- 组装 ctx：source snapshot / agents.create 记录调用顺序 -----------------
function assemble(script: Script, subagents?: {
  getProvider(name: string): unknown
  startActivation(request: { signal: AbortSignal }): Promise<{ result: Promise<unknown>; dispose?(): Promise<void> }>
}, options: { maintenance?: boolean } = {}) {
  // Each assembly is an independent session: restart the event sequence so the
  // log's `seq` stays index-aligned (makeAgent publishes `seq: events.length`)
  // and rewind boundaries computed from a row's `seq` resolve inside it.
  seq = 0
  const order: string[] = []
  const stamps = new Map<string, number>()
  const mark = (name: string) => {
    order.push(name)
    if (!stamps.has(name)) stamps.set(name, Date.now())
  }
  const compaction = makeCompaction(script)
  type Handler = (...args: unknown[]) => unknown
  const handlers = new Map<string, Set<Handler>>()
  const emit = (event: string, ...args: unknown[]): void => {
    for (const handler of [...handlers.get(event) ?? []]) handler(...args)
  }
  const live = new Map<string, ReturnType<typeof makeAgent>>()
  const handleFor = (agent: ReturnType<typeof makeAgent>) => ({
    agent,
    dispose: async () => { live.delete(agent.session.id); emit('agent/disposed', { agent }) },
  })
  const services: Record<string, unknown> = {
    agents: {
      get: (id: string) => live.get(id),
      list: () => [...new Set(live.values())],
      async create(options: { sessionId: string; seed: readonly unknown[] }) {
        mark('create')
        const created = makeAgent(options.sessionId, options.seed)
        live.set(String(created.session.id), created)
        return handleFor(created)
      },
    },
    llm: {
      listProviders: () => [{ id: 'fake-provider' }],
      listModels: async () => [{ provider: 'fake-provider', id: 'model-b', name: 'Model B' }],
    },
    compaction,
    subagents,
  }
  const ctx = {
    on(event: string, handler: Handler) {
      const entries = handlers.get(event) ?? new Set<Handler>()
      handlers.set(event, entries)
      entries.add(handler)
      return () => entries.delete(handler)
    },
    get(name: string) {
      return services[name]
    },
    logger: { warn() {} },
  }
  const agent = makeAgent('a1', makeEvents(), () => mark('snapshot'))
  let maintenanceCalls = 0
  if (options.maintenance === true) {
    // The current host's path: the cycle claims one non-turn phase, so a waking
    // delivery waits instead of opening a turn. Scenes that need it opt in —
    // the default keeps the legacy wait-idle behaviour the other scenes pin.
    Object.assign(agent, {
      async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
        maintenanceCalls += 1
        return await task(new AbortController().signal)
      },
    })
  }
  live.set(String(agent.session.id), agent)
  const channel = createChannel(ctx as never, agent as never, {
    model: 'model-a',
    cwd: '/tmp/demo',
    provider: 'fake-provider',
    activity: false,
    handle: handleFor(agent) as never,
  })
  const stream = (sessionId: string) => {
    const source = async function* () {
      yield { type: 'text-delta', text: 'abc' }
      yield { type: 'reasoning-delta', text: 'de' }
      yield { type: 'text-delta', text: 'fgh' }
    }
    const next = [...handlers.get('llm/stream') ?? []].reduceRight<() => AsyncIterable<unknown>>(
      (next, handler) => () => handler({ purpose: 'compaction', sessionId }, next) as AsyncIterable<unknown>,
      source,
    )
    return next()[Symbol.asyncIterator]()
  }
  return { order, stamps, compaction, channel, agent, handlers, emit, stream, live, maintenance: { get calls() { return maintenanceCalls } } }
}
const toasts = (channel: { notifications: readonly { text: string }[] }) =>
  channel.notifications.map(item => item.text).join('\n')

// ==== 场景 1：压缩进行中 /model —— 只换路由，不取消压缩 =====================
{
  const { order, stamps, compaction, channel } = assemble({ kind: 'hang-until-abort' })
  channel.compact('--pure')
  const started = await settle(() => compaction.calls.length === 1)
  check('scene1: compactNow invoked', started)

  // createChannel 的启动回放也读取一次日志；只观测本次 switchModel。
  stamps.delete('snapshot')
  const switchResult = await channel.switchModel('fake-provider', 'model-b')
  check('scene1: switch succeeds', switchResult === true, JSON.stringify(order))
  check('scene1: route adopted', channel.model === 'model-b', channel.model)
  check('scene1: compaction keeps running', compaction.calls[0]?.abortedAt === undefined)
  check('scene1: route adoption does not snapshot or create a session',
    !stamps.has('snapshot') && !order.includes('create'), JSON.stringify(order))
  await sleep(150) // 固定窗:探针 观察窗内不得出现取消提示
  const text = toasts(channel)
  check('scene1: no cancel toast', !text.includes('已取消并切换会话'), text)
  channel.releaseContributions()
}

// ==== 场景 2：/fork —— 取消必须先于快照 ======================================
{
  const { order, stamps, compaction, channel } = assemble({ kind: 'hang-until-abort' })
  channel.compact('--pure')
  const started = await settle(() => compaction.calls.length === 1)
  check('scene2: compactNow invoked before /fork', started)
  // createChannel 的启动回放也读取一次日志；只观测本次 /fork 的 source
  // snapshot，且保留该窗口内第一次读取的时间戳。
  stamps.delete('snapshot')
  const forked = await channel.forkSession()
  check('scene2: /fork succeeds', forked === true, JSON.stringify(order))
  const abortedAt = compaction.calls[0]?.abortedAt
  const snapshotAt = stamps.get('snapshot')
  check(
    'scene2: /fork abort strictly precedes snapshot',
    abortedAt !== undefined && snapshotAt !== undefined && abortedAt <= snapshotAt,
    `abortedAt=${String(abortedAt)} snapshotAt=${String(snapshotAt)}`,
  )
}

// ==== 场景 3：逐行 rewind —— 取消必须先于快照 ================================
{
  const { order, stamps, compaction, channel } = assemble({ kind: 'hang-until-abort' })
  channel.compact('--pure')
  const started = await settle(() => compaction.calls.length === 1)
  check('scene3: compactNow invoked before row rewind', started)
  // 同上：只观测本次逐行 rewind 的 source snapshot。
  stamps.delete('snapshot')
  const restored = await channel.rewindTo({ seq: 5, text: '回答 1' })
  check('scene3: row rewind succeeds', restored === '回答 1', JSON.stringify(order))
  const abortedAt = compaction.calls[0]?.abortedAt
  const snapshotAt = stamps.get('snapshot')
  check(
    'scene3: row rewind abort strictly precedes snapshot',
    abortedAt !== undefined && snapshotAt !== undefined && abortedAt <= snapshotAt,
    `abortedAt=${String(abortedAt)} snapshotAt=${String(snapshotAt)}`,
  )
}

// ==== 场景 4：persistence 分类提示 ============================================
{
  const { channel } = assemble({ kind: 'reject', code: 'persistence', message: 'flush io error' })
  channel.compact('--pure')
  check('scene4: flush-failed toast distinguishes committed state',
    await settle(() => toasts(channel).includes('压缩已生效') && toasts(channel).includes('落盘')), toasts(channel))
  await sleep(150) // 固定窗:探针 抑制闩：观察窗内不得再追加通用「压缩失败」提示
  const text = toasts(channel)
  check('scene4: not the generic failure line', !/压缩失败 ·/.test(text), text)
}

// ==== 场景 5：通用失败仍走原提示 ==============================================
{
  const { channel } = assemble({ kind: 'reject', message: 'Codex error: usage limit' })
  channel.compact('--pure')
  check('scene5: generic failure toast keeps the error',
    await settle(() => /压缩失败 ·.*usage limit/.test(toasts(channel))), toasts(channel))
}

// ==== 场景 6：owner 回收中止压缩，晚完成不通知 =================================
{
  const { compaction, channel } = assemble({ kind: 'hang-until-abort' })
  channel.compact('--pure')
  const started = await settle(() => compaction.calls.length === 1)
  check('scene6: compactNow invoked before owner disposal', started)
  channel.releaseContributions()
  const afterDispose = channel.notifications.length
  const aborted = await settle(() => compaction.calls[0]?.abortedAt !== undefined)
  check('scene6: owner disposal aborts in-flight compaction', aborted)
  await sleep(100) // 固定窗:探针 抑制闩：观察窗内不得再追加通知
  check('scene6: aborted completion adds no notification', channel.notifications.length === afterDispose, toasts(channel))
}

// ==== 场景 7：压缩已落定后切换不触发取消 ======================================
{
  const { order, compaction, channel } = assemble({ kind: 'resolve' })
  channel.compact('--pure')
  const done = await settle(() => channel.notifications.some(item => item.text.includes('已压缩')))
  check('scene7: compaction completed', done, toasts(channel))
  const switchResult = await channel.switchModel('fake-provider', 'model-b')
  check('scene7: switch succeeds', switchResult === true, JSON.stringify(order))
  const text = toasts(channel)
  check('scene7: no cancel toast for a settled compaction', !text.includes('已取消并切换会话'), text)
  check('scene7: compaction ran exactly once', compaction.calls.length === 1, String(compaction.calls.length))
}

// ==== 场景 8：/bg 后 Esc 返回的 resumeTo 不得中止原会话压缩 =================
{
  const { channel, agent, compaction, stream } = assemble({ kind: 'hang-until-abort' })
  channel.compact('--pure')
  check('scene8: manual compaction started', await settle(() => compaction.calls.length === 1))
  const startedAt = channel.compaction?.startedAt
  const summary = stream(agent.session.id)
  await summary.next()
  check('scene8: foreground summary chars are counted once', channel.compaction?.outputChars === 3)
  const backgrounded = await channel.backgroundCurrent()
  check('scene8: /bg parks the originating session', backgrounded.ok && backgrounded.backgroundedSessionId === agent.session.id)
  check('scene8: /bg does not abort the summarizer', compaction.calls[0]?.abortedAt === undefined)
  check('scene8: the fresh foreground has no old progress row', channel.compaction === undefined)
  await summary.next()
  check('scene8: background summary does not paint the fresh foreground', channel.compaction === undefined)
  const returned = await channel.resumeTo(agent.session.id)
  check('scene8: return reattaches the original live agent', returned.ok && channel.agentId === agent.id)
  check('scene8: return does not abort the summarizer', compaction.calls[0]?.abortedAt === undefined)
  check('scene8: return restores the original cancellable row', channel.compaction?.cancellable === true && channel.compaction.startedAt === startedAt)
  check('scene8: return includes progress produced in the background', channel.compaction?.phase === 'summary' && channel.compaction.outputChars === 5)
  await summary.next()
  check('scene8: the original stream keeps updating after return', channel.compaction?.outputChars === 8)
  channel.cancelCompact()
  check('scene8: explicit cancellation after return reaches the original request', await settle(() => compaction.calls[0]?.abortedAt !== undefined))
  check('scene8: explicit cancellation clears the restored row', await settle(() => channel.compaction === undefined))
  channel.releaseContributions()
}

// ==== 场景 9：后台完成不得清掉另一个会话的新压缩 ============================
{
  const { channel, agent, compaction } = assemble({ kind: 'hang-until-abort' })
  channel.compact('--pure')
  await settle(() => compaction.calls.length === 1)
  await channel.backgroundCurrent()
  channel.cancelCompact()
  check('scene9: cancelling an idle foreground leaves the background request alone', compaction.calls[0]?.abortedAt === undefined)
  channel.compact('--pure')
  check('scene9: another live agent can compact independently', await settle(() => compaction.calls.length === 2))
  const foregroundRow = channel.compaction
  const foregroundStage = channel.manualCompactionStage
  const notices = channel.notifications.length
  compaction.calls[0].finish()
  await settle(() => compaction.calls[0].finished)
  check('scene9: background completion does not clear foreground progress', channel.compaction === foregroundRow && foregroundRow !== undefined)
  check('scene9: background completion keeps the foreground stage',
    foregroundStage !== undefined && channel.manualCompactionStage === foregroundStage)
  check('scene9: background completion does not announce success for the foreground', channel.notifications.length === notices)
  channel.cancelCompact()
  check('scene9: explicit cancel targets the foreground request', await settle(() => compaction.calls[1]?.abortedAt !== undefined))
  check('scene9: the background request completed without cancellation', compaction.calls[0].abortedAt === undefined)
  await channel.resumeTo(agent.session.id)
  check('scene9: a finished background compaction is not resurrected on return', channel.compaction === undefined)
  channel.releaseContributions()
}

// ==== 场景 10：离开压缩中的会话落定它，回到它则保留 =========================
{
  const { channel, agent, compaction, handlers, live } = assemble({ kind: 'hang-until-abort' })
  channel.compact('--pure')
  await settle(() => compaction.calls.length === 1)
  await channel.backgroundCurrent()
  // A real compaction has conversation content to summarize; empty fresh
  // sessions are intentionally retired by live adoption instead of parked.
  const freshId = channel.agentId
  appendLiveEvents(live.get(freshId)!.session, makeEvents())
  channel.compact('--pure')
  await settle(() => compaction.calls.length === 2)
  // Returning to the compacting session: what settles is the transaction of
  // the session being LEFT (the fresh foreground), never the target's.
  const returned = await channel.resumeTo(agent.session.id)
  check('scene10: returning to the compacting session keeps its own transaction',
    returned.ok && compaction.calls[0]?.abortedAt === undefined)
  check('scene10: returning settles the compaction of the session left behind',
    await settle(() => compaction.calls[1]?.abortedAt !== undefined))
  check('scene10: the settle is announced as a switch cancellation',
    toasts(channel).includes('已取消并切换会话'))
  // Leaving it again for the other session settles the compaction it holds.
  await channel.resumeTo(freshId)
  check('scene10: switching away settles the compaction of the session left behind',
    await settle(() => compaction.calls[0]?.abortedAt !== undefined))
  check('scene10: the settled session publishes no progress row', channel.compaction === undefined)
  // Both requests above are already settled by the switches, so disposal would
  // have nothing left to abort. Park a NEW one and let disposal be the only
  // thing that can end it.
  await channel.resumeTo(agent.session.id)
  channel.compact('--pure')
  await settle(() => compaction.calls.length === 3)
  await channel.backgroundCurrent()
  check('scene10: the parked request is still running before disposal',
    compaction.calls[2]?.abortedAt === undefined)
  channel.releaseContributions()
  check('scene10: owner disposal aborts parked compactions too',
    await settle(() => compaction.calls[2]?.abortedAt !== undefined))
  check('scene10: owner disposal removes compaction and session listeners', await settle(() =>
    ['llm/stream', 'session/event', 'agent/disposed'].every(name => (handlers.get(name)?.size ?? 0) === 0)))
}

// ==== 场景 11：停止后台 Agent 会中止它的手动压缩 =============================
{
  const { channel, agent, compaction } = assemble({ kind: 'hang-until-abort' })
  channel.compact('--pure')
  await settle(() => compaction.calls.length === 1)
  await channel.backgroundCurrent()
  check('scene11: background stop succeeds', await channel.stopBackgroundAgent(agent.session.id))
  check('scene11: disposed background agent cannot keep compacting', await settle(() => compaction.calls[0]?.abortedAt !== undefined))
  check('scene11: disposal does not publish a cancellation for another session', !toasts(channel).includes('压缩已取消'))
  channel.releaseContributions()
}

// ==== 场景 12：自动压缩没有手动事务，仍由回合与宿主事件管理 =================
{
  const { channel, agent, compaction, emit, stream } = assemble({ kind: 'hang-until-abort' })
  emit('session/event', agent.session, ev('compaction/start', {}))
  check('scene12: automatic compaction stays non-cancellable', channel.compaction?.cancellable === false)
  const summary = stream(agent.session.id)
  await summary.next()
  check('scene12: automatic progress still uses the normal projector', channel.compaction?.outputChars === 3)
  channel.cancelCompact()
  check('scene12: explicit manual cancellation cannot stop an automatic compaction', channel.compaction?.cancellable === false && compaction.calls.length === 0)
  emit('session/event', agent.session, ev('compaction/end', {}))
  check('scene12: host completion clears automatic progress', channel.compaction === undefined)
  channel.releaseContributions()
}

// ==== 场景 13：/fork 只落定来源会话的压缩 ===================================
{
  const { channel, compaction, live } = assemble({ kind: 'hang-until-abort' })
  channel.compact('--pure')
  await settle(() => compaction.calls.length === 1)
  await channel.backgroundCurrent()
  appendLiveEvents(live.get(channel.agentId)!.session, makeEvents())
  channel.compact('--pure')
  await settle(() => compaction.calls.length === 2)
  const forked = await channel.forkSession()
  check('scene13: /fork succeeds', forked === true, toasts(channel))
  check('scene13: /fork cancels the source session compaction',
    await settle(() => compaction.calls[1]?.abortedAt !== undefined))
  check('scene13: /fork leaves a parked session compaction alone',
    compaction.calls[0]?.abortedAt === undefined)
  channel.releaseContributions()
}

// ==== 场景 14：宿主只发出 legacy compaction/end 时也要清掉手动行 ===========
{
  const { channel, agent, compaction, handlers } = assemble({ kind: 'hang-until-abort' })
  channel.compact('--pure')
  await settle(() => compaction.calls.length === 1)
  check('scene14: the manual row is open', await settle(() => channel.compaction?.cancellable === true))
  // On a host whose translator accepts the bracket the projector folds the
  // event too; one that drops it leaves the transaction listener as the only
  // consumer. Drive that listener alone so the assertion covers that host.
  const listeners = [...(handlers.get('session/event') ?? [])]
  check('scene14: the transaction listener is the newest session subscriber', listeners.length >= 2)
  listeners[listeners.length - 1]!(agent.session, ev('compaction/end', {}))
  check('scene14: the legacy end bracket clears the manual row', await settle(() => channel.compaction === undefined))
  check('scene14: the bracket does not cancel the request', compaction.calls[0]?.abortedAt === undefined)
  channel.releaseContributions()
}

// ==== Rewind retires the old preflight before adopting a new binding ====
{
  const fork = holdRestructPlan()
  const { channel, compaction, agent } = assemble({ kind: 'hang-until-abort' }, fork.service)
  const rpDone = { stopReason: 'completed', output: [{ type: 'text', text: 'RP_SKIP original fork' }] }
  try {
    channel.compact()
    check('scene15: /compact opens preflight on the original session',
      await settle(() => fork.signal !== undefined && channel.manualCompactionStage?.phase === 'restruct-plan'))
    const rewound = await channel.rewindTo({ seq: 5, text: '回答 1' })
    check('scene15: rewind adopts a replacement session', rewound === '回答 1' && channel.agentId !== agent.id, toasts(channel))
    check('scene15: replacement starts without progress from the old session',
      channel.manualCompactionStage === undefined && channel.compaction === undefined)
    check('scene15: rewinding aborts the old preparation', fork.signal?.aborted === true)
    check('scene15: rewinding a preparing session announces cancellation',
      toasts(channel).includes('已取消并切换会话'))
    channel.compact('--pure')
    check('scene15: the replacement can begin compaction before the old fork responds',
      await settle(() => compaction.calls.length === 1 && compaction.calls[0].agentId === channel.agentId))
    channel.submit('queued for the replacement')
    const isHeld = () => channel.pending.some(item => item.heldCompact && item.text === 'queued for the replacement')
    check('scene15: replacement holds input while compacting', await settle(isHeld))
    const row = channel.compaction
    fork.finish(rpDone)
    await sleep(150) // 固定窗:探针 Allow the retired fork to report its late result.
    check('scene15: late preflight does not change the replacement progress',
      row !== undefined && channel.compaction === row && compaction.calls.length === 1)
    check('scene15: late preflight cannot release the replacement hold', isHeld())
    compaction.calls[0]?.finish()
    check('scene15: replacement releases its input after compaction', await settle(() => !isHeld()))
  } finally {
    fork.finish(rpDone)
    channel.releaseContributions()
  }
}

// ==== Returning to a preparing session holds new input in its new binding ====
{
  const fork = holdRestructPlan()
  const rpDone = { stopReason: 'completed', output: [{ type: 'text', text: 'RP_SKIP resumed fork' }] }
  const { channel, agent, compaction } = assemble({ kind: 'hang-until-abort' }, fork.service)
  try {
    channel.compact()
    await channel.backgroundCurrent()
    const returned = await channel.resumeTo(agent.session.id)
    check('scene16: background return restores the original preparation',
      returned.ok && channel.manualCompactionStage?.phase === 'restruct-plan')
    channel.submit('queued after return')
    const isHeld = () => channel.pending.some(item => item.heldCompact && item.text === 'queued after return')
    check('scene16: restored preparation holds new input', await settle(isHeld))
    fork.finish(rpDone)
    await settle(() => compaction.calls.length === 1)
    compaction.calls[0]?.finish()
    check('scene16: restored cycle releases input only after compaction', await settle(() => !isHeld()))
  } finally {
    fork.finish(rpDone)
    channel.releaseContributions()
  }
}

// ==== Rejected rewind leaves the live agent available for a new cycle ====
{
  const fork = holdRestructPlan()
  const { channel, compaction, agent } = assemble({ kind: 'hang-until-abort' }, fork.service)
  const verdict = { stopReason: 'completed', output: [{ type: 'text', text: 'RP_SKIP retired fork' }] }
  try {
    channel.compact()
    check('scene17: the original preflight starts',
      await settle(() => fork.signal !== undefined && channel.manualCompactionStage?.phase === 'restruct-plan'))
    const rewound = await channel.rewindTo({ seq: 1, text: '问题 0' })
    check('scene17: rejected first-turn rewind aborts preflight and keeps the agent',
      rewound === null && fork.signal?.aborted === true && channel.agentId === agent.id)
    channel.submit('send after the rejected rewind')
    await new Promise<void>(resolve => setImmediate(resolve))
    check('scene17: the rejected rewind abandons the retired input hold',
      !channel.pending.some(item => item.heldCompact && item.text === 'send after the rejected rewind'))
    channel.compact('--pure')
    check('scene17: the same agent starts a new compaction',
      await settle(() => compaction.calls.length === 1 && channel.compaction?.cancellable === true))
    const stage = channel.manualCompactionStage
    fork.finish(verdict)
    await new Promise<void>(resolve => setImmediate(resolve))
    check('scene17: late preflight keeps the new stage on the same agent',
      stage !== undefined && channel.manualCompactionStage === stage)
  } finally {
    fork.finish(verdict)
    channel.releaseContributions()
  }
}

// ==== Stopping a background agent must only release its own preparation ====
{
  const fork = holdRestructPlan()
  const { channel, compaction, agent } = assemble({ kind: 'hang-until-abort' }, fork.service)
  const verdict = { stopReason: 'completed', output: [{ type: 'text', text: 'RP_SKIP disposed fork' }] }
  try {
    channel.compact()
    check('scene18: preparation starts on the original agent', await settle(() => fork.signal !== undefined))
    const parked = await channel.backgroundCurrent()
    check('scene18: the preparing agent goes to the background', parked.ok && parked.backgroundedSessionId === agent.session.id)
    channel.compact('--pure')
    check('scene18: the foreground starts its own compaction', await settle(() => compaction.calls.length === 1))
    check('scene18: stopping a preparing agent aborts its fork',
      await channel.stopBackgroundAgent(agent.session.id) && fork.signal?.aborted === true)
    channel.submit('keep in the foreground hold')
    check('scene18: stopping a background agent keeps the foreground input hold',
      await settle(() => channel.pending.some(item => item.heldCompact && item.text === 'keep in the foreground hold')))
    fork.finish(verdict)
    await new Promise<void>(resolve => setImmediate(resolve))
    check('scene18: the stopped fork cannot start another summary', compaction.calls.length === 1)
  } finally {
    fork.finish(verdict)
    channel.releaseContributions()
  }
}

{
  const { channel } = assemble({ kind: 'hang-until-abort' })
  try {
    const rewound = await channel.rewindTo({ seq: 5, text: '回答 1' })
    check('scene19: rewinding an idle session does not announce compaction cancellation',
      rewound === '回答 1' && !toasts(channel).includes('已取消并切换会话'), toasts(channel))
  } finally {
    channel.releaseContributions()
  }
}

// ==== A completed background preflight cannot replace the active stage ====
{
  const fork = holdRestructPlan()
  const { channel, compaction, agent } = assemble({ kind: 'hang-until-abort' }, fork.service)
  const verdict = { stopReason: 'completed', output: [{ type: 'text', text: 'RP_SKIP parked fork' }] }
  try {
    channel.compact()
    check('scene20: the original preflight starts before parking', await settle(() => fork.signal !== undefined))
    const parked = await channel.backgroundCurrent()
    check('scene20: the preparing agent parks', parked.ok && parked.backgroundedSessionId === agent.session.id)
    check('scene20: the fresh foreground starts without another session’s stage',
      channel.manualCompactionStage === undefined && channel.compaction === undefined)
    channel.submit('first input in the fresh foreground')
    await new Promise<void>(resolve => setImmediate(resolve))
    check('scene20: the fresh foreground does not hold input before compacting',
      !channel.pending.some(item => item.heldCompact && item.text === 'first input in the fresh foreground'))
    channel.compact('--pure')
    check('scene20: the foreground compaction starts', await settle(() => compaction.calls.length === 1))
    const stage = channel.manualCompactionStage
    fork.finish(verdict)
    await new Promise<void>(resolve => setImmediate(resolve))
    check('scene20: the parked fork cannot replace the foreground stage',
      stage !== undefined && channel.manualCompactionStage === stage)
    check('scene20: the parked fork cannot start another summary', compaction.calls.length === 1)
    check('scene20: the parked fork does not publish a notice in the foreground',
      !toasts(channel).includes('RP_SKIP parked fork'), toasts(channel))
  } finally {
    fork.finish(verdict)
    channel.releaseContributions()
  }
}

// ==== Disposing the preparing agent retires its input hold ====
{
  const fork = holdRestructPlan()
  const { channel, agent, emit } = assemble({ kind: 'hang-until-abort' }, fork.service)
  try {
    channel.compact()
    check('live preparation starts',
      await settle(() => fork.signal !== undefined && channel.manualCompactionStage?.phase === 'restruct-plan'))
    channel.submit('input before disposal')
    check('preparation holds input before disposal',
      await settle(() => channel.pending.some(item => item.heldCompact && item.text === 'input before disposal')))

    emit('agent/disposed', { agent })
    channel.submit('input after disposal')
    check('disposing held cycle abandons its hold',
      await settle(() => channel.pending.some(item => item.text === 'input after disposal' &&
        item.docked === true && item.heldCompact !== true)))
    check('disposing held cycle aborts preparation with its cause',
      fork.signal?.aborted === true && fork.signal.reason?.message === 'agent disposed')
    check('disposing held cycle clears its stage', channel.manualCompactionStage === undefined)
  } finally {
    fork.finish({ stopReason: 'completed', output: [{ type: 'text', text: 'RP_SKIP disposed' }] })
    channel.releaseContributions()
  }
}

// ==== The parked preflight stops polling when the foreground changes ====
{
  const fork = holdRestructPlan()
  const { channel, compaction, agent, emit, live } = assemble({ kind: 'hang-until-abort' }, fork.service)
  const verdict = { stopReason: 'completed', output: [{ type: 'text', text: 'RP_SKIP parked waiter' }] }
  const realSetTimeout = globalThis.setTimeout
  const polls: Array<() => void> = []
  globalThis.setTimeout = ((callback, ms, ...args) => {
    if (ms === 250 && callback.name === 'tick') {
      polls.push(callback)
      return { unref() {} }
    }
    return realSetTimeout(callback, ms, ...args)
  }) as typeof setTimeout
  try {
    channel.compact()
    // The plugin decision is asked before the fork; the turn below must land
    // while the fork already runs, or the cycle would refuse it as busy.
    await settle(() => fork.signal !== undefined)
    agent.status = 'running'
    emit('session/event', agent.session, ev('turn/start', { turn: 2 }))
    fork.finish(verdict)
    check('original working agent waits', await settle(() => channel.working &&
      channel.manualCompactionStage?.phase === 'wait-idle' && polls.length === 1))

    const parked = await channel.backgroundCurrent()
    const foreground = live.get(channel.sessionId)
    check('original parks behind another agent', parked.ok && foreground !== undefined && foreground !== agent)
    if (foreground !== undefined) {
      foreground.status = 'running'
      emit('session/event', foreground.session, ev('turn/start', { turn: 0 }))
    }
    check('new foreground also has an active turn', channel.working)
    polls.shift()?.()
    await new Promise<void>(resolve => setImmediate(resolve))
    check('parked old waiter stops polling a busy new foreground', polls.length === 0)
    check('old waiter does not notify a timeout or start a summary',
      !toasts(channel).includes('ход не освободился') && compaction.calls.length === 0)
  } finally {
    globalThis.setTimeout = realSetTimeout
    fork.finish(verdict)
    channel.releaseContributions()
  }
}

// ==== Esc during restruct-plan cancels the whole cycle ====
{
  const fork = holdRestructPlan()
  const { channel, compaction } = assemble({ kind: 'hang-until-abort' }, fork.service)
  const verdict = { stopReason: 'completed', output: [{ type: 'text', text: 'RP_DONE late' }] }
  try {
    channel.compact()
    check('scene21: the restruct-plan fork runs',
      await settle(() => fork.signal !== undefined && channel.manualCompactionStage?.phase === 'restruct-plan'))
    channel.submit('typed during the fork')
    check('scene21: input waits in the composer while the fork runs',
      await settle(() => channel.pending.some(item => item.heldCompact === true && item.text === 'typed during the fork')))
    channel.cancelCompact()
    check('scene21: Esc aborts the fork', await settle(() => fork.signal?.aborted === true))
    fork.finish(verdict)
    check('scene21: the cancellation is announced', await settle(() => toasts(channel).includes('restruct-plan отменён')))
    check('scene21: the stage is cleared', await settle(() => channel.manualCompactionStage === undefined))
    check('scene21: no compaction runs after the late fork result', compaction.calls.length === 0)
    check('scene21: the queued line is released',
      await settle(() => !channel.pending.some(item => item.heldCompact === true && item.text === 'typed during the fork')))
  } finally {
    fork.finish(verdict)
    channel.releaseContributions()
  }
}

// ==== A fork that never settles must not outlive the cycle ====
// The live probe (2026-11-12) saw `activation.result` still pending >20 min after
// RP_TIMEOUT_MS: aborting the request does not settle the child's result, so the
// cycle kept the agent held with no way out.
{
  const fork = holdRestructPlan()
  const { channel, compaction } = assemble({ kind: 'hang-until-abort' }, fork.service)
  const verdict = { stopReason: 'completed', output: [{ type: 'text', text: 'RP_DONE late' }] }
  try {
    channel.compact()
    check('scene22: the hung restruct-plan fork runs',
      await settle(() => fork.signal !== undefined && channel.manualCompactionStage?.phase === 'restruct-plan'))
    channel.cancelCompact()
    check('scene22: the hung fork is disposed on cancel',
      await settle(() => fork.disposed && fork.signal?.aborted === true))
    check('scene22: the cancellation is announced', await settle(() => toasts(channel).includes('restruct-plan отменён')))
    check('scene22: the stage is cleared without the fork result',
      await settle(() => channel.manualCompactionStage === undefined))
    check('scene22: no compaction runs after the hung fork', compaction.calls.length === 0)
  } finally {
    fork.finish(verdict)
    channel.releaseContributions()
  }
}

// ==== The same cancel/dispose on the host's maintenance path ====
// Every host in the supported peer range exposes runMaintenance, so the cycle
// runs inside one phase and a cancel has to end that phase, not only the fork.
{
  const fork = holdRestructPlan()
  const { channel, compaction, maintenance } = assemble(
    { kind: 'hang-until-abort' },
    fork.service,
    { maintenance: true },
  )
  const verdict = { stopReason: 'completed', output: [{ type: 'text', text: 'RP_DONE late' }] }
  try {
    channel.compact()
    check('scene23: the cycle claims one maintenance phase',
      await settle(() => maintenance.calls === 1 && fork.signal !== undefined
        && channel.manualCompactionStage?.phase === 'restruct-plan'))
    channel.cancelCompact()
    check('scene23: cancel disposes the hung fork', await settle(() => fork.disposed && fork.signal?.aborted === true))
    check('scene23: the cancellation is announced', await settle(() => toasts(channel).includes('restruct-plan отменён')))
    check('scene23: the phase ends and the stage is cleared',
      await settle(() => channel.manualCompactionStage === undefined))
    check('scene23: no compaction runs after the cancel', compaction.calls.length === 0)
  } finally {
    fork.finish(verdict)
    channel.releaseContributions()
  }
}

// ==== Legacy host: the waiting phase must not promise a cancel it cannot deliver ====
// Without runMaintenance the cycle polls for idle while a turn runs, and both
// Esc and Ctrl+C hand the key to the turn interrupt first (`!channel.working`
// guards the cancel branch), so a row advertising the cancel lies. A cancel that
// still arrives (programmatic) must be announced instead of dropped.
{
  const fork = holdRestructPlan()
  const { channel, compaction, agent, emit } = assemble({ kind: 'hang-until-abort' }, fork.service)
  const verdict = { stopReason: 'completed', output: [{ type: 'text', text: 'RP_SKIP waiting' }] }
  try {
    channel.compact()
    await settle(() => fork.signal !== undefined)
    agent.status = 'running'
    emit('session/event', agent.session, ev('turn/start', { turn: 2 }))
    fork.finish(verdict)
    check('scene24: the legacy path waits for the running turn',
      await settle(() => channel.manualCompactionStage?.phase === 'wait-idle'))
    check('scene24: the waiting row does not advertise a cancel',
      channel.manualCompactionStage?.cancellable === false)
    agent.status = 'idle'
    channel.cancelCompact()
    check('scene24: a cancel at the end of the wait is announced',
      await settle(() => toasts(channel).includes('压缩已取消')))
    check('scene24: the stage is cleared', await settle(() => channel.manualCompactionStage === undefined))
    check('scene24: no compaction runs', compaction.calls.length === 0)
  } finally {
    fork.finish(verdict)
    channel.releaseContributions()
  }
}

process.exit(failed)
