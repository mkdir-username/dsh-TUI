/**
 * A poisoned drift row must not refuse resume: the disk door heals the log
 * before the core read. Real resume action, binding and ledger; the agents
 * factory is a double whose resume() runs the REAL v4 source admission over
 * the located log, exactly where the core would refuse it.
 * Harness copied verbatim from verify-resume-reservation.ts:8-96 with deltas.
 * Run: node --import tsx/esm scripts/verify-drift-selfheal-resume.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

const home = mkdtempSync(join(tmpdir(), 'dsh-tui-resume-reservation-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSH_HOME = join(home, 'dsh')
process.env.DSH_TUI_LANG = 'en'

const [
  { Context },
  { createSessionResumeActions },
  { createChannelBinding, dshChannelBinding },
  { createChannelOwner },
  { createDshSession },
  { clearOwnMounts, occupancyOf, ownMounts, publishMounts, readSessionOwners },
  { readLogLines },
  { restoreReleasedV4Artifact },
] = await Promise.all([
  import('@deepseek-ai/cordis'),
  import('../src/dsh-adapter/channel/session-resume.js'),
  import('../src/dsh-adapter/channel/binding.js'),
  import('../src/dsh-adapter/channel/owner.js'),
  import('../src/dsh-adapter/backend/session.js'),
  import('../src/sessionMounts.js'),
  import('../src/dsh-adapter/compat/sessionLog.js'),
  import('@deepseek-ai/dsh-session-format-v3-to-v4'),
])

type Deps = Parameters<typeof createSessionResumeActions>[3]
type Hooks = {
  veto?: Deps['sessionSwitchVetoed']
  compact?: Deps['settleCompaction']
  lookup?: () => ReturnType<Deps['binding']['capture']>['agent'] | undefined
  current?: Deps['binding']['isCurrent']
  open?: () => Promise<void>
}
const targetId = 'resume-target'
const fail = () => { throw new Error('injected preflight failure') }

const logDir = join(process.env.DSH_HOME!, 'sessions', 'ws', targetId)
mkdirSync(logDir, { recursive: true })
const log = join(logDir, 'session.v4.jsonl.zstd')
const driftRow = {
  type: 'agent/inbox/spliced', seq: 0, time: 1796490000000,
  data: {
    target: 'next-step', start: 0, removedCount: 0,
    inserted: [{
      id: 'm1', role: 'user',
      content: [{ type: 'text', text: '## Release drift — MUST\n\nbooted a; current b.' }],
    }],
  },
}
writeFileSync(log, zstdCompressSync(Buffer.from(JSON.stringify(driftRow) + '\n')))
writeFileSync(join(logDir, 'session.lock'), '')

function fixture(hooks: Hooks = {}) {
  const ctx = new Context()
  const owner = createChannelOwner()
  const makeAgent = (id: string) => ({
    id, status: 'idle', options: {},
    session: { id, seq: 0, events: [], header: { cwd: home, createdAt: 0 } },
    followup() {}, steer() {}, cancel() {}, inbox: { remove: () => true },
    ctx: { on: () => () => undefined },
  })
  const source = makeAgent('resume-source')
  const target = makeAgent(targetId)
  let opens = 0
  let adoptedLive = 0
  const sourceHandle = { agent: source, async dispose() {} }
  const binding = dshChannelBinding(createChannelBinding(createDshSession(ctx, { agent: source as never, handle: sourceHandle as never }), owner))
  if (hooks.current !== undefined) binding.isCurrent = hooks.current
  const provide = (ctx as unknown as { provide(name: string, value: unknown): void }).provide.bind(ctx)
  provide('agents', {
    get: () => hooks.lookup?.(),
    resume: async () => {
      opens += 1
      await hooks.open?.()
      const events = readLogLines(readFileSync(log)).map(line => JSON.parse(line))
      restoreReleasedV4Artifact({
        header: { version: 4, id: targetId, createdAt: 0, isSeeded: false, delegationDepth: 0 },
        events, inheritedEventCount: 0,
      }, new Set(['agent/inbox/spliced']))
      return { agent: target, dispose: async () => undefined }
    },
  })
  const state = {
    rows: [], pending: [], agentId: source.id, sessionId: source.id, cwd: home,
    displayCwd: home, provider: 'test', model: 'test', status: 'idle', emit() {},
  } as Parameters<typeof createSessionResumeActions>[1]
  const backgroundHandles: Deps['backgroundHandles'] = new Map()
  const actions = createSessionResumeActions(ctx, state, { provider: 'test', model: 'test' }, {
    owner,
    binding,
    adoptLive: async () => { adoptedLive += 1; return { ok: true } },
    backgroundHandles, rowIds: { value: 0 },
    resetProjector() {}, resetSubagents() {}, parkSubagents() {}, resetJobs() {},
    replay() {}, settleReplay() {}, describeWorkspace: () => ({}),
    refreshGitBranch() {}, bindAgent() {}, refreshCommands() {},
    refreshLoadedContext: async () => {}, refreshSkillCommands: async () => {},
    clearStagedImages() {}, resetIdeSelection() {},
    settleCompaction: hooks.compact ?? (async () => {}),
    sessionSwitchVetoed: hooks.veto ?? (async () => false),
    notify: (text: string) => { notices.push(text) }, notifySessionSwitched() {},
    runtime: { mode: 'legacy', slices: [] },
  })
  return {
    actions, binding, owner, target, source, ctx, backgroundHandles,
    get opens() { return opens }, get adoptedLive() { return adoptedLive },
    async close() { owner.dispose(); await ctx.fiber.dispose(); clearOwnMounts() },
  }
}

const notices: string[] = []
const f = fixture()
try {
  const result = await f.actions.resumeTo(targetId)
  assert.equal(result.ok, true, `resume of a poisoned log must heal and enter: ${JSON.stringify(result)}`)
  assert.ok(existsSync(log + '.bak-drift-repair'), 'the pre-heal log is kept')
  assert.ok(notices.some(n => /drift/i.test(n)), 'the heal is reported, not silent')
} finally { await f.close() }
console.log('verify-drift-selfheal-resume: ok')
