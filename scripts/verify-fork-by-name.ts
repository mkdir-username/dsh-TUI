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
console.log('PASS: fork title + tip boundary')
