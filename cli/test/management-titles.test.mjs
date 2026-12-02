/** withTitles: the index answers warm ids, DSH folds only the rest, a failing fold degrades to null. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withTitles } from '../adapters/dsh/management-plugin.mjs'

function query(record) {
  return {
    async readTitleSnapshots(ids) {
      record.push(...ids)
      return ids.map(sessionId => ({ sessionId, status: 'fulfilled', value: { title: `${sessionId}-api` } }))
    },
  }
}

test('cached ids are not folded again', async () => {
  const called = []
  const rows = await withTitles(query(called), [{ sessionId: 'cached' }, { sessionId: 'cold' }], {
    cached: () => new Map([['cached', 'index-title']]),
  })
  assert.deepEqual(called, ['cold'])
  assert.deepEqual(rows.map(row => row.title), ['index-title', 'cold-api'])
})

test('a failing fold keeps the cached title and reports null for the rest', async () => {
  const failing = { readTitleSnapshots: async () => { throw new Error('boom') } }
  const rows = await withTitles(failing, [{ sessionId: 'cached' }, { sessionId: 'cold' }], {
    cached: () => new Map([['cached', 'index-title']]),
  })
  assert.deepEqual(rows.map(row => row.title), ['index-title', null])
})

test('a known-empty answer is not folded again', async () => {
  const called = []
  const rows = await withTitles(query(called), [{ sessionId: 'empty' }], {
    cached: () => new Map([['empty', null]]),
    scan: () => new Map(),
  })
  assert.deepEqual(called, [])
  assert.deepEqual(rows.map(row => row.title), [null])
})

test('a persisted id is answered by the log scan, not folded', async () => {
  const called = []
  const rows = await withTitles(query(called), [{ sessionId: 'persisted' }, { sessionId: 'live', live: true }], {
    cached: () => new Map(),
    scan: ids => { assert.deepEqual(ids.ids, ['persisted']); return new Map([['persisted', 'scanned']]) },
  })
  assert.deepEqual(called, ['live'])
  assert.deepEqual(rows.map(row => row.title), ['scanned', 'live-api'])
})

test('without cache every id is folded as before', async () => {
  const called = []
  const rows = await withTitles(query(called), [{ sessionId: 'one' }, { sessionId: 'two' }], { cached: () => new Map(), scan: () => new Map() })
  assert.deepEqual(called, ['one', 'two'])
  assert.deepEqual(rows.map(row => row.title), ['one-api', 'two-api'])
})
