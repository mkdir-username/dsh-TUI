/**
 * Behavioural check of the restruct-plan checkpoint contract: the real Channel
 * through createChannel with fake subagents and a fake compaction engine, plain
 * node against the compiled lib.
 *
 * - scene A: the fork never settles — the checkpoint ask reaches it while it is
 *   still running and repeats, and only the stall window stops it through the
 *   watchdog's own controller; the compaction then runs on the plan written so
 *   far (a stalled fork is not a failed cycle);
 * - scene B: a host without `sendMessage` — the ask is skipped, the stall still
 *   stops a fork that produced nothing;
 * - scene C: the fork ends with RP_DONE before the first ask — no steer, no
 *   stop, no note;
 * - scene D: the tick rule itself — a fork that keeps producing is never
 *   stopped, however long it works; a frozen one stalls exactly at the window.
 *
 * The windows are compressed through DSH_TUI_RP_CHECKPOINT_MS,
 * DSH_TUI_RP_CHECKPOINT_EVERY_MS and DSH_TUI_RP_HANG_MS, the seam the channel
 * reads for this regression.
 *
 * Run with plain node after a build:
 *   node scripts/verify-compact-rp-checkpoint.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as JsonlSessionPersistenceModule from '@deepseek-ai/dsh-session-persistence-jsonl'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { settled } from './lib/term-test.mjs'

const JsonlSessionPersistence = 'default' in JsonlSessionPersistenceModule
  ? JsonlSessionPersistenceModule.default
  : JsonlSessionPersistenceModule

const CHECKPOINT_MS = 60
const CHECKPOINT_EVERY_MS = 40
const HANG_MS = 450
process.env.DSH_TUI_RP_CHECKPOINT_MS = String(CHECKPOINT_MS)
process.env.DSH_TUI_RP_CHECKPOINT_EVERY_MS = String(CHECKPOINT_EVERY_MS)
process.env.DSH_TUI_RP_HANG_MS = String(HANG_MS)

const root = mkdtempSync(join(tmpdir(), 'dsh-tui-rp-checkpoint-'))
process.env.HOME = root
process.env.USERPROFILE = root
process.env.DSH_HOME = join(root, 'home')
const { createChannel } = await import('../lib/types/dsh-adapter/channel.js')
const { forkTick, busyCheckpoint } = await import('../lib/types/dsh-adapter/channel/compaction.js')

let failed = 0
function check(name, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}

class ScriptedAdapter extends LlmAdapter {
  async resolveModel(provider, model) { return { provider, id: model, name: model } }
  async *stream() {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'handled' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'handled' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** One channel per scene: the fake services own their own counters. */
async function makeWorld(scene, { sendMessage = true, childIdInReceipt = true, roster = false } = {}) {
  const record = { steers: [], disposed: 0, compactions: 0 }
  const fork = Promise.withResolvers()
  /** The real engine takes a while; holding it keeps the post-stop row
   *  observable instead of racing the poller for one microtask. */
  const gate = Promise.withResolvers()
  /** The host registers the child a moment after the receipt resolves, so the
   *  roster grows later — the cycle has to diff it, not read it once. */
  let registered = false
  const childId = `child-${scene}`
  const subagents = {
    getProvider: name => name === 'fork' ? { name } : undefined,
    startActivation() {
      setTimeout(() => { registered = true }, 5)
      return Promise.resolve({
        result: fork.promise,
        ...(childIdInReceipt ? { childId } : {}),
        dispose: async () => { record.disposed += 1 },
      })
    },
  }
  if (roster) {
    subagents.listChildren = async () => (registered ? [{ id: childId }] : [])
  }
  if (sendMessage) {
    subagents.sendMessage = async (_sender, id, content, options) => {
      // The host dereferences options.signal on the first line: a steer without
      // it throws there and dies in the caller's catch.
      if (options?.signal === undefined) throw new Error('sendMessage: options.signal is required')
      record.steers.push({ id, text: content.map(part => part.text ?? '').join('\n'), disposed: record.disposed })
      return { messageId: `m-${record.steers.length}` }
    }
  }
  const compaction = {
    async compactNow() {
      record.compactions += 1
      await gate.promise
      return { shadowedSeqs: [] }
    },
  }
  const ctx = new Context()
  for (const plugin of [LlmRuntime, SessionStore, SessionProjectionRegistry, SystemPrompt, ToolRuntime, NativeToolExecutor, AgentRegistry]) {
    await ctx.plugin(plugin)
  }
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions') })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['scripted'], new ScriptedAdapter())
  ctx.provide('subagents', subagents)
  ctx.provide('compaction', compaction)
  const handle = await ctx.agents.create({
    sessionId: `rp-checkpoint-${scene}`,
    cwd: root,
    agentOptions: { provider: 'scripted', model: 'scripted' },
  })
  const channel = createChannel(ctx, handle.agent, {
    handle, cwd: root, provider: 'scripted', model: 'scripted', activity: false,
  })
  await settled(() => !channel.working)
  return {
    channel,
    record,
    fork,
    gate,
    close: async () => {
      channel.releaseContributions()
      await ctx.fiber.dispose()
    },
  }
}

/** The row's note is short-lived: sample it while the cycle runs. */
function watchNotes(channel) {
  const notes = new Set()
  const timer = setInterval(() => {
    const note = channel.manualCompactionStage?.note
    if (note !== undefined && !notes.has(note)) notes.add(note)
  }, 4)
  return { notes, stop: () => clearInterval(timer) }
}

// ── scene A: the fork never settles ───────────────────────────────────────
{
  const world = await makeWorld('a')
  const watch = watchNotes(world.channel)
  try {
    world.channel.compact()
    check('scene A: the checkpoint ask reaches the fork', await settled(() => world.record.steers.length > 0, { stepMs: 5 }))
    const steer = world.record.steers[0]?.text ?? ''
    check('scene A: the ask names the marker, not a deadline', steer.includes('RP_DONE') && steer.includes('Контрольная точка restruct-plan'), steer.slice(0, 60))
    check('scene A: the ask lands while the fork is still running', world.record.steers[0]?.disposed === 0, String(world.record.steers[0]?.disposed))
    check('scene A: the ask repeats', await settled(() => world.record.steers.length >= 2, { stepMs: 5 }), String(world.record.steers.length))
    check('scene A: the stall window stops a silent fork', await settled(() => world.record.disposed > 0))
    check('scene A: the fork is stopped once', world.record.disposed === 1, String(world.record.disposed))
    check('scene A: the compaction still runs after the stall', await settled(() => world.record.compactions === 1))
    check('scene A: the row names the stall while the compaction runs', await settled(() => watch.notes.has('stalled'), { stepMs: 4 }))
    check('scene A: the row named the checkpoint first', watch.notes.has('checkpoint'), [...watch.notes].join(','))
    const steersAtStop = world.record.steers.length
    world.gate.resolve()
    check('scene A: the cycle ends', await settled(() => world.channel.manualCompactionStage === undefined))
    check('scene A: no second stop', world.record.disposed === 1, String(world.record.disposed))
    check('scene A: the ask stopped with the fork', world.record.steers.length === steersAtStop, `${world.record.steers.length}/${steersAtStop}`)
  } finally {
    watch.stop()
    world.gate.resolve()
    world.fork.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'RP_DONE teardown' }] })
    await world.close()
  }
}

// ── scene B: a host without sendMessage ───────────────────────────────────
{
  const world = await makeWorld('b', { sendMessage: false })
  const watch = watchNotes(world.channel)
  try {
    world.channel.compact()
    check('scene B: the compaction runs without an ask', await settled(() => world.record.compactions === 1))
    check('scene B: no ask reaches the fork', world.record.steers.length === 0, String(world.record.steers.length))
    check('scene B: the stall still stops a silent fork', world.record.disposed === 1, String(world.record.disposed))
    check('scene B: the row still names the stall', await settled(() => watch.notes.has('stalled'), { stepMs: 4 }), [...watch.notes].join(','))
  } finally {
    watch.stop()
    world.gate.resolve()
    world.fork.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'RP_DONE teardown' }] })
    await world.close()
  }
}

// ── scene C: the fork finishes before the first ask ───────────────────────
{
  const world = await makeWorld('c')
  const watch = watchNotes(world.channel)
  try {
    world.fork.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'RP_DONE checkpoint-scene' }] })
    world.channel.compact()
    check('scene C: a completed fork runs the compaction', await settled(() => world.record.compactions === 1))
    check('scene C: no ask on a completed fork', world.record.steers.length === 0, String(world.record.steers.length))
    check('scene C: no stop on a completed fork', world.record.disposed === 0, String(world.record.disposed))
    check('scene C: no note on a completed fork', watch.notes.size === 0, [...watch.notes].join(','))
  } finally {
    watch.stop()
    world.gate.resolve()
    await world.close()
  }
}

// ── scene D: the tick rule itself ─────────────────────────────────────────
{
  const base = {
    current: 0,
    lastActivity: 0,
    lastActivityAt: 0,
    lastAskedAt: 0,
    startedAt: 0,
    checkpointMs: 8 * 60_000,
    checkpointEveryMs: 4 * 60_000,
    hangMs: 10 * 60_000,
  }
  let state = { ...base }
  let stalledAt = null
  let asks = 0
  // Three hours of a fork that produces one unit a minute: never a stall.
  for (let t = 30_000; t <= 3 * 60 * 60_000; t += 30_000) {
    // One produced unit every ninety seconds: real forks alternate work and
    // thinking, so the ticker also sees ticks where nothing moved.
    const current = Math.floor(t / 90_000)
    const tick = forkTick({ ...state, current }, t)
    if (tick.kind === 'stall') { stalledAt = t; break }
    if (tick.kind === 'ask') asks += 1
    state = { ...state, current, lastActivity: current, lastActivityAt: tick.lastActivityAt, lastAskedAt: tick.lastAskedAt }
  }
  check('scene D: a producing fork is never stopped', stalledAt === null, stalledAt === null ? '3h' : String(stalledAt))
  check('scene D: the ask keeps coming on a long pass', asks >= 30, String(asks))

  const frozen = { ...base, current: 5, lastActivity: 5 }
  check('scene D: a frozen fork is alive until the window', forkTick(frozen, 10 * 60_000 - 1).kind !== 'stall')
  check('scene D: a frozen fork stalls at the window', forkTick(frozen, 10 * 60_000).kind === 'stall')
  check('scene D: a late token resets the window', forkTick({ ...frozen, current: 6 }, 9 * 60_000).kind === 'activity')
}

// ── scene E: a busy fork still gets the cadence ───────────────────────────
{
  const base = { startedAt: 0, lastAskedAt: 0, checkpointMs: 8 * 60_000, checkpointEveryMs: 4 * 60_000 }
  check('scene E: a busy fork is not asked before the window', busyCheckpoint({ ...base, now: 8 * 60_000 - 1 }) === false)
  check('scene E: a busy fork is asked at the window', busyCheckpoint({ ...base, now: 8 * 60_000 }) === true)
  check('scene E: the ask repeats only after its interval', busyCheckpoint({ ...base, now: 11 * 60_000, lastAskedAt: 8 * 60_000 }) === false)
  check('scene E: a long busy pass keeps asking', busyCheckpoint({ ...base, now: 30 * 60_000, lastAskedAt: 26 * 60_000 }) === true)
}

// ── scene F: the first ask is due at the lead-in, not the repeat interval ─
{
  // The probe compresses the lead-in to seconds and leaves the repeat interval
  // at minutes; a first ask paced by the interval never arrives inside the probe.
  const base = { startedAt: 0, lastAskedAt: 0, checkpointMs: 6_000, checkpointEveryMs: 4 * 60_000 }
  check('scene F: a short lead-in stays silent before its window', busyCheckpoint({ ...base, now: 5_999 }) === false)
  check('scene F: a short lead-in asks at its window', busyCheckpoint({ ...base, now: 6_000 }) === true)
  check('scene F: after the first ask the repeat interval rules', busyCheckpoint({ ...base, now: 7_000, lastAskedAt: 6_000 }) === false)
}

// ── scene G: the receipt names no child, the roster supplies the address ──
{
  const world = await makeWorld('g', { childIdInReceipt: false, roster: true })
  const watch = watchNotes(world.channel)
  try {
    world.channel.compact()
    check('scene G: the roster address receives the ask', await settled(() => world.record.steers.length > 0, { stepMs: 5 }), JSON.stringify(world.record.steers.map(entry => entry.id)))
    check('scene G: the ask names the rostered child', world.record.steers[0]?.id === 'child-g', String(world.record.steers[0]?.id))
    check('scene G: the row names the checkpoint', await settled(() => watch.notes.has('checkpoint'), { stepMs: 4 }), [...watch.notes].join(','))
    world.fork.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'RP_DONE g' }] })
    check('scene G: the cycle still runs the compaction', await settled(() => world.record.compactions === 1))
  } finally {
    watch.stop()
    world.gate.resolve()
    world.fork.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'RP_DONE g' }] })
    await world.close()
  }
}

// ── scene H: no receipt, no roster — the cycle says so instead of hiding ──
{
  const world = await makeWorld('h', { childIdInReceipt: false })
  try {
    world.channel.compact()
    check('scene H: the cycle reaches its stage', await settled(() => world.channel.manualCompactionStage?.phase === 'restruct-plan'))
    check('scene H: no ask without an address', world.record.steers.length === 0, String(world.record.steers.length))
    check('scene H: the missing address is reported', await settled(
      () => world.channel.notifications.some(item => item.text.includes('без id ребёнка')),
      { stepMs: 10 },
    ), world.channel.notifications.map(item => item.text).join(' | '))
  } finally {
    world.gate.resolve()
    world.fork.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'RP_DONE h' }] })
    await world.close()
  }
}

rmSync(root, { recursive: true, force: true })
console.log(failed === 0 ? 'compact-rp checkpoint OK' : `compact-rp checkpoint FAILED (${failed})`)
process.exit(failed === 0 ? 0 : 1)
