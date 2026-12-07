import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, mkdir, writeFile, copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from '../args.mjs'
import { manage } from '../adapters/dsh/management-plugin.mjs'
import { buildForkArtifact, latestCompletedPrefixBoundary } from '../adapters/dsh/fork.mjs'
import { records } from '../process.mjs'
import { Readable, Writable } from 'node:stream'
import { execute } from '../engine.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const launcher = join(root, 'bin', 'dsh-tui.js')
const sandbox = await mkdtemp(join(tmpdir(), 'dst-cli-suite-'))
const fixture = join(sandbox, 'dsh', 'bin.mjs')
await mkdir(join(sandbox, 'dsh'))
await copyFile(fileURLToPath(new URL('./fixtures/dsh.mjs', import.meta.url)), fixture)
await writeFile(join(sandbox, 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.0-rc.2', bin: { dsh: './bin.mjs' }, type: 'module' }))
after(() => rm(sandbox, { recursive: true, force: true, maxRetries: 3 }))

async function run(args, input = '', env = {}) {
  const child = spawn(process.execPath, [launcher, ...args], {
    cwd: root, env: { ...process.env, DSH_TUI_CLI_DSH_BIN: fixture, DSH_HOME: join(sandbox, 'home'), HOME: sandbox, USERPROFILE: sandbox, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.on('error', () => {})
  child.stdin.end(input)
  let stdout = '', stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const exit = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', code => resolve(code)) })
  return { exit, stdout, stderr }
}

function context(services) { return { get: key => services[key] } }

test('grammar keeps literal words and rejects accidental unused/run options', () => {
  assert.equal(parse(['-p', '--', '--model', 'literal']).prompt, '--model literal')
  assert.equal(parse(['run', '--cwd=.', '--timeout', '1']).timeout, 1)
  for (const args of [['run', '--bogus'], ['run', '--timeout=-1'], ['run', '--session-id'], ['run', '--continue', '--session-id=x'], ['models', 'list', '--model=x'], ['skills', '--provider=x'], ['run', '--model=x']]) assert.throws(() => parse(args), args.join(' '))
  assert.deepEqual(parse(['dsh', '--profile', 'future', '--brand-new=x']).args, ['--profile', 'future', '--brand-new=x'])
})

test('help works without a DSH installation/profile and imports no renderer', async () => {
  const result = await run(['cli', '--help'], '', { DSH_TUI_CLI_DSH_BIN: '' })
  assert.equal(result.exit, 0)
  assert.match(result.stdout, /schemaVersion: 1/u)
  assert.equal(result.stderr, '')
})

test('process round trip merges prompt/stdin literally, handles Unicode chunks', async () => {
  const result = await run(['-p', '任务 & %PATH% "测试"', '--json'], '🐋管道\r\n', { FAKE_DSH_MODE: 'split' })
  assert.equal(result.exit, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).text, '任务 & %PATH% "测试"\n\n🐋管道\r\n')
  assert.equal(result.stderr, '')
})

test('prompt never appears in DSH process argv; model overlay is structured', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'dst-test-'))
  try {
    const path = join(temporary, 'args.json')
    const result = await run(['run', 'private-task', '--provider=p', '--model=m', '--json'], '', { FAKE_DSH_ARGS: path })
    assert.equal(result.exit, 0, result.stderr)
    const args = JSON.parse(await readFile(path, 'utf8'))
    assert(!args.includes('private-task'))
    assert.equal(args.at(-1), '-')
  } finally { await rm(temporary, { recursive: true, force: true }) }
})

test('stream output is versioned and ends with a verified result', async () => {
  const result = await run(['run', 'ok', '--output-format=stream-json'])
  assert.equal(result.exit, 0)
  const events = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert(events.every(event => event.schemaVersion === 1))
  assert.equal(events.at(-1).type, 'result')
  assert.equal(events.at(-1).ok, true)
})

for (const [mode, code] of [['invalid', 4], ['partial', 4], ['missing', 4], ['after-final', 4], ['outcome-error', 4], ['nonzero', 1], ['error', 1]]) {
  test(`backend ${mode} never publishes success or retries`, async () => {
    const result = await run(['run', 'ok', '--json'], '', { FAKE_DSH_MODE: mode })
    assert.equal(result.exit, code, result.stdout + result.stderr)
    const parsed = JSON.parse(result.stdout)
    assert.equal(parsed.ok, false)
    assert(!result.stdout.includes('secret-should-not-be-reflected'))
  })
}

test('deadline kills/reaps a hanging process and reports 124', async () => {
  const result = await run(['run', 'ok', '--json', '--timeout=600'], '', { FAKE_DSH_MODE: 'hang' })
  assert.equal(result.exit, 124, result.stderr + result.stdout)
  assert.equal(JSON.parse(result.stdout).error.code, 'TIMEOUT')
})

test('management commands and continue use the separate DSH plugin protocol', async () => {
  const list = await run(['session', 'list', '--json'])
  assert.equal(list.exit, 0)
  assert.equal(JSON.parse(list.stdout).data[0].sessionId, 'existing')
  const resumed = await run(['run', '--continue', 'again', '--json'])
  assert.equal(resumed.exit, 0, resumed.stderr + resumed.stdout)
  assert.equal(JSON.parse(resumed.stdout).text, 'again')
})

test('native passthrough retains argv/exit code and never bootstraps TUI', async () => {
  const result = await run(['dsh', 'echo', 'spaces and 中文', '--new-flag=%x%'], '', { FAKE_EXIT: '7' })
  assert.equal(result.exit, 7)
  assert.deepEqual(JSON.parse(result.stdout), ['spaces and 中文', '--new-flag=%x%'])
})

test('session list/read/export delegate to public services', async () => {
  const snapshot = { session: { id: 's', cwd: 'here', createdAt: 1 }, events: [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'answer' }] } } }] }
  const ctx = context({ sessionQuery: {
    listSessions: async () => [{ header: snapshot.session, persisted: true, live: false }],
    readSession: async () => snapshot, readSurface: async () => snapshot,
  } })
  assert.equal((await manage(ctx, { kind: 'session', action: 'list', cwd: 'here' }))[0].sessionId, 's')
  assert.equal(await manage(ctx, { kind: 'session', action: 'show', sessionId: 's' }), snapshot)
  assert.match(await manage(ctx, { kind: 'session', action: 'export', sessionId: 's' }), /answer/u)
  assert.equal((await manage(ctx, { kind: 'session', action: 'continue', cwd: 'here' })).sessionId, 's')
  snapshot.session.agentPreset = 'standard'
  await assert.rejects(manage(ctx, { kind: 'session', action: 'continue', cwd: 'here' }), /No compatible/u)
})

test('session status and tail take one positional id and a tail limit', () => {
  assert.equal(parse(['session', 'status', 's-1']).sessionId, 's-1')
  assert.equal(parse(['session', 'tail', 's-1', '--limit', '5']).limit, 5)
  for (const args of [['session', 'status'], ['session', 'tail', 's-1', '--all'], ['session', 'show', 's-1', '--limit', '2']]) assert.throws(() => parse(args), args.join(' '))
})

test('status and tail describe one session without shipping the whole log', async () => {
  const events = [
    { seq: 0, type: 'turn/start', time: 1, data: {} },
    { seq: 1, type: 'tool/call', time: 2, data: { name: 'bash' } },
    { seq: 2, type: 'assistant/message', time: 3, data: { message: { content: [{ type: 'text', text: 'x'.repeat(600) }] } } },
    { seq: 3, type: 'turn/end', time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 4, type: 'session/title', time: 5, data: { title: 't', messageSeqs: [], source: { kind: 'user' } } },
  ]
  const ctx = context({ sessionQuery: {
    readSession: async () => ({ session: { id: 's-1', cwd: '/tmp', createdAt: 1, isSeeded: true, parentSession: 'p', delegationDepth: 0 }, inheritedEventCount: 3, events }),
    readTitleSnapshots: async ids => ids.map(sessionId => ({ sessionId, status: 'fulfilled', value: { session: { id: 's-1' }, title: { title: 'Заголовок', messageSeqs: [], source: { kind: 'user' }, eventSeq: 4, updatedAt: 5 } } })),
  } })
  const status = await manage(ctx, { kind: 'session', action: 'status', sessionId: 's-1' })
  assert.equal(status.kind, 'fork')
  assert.equal(status.title, 'Заголовок')
  assert.equal(status.working, false)
  assert.equal(status.lastEventType, 'session/title')
  assert.equal(status.lastTurnEndSeq, 3)
  assert.equal(status.eventCount, 5)
  assert.equal(status.inheritedEventCount, 3)
  assert.equal(status.ownerPid, null)
  const tail = await manage(ctx, { kind: 'session', action: 'tail', sessionId: 's-1', limit: 3 })
  assert.deepEqual(tail.rows.map(row => row.type), ['assistant/message', 'turn/end', 'session/title'])
  assert.equal(tail.cursor, 4)
  assert(tail.rows[0].text.endsWith('…'))
})

test('a session id resolves by unique prefix; ambiguity and a miss stay distinct', async () => {
  const ids = [
    '5f4b3ee1-1111-4111-8111-111111111111',
    '5f4b3ee2-2222-4222-8222-222222222222',
    'd7eb00b5-3333-4333-8333-333333333333',
  ]
  const snapshotFor = id => ({ session: { id, cwd: '/w', createdAt: 1, origin: 'root' }, events: [{ seq: 0, type: 'turn/start', time: 1, data: {} }] })
  const ctx = context({ sessionQuery: {
    listSessions: async () => ids.map(id => ({ header: { id, cwd: '/w', createdAt: 1, origin: 'root' }, persisted: true, live: false })),
    readSession: async id => {
      if (!ids.includes(id)) throw Object.assign(new Error('no such session'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      return snapshotFor(id)
    },
  } })
  const status = await manage(ctx, { kind: 'session', action: 'status', sessionId: '5f4b3ee1' })
  assert.equal(status.sessionId, ids[0])
  const tail = await manage(ctx, { kind: 'session', action: 'tail', sessionId: 'd7eb00b5' })
  assert.equal(tail.sessionId, ids[2])
  await assert.rejects(manage(ctx, { kind: 'session', action: 'status', sessionId: '5f4b3ee' }), error => error.code === 'SESSION_AMBIGUOUS')
  await assert.rejects(manage(ctx, { kind: 'session', action: 'status', sessionId: '5f4' }), error => error.code === 'SESSION_AMBIGUOUS')
  await assert.rejects(
    manage(ctx, { kind: 'session', action: 'status', sessionId: 'ffffffff' }),
    error => error.code === 'SESSION_NOT_FOUND' && /ffffffff/u.test(error.message),
  )
})

test('tail keeps the text of a user message', async () => {
  const events = [
    { seq: 0, type: 'user/message', time: 1, data: { role: 'user', content: [{ type: 'text', text: 'Починить заголовок' }] } },
    { seq: 1, type: 'assistant/message', time: 2, data: { message: { content: [{ type: 'text', text: 'Готово' }] } } },
  ]
  const ctx = context({ sessionQuery: {
    readSession: async () => ({ session: { id: 's-4', cwd: '/tmp', createdAt: 1, isSeeded: false, delegationDepth: 0 }, inheritedEventCount: 0, events }),
  } })
  const tail = await manage(ctx, { kind: 'session', action: 'tail', sessionId: 's-4' })
  assert.deepEqual(tail.rows.map(row => row.text), ['Починить заголовок', 'Готово'])
})

test('fork boundary stops at the last closed turn', () => {
  const event = (seq, type, extra = {}) => ({ seq, type, time: seq, data: {}, ...extra })
  assert.equal(latestCompletedPrefixBoundary([event(0, 'turn/start'), event(1, 'turn/end')]), 1)
  assert.equal(latestCompletedPrefixBoundary([event(0, 'turn/end'), event(1, 'step/end'), event(2, 'turn/start')]), 1)
  assert.equal(latestCompletedPrefixBoundary([event(0, 'turn/end'), event(1, 'user/message', { surfaceOp: 'append' })]), 0)
  assert.equal(latestCompletedPrefixBoundary([event(0, 'user/message')]), undefined)
  assert.equal(latestCompletedPrefixBoundary([]), undefined)
})

test('fork artifact copies the closed prefix and marks the inherited cut', () => {
  const snapshot = { session: { type: 'session', version: 4, id: 's-1', cwd: '/x', createdAt: 1, isSeeded: false, delegationDepth: 0, origin: 'subagent' }, events: [{ seq: 0, type: 'turn/end', time: 1, data: {} }] }
  const artifact = buildForkArtifact({ snapshot, childId: 'session-new', title: 'Fork: s-1', now: 5 })
  assert.equal(artifact.boundary, 0)
  assert.equal(artifact.inheritedEventCount, 1)
  assert.deepEqual(artifact.events.map(entry => `${entry.seq}:${entry.type}`), ['0:turn/end', '1:session/end-seed', '2:session/title'])
  assert.equal(artifact.header.parentSession, 's-1')
  assert.equal(artifact.header.isSeeded, true)
  assert.equal(artifact.header.createdAt, 5)
  assert.equal('origin' in artifact.header, false)
  assert.equal(buildForkArtifact({ snapshot: { ...snapshot, events: [] }, childId: 'x', title: 't', now: 1 }), undefined)
})

test('session fork writes the child through persistence and verifies it', async () => {
  const snapshot = { session: { type: 'session', version: 4, id: 's-1', cwd: '/tmp', createdAt: 1, isSeeded: false, delegationDepth: 0 }, events: [{ seq: 0, type: 'turn/end', time: 1, data: {} }] }
  const appended = []
  const created = []
  const ctx = context({
    sessionQuery: {
      readSession: async id => id === 's-1' ? snapshot : { session: { ...snapshot.session, id, parentSession: 's-1', isSeeded: true }, inheritedEventCount: 1, events: appended },
      readTitleSnapshots: async () => [],
    },
    sessionPersistence: { create: async (header, options) => {
      created.push([header, options])
      return { append: async events => { appended.push(...events) }, flush: async () => {}, close: async () => {} }
    } },
  })
  const child = await manage(ctx, { kind: 'session', action: 'fork', sessionId: 's-1' })
  assert.match(child.sessionId, /^session-/u)
  assert.equal(child.sourceSessionId, 's-1')
  assert.equal(child.boundary, 0)
  assert.equal(child.inheritedEventCount, 1)
  assert.equal(child.events, 3)
  assert.equal(child.title, 'Fork: s-1')
  assert.equal(created.length, 1)
  assert.equal(created[0][1].inheritedEventCount, 1)
  assert.deepEqual(appended.map(entry => `${entry.seq}:${entry.type}`), ['0:turn/end', '1:session/end-seed', '2:session/title'])
})

test('session fork titles the child after the source title', async () => {
  const snapshot = { session: { type: 'session', version: 4, id: 's-1', cwd: '/tmp', createdAt: 1, isSeeded: false, delegationDepth: 0 }, events: [{ seq: 0, type: 'turn/end', time: 1, data: {} }] }
  const appended = []
  const ctx = context({
    sessionQuery: {
      readSession: async id => id === 's-1' ? snapshot : { session: { ...snapshot.session, id, parentSession: 's-1', isSeeded: true }, inheritedEventCount: 1, events: appended },
      readTitleSnapshots: async ids => ids.map(sessionId => ({ sessionId, status: 'fulfilled', value: { session: { id: sessionId }, title: { title: 'Исправление заголовка', messageSeqs: [], source: { kind: 'provider' }, eventSeq: 1, updatedAt: 2 } } })),
    },
    sessionPersistence: { create: async () => ({ append: async events => { appended.push(...events) }, flush: async () => {}, close: async () => {} }) },
  })
  const child = await manage(ctx, { kind: 'session', action: 'fork', sessionId: 's-1' })
  assert.equal(child.title, 'Fork: Исправление заголовка')
})

test('session fork refuses a source without a closed turn', async () => {
  const ctx = context({
    sessionQuery: {
      readSession: async () => ({ session: { id: 's-2', cwd: '/tmp', createdAt: 1, isSeeded: false, delegationDepth: 0 }, inheritedEventCount: 0, events: [{ seq: 0, type: 'user/message', time: 1, data: {} }] }),
      readTitleSnapshots: async () => [],
    },
    sessionPersistence: { create: async () => { throw new Error('must not write') } },
  })
  await assert.rejects(manage(ctx, { kind: 'session', action: 'fork', sessionId: 's-2' }), /no completed turn/u)
})

/**
 * Point the data dir the CLI derives from the home directory at a sandbox.
 * `os.homedir()` reads HOME on POSIX and USERPROFILE on Windows, so both
 * spellings move; returns the undo.
 */
const useHome = home => {
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = home
  process.env.USERPROFILE = home
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('list marks root, fork and the live owner; titles only on request', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dst-home-'))
  await mkdir(join(home, '.dsh-tui'), { recursive: true })
  await writeFile(join(home, '.dsh-tui/session-mounts.json'), JSON.stringify({ version: 1, owners: [{ pid: process.pid, startedAt: Date.now(), sessionIds: ['live-1'] }] }))
  const restoreHome = useHome(home)
  try {
    const rows = [
      { header: { id: 'root-1', cwd: 'here', createdAt: 1 }, persisted: true, live: false },
      { header: { id: 'fork-1', cwd: 'here', createdAt: 2, parentSession: 'root-1', isSeeded: true, delegationDepth: 0 }, persisted: true, live: false },
      { header: { id: 'live-1', cwd: 'here', createdAt: 3 }, persisted: true, live: false },
    ]
    const ctx = context({ sessionQuery: {
      listSessions: async () => rows,
      readTitleSnapshots: async ids => ids.map(sessionId => ({ sessionId, status: 'fulfilled', value: { session: { id: sessionId }, title: { title: `t-${sessionId}`, messageSeqs: [], source: { kind: 'user' }, eventSeq: 1, updatedAt: 1 } } })),
    } })
    const plain = await manage(ctx, { kind: 'session', action: 'list', cwd: 'here' })
    assert.equal(plain.find(row => row.sessionId === 'root-1').kind, 'root')
    assert.equal(plain.find(row => row.sessionId === 'fork-1').kind, 'fork')
    assert.equal(plain.find(row => row.sessionId === 'live-1').ownerPid, process.pid)
    assert.equal('title' in plain[0], false)
    const titled = await manage(ctx, { kind: 'session', action: 'list', cwd: 'here', titles: true })
    assert.equal(titled[0].title, `t-${titled[0].sessionId}`)
  } finally {
    restoreHome()
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('list filter selects by title before the page limit', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dst-home-'))
  await mkdir(join(home, '.dsh-tui'), { recursive: true })
  await writeFile(join(home, '.dsh-tui/session-mounts.json'), JSON.stringify({ version: 1, owners: [] }))
  const restoreHome = useHome(home)
  try {
    const rows = [
      { header: { id: 'root-1', cwd: 'here', createdAt: 3 }, persisted: true, live: false },
      { header: { id: 'fork-1', cwd: 'here', createdAt: 2, parentSession: 'root-1', isSeeded: true, delegationDepth: 0 }, persisted: true, live: false },
      { header: { id: 'deep-1', cwd: 'here', createdAt: 1 }, persisted: true, live: false },
    ]
    const ctx = context({ sessionQuery: {
      listSessions: async () => rows,
      readTitleSnapshots: async ids => ids.map(sessionId => ({ sessionId, status: 'fulfilled', value: { session: { id: sessionId }, title: { title: sessionId === 'deep-1' ? 'Аудит контрактов' : `t-${sessionId}`, messageSeqs: [], source: { kind: 'user' }, eventSeq: 1, updatedAt: 1 } } })),
    } })
    const hit = await manage(ctx, { kind: 'session', action: 'list', cwd: 'here', filter: 'КОНТРАКТ', limit: 1 })
    assert.deepEqual(hit.map(row => row.sessionId), ['deep-1'])
    assert.equal(hit[0].title, 'Аудит контрактов')
    assert.deepEqual(await manage(ctx, { kind: 'session', action: 'list', cwd: 'here', filter: 'нет-такого' }), [])
  } finally {
    restoreHome()
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('read commands whitelist credential output and label MCP observation honestly', async () => {
  const ctx = context({
    credentials: { describe: async () => ({ configured: true, writable: false, source: 'env', value: 'DO_NOT_EMIT' }) },
    tools: { schemas: () => [{ name: 'mcp__server__read' }, { name: 'bash' }] },
    llm: { listProviders: () => [{ id: 'p' }], listModels: async () => [{ id: 'm', name: 'Model', private: 'secret' }] },
    skills: { list: async () => [{ name: 'skill', description: 'd', provider: 'filesystem' }] },
  })
  const auth = await manage(ctx, { kind: 'auth' })
  assert(!JSON.stringify(auth).includes('DO_NOT_EMIT'))
  assert.equal((await manage(ctx, { kind: 'mcp' })).connectionHealth, 'unavailable')
  assert.deepEqual(await manage(ctx, { kind: 'models' }), [{ provider: 'p', models: [{ id: 'm', name: 'Model' }] }])
  assert.equal((await manage(ctx, { kind: 'skills' }))[0].name, 'skill')
  await assert.rejects(manage(context({}), { kind: 'mcp' }), /Missing service/u)
})

test('replacement adapter runs once and preserves the same result contract', async () => {
  let calls = 0, text = ''
  const adapter = { async *execute() {
    calls++
    yield { type: 'session', sessionId: 's' }
    yield { type: 'status', phase: 'turn_end', reason: { kind: 'completed' } }
    yield { type: 'final', ok: true, text: 'answer' }
  } }
  const io = { stdin: Readable.from([]), stdout: new Writable({ write(chunk, encoding, callback) { text += chunk; callback() } }) }
  assert.equal(await execute(parse(['run', 'q', '--json']), adapter, io, new AbortController().signal), 0)
  assert.equal(calls, 1)
  assert.equal(JSON.parse(text).text, 'answer')
})

test('framing handles multi-record chunk, byte limits, UTF-8 and incomplete EOF', async () => {
  const lines = []
  for await (const line of records(Readable.from([Buffer.from('甲\n乙\n')]), 10)) lines.push(line)
  assert.deepEqual(lines, ['甲', '乙'])
  await assert.rejects(async () => { for await (const line of records(Readable.from([Buffer.from('123456')]), 3)) void line }, /byte limit/u)
  await assert.rejects(async () => { for await (const line of records(Readable.from([Buffer.from('{}')])) ) void line }, /incomplete/u)
})
