/**
 * `/fork "<name>"`: a named fork copies a stored session, leaves the source log
 * byte-identical, and the copy resumes.
 * Run: node --import tsx/esm scripts/verify-fork-named.ts
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type AgentHandle } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as JsonlSessionPersistenceModule from '@deepseek-ai/dsh-session-persistence-jsonl'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { stringWidth } from '../src/ink/stringWidth.js'

const JsonlSessionPersistence = 'default' in JsonlSessionPersistenceModule ? JsonlSessionPersistenceModule.default : JsonlSessionPersistenceModule

const root = mkdtempSync(join(tmpdir(), 'dsh-tui-named-fork-'))
// The mount registry, prefs and the session store all resolve against HOME, so
// it has to be swapped before any of this package's modules are imported.
process.env.HOME = root
process.env.USERPROFILE = root
process.env.DSH_HOME = join(root, 'home')
process.env.DSH_TUI_LANG = 'en'
const { createFreshAgent } = await import('../src/dsh-adapter/fresh-agent.js')
const { concreteService } = await import('../src/dsh-adapter/host-access.js')
const { createChannel } = await import('../src/dsh-adapter/channel.js')
const { createForkSessionAction } = await import('../src/dsh-adapter/channel/session-fork.js')

const ctx = new Context()
const handles: AgentHandle[] = []
try {
  for (const plugin of [LlmRuntime, SessionStore, SessionProjectionRegistry, SystemPrompt, ToolRuntime, NativeToolExecutor, AgentRegistry]) await ctx.plugin(plugin)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  const persistence = concreteService(ctx.sessionPersistence)
  const artifact = (session: Session): string => persistence.locate(session.header).path
  const stored = async (session: Session) => {
    const reader = await persistence.open(session.id, 'read')
    try { return (await reader.read()).events } finally { await reader.close() }
  }

  const source = await createFreshAgent(ctx, ctx.agents, {
    sessionId: SessionId('named-fork-source'),
    meta: { cwd: root },
    agentOptions: { provider: 'scripted', model: 'scripted' },
  })
  handles.push(source)
  const session = source.agent.session
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'named prompt' }] }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({ source: { provider: 'scripted', model: 'scripted' }, content: [{ type: 'text', text: 'saved reply' }] }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  session.append('session/title', { title: 'Named fork source', messageSeqs: [], source: { kind: 'user' } })
  await ctx.sessions.flush(session)

  const sourceArtifact = artifact(session)
  const sourceId = String(session.id)
  const before = createHash('sha256').update(readFileSync(sourceArtifact)).digest('hex')
  const beforeStat = statSync(sourceArtifact)

  const current = await createFreshAgent(ctx, ctx.agents, {
    sessionId: SessionId('named-fork-current'),
    meta: { cwd: root },
    agentOptions: { provider: 'scripted', model: 'scripted' },
  })
  handles.push(current)

  const children: AgentHandle[] = []
  const notices: string[] = []
  const fork = createForkSessionAction(
    ctx,
    { working: false, cwd: root, provider: 'scripted', model: 'scripted', sessionTitle: 'current' },
    {
      owner: { current: () => true },
      settleCompaction: async () => {},
      notify: text => { notices.push(text) },
      source: () => current.agent.session,
      createDetachedHandle: async create => {
        const handle = await create()
        children.push(handle)
        return { handle, release: async () => {} }
      },
      // This harness has no window to switch, so the action must fall back to
      // the entry command — the branch that keeps a copy reachable when the
      // mount refuses.
      adopt: async () => ({ ok: false }),
      listSessions: async () => [{
        id: sourceId,
        kind: { kind: 'root' as const },
        title: { text: 'Named fork source', source: 'renamed' as const },
        cwd: root,
        createdAt: 0,
        updatedAt: 0,
        bytes: beforeStat.size,
        hasPrompt: true,
        agentPreset: undefined,
        model: undefined,
        label: undefined,
      }],
    },
  )

  // A launcher that names itself decides the entry command, so the printed
  // line can actually be pasted: the removed `dsh --config` form died with
  // "profile is required" and left the copy unreachable.
  process.env.DSH_LAUNCHER = 'ds'
  assert.equal(await fork('"Named fork source"'), true, 'the named /fork completes')
  assert.equal(children.length, 1, 'and creates exactly one child')
  assert.equal(notices.length, 1, 'and speaks once')
  assert.equal(createHash('sha256').update(readFileSync(sourceArtifact)).digest('hex'), before, 'the source log is byte-identical')
  assert.equal(statSync(sourceArtifact).mtimeMs, beforeStat.mtimeMs, 'and its mtime is untouched')

  const child = children[0]!
  await ctx.sessions.flush(child.agent.session)
  const childId = child.agent.session.id
  // The toast is one row: a second line is dropped before it reaches the eye, so
  // the report must say what to run on a single line that fits 80 columns.
  assert.ok(!notices[0]!.includes('\n'), 'the report is one line')
  assert.ok(stringWidth(notices[0]!) <= 77, `the report fits 80 columns (got ${stringWidth(notices[0]!)} cells)`)
  assert.ok(
    notices[0]!.includes(`ds -r ${String(childId)}`),
    'the notice prints the launcher command that enters the copy',
  )
  assert.equal(child.agent.session.header.parentSession, sourceId, 'the child records the NAMED source as its parent')
  assert.equal(child.agent.session.header.isSeeded, true, 'and marks itself seeded')
  assert.ok(
    (await stored(child.agent.session)).some(event => event.type === 'user/message' && JSON.stringify(event.data).includes('named prompt')),
    'the child holds the named source conversation',
  )

  await child.dispose()
  const resumed = await ctx.agents.resume({ resumeSessionId: childId })
  handles.push(resumed)
  assert.ok(
    (await stored(resumed.agent.session)).some(event => event.type === 'user/message' && JSON.stringify(event.data).includes('named prompt')),
    'and the child resumes with that history',
  )

  // The port, not just the action: `/fork "<name>"` as the channel serves it,
  // with the real catalog and the real detached-handle path.
  const listed = new Set((await ctx.sessionPersistence.list()).map(row => String(row.header.id)))
  const channel = createChannel(ctx, current.agent, { handle: current, cwd: root, provider: 'scripted', model: 'scripted', activity: false })
  try {
    // The catalog titles a session from this install's index, which a fixture
    // store never builds — so the port is exercised by id. Title resolution has
    // its own coverage in `verify-fork-source`.
    assert.equal(await channel.forkSession(sourceId), true, 'the channel port forks a stored session by id')
  } finally { channel.releaseContributions() }
  const rows = await ctx.sessionPersistence.list()
  const added = rows.map(row => String(row.header.id)).filter(id => !listed.has(id))
  assert.equal(added.length, 1, 'and creates exactly one session')
  assert.equal(String(rows.find(row => String(row.header.id) === added[0])?.header.parentSession), sourceId, 'whose parent is the named source')
  assert.equal(createHash('sha256').update(readFileSync(sourceArtifact)).digest('hex'), before, 'and the source is still byte-identical')

  // Two stored sessions answering the same name: `/fork` decides on its own.
  const twin = await createFreshAgent(ctx, ctx.agents, {
    sessionId: SessionId('named-fork-twin'),
    meta: { cwd: root },
    agentOptions: { provider: 'scripted', model: 'scripted' },
  })
  handles.push(twin)
  const twinSession = twin.agent.session
  twinSession.append('turn/start', { turn: 1 })
  twinSession.append('step/start', { turn: 1, step: 1 })
  twinSession.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'twin prompt' }] }), { surfaceOp: 'append' })
  twinSession.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({ source: { provider: 'scripted', model: 'scripted' }, content: [{ type: 'text', text: 'twin reply' }] }),
  }, { surfaceOp: 'append' })
  twinSession.append('step/end', { turn: 1, step: 1 })
  twinSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  twinSession.append('session/title', { title: 'Named fork source', messageSeqs: [], source: { kind: 'user' } })
  await ctx.sessions.flush(twinSession)
  const twinId = String(twinSession.id)

  const listedRow = (id: string, text: string, updatedAt: number, createdAt: number) => ({
    id,
    kind: { kind: 'root' as const },
    title: { text, source: 'renamed' as const },
    cwd: root,
    createdAt,
    updatedAt,
    bytes: 0,
    hasPrompt: true,
    agentPreset: undefined,
    model: undefined,
    label: undefined,
  })

  const twinNotices: string[] = []
  const twinChildren: AgentHandle[] = []
  const forkTwin = createForkSessionAction(
    ctx,
    { working: false, cwd: root, provider: 'scripted', model: 'scripted', sessionTitle: 'current' },
    {
      owner: { current: () => true },
      settleCompaction: async () => {},
      notify: text => { twinNotices.push(text) },
      source: () => current.agent.session,
      createDetachedHandle: async create => {
        const handle = await create()
        twinChildren.push(handle)
        return { handle, release: async () => {} }
      },
      adopt: async () => ({ ok: false }),
      listSessions: async () => [
        listedRow(sourceId, 'Named fork source', 100, 10),
        listedRow(twinId, 'Named fork source', 900, 20),
      ],
    },
  )
  assert.equal(await forkTwin('named fork source'), true, 'a shared name forks without asking the user')
  assert.equal(twinChildren.length, 1, 'exactly one copy')
  await ctx.sessions.flush(twinChildren[0]!.agent.session)
  assert.equal(twinChildren[0]!.agent.session.header.parentSession, twinId, 'the freshest session with that name is the one copied')
  assert.ok(!twinNotices[0]!.includes('\n'), 'the report stays one line')
  assert.ok(stringWidth(twinNotices[0]!) <= 77, `and fits 80 columns (got ${stringWidth(twinNotices[0]!)} cells)`)
  assert.ok(
    twinNotices[0]!.includes(`ds -r ${String(twinChildren[0]!.agent.session.id)}`),
    'and carries the command that enters the copy',
  )

  // A name read from a half-listed catalog is not a name: the twin it beats may
  // simply not be read yet, so the command waits instead of guessing.
  const { t } = await import('../src/i18n.js')
  const incompleteNotices: string[] = []
  const partial = [listedRow(twinId, 'Named fork source', 900, 20)]
  const forkPartial = createForkSessionAction(
    ctx,
    { working: false, cwd: root, provider: 'scripted', model: 'scripted', sessionTitle: 'current' },
    {
      owner: { current: () => true },
      settleCompaction: async () => {},
      notify: text => { incompleteNotices.push(text) },
      source: () => current.agent.session,
      createDetachedHandle: async create => ({ handle: await create(), release: async () => {} }),
      adopt: async () => ({ ok: false }),
      listTimeoutMs: 20,
      listSessions: (_onEnriched, onPartial) => {
        onPartial?.(partial)
        return new Promise(resolve => setTimeout(() => resolve([...partial, listedRow(sourceId, 'Named fork source', 100, 10)]), 150))
      },
    },
  )
  assert.equal(await forkPartial('named fork source'), false, 'a name is not resolved from a partially read catalog')
  assert.equal(incompleteNotices[0], t('fork-session-incomplete'), 'and the user is told to retry rather than given a guess')

  // A command wider than the prompt row is not printed half-cut: the in-TUI
  // entry says the same thing in 28 cells, and a truncated command reads as a
  // broken fork — the incident this gate exists for.
  delete process.env.DSH_LAUNCHER
  const checkedOut = process.env.DSH_INSTALL_DIR
  process.env.DSH_INSTALL_DIR = '/Users/x/.dsh/runtime/releases/r1/packages/fs/x/node_modules/@deepseek-ai/dsh'
  const managedNotices: string[] = []
  const managedChildren: AgentHandle[] = []
  const forkManaged = createForkSessionAction(
    ctx,
    { working: false, cwd: root, provider: 'scripted', model: 'scripted', sessionTitle: 'current' },
    {
      owner: { current: () => true },
      settleCompaction: async () => {},
      notify: text => { managedNotices.push(text) },
      source: () => current.agent.session,
      createDetachedHandle: async create => {
        const handle = await create()
        managedChildren.push(handle)
        return { handle, release: async () => {} }
      },
      adopt: async () => ({ ok: false }),
      listSessions: async () => [listedRow(sourceId, 'Named fork source', 100, 10)],
    },
  )
  assert.equal(await forkManaged('named fork source'), true, 'a fork still happens without a launcher name')
  await ctx.sessions.flush(managedChildren[0]!.agent.session)
  const managedId = String(managedChildren[0]!.agent.session.id)
  assert.equal(
    managedNotices[0],
    `forked · /resume ${managedId}`,
    'and the report falls back to the in-TUI entry rather than a command cut by the row',
  )
  assert.ok(stringWidth(managedNotices[0]!) <= 77, `the fallback fits 80 columns (got ${stringWidth(managedNotices[0]!)} cells)`)
  if (checkedOut === undefined) delete process.env.DSH_INSTALL_DIR
  else process.env.DSH_INSTALL_DIR = checkedOut

  assert.equal(await fork(''), false, 'an empty name forks nothing')
  assert.equal(await fork('no such session'), false, 'an unknown name forks nothing')
  console.log('PASS /fork "<name>": copies a stored session without touching it, and the copy resumes')
} finally {
  for (const handle of handles) await handle.dispose()
  await ctx.fiber.dispose()
  rmSync(root, { recursive: true, force: true })
}
