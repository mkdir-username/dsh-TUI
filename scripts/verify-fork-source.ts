/**
 * Named-source `/fork` gate: the pure resolution and cut rules.
 * Run: node --import tsx/esm scripts/verify-fork-source.ts
 */
import assert from 'node:assert/strict'
import { parseForkArgument, resolveForkSource, splitCompletedTurns } from '../src/dsh-adapter/channel/fork-source.js'
import { latestCompletedPrefixBoundary } from '../src/dsh-adapter/sessionTree.js'

const row = (id: string, title: string, kind = 'root') => ({ id, title: { text: title }, cwd: '/tmp', agentPreset: undefined, kind: { kind } })

assert.equal(parseForkArgument("  'Check sdui-locator'  "), 'Check sdui-locator')
assert.equal(parseForkArgument('"Мой экран v6"'), 'Мой экран v6')
assert.equal(parseForkArgument('«Мой экран»'), 'Мой экран')
assert.equal(parseForkArgument('“Мой экран”'), 'Мой экран')
assert.equal(parseForkArgument('unbalanced "'), 'unbalanced "')
assert.equal(parseForkArgument('   '), undefined)
assert.equal(parseForkArgument('""'), undefined)

const rows = [
  row('9a45eb32-7e74-400a-aba0-d235abefdf0b', 'Check sdui-locator'),
  row('ed2b3bef-10d7-4cc1-b827-895612d4646b', 'Уточнение контекста сессии'),
]
assert.equal(resolveForkSource(rows, '9A45EB32-7E74-400A-ABA0-D235ABEFDF0B').kind, 'match')
assert.equal(resolveForkSource(rows, '9a45eb').kind, 'match')
assert.equal(resolveForkSource(rows, 'check sdui-locator').kind, 'match')
assert.equal(resolveForkSource(rows, 'locator').kind, 'match')
assert.equal(resolveForkSource(rows, 'nope').kind, 'missing')
assert.equal(resolveForkSource(rows, '   ').kind, 'missing')

const twins = [
  row('aaaaaaaa-1111-4111-8111-111111111111', 'Same'),
  row('aaaaaaaa-2222-4222-8222-222222222222', 'same'),
]
const twin = resolveForkSource(twins, 'Same')
assert.equal(twin.kind, 'ambiguous')
assert.equal(twin.kind === 'ambiguous' ? twin.rows.length : 0, 2)

const prefixes = [
  row('abcdef11-1111-4111-8111-111111111111', 'A'),
  row('abcdef22-2222-4222-8222-222222222222', 'B'),
]
assert.equal(resolveForkSource(prefixes, 'abcdef').kind, 'ambiguous')

const subagent = row('11111111-1111-4111-8111-111111111111', 'Agent run', 'subagent')
assert.equal(resolveForkSource([subagent, row('22222222-2222-4222-8222-222222222222', 'Visible')], 'Agent run').kind, 'missing')
assert.equal(resolveForkSource([subagent], '11111111-1111-4111-8111-111111111111').kind, 'match')

assert.deepEqual(
  splitCompletedTurns([{ type: 'permission/preset' }, { type: 'turn/start' }, { type: 'turn/end' }, { type: 'session/color' }]),
  { cut: [{ type: 'permission/preset' }, { type: 'turn/start' }, { type: 'turn/end' }, { type: 'session/color' }], openTail: [] },
)
assert.deepEqual(
  splitCompletedTurns([{ type: 'turn/start' }, { type: 'turn/end' }, { type: 'model/selection' }, { type: 'turn/start' }, { type: 'user/message' }]),
  { cut: [{ type: 'turn/start' }, { type: 'turn/end' }, { type: 'model/selection' }], openTail: [{ type: 'turn/start' }, { type: 'user/message' }] },
)
assert.deepEqual(splitCompletedTurns([]), { cut: [], openTail: [] })

// The cut must agree with the tree fork's own rule: same log, same completed
// prefix. `seq` is the event's index in these fixtures, as it is on disk.
const treeLogs: readonly (readonly string[])[] = [
  ['permission/preset', 'turn/start', 'turn/end', 'session/color'],
  ['turn/start', 'turn/end', 'model/selection', 'turn/start', 'user/message'],
  ['permission/preset', 'turn/start', 'user/message', 'assistant/message', 'turn/end', 'session/title', 'request/header'],
  ['turn/start', 'turn/end', 'turn/start', 'user/message', 'assistant/message', 'turn/end', 'turn/start'],
]
for (const types of treeLogs) {
  const events = types.map((type, seq) => ({ type, seq }))
  const boundary = latestCompletedPrefixBoundary(events as never)
  const { cut, openTail } = splitCompletedTurns(events)
  assert.equal(cut.length + openTail.length, events.length, 'the split covers every event')
  if (boundary !== undefined) assert.equal(cut.length, boundary + 1, `the cut matches the tree boundary for ${types.join(',')}`)
}

console.log('verify:fork-source OK')
