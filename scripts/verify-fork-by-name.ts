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
console.log('PASS: fork title + tip boundary')
