/**
 * Detached /fork -> cold JSONL read -> real Agent resume, including a nested fork.
 * Uses the installed V4 Session/Agent/JSONL services and the real channel action.
 * Closed no-op turns and delivery watermarks exercise persistence admission;
 * no model transport, credentials, network, or user-profile state is used.
 * Adapted from the regression shared in issue #1271 (jackie-cqz/dsh-TUI f4c82970).
 * Run: node --import tsx/esm scripts/verify-fork-resume.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context as ContextType } from '@deepseek-ai/cordis'
import type { Session as SessionType, SessionEvent, SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import type { ChannelState } from '../src/dsh-adapter/channel.js'

const root = mkdtempSync(join(tmpdir(), 'dsh-tui-fork-resume-'))
const sessionsRoot = join(root, 'sessions')
process.env.HOME = root
process.env.USERPROFILE = root
process.env.DSH_HOME = join(root, 'home')
process.env.DSH_TUI_SESSION_ROOT = sessionsRoot
process.env.DSH_TUI_LANG = 'en'

const [
  { Context },
  { default: AgentRegistry },
  { default: AgentLoop },
  { default: LlmRuntime },
  { default: SessionStore, SessionId },
  { default: SessionProjectionRegistry },
  JsonlSessionPersistenceModule,
  { default: SystemPrompt },
  { default: ToolRuntime },
  { createChannel },
] = await Promise.all([
  import('@deepseek-ai/cordis'),
  import('@deepseek-ai/dsh-agent'),
  import('@deepseek-ai/dsh-agent-loop'),
  import('@deepseek-ai/dsh-llm'),
  import('@deepseek-ai/dsh-session'),
  import('@deepseek-ai/dsh-session-projection'),
  import('@deepseek-ai/dsh-session-persistence-jsonl'),
  import('@deepseek-ai/dsh-system-prompt'),
  import('@deepseek-ai/dsh-tools'),
  import('../src/dsh-adapter/channel.js'),
])

const JsonlSessionPersistence = 'default' in JsonlSessionPersistenceModule
  ? JsonlSessionPersistenceModule.default : JsonlSessionPersistenceModule

const contexts: ContextType[] = []
const channels: ChannelState[] = []

async function runtime(): Promise<ContextType> {
  const ctx = new Context()
  contexts.push(ctx)
  for (const plugin of [LlmRuntime, SessionStore, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry]) {
    await ctx.plugin(plugin)
  }
  await ctx.plugin(JsonlSessionPersistence, { root: sessionsRoot })
  await ctx.plugin(AgentLoop, { agents: [] })
  return ctx
}

function closeTurnWithDelivery(session: SessionType, turn: number): void {
  session.append('turn/start', { turn })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  // This extension's vocabulary is accepted by the V4 format catalog even
  // though the optional upload plugin (and its TypeScript augmentation) is
  // absent. The marker names the session that originally uploaded the prefix.
  session.append('session-log-deepseek/delivery-accepted' as never, {
    sessionId: session.id,
    throughSeq: session.seq - 1,
    sessionFormatVersion: 4,
  } as never)
}

async function readCold(ctx: ContextType, id: SessionIdType) {
  const reader = await ctx.sessionPersistence.open(id, 'read')
  try {
    const read = await reader.read()
    return { ...read, header: reader.header, inheritedEventCount: reader.inheritedEventCount }
  } finally {
    await reader.close()
  }
}

async function fork(channel: ChannelState, ctx: ContextType): Promise<SessionIdType> {
  const before = new Set((await ctx.sessionPersistence.list()).map(row => row.header.id))
  assert.equal(await channel.forkSession(), true, channel.notifications.map(row => row.text).join('\n'))
  const added = (await ctx.sessionPersistence.list()).filter(row => !before.has(row.header.id))
  assert.equal(added.length, 1, 'one copy is persisted')
  const id = added[0]!.header.id
  // `/fork` ENTERS the copy: the window is bound to it and its Agent is live in
  // this process, instead of the copy being written and left for a later
  // `/resume`.
  assert.equal(String(channel.sessionId), String(id), '/fork switches the window to the copy')
  assert.equal(ctx.agents.get(id)?.session.id, id, 'the copy is mounted, not left detached')
  assert.equal(channel.working, false, 'the copy starts on an idle session')
  return id
}

function assertCopy(
  copy: Awaited<ReturnType<typeof readCold>>,
  sourceId: SessionIdType,
  inherited: readonly SessionEvent[],
  title: string,
): void {
  assert.equal(copy.header.version, 4)
  assert.equal(copy.header.parentSession, sourceId, 'the copy records its source lineage')
  assert.equal(copy.header.isSeeded, true)
  assert.equal(copy.inheritedEventCount, inherited.length, 'the inherited cut excludes the copy marker and title')
  assert.deepEqual(copy.events.slice(0, inherited.length), inherited, 'the source log is copied verbatim')
  const marker = copy.events[inherited.length]
  assert.equal(marker?.type, 'session/end-seed')
  assert.deepEqual(marker?.data, { inherited: true }, 'the final inherited marker belongs to the new Session')
  // The title is written offline before the switch and then survives the mount
  // that follows it — so it is looked up, not assumed to be the last event (a
  // mounted copy appends its own start marker after it).
  const titleEvent = copy.events.findLast(event => event.type === 'session/title')
  assert.deepEqual(titleEvent?.data, { title, messageSeqs: [], source: { kind: 'user' } }, 'the Fork title survives strict cold admission')
}

try {
  const original = await runtime()
  const route = { provider: 'fixture', model: 'fixture' }
  const handle = await original.agents.create({ sessionId: SessionId('fork-source'), meta: { cwd: root }, agentOptions: route })
  const source = handle.agent.session
  const channel = createChannel(original, handle.agent, { handle, ...route, cwd: root, activity: false })
  channels.push(channel)
  channel.renameSession('Source conversation')
  closeTurnWithDelivery(source, 1)
  await original.sessionPersistence.flush()
  const originalEvents = source.snapshotEvents()
  const originalHeader = source.header
  const copyId = await fork(channel, original)
  assert.equal(channel.agentId, copyId)
  assert.equal(channel.sessionTitle, 'Fork: Source conversation')
  // An IDLE source is released by the switch (its log is untouched, so a later
  // `/resume` reopens it); only a source with a RUNNING turn is parked. What a
  // fork must never do is append to or lose that log.
  assert.equal(original.agents.get(source.id), undefined, 'the idle source is released, not left mounted')
  assert.deepEqual(source.header, originalHeader)
  assert.deepEqual(source.snapshotEvents(), originalEvents, '/fork never appends to the source log')

  // A fresh provider cannot serve a pending in-memory copy or a decoded cache.
  // Its released V4 relationship validator must admit the inherited marker
  // still naming fork-source. Without parentSession, this exact read fails.
  // The copy is MOUNTED by the switch, so it is read through a cold reader —
  // re-resuming a log this process already drives is what the mount ledger
  // exists to refuse.
  const reopened = await runtime()
  const copy = await readCold(reopened, copyId)
  assertCopy(copy, source.id, originalEvents, 'Fork: Source conversation')
  assert.deepEqual((await readCold(reopened, source.id)).events, originalEvents)

  // The copy is a live session: the next turn closes on it and a nested fork is
  // cut from ITS log, asked for MID-TURN — the copy must keep that open turn,
  // and the nested copy must inherit only the closed prefix.
  const mounted = original.agents.get(copyId)
  assert.ok(mounted !== undefined, 'the copy is a live Agent')
  closeTurnWithDelivery(mounted.session, 2)
  await original.sessionPersistence.flush()
  const nestedSeed = mounted.session.snapshotEvents()
  mounted.session.append('turn/start', { turn: 99 })
  const nestedId = await fork(channel, original)
  assert.equal(String(channel.agentId), String(nestedId))
  assert.equal(mounted.session.snapshotEvents().length, nestedSeed.length + 1, 'the source keeps its own open turn')

  const nested = await readCold(reopened, nestedId)
  assertCopy(nested, copyId, nestedSeed, 'Fork: Fork: Source conversation')
  const deliveries = nested.events.filter(event => event.type === 'session-log-deepseek/delivery-accepted')
  assert.deepEqual(deliveries.map(event => (event.data as { sessionId: string }).sessionId), [source.id, copyId])
  assert.ok(deliveries.every(event => event.seq < nested.inheritedEventCount), 'both ancestor delivery markers belong to the inherited prefix')
  console.log('PASS /fork enters the copy: switch, mid-turn cut, V4 cold read, exact seed, lineage, titles and a nested fork')
} finally {
  for (const channel of channels) channel.releaseContributions()
  for (const ctx of contexts.reverse()) await ctx.fiber.dispose()
  rmSync(root, { recursive: true, force: true })
}
