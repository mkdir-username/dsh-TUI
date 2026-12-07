/**
 * Exit-notice title gate: a resume hint has to print without a live Channel UI.
 * A stalled `/restart` used to read the title after the lifetime ended, throw
 * from that read and die before the resume command reached the terminal.
 * Run: node --import tsx/esm scripts/verify-session-title-optional.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CHANNEL_UI_LIFETIME_ENDED, optionalSessionTitle } from '../src/adapter/channel/ui.js'

assert.equal(optionalSessionTitle(() => 'Named session'), 'Named session')
assert.equal(optionalSessionTitle(() => '  padded  '), 'padded')
assert.equal(optionalSessionTitle(() => ''), undefined)
assert.equal(optionalSessionTitle(() => '   '), undefined)

const ended = () => {
  throw new Error(CHANNEL_UI_LIFETIME_ENDED)
}
assert.equal(optionalSessionTitle(ended), undefined, 'an ended lifetime drops the title, not the notice')

const foreign = (): string => {
  throw new Error('disk on fire')
}
assert.throws(() => optionalSessionTitle(foreign), /disk on fire/, 'a failure that is not the lifetime end still propagates')

// The behaviour above only helps while `handoffHint` stays on the guarded read:
// a direct getter there is the exact line that killed the stalled restart.
const plugin = readFileSync(new URL('../src/dsh-adapter/plugin.ts', import.meta.url), 'utf8')
const start = plugin.indexOf('const handoffHint =')
assert.notEqual(start, -1, 'handoffHint is still defined')
const body = plugin.slice(start, plugin.indexOf('\n  const funnel', start))
assert.ok(body.includes('optionalSessionTitle(() => channel.sessionTitle)'), 'the resume hint reads the title through the lifetime guard')
assert.equal(body.split('channel.sessionTitle').length - 1, 1, 'the resume hint reads the live title nowhere else')

console.log('verify:session-title-optional OK')
