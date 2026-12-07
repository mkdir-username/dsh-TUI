/**
 * Real-cycle regression for the post-compact wake: a completion notice that a
 * producer delivers with `inject` (no wake latch) while the manual `/compact`
 * cycle owns the agent stays stranded after the cycle unless the watchdog
 * picks it up.
 *
 * Two passes over the same real channel, real agent loop and real maintenance
 * phases: the control pass runs without the watchdog and must stay silent; the
 * watchdog pass mounts dsh-completion-wake and must open exactly one turn that
 * carries the notice.
 *
 * Only the model transport, the fork provider and the compaction engine are
 * scripted. Run after build: node scripts/verify-post-compact-inject-wake.mjs
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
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

const root = mkdtempSync(join(tmpdir(), 'dsh-post-compact-wake-'))
process.env.HOME = root
process.env.USERPROFILE = root
process.env.DSH_HOME = join(root, 'home')
const { createChannel } = await import('../lib/types/dsh-adapter/channel.js')

const WATCHDOG = process.env.COMPLETION_WAKE_PLUGIN
  ?? '/Users/username/.claude/dotfiles/dsh/plugins/dsh-completion-wake/lib/index.js'

let failed = 0
function check(name, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}

const notice = (suffix) => createUserMessage({
  content: [{ type: 'text', text: `job bash-${suffix} finished (exit code: 0)` }],
  source: { kind: 'tool-jobs', form: 'notice', summary: `bash-${suffix} finished` },
})

/** One full cycle; `watchdog` decides whether the plugin is mounted. */
async function runCycle({ watchdog, suffix }) {
  const requests = []
  class ScriptedAdapter extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model } }
    async *stream(options) {
      requests.push(options.messages)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'handled' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'handled' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  const forkStarted = Promise.withResolvers()
  const forkResult = Promise.withResolvers()
  const compactionStarted = Promise.withResolvers()
  const compactionGate = Promise.withResolvers()
  const subagents = {
    getProvider: name => name === 'fork' ? { name } : undefined,
    startActivation() {
      forkStarted.resolve()
      return { result: forkResult.promise }
    },
  }
  const compaction = {
    async compactNow(context) {
      return context.runMaintenance(async () => {
        compactionStarted.resolve()
        await compactionGate.promise
        return { shadowedSeqs: [] }
      })
    },
  }

  const ctx = new Context()
  let channel
  try {
    for (const plugin of [LlmRuntime, SessionStore, SessionProjectionRegistry, SystemPrompt, ToolRuntime, NativeToolExecutor, AgentRegistry]) {
      await ctx.plugin(plugin)
    }
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, `sessions-${suffix}`) })
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.llm.registerAdapter(['scripted'], new ScriptedAdapter())
    ctx.provide('subagents', subagents)
    ctx.provide('compaction', compaction)
    if (watchdog) {
      const plugin = await import(pathToFileURL(WATCHDOG).href)
      await ctx.plugin(plugin, { journal: false, graceMs: 30 })
    }

    const handle = await ctx.agents.create({
      sessionId: `post-compact-${suffix}`, cwd: root,
      agentOptions: { provider: 'scripted', model: 'scripted' },
    })
    channel = createChannel(ctx, handle.agent, {
      handle, cwd: root, provider: 'scripted', model: 'scripted', activity: false,
    })
    await settled(() => !channel.working)

    channel.compact()
    const forkSeen = await Promise.race([
      forkStarted.promise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 3000)),
    ])
    check(`[${suffix}] the restruct-plan fork started`, forkSeen)
    check(`[${suffix}] the agent is idle while the cycle owns it`, handle.agent.status === 'idle')

    // `inject` — the delivery that never latches a wake (tool-jobs injects this
    // way when the owner is busy or its wake budget is spent).
    const stranded = notice(suffix)
    handle.agent.inject(stranded)
    await new Promise(resolve => setTimeout(resolve, 120))
    check(`[${suffix}] no turn during the cycle`, requests.length === 0, String(requests.length))
    check(`[${suffix}] the notice waits in the inbox`, handle.agent.inbox.hasPending, `turn=${handle.agent.inbox.nextTurn.length} step=${handle.agent.inbox.nextStep.length}`)

    forkResult.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'RP_DONE wake' }] })
    const compactionSeen = await Promise.race([
      compactionStarted.promise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 3000)),
    ])
    check(`[${suffix}] the compaction ran inside the held phase`, compactionSeen)
    compactionGate.resolve()

    const woke = await settled(() => requests.length === 1, { timeoutMs: 3000 })
    if (watchdog) {
      check(`[${suffix}] one turn opens after the cycle`, woke, String(requests.length))
      check(`[${suffix}] the notice reached the model`, JSON.stringify(requests[0] ?? []).includes(`bash-${suffix} finished`))
      check(`[${suffix}] the inbox was drained`, handle.agent.inbox.hasPending === false, String(handle.agent.inbox.nextStep.length))
      await new Promise(resolve => setTimeout(resolve, 400))
      check(`[${suffix}] no second turn`, requests.length === 1, String(requests.length))
    } else {
      check(`[${suffix}] control: no turn after the cycle`, woke === false, String(requests.length))
      check(`[${suffix}] control: the notice is still pending`, handle.agent.inbox.hasPending === true)
    }
    await settled(() => !channel.working, { timeoutMs: 3000 })
  } finally {
    forkResult.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'RP_DONE teardown' }] })
    compactionGate.resolve()
    channel?.releaseContributions()
    await ctx.fiber.dispose()
  }
}

try {
  await runCycle({ watchdog: false, suffix: 'control' })
  if (!existsSync(WATCHDOG)) {
    check('watchdog plugin present', false, WATCHDOG)
  } else {
    await runCycle({ watchdog: true, suffix: 'watchdog' })
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(failed === 0 ? 'post-compact inject wake OK' : `post-compact inject wake FAILED (${failed})`)
process.exit(failed === 0 ? 0 : 1)
