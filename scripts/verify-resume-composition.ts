/**
 * verify-resume-composition — a resume reads the session log once for the two
 * facts its log records, not once per fact.
 *
 * A resume asks the log for the preset the session ran and for the model route
 * it used. Those two lookups sit next to each other in both resume paths and
 * each one decoded the whole transcript again: on the heaviest session in the
 * store (29.2 MB) one full read costs about 1.0 s, so the second decode was a
 * second of the resume spent on bytes already in memory.
 *
 * The counter is the assertion, not the clock: an open() call on the reader is
 * the only way to decode the log, so "one open for both facts" is exact and
 * does not wander with machine load.
 *
 * Run: node --import tsx/esm scripts/verify-resume-composition.ts
 */
import { strict as assert } from 'node:assert'
import { resolvePersistedComposition } from '../src/dsh-adapter/presets.js'

const events = [
  { seq: 1, type: 'session/header', data: {} },
  { seq: 2, type: 'agent-preset/selected', data: { agentPreset: 'liangshen' } },
  {
    seq: 3,
    type: 'request/header',
    data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4.1-flash' } } },
  },
  { seq: 4, type: 'agent-preset/selected', data: { agentPreset: 'minimal' } },
]

let opens = 0
const reader = {
  open: async () => {
    opens += 1
    return {
      header: { agentPreset: 'header-fallback' },
      read: async () => ({ events }),
      close: async () => {},
    }
  },
}
const ctx = { get: (name: string) => (name === 'sessionPersistence' ? reader : undefined) }

const composition = await resolvePersistedComposition(
  ctx as unknown as Parameters<typeof resolvePersistedComposition>[0],
  'probe-session' as Parameters<typeof resolvePersistedComposition>[1],
)

assert.deepEqual(
  { opens, preset: composition.preset, route: composition.route },
  { opens: 1, preset: 'minimal', route: { provider: 'deepseek', model: 'deepseek-v4.1-flash' } },
  `one read must serve both recorded facts, saw ${opens} read(s)`,
)
console.log(`resume composition: opens=${opens} preset=${composition.preset} route=${composition.route?.provider}/${composition.route?.model}`)
console.log('PASS')
