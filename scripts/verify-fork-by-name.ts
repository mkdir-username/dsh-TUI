/** `/fork <name>`: copy numbering and the tip cut for a stored session. */
import assert from 'node:assert/strict'
import { nextForkTitle } from '../src/dsh-adapter/channel/fork-title.js'
import { latestCompletedPrefixBoundary } from '../src/dsh-adapter/sessionTree.js'

assert.equal(nextForkTitle('Отладка даты контракта версии', []), 'Отладка даты контракта версии_2')
assert.equal(nextForkTitle('Отладка даты контракта версии', ['Отладка даты контракта версии_2']), 'Отладка даты контракта версии_3')
assert.equal(nextForkTitle('Отладка даты контракта версии_2', ['Отладка даты контракта версии_2']), 'Отладка даты контракта версии_3', 'a copy of a copy keeps the stem')
assert.equal(nextForkTitle('X', ['X_2', 'X_4']), 'X_3', 'a gap in the numbering is not reused')
assert.equal(latestCompletedPrefixBoundary([
  { type: 'turn/start', seq: 0 },
  { type: 'turn/end', seq: 1 },
  { type: 'session/title', seq: 2 },
]), 2, 'the tail after turn/end belongs to the closed prefix')
assert.equal(latestCompletedPrefixBoundary([{ type: 'turn/start', seq: 0 }]), undefined, 'no closed turn — nothing to fork')

// Structural guards: the tip fork must report the child id and read a tip as
// a sentinel, never as a node index.
import { readFileSync } from 'node:fs'
const source = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const actions = source('src/dsh-adapter/channel/session-tree-actions.ts')
assert.match(actions, /seq: number \| 'tip'/u, 'the tree action must accept the tip sentinel')
assert.match(actions, /return \{ childId: String\(childId\), text: restoredText \}/u, 'the fork must hand the child id back')
assert.doesNotMatch(actions, /mode === 'fork' \? '' : turnUserText/u, 'restoredText must not read a tip as a node index')
assert.match(source('src/screens/SessionTree.tsx'), /rewindToNode\(entry\.sessionId, entry\.seq, mode\)/u, 'the tree still forks a node')

// Named-fork wiring: the dispatcher, the port, the readiness table, the policy
// and the messages must all exist together.
const chat = source('src/screens/Chat.tsx')
assert.match(chat, /channel\.forkSessionByName\(named\)/u, 'Chat must hand the argument to the named fork')
assert.match(chat, /void channel\.forkSession\(\)/u, 'bare /fork keeps the detached copy')
assert.match(source('src/adapter/ports/channel-ui.ts'), /forkSessionByName\(argument: string\): Promise<boolean>/u, 'the port must expose the named fork')
const readiness = source('src/dsh-adapter/channel/action-readiness.ts')
assert.match(readiness, /forkSessionByName: argument => getReadyActions\(\)\.forkSessionByName\(argument\)/u)
assert.match(readiness, /forkSessionByName: \(\) => refuseAsync\('fork', false\)/u, 'refused without the capability')
assert.match(source('src/adapter/channel/ui-policy.ts'), /'forkSessionByName': 'mutate'/u)
const messages = source('src/i18n.ts')
for (const key of ['fork-name-usage', 'fork-name-not-found', 'fork-name-ambiguous', 'fork-named-done']) {
  assert.ok(messages.includes(`'${key}'`), `missing message ${key}`)
}

// Behaviour: the action forks the resolved id, renames the copy to `<name>_2`
// and switches only by adoption (fork returns the child already adopted).
import { createForkByNameAction } from '../src/dsh-adapter/channel/fork-by-name.js'
const rows = [
  { id: 'aaa1', kind: 'root', cwd: '/tmp', updatedAt: 1, title: { text: 'X', source: 'auto' } },
] as never
const calls: string[] = []
const action = createForkByNameAction({
  sessions: () => rows,
  listSessions: async () => rows,
  forkAtTip: async id => { calls.push(`fork:${id}`); return { childId: 'child1', text: '' } },
  renameSession: title => { calls.push(`rename:${title}`) },
  notify: text => { calls.push(`notify:${text}`) },
  current: () => true,
  working: () => false,
})
assert.equal(await action('X'), true, 'a known name forks')
assert.deepEqual(calls.slice(0, 2), ['fork:aaa1', 'rename:X_2'], 'fork first, then rename the adopted copy')
const missCalls: string[] = []
const missing = createForkByNameAction({
  sessions: () => rows,
  listSessions: async () => rows,
  forkAtTip: async () => { missCalls.push('fork'); return null },
  renameSession: title => { missCalls.push(`rename:${title}`) },
  notify: text => { missCalls.push(`notify:${text}`) },
  current: () => true,
  working: () => false,
})
assert.equal(await missing('nope'), false, 'an unknown name refuses')
assert.ok(!missCalls.includes('fork'), 'no fork without a match')
console.log('PASS: /fork <name> wired end-to-end')
