/**
 * Headless regression for a queued /compact: typed mid-turn the command is
 * accepted (never refused), waits for the running turn, parks the lines typed
 * after it, and hands them over only after the compaction.
 *
 * Only the model transport, the fork provider and the compaction engine are
 * scripted; the agent loop, inbox, maintenance phases and the channel are real.
 *
 * Run after build: node scripts/verify-compact-queued.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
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

const root = mkdtempSync(join(tmpdir(), 'dsh-tui-compact-queued-'))
process.env.HOME = root
process.env.USERPROFILE = root
process.env.DSH_HOME = join(root, 'home')
const { createChannel } = await import('../lib/types/dsh-adapter/channel.js')

let failed = 0
function check(name, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}

/** One JSON snapshot per model request; `gates[i]` holds request i open. */
const requests = []
const gates = []
class ScriptedAdapter extends LlmAdapter {
  async resolveModel(provider, model) { return { provider, id: model, name: model } }
  async *stream(options) {
    const index = requests.length
    requests.push(JSON.stringify(options.messages))
    const gate = gates[index]
    if (gate !== undefined) await gate.promise
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'handled' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'handled' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const forkStarted = Promise.withResolvers()
/** One deferred per activation: scenario D cancels a second fork. */
const forkResults = []
let forkCalls = 0
const compactionStarted = Promise.withResolvers()
const compactionGate = Promise.withResolvers()
let forkPrompt
let compactionCalls = 0

const subagents = {
  getProvider: name => name === 'fork' ? { name } : undefined,
  startActivation(spec) {
    forkPrompt = spec.request.prompt[0].text
    forkCalls += 1
    const result = Promise.withResolvers()
    forkResults.push(result)
    forkStarted.resolve()
    return { result: result.promise }
  },
}
const compaction = {
  async compactNow() {
    compactionCalls += 1
    compactionStarted.resolve()
    await compactionGate.promise
    return { shadowedSeqs: [] }
  },
}

const ctx = new Context()
let channel
try {
  for (const plugin of [LlmRuntime, SessionStore, SessionProjectionRegistry, SystemPrompt, ToolRuntime, NativeToolExecutor, AgentRegistry]) {
    await ctx.plugin(plugin)
  }
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions') })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['scripted'], new ScriptedAdapter())
  ctx.provide('subagents', subagents)
  ctx.provide('compaction', compaction)

  // The Stop-hook bridge shape (dsh-hooks-claude-code): a listener mounted
  // before the channel steers the controller's verdict at the turn boundary.
  let steerNext = true
  let agent
  const controllerMessage = createUserMessage({
    content: [{ type: 'text', text: 'controller: keep going, next step' }],
    source: { kind: 'hooks-claude-code' },
  })
  ctx.on('agent/turn-stopping', () => {
    if (!steerNext || agent === undefined) return
    steerNext = false
    agent.steer(controllerMessage)
  })

  const handle = await ctx.agents.create({
    sessionId: 'compact-queued', cwd: root, agentOptions: { provider: 'scripted', model: 'scripted' },
  })
  agent = handle.agent
  channel = createChannel(ctx, handle.agent, { handle, cwd: root, provider: 'scripted', model: 'scripted', activity: false })
  await settled(() => !channel.working)

  // ── A: a mid-turn /compact is queued, not refused ───────────────────────
  gates[0] = Promise.withResolvers()
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'human: a long turn' }],
    source: { kind: 'user' },
  }))
  check('the turn is running', await settled(() => channel.working && requests.length === 1), String(requests.length))

  channel.compact()
  check('the command is queued, not refused', channel.manualCompactionStage?.phase === 'wait-idle', JSON.stringify(channel.manualCompactionStage))
  check('no restruct-plan fork before the turn ends', forkPrompt === undefined, String(forkPrompt))
  channel.compact()
  check('a second /compact says it is already running', channel.notifications.some(item => item.text.includes('уже выполняется')), '')

  channel.submit('queued line')
  check('the typed line parks in the compact hold', channel.pending.some(item => item.heldCompact === true), '')
  check('the parked line did not reach the running turn', requests.length === 1, String(requests.length))

  // ── C: a machine wake between the boundary and the cycle opens no turn ──
  let injectedAtBoundary = false
  ctx.on('session/event', (session, event) => {
    if (injectedAtBoundary || event.type !== 'turn/end') return
    injectedAtBoundary = true
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'job notice at the boundary' }],
      source: { kind: 'tool-jobs', form: 'notice', summary: 'job' },
    }))
  })

  gates[0].resolve()
  check('the turn ends and the fork starts', await settled(() => forkPrompt !== undefined, { timeoutMs: 8000 }), '')
  check('the fork runs after the turn, not in it', requests.length === 1, String(requests.length))
  check('the fork got the restruct-plan prompt', (forkPrompt ?? '').includes('restruct-plan'), '')
  check('the row shows the restruct-plan stage', channel.manualCompactionStage?.phase === 'restruct-plan', JSON.stringify(channel.manualCompactionStage))

  forkResults[0].resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'RP_DONE compact-queued' }] })
  check('the compaction runs after the fork', await settled(() => compactionCalls === 1, { timeoutMs: 8000 }), String(compactionCalls))
  check('the compaction opens no turn', requests.length === 1, String(requests.length))
  check('the controller remark did not extend the turn', requests.length === 1, String(requests.length))
  check('the fork prompt carries the controller remark', (forkPrompt ?? '').includes('controller: keep going'), '')
  check('the boundary wake was stashed', agent.inbox.hasPending === false, String(agent.inbox.hasPending))

  compactionGate.resolve()
  check('the cycle hands its queue to the compacted session',
    await settled(() => requests.slice(1).some(text => text.includes('controller: keep going'))
      && requests.slice(1).some(text => text.includes('queued line')), { timeoutMs: 12000 }),
    String(requests.length))
  check('the controller remark opens the first turn after the cycle',
    (requests[1] ?? '').includes('controller: keep going'), '')
  check('the queued line reached the model',
    requests.slice(1).some(text => text.includes('queued line')), '')
  check('the hold is released', channel.pending.filter(item => item.heldCompact === true).length === 0, String(channel.pending.length))
  check('the turn settles', await settled(() => !channel.working), '')

  // ── D: cancelling the cycle keeps the remark without starting work ─────
  steerNext = true
  const cancelStart = requests.length
  const cancelGate = Promise.withResolvers()
  gates[cancelStart] = cancelGate
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'human: another turn' }],
    source: { kind: 'user' },
  }))
  check('the cancel turn is running', await settled(() => channel.working && requests.length === cancelStart + 1, { timeoutMs: 8000 }), String(requests.length))
  channel.compact()
  cancelGate.resolve()
  check('the second cycle reaches the fork', await settled(() => forkCalls === 2, { timeoutMs: 8000 }), String(forkCalls))
  channel.cancelCompact()
  check('the remark is back in the inbox', await settled(() => agent.inbox.nextTurn.length === 1, { timeoutMs: 8000 }), String(agent.inbox.nextTurn.length))
  check('the cancel started no work', requests.length === cancelStart + 1, String(requests.length))
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'human: wake' }],
    source: { kind: 'user' },
  }))
  check('the returned remark reaches the model',
    await settled(() => requests.slice(cancelStart + 1).some(text => text.includes('controller: keep going')), { timeoutMs: 8000 }),
    String(requests.length))
} finally {
  for (const result of forkResults) result.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'RP_DONE teardown' }] })
  compactionGate.resolve()
  for (const gate of gates) gate?.resolve?.()
  channel?.releaseContributions()
  await ctx.fiber.dispose()
  rmSync(root, { recursive: true, force: true })
}

console.log(failed === 0 ? 'compact queued OK' : `compact queued FAILED (${failed})`)
process.exit(failed === 0 ? 0 : 1)
