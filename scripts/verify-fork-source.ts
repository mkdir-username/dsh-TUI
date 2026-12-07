/**
 * Named-source `/fork` gate: the pure resolution and cut rules.
 * Run: node --import tsx/esm scripts/verify-fork-source.ts
 */
import assert from 'node:assert/strict'
import { parseForkArgument, resolveForkSource, splitCompletedTurns } from '../src/dsh-adapter/channel/fork-source.js'
import { latestCompletedPrefixBoundary } from '../src/dsh-adapter/sessionTree.js'

type RowFacts = {
  readonly kind?: string
  readonly cwd?: string
  readonly source?: 'renamed' | 'auto' | 'prompt' | 'fallback'
  readonly updatedAt?: number
  readonly createdAt?: number
}
const row = (id: string, title: string, facts: RowFacts = {}) => ({
  id,
  title: { text: title, ...(facts.source === undefined ? {} : { source: facts.source }) },
  cwd: facts.cwd ?? '/tmp',
  agentPreset: undefined,
  kind: { kind: facts.kind ?? 'root' },
  ...(facts.updatedAt === undefined ? {} : { updatedAt: facts.updatedAt }),
  ...(facts.createdAt === undefined ? {} : { createdAt: facts.createdAt }),
})
/** The id an automatic pick lands on, or the refusal kind — one line per expectation. */
const pick = (rows: readonly ReturnType<typeof row>[], query: string, cwd?: string, selfId?: string): string => {
  const match = resolveForkSource(rows, query, cwd, selfId)
  return match.kind === 'match' ? match.row.id.slice(0, 8) : match.kind
}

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

// A duplicated title is resolved, not refused: the session the caller most
// recently used wins, and the pick travels with the alternatives it beat.
const twins = [
  row('aaaaaaaa-1111-4111-8111-111111111111', 'Same', { updatedAt: 100, createdAt: 10 }),
  row('bbbbbbbb-2222-4222-8222-222222222222', 'same', { updatedAt: 200, createdAt: 20 }),
]
const twin = resolveForkSource(twins, 'Same')
assert.equal(twin.kind, 'match', 'a duplicated title picks a session instead of refusing')
assert.equal(twin.kind === 'match' ? twin.row.id.slice(0, 8) : '', 'bbbbbbbb', 'the freshest twin wins')
assert.equal(twin.kind === 'match' ? twin.via : '', 'title', 'and the match is reported as a title match')
assert.equal(twin.kind === 'match' ? twin.others.length : -1, 1, 'the twin it beat is carried as an alternative')

// The caller's own workspace outranks a busier session elsewhere.
const elsewhere = [
  row('cccccccc-1111-4111-8111-111111111111', 'Same', { cwd: '/other', updatedAt: 900 }),
  row('dddddddd-2222-4222-8222-222222222222', 'Same', { cwd: '/tmp', updatedAt: 100 }),
]
assert.equal(pick(elsewhere, 'Same', '/tmp'), 'dddddddd', 'the session in the caller workspace wins')

// Exact wording beats a longer title that merely contains it.
const wording = [
  row('eeeeeeee-1111-4111-8111-111111111111', 'Локатор v2 финал', { updatedAt: 900 }),
  row('ffffffff-2222-4222-8222-222222222222', 'Локатор v2', { updatedAt: 1 }),
]
assert.equal(pick(wording, 'Локатор v2'), 'ffffffff', 'the exact title wins even when a fresher one only contains it')

// Word order and inflection must not hide a session: every query word counts.
const words = [row('11111111-3333-4333-8333-333333333333', 'Проверка новых замечаний локатора')]
assert.equal(pick(words, 'локатор замечаний'), '11111111', 'all query words present, in any order')

// A folder name standing in for a missing title never outranks a real one.
const stand_ins = [
  row('22222222-4444-4444-8444-444444444444', 'SDUI_TS', { source: 'fallback', updatedAt: 900 }),
  row('33333333-5555-4555-8555-555555555555', 'SDUI_TS', { source: 'auto', updatedAt: 1 }),
]
assert.equal(pick(stand_ins, 'SDUI_TS'), '33333333', 'a real title beats a folder-name stand-in')

// Naming the session you are in forks that one, whatever else matches.
const selfy = [
  row('44444444-6666-4666-8666-666666666666', 'Same', { updatedAt: 900 }),
  row('55555555-7777-4777-8777-777777777777', 'Same', { updatedAt: 100 }),
]
assert.equal(pick(selfy, 'Same', undefined, '55555555-7777-4777-8777-777777777777'), '55555555', 'the current session wins over its twins')

// Equal activity is settled by creation, then by id — the pick is never a coin flip.
const ties = [
  row('66666666-8888-4888-8888-888888888888', 'Same', { updatedAt: 5, createdAt: 1 }),
  row('77777777-9999-4999-8999-999999999999', 'Same', { updatedAt: 5, createdAt: 9 }),
]
assert.equal(pick(ties, 'Same'), '77777777', 'equal activity falls back to the newest creation')

const prefixes = [
  row('abcdef11-1111-4111-8111-111111111111', 'A'),
  row('abcdef22-2222-4222-8222-222222222222', 'B'),
]
assert.equal(resolveForkSource(prefixes, 'abcdef').kind, 'ambiguous', 'an id prefix shared by two sessions stays a refusal')

const subagent = row('11111111-1111-4111-8111-111111111111', 'Agent run', { kind: 'subagent' })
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
