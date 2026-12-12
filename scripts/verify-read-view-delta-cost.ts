/**
 * verify-read-view-delta-cost — a streaming delta re-projects the row it
 * touched, not the whole transcript.
 *
 * The renderer reads a detached snapshot of the channel, and the snapshot must
 * not observe the in-place mutation that produced the next revision: a changed
 * row is copied. The cost that made a frame follow the session's length was
 * that EVERY row was interrogated again on every delta — the row's `in` probes
 * are counted here through a proxy instead of timing a render, because "how
 * many rows did this revision touch" is exact.
 *
 * Two shapes must stay cheap: a delta on one row (only that row is projected)
 * and a revision that marks the container but changes no row (the snapshot is
 * reused by identity, so the frame pipeline downstream sees nothing new). Both
 * must keep the old snapshot frozen and unchanged, and a membership change must
 * still produce a new array with the new row detached.
 *
 * Run: node --import tsx/esm scripts/verify-read-view-delta-cost.ts
 */
import { strict as assert } from 'node:assert'
import { createChannelReadView, markChannelReadDirty } from '../src/adapter/channel/read-view.js'

const TURNS = 3000

/** Row `in` probes: this is the per-row projection work a delta must skip. */
let probes = 0
const counted = (row: Record<string, unknown>): Record<string, unknown> =>
  new Proxy(row, {
    has(target, key) {
      if (key === 'id' || key === 'kind' || key === 'text') probes += 1
      return Reflect.has(target, key)
    },
  })

const rows: Record<string, unknown>[] = []
let id = 0
for (let turn = 1; turn <= TURNS; turn += 1) {
  rows.push(counted({ id: ++id, kind: 'user', text: `turn ${turn}` }))
  rows.push(counted({ id: ++id, kind: 'reasoning', text: `thinking ${turn}` }))
  rows.push(counted({ id: ++id, kind: 'tool', text: '', tool: { callId: `t${turn}`, status: 'ok' } }))
  rows.push(counted({ id: ++id, kind: 'assistant', text: `answer ${turn}` }))
}

const read = createChannelReadView(() => {})
let version = 0
const consume = (): readonly Record<string, unknown>[] => {
  version += 1
  return read(rows, version) as readonly Record<string, unknown>[]
}

const warm = consume()
assert.equal(warm.length, rows.length, 'the first snapshot must carry every row')
assert.ok(Object.isFrozen(warm), 'a snapshot is frozen')
probes = 0

// A streaming delta: the projection mutates one row in place and marks the row
// and the container, exactly as `touchRow` does.
const touched = rows[1] as Record<string, unknown>
const beforeText = warm[1]!.text
touched.text = 'thinking 1 (streamed)'
markChannelReadDirty(touched)
markChannelReadDirty(rows)
const delta = consume()
const deltaProbes = probes
// The touched row is probed by the row rules (and the container's head is
// probed once to recognise the transcript shape); 12000 rows × 3 probes is a
// full re-projection of the session.
assert.ok(deltaProbes <= 12, `a delta on one row must probe that row only, probed ${deltaProbes} rows`)

// The old snapshot keeps what it was taken from; the new one carries the copy.
assert.equal(warm[1]!.text, beforeText, 'an old snapshot must not observe the mutation')
assert.equal(delta[1]!.text, 'thinking 1 (streamed)', 'the new snapshot carries the changed text')
assert.notEqual(delta[1], warm[1], 'a changed row is a fresh detached object')
assert.equal(delta[0], warm[0], 'an unchanged row keeps its identity across snapshots')

// A revision that marks the container without touching any row: activity and
// status bumps do this. Nothing in the transcript moved, so the snapshot is the
// same array — downstream identity checks can then skip their own passes.
probes = 0
markChannelReadDirty(rows)
const quiet = consume()
const quietProbes = probes
assert.equal(quiet, delta, 'a revision with no changed row reuses the frozen snapshot')
assert.ok(quietProbes <= 6, `a revision with no changed row must not probe rows, probed ${quietProbes}`)

// A membership change still allocates: the new row must be detached, not the
// live object the projection keeps mutating.
rows.push(counted({ id: ++id, kind: 'user', text: 'appended' }))
markChannelReadDirty(rows)
const grown = consume()
assert.equal(grown.length, rows.length, 'an appended row extends the snapshot')
assert.notEqual(grown, quiet, 'a membership change allocates a new array')
assert.equal(grown[grown.length - 1]!.text, 'appended', 'the appended row is carried')
assert.notEqual(grown[grown.length - 1], rows[rows.length - 1], 'the appended row is detached, not the live object')
assert.equal(grown[0], quiet[0], 'untouched rows stay shared across a membership change')

console.log(`rows=${rows.length} deltaProbes=${deltaProbes} quietProbes=${quietProbes} reused=${quiet === delta}`)
console.log('PASS')
