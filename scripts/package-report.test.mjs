import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseReport } from './lib/package-report.mjs'

const report = [{ name: 'pkg', files: [{ path: 'lib/index.js' }] }]

test('a plain report parses', () => {
  assert.deepEqual(parseReport(JSON.stringify(report)).files, [{ path: 'lib/index.js' }])
})

test('a prepare preface in front of the report is skipped', () => {
  const noisy = 'build-vendor: dsh-std is up to date\nbackend index: 2 entries\n' + JSON.stringify(report)
  assert.deepEqual(parseReport(noisy).files, [{ path: 'lib/index.js' }])
})

test('a bracketed log line before the report is skipped', () => {
  const noisy = '[notify-helper] /Users/x/activate.cs is in place\n' + JSON.stringify(report)
  assert.deepEqual(parseReport(noisy).files, [{ path: 'lib/index.js' }])
})

test('an empty stream is an error, not an empty package', () => {
  assert.throws(() => parseReport(''), /did not print a report/)
})
