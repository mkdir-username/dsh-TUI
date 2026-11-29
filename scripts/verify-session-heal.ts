/**
 * Regression: a DSH session that ended under the screen reopens by itself.
 *
 * A session reports `disposed` whenever its listeners' context unloads — the
 * `dsh-tui` row that opened the startup session (#1651) or any fiber the
 * runtime was composed under — and when its agent closes. The screen still
 * holds the conversation and the work is still there: a live agent in this
 * process, or the session log on disk. Before this, the only way back was a
 * manual `/restart` (or the row applying again, which owns its own reopen), so
 * a session that outlived its row refused every input and held it:
 * "This session has ended; /new starts a new one, /restart resumes it".
 *
 *   A. witness: the row unload leaves the channel disposed and refuses input
 *      [A1, A2]
 *   B. the watcher reopens it by itself, live agent included: the session id
 *      stays, the screen is usable again and the submit reaches the agent
 *      [B1-B3], with one notice [B4]
 *   C. a reopen that fails is tried once per ending, not on every later change
 *      [C1, C2]; a success clears that mark [C3]
 *   D. nothing reopens while the process is leaving [D1]
 *
 * Run: node --import tsx/esm scripts/verify-session-heal.ts
 */
import './lib/fake-home.mjs'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { AgentSession } from '../src/agent/session.js'
import type { ResumeResult } from '../src/adapter/ports/channel-view.js'
import { createDshSession } from '../src/dsh-adapter/backend/session.js'
import { createChannel } from '../src/dsh-adapter/channel.js'
import { watchEndedSession } from '../src/dsh-adapter/session-heal.js'
import { setLang, t } from '../src/i18n.js'

setLang('en')
let passed = 0
const check = (label: string, ok: boolean, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))
async function settled(predicate: () => boolean, rounds = 80): Promise<boolean> {
  for (let round = 0; round < rounds; round += 1) {
    if (predicate()) return true
    await tick()
  }
  return predicate()
}

const root = new Context()

function stubAgent(id: string) {
  const session = { id, seq: 0, events: [], header: { cwd: '/tmp' } }
  const calls: string[] = []
  let scope: ReturnType<typeof createScope>
  const agent = {
    id,
    status: 'idle' as 'idle' | 'running',
    options: {},
    get ctx() { return scope.ctx },
    session,
    followup(message: { id: string }) { calls.push(`followup:${message.id}`) },
    steer(message: { id: string }) { calls.push(`steer:${message.id}`) },
    cancel() { calls.push('cancel') },
    inbox: { remove: () => false },
  }
  scope = createScope(root, agent as never)
  return { agent, session, calls }
}

async function mountRow(name: string): Promise<{ ctx: Context; unload(): Promise<void> }> {
  let rowCtx: Context | undefined
  const fiber = root.plugin({ name, apply(ctx: Context) { rowCtx = ctx } } as never) as unknown as { dispose(): Promise<void> | void }
  assert.ok(await settled(() => rowCtx !== undefined), `${name} applied`)
  return { ctx: rowCtx!, unload: async () => { await fiber.dispose() } }
}

/** The process's live agents, as the `agents` service would report them: a
 *  reopen must find the agent of a session whose listeners went away. */
const liveAgents = new Map<string, unknown>()
;(root as unknown as { provide(name: string, value: unknown): void }).provide('agents', {
  get: (id: unknown) => liveAgents.get(String(id)),
  resume: async () => { throw new Error('the disk path is not part of these cases') },
})

/** The fixture both blocks below use: a channel on the entry root, its
 *  session on a `dsh-tui` row that can unload under it (#1651's split). */
async function mountFixture(name: string) {
  const row = await mountRow(name)
  const { agent, calls } = stubAgent(`${name}-session`)
  const session = createDshSession(row.ctx, { agent: agent as never, handle: undefined }, { screenOutlivesContext: true })
  liveAgents.set(String(agent.session.id), agent)
  const channel = createChannel(root as never, session, {
    provider: 'test',
    model: 'test-model',
    cwd: '/tmp',
    activity: false,
  })
  let leaving = false
  // Installed exactly as the TUI does it: the channel's own reopen, gated by
  // the process leaving.
  const watch = (): (() => void) => watchEndedSession({
    status: () => channel.status,
    sessionId: () => channel.sessionRef.sessionId,
    ready: () => channel.ready,
    subscribe: listener => channel.subscribe(listener),
    leaving: () => leaving,
    reopen: sessionId => channel.resumeTo(sessionId),
    notify: text => channel.notify(text),
    log: () => undefined,
  })
  return { row, agent, calls, channel, watch, leave: () => { leaving = true } }
}

// ── A, B: the ending the user saw, then the watcher heals it ──────────────
{
  const { row, agent, calls, channel, watch, leave } = await mountFixture('heal-a')
  check('A0: the session is bound and usable before the unload', channel.status === 'idle' && channel.ready)

  // No watcher yet: this is the state every screen reaches on its own when a
  // session outlives the context its listeners were installed on.
  await row.unload()
  await settled(() => channel.status === 'disposed')
  check('A1: the row unloading leaves the channel disposed', channel.status === 'disposed', channel.status)
  const beforeSend = calls.length
  channel.submit('typed into an ended session')
  await settled(() => channel.notifications.some(item => item.text.startsWith('This session has ended')))
  const held = channel.pending.find(item => item.docked === true && item.orphaned === true)
  check('A2: a submit is refused and its text is held, not lost', calls.length === beforeSend && held?.text === 'typed into an ended session', channel.notifications.map(item => item.text))

  const stop = watch()
  check('B1: the session reopens by itself, without a restart', await settled(() => channel.status !== 'disposed'), channel.status)
  check('B2: it is the same session', channel.sessionRef.sessionId === String(agent.session.id), channel.sessionRef.sessionId)
  const sentBefore = calls.length
  channel.deliverDocked()
  check('B3: the held text can be sent now', await settled(() => calls.length === sentBefore + 1), { calls, pending: channel.pending })
  check('B4: the reopen is announced once', channel.notifications.filter(item => item.text === t('session-reattached')).length === 1, channel.notifications.map(item => item.text))

  leave()
  stop()
  channel.releaseContributions()
}

// ── B5: installed from the start, the ending never sticks ─────────────────
{
  const { row, calls, channel, watch, leave } = await mountFixture('heal-b')
  const stop = watch()
  await tick()
  await row.unload()
  check('B5: a session that ends under a watching screen comes straight back', await settled(() => channel.status !== 'disposed'), channel.status)
  const sentBefore = calls.length
  channel.submit('typed right after the ending')
  check('B6: input is taken again', await settled(() => calls.length > sentBefore), calls)
  leave()
  stop()
  channel.releaseContributions()
}

// ── C: one attempt per ending, and the next ending gets its own ──────────
{
  let listeners: Array<() => void> = []
  let calls = 0
  let notices = 0
  let status: 'disposed' | 'idle' = 'disposed'
  let fail = true
  const stop = watchEndedSession({
    status: () => status,
    sessionId: () => 'session-c',
    ready: () => true,
    subscribe: listener => { listeners.push(listener); return () => { listeners = listeners.filter(item => item !== listener) } },
    leaving: () => false,
    reopen: async () => {
      calls += 1
      if (fail) return { ok: false, reason: 'failed', error: 'nope' }
      status = 'idle'
      return { ok: true }
    },
    notify: () => { notices += 1 },
    log: () => undefined,
  })
  await settled(() => calls === 1)
  check('C1: the installed watcher reopens an already-ended session once', calls === 1, calls)
  for (const listener of listeners) listener()
  await settled(() => false, 10)
  check('C2: a failed reopen is not retried on every change', calls === 1, calls)
  // The user reopened it by hand, and it ended again later: that ending is a
  // new one and gets its own attempt.
  status = 'idle'
  for (const listener of listeners) listener()
  await tick()
  fail = false
  status = 'disposed'
  for (const listener of listeners) listener()
  check('C3: a later ending is attempted again and announced', await settled(() => calls === 2) && notices === 1, { calls, notices })
  stop()
}

// ── D: the process leaving stops every reopen ─────────────────────────────
{
  let calls = 0
  const stop = watchEndedSession({
    status: () => 'disposed',
    sessionId: () => 'session-d',
    ready: () => true,
    subscribe: () => () => undefined,
    leaving: () => true,
    reopen: async () => { calls += 1; return { ok: true } },
    notify: () => undefined,
    log: () => undefined,
  })
  await settled(() => false, 10)
  check('D1: nothing reopens while the process is leaving', calls === 0, calls)
  stop()
}

void (root as unknown as { fiber: { dispose(): Promise<void> } }).fiber.dispose()
console.log(`\n${passed} checks passed`)
