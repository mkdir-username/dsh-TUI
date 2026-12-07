/**
 * The per-turn restart instruction: a window that is behind must prod its own
 * agent through `Agent.inject`, once per turn, and only for reasons of drift.
 *
 * The probe drives the listener the plugin registers rather than the agent loop:
 * what is checked is the decision (who, when, how often, with what text), and a
 * fake agent records exactly that. A real loop would add timing without adding
 * a claim.
 *
 * Run with: node --import tsx/esm scripts/verify-release-restart.mjs
 */
import assert from 'node:assert/strict'

import { mountReleaseRestart, releaseRestartMessage } from '../src/dsh-adapter/release-restart.ts'

const DRIFT = { booted: 'aaaaaaaa-1111', current: 'bbbbbbbb-2222' }

/** One plugin stand-in: captures the pre-step listener and the cleanups. */
function host() {
  const handlers = {}
  const warnings = []
  const ctx = {
    on: (event, handler) => {
      handlers[event] = handler
      return () => {}
    },
    effect: () => () => {},
    logger: { info() {}, warn: message => warnings.push(String(message)) },
  }
  // The listener is a waterfall participant: it must hand the step on with the
  // untouched decision, and the probe checks that it does.
  const step = async (payload) => {
    const handler = handlers['agent/pre-step']
    assert.ok(handler !== undefined, 'the plugin registers a pre-step listener')
    let continued = false
    const decision = await handler(payload, () => {
      continued = true
      return Promise.resolve({ kind: 'enter', messages: [] })
    })
    assert.equal(continued, true, 'the step is always handed on')
    assert.equal(decision?.kind, 'enter')
    return decision
  }
  return { ctx, step, warnings }
}

/** An agent that records what was queued. */
function agent(id) {
  const injected = []
  return { id, injected, inject: message => injected.push(message) }
}

// --- the message itself -------------------------------------------------------

{
  const message = releaseRestartMessage(DRIFT)
  assert.equal(message.role, 'user', 'the instruction arrives as user input')
  assert.equal(message.content.length, 1)
  assert.equal(message.content[0].type, 'text')
  assert.match(message.content[0].text, /restart_session/, 'it names the tool to call')
  assert.match(message.content[0].text, /aaaaaaaa-1111/, 'it names the booted release')
  assert.match(message.content[0].text, /bbbbbbbb-2222/, 'it names the release on disk')
  assert.ok(typeof message.id === 'string' && message.id.length > 0, 'every queued message is identified')
  assert.deepEqual(message.source, { kind: 'release-drift' }, 'a durable inbox message names its producer')
}

// --- drift prods the owning agent once per turn ------------------------------

{
  const { ctx, step } = host()
  const owner = agent('session-1')
  mountReleaseRestart(ctx, { ownerAgentId: () => 'session-1', readDrift: () => DRIFT })
  await step({ agent: owner, turn: 7, step: 1 })
  assert.equal(owner.injected.length, 1, 'a drifted window asks once at the turn start')
  await step({ agent: owner, turn: 7, step: 2 })
  assert.equal(owner.injected.length, 1, 'a second step of the same turn stays quiet')
  await step({ agent: owner, turn: 8, step: 1 })
  assert.equal(owner.injected.length, 2, 'the next turn asks again')
}

// --- a current window is silent ----------------------------------------------

{
  const { ctx, step } = host()
  const owner = agent('session-1')
  mountReleaseRestart(ctx, { ownerAgentId: () => 'session-1', readDrift: () => undefined })
  await step({ agent: owner, turn: 1, step: 1 })
  assert.equal(owner.injected.length, 0, 'a current window says nothing')
}

// --- only the owning agent is addressed ---------------------------------------

{
  const { ctx, step } = host()
  const child = agent('child-1')
  const owner = agent('session-1')
  mountReleaseRestart(ctx, { ownerAgentId: () => 'session-1', readDrift: () => DRIFT })
  await step({ agent: child, turn: 1, step: 1 })
  assert.equal(child.injected.length, 0, 'a subagent must not restart the process')
  assert.equal(owner.injected.length, 0, 'and the owner is not prodded through a child turn')
}

// --- an owner that cannot be named yet ---------------------------------------

{
  const { ctx, step } = host()
  const owner = agent('session-1')
  mountReleaseRestart(ctx, { ownerAgentId: () => undefined, readDrift: () => DRIFT })
  await step({ agent: owner, turn: 1, step: 1 })
  assert.equal(owner.injected.length, 0, 'no owner identity, no instruction')
}

// --- the drift read is cached, not repeated per step -------------------------

{
  const { ctx, step } = host()
  const owner = agent('session-1')
  let reads = 0
  let now = 1_000
  mountReleaseRestart(ctx, {
    ownerAgentId: () => 'session-1',
    readDrift: () => { reads += 1; return DRIFT },
    driftTtlMs: 10_000,
    now: () => now,
  })
  await step({ agent: owner, turn: 1, step: 1 })
  now += 1_000
  await step({ agent: owner, turn: 2, step: 1 })
  assert.equal(reads, 1, 'both turns share one drift answer inside the TTL')
  now += 60_000
  await step({ agent: owner, turn: 3, step: 1 })
  assert.equal(reads, 2, 'an expired answer is re-read')
}

// --- a throwing reader or a bare agent is not a crash ------------------------

{
  const { ctx, step, warnings } = host()
  const owner = agent('session-1')
  mountReleaseRestart(ctx, { ownerAgentId: () => 'session-1', readDrift: () => { throw new Error('boom') } })
  await step({ agent: owner, turn: 1, step: 1 })
  assert.equal(owner.injected.length, 0, 'an unreadable runtime says nothing')
  assert.equal(warnings.length, 0, 'and is not reported as a failure')
}

{
  const { ctx, step } = host()
  mountReleaseRestart(ctx, { ownerAgentId: () => 'session-1', readDrift: () => DRIFT })
  await step({ agent: { id: 'session-1' }, turn: 1, step: 1 })
  assert.ok(true, 'an agent without inject is skipped silently')
  await step({ turn: 1, step: 1 })
  await step({})
  assert.ok(true, 'an empty payload is skipped silently')
}

// --- an injection failure is reported, not thrown ----------------------------

{
  const { ctx, step, warnings } = host()
  const broken = { id: 'session-1', inject: () => { throw new Error('inbox closed') } }
  mountReleaseRestart(ctx, { ownerAgentId: () => 'session-1', readDrift: () => DRIFT })
  await step({ agent: broken, turn: 1, step: 1 })
  assert.equal(warnings.length, 1, 'a refused injection is logged')
  assert.match(warnings[0], /release drift injection failed/)
}

console.log('verify-release-restart: ok')
