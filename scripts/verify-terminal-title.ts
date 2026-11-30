/**
 * Terminal tab title regression: the state glyph and the render facts behind it.
 *
 * The tab used to lead with a two-frame spinner prefix (`⠂ 🐋` / `⠐ 🐋`)
 * that only animated while the terminal was focused and said nothing about the
 * session's state. It is now one glyph per state, derived from activity the
 * user can act on:
 *
 *   1. The glyph map and the title text (glyph + session title, bare glyph
 *      while the session is untitled) — the whole visible contract.
 *   2. The state machine's precedence: a live turn is `working` unless a
 *      running call holds it on a child or a job wait (`waiting`); a turn that
 *      ended with children still running stays `waiting`; a settled tab is
 *      `at-rest` only after it ran a turn, and `neutral` before that (fresh
 *      tab, `/new`, resume — a resumed session's history is not this tab's
 *      work).
 *   3. The child-wait scan: delegation / workflow / `wait_agent` /
 *      `job_output wait: true` cards hold the turn; a running shell card does
 *      NOT (counting it would flip the tab on every quick command), and a
 *      settled card of the same name never counts.
 *   4. The live rosters: running/stopping jobs and running/starting subagents
 *      are children still owed to the session; settled ones are not.
 *   5. The shared turn latch: a fresh latch for a new session or a rebind, a
 *      live turn or a live turn end marks it, and unfolding the same facts
 *      twice is stable (the hook writes it after the render).
 *
 * Run: node --import tsx/esm scripts/verify-terminal-title.ts
 */
import assert from 'node:assert/strict'
import {
  TERMINAL_TITLE_GLYPH,
  liveChildCount,
  terminalTitleState,
  terminalTitleText,
  waitsOnChild,
  type TerminalTitleState,
} from '../src/components/terminalTitle.js'
import { stringWidth } from '../src/ink/stringWidth.js'
import { createTurnLatch, foldTurnLatch } from '../src/channel/turn-latch.js'
import type { BackgroundJobState, ChatRow, SubagentState } from '../src/adapter/ports/channel-view.js'

let failures = 0
function check(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failures++
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const job = (overrides: Partial<BackgroundJobState>): BackgroundJobState => ({
  id: 'j1', kind: 'shell', label: 'sleep 1', command: 'sleep 1', status: 'running', startedAt: 0, outputLines: [], ...overrides,
} as BackgroundJobState)
const child = (overrides: Partial<SubagentState>): SubagentState => ({
  agentId: 'a1', description: 'task', status: 'running', startedAt: 0, output: [], outputEvents: [], toolCalls: [], ...overrides,
} as SubagentState)
const toolRow = (id: number, name: string, status: 'running' | 'ok', argsText = '{}'): ChatRow => ({
  id, kind: 'tool', text: '', tool: { callId: `c${id}`, name, argsText, argsFull: argsText, status, startedAt: 0 },
} as ChatRow)

// 1. Glyphs and title text
check('every state has its own glyph, two cells wide', () => {
  const glyphs = Object.values(TERMINAL_TITLE_GLYPH)
  assert.equal(glyphs.length, 4)
  assert.equal(new Set(glyphs).size, 4, 'glyphs must be distinct')
  for (const glyph of glyphs) assert.equal(stringWidth(glyph), 2, `two display cells: ${glyph}`)
})

check('the title leads with the glyph, then the session title', () => {
  assert.equal(terminalTitleText('working', 'Fix the title'), '🔄 Fix the title')
  assert.equal(terminalTitleText('waiting', 'Fix the title'), '⌛ Fix the title')
  assert.equal(terminalTitleText('at-rest', 'Fix the title'), '✅ Fix the title')
  assert.equal(terminalTitleText('neutral', 'Fix the title'), '🐋 Fix the title')
})

check('an untitled session shows the bare glyph, never a trailing space', () => {
  for (const state of Object.keys(TERMINAL_TITLE_GLYPH) as TerminalTitleState[]) {
    assert.equal(terminalTitleText(state, ''), TERMINAL_TITLE_GLYPH[state])
  }
})

// 2. State machine precedence
check('a live turn is working while nothing holds it', () => {
  assert.equal(terminalTitleState({ working: true, waitingOnChild: false, liveChildren: 0, sawTurn: true }), 'working')
})

check('a live turn held by a child wait is waiting', () => {
  assert.equal(terminalTitleState({ working: true, waitingOnChild: true, liveChildren: 2, sawTurn: true }), 'waiting')
})

check('children outliving the turn keep the tab waiting', () => {
  assert.equal(terminalTitleState({ working: false, waitingOnChild: false, liveChildren: 1, sawTurn: true }), 'waiting')
  // A resumed tab whose session still has a live child says so, history or not.
  assert.equal(terminalTitleState({ working: false, waitingOnChild: false, liveChildren: 1, sawTurn: false }), 'waiting')
})

check('a settled tab that ran a turn is at rest', () => {
  assert.equal(terminalTitleState({ working: false, waitingOnChild: false, liveChildren: 0, sawTurn: true }), 'at-rest')
})

check('a tab that has not run a turn is neutral', () => {
  assert.equal(terminalTitleState({ working: false, waitingOnChild: false, liveChildren: 0, sawTurn: false }), 'neutral')
})

// 3. Child-wait scan
check('delegations, workflows, wait_agent and blocking job reads hold the turn', () => {
  const rows = [
    toolRow(1, 'delegate', 'running'),
    toolRow(2, 'delegate_fork', 'running'),
    toolRow(3, 'workflow', 'running'),
    toolRow(4, 'wait_agent', 'running'),
    toolRow(5, 'job_output', 'running', '{"job_id":"j1","wait":true}'),
  ]
  for (const row of rows) assert.equal(waitsOnChild([row]), true, `${row.tool?.name} must hold the turn`)
})

check('a running shell card does not hold the turn', () => {
  assert.equal(waitsOnChild([toolRow(1, 'bash', 'running', '{"command":"ls -la"}')]), false)
})

check('a non-blocking job read does not hold the turn', () => {
  assert.equal(waitsOnChild([toolRow(1, 'job_output', 'running', '{"job_id":"j1"}')]), false)
  assert.equal(waitsOnChild([toolRow(1, 'job_output', 'running', '{"job_id":"j1","wait":false}')]), false)
})

check('malformed job args never hold the turn', () => {
  assert.equal(waitsOnChild([toolRow(1, 'job_output', 'running', '{"wait":')]), false)
})

check('settled wait cards never hold the turn', () => {
  assert.equal(waitsOnChild([toolRow(1, 'delegate', 'ok'), toolRow(2, 'workflow', 'ok')]), false)
})

check('the holding call is found among the cards nearest the turn', () => {
  const rows = [...Array.from({ length: 5 }, (_, i) => toolRow(i + 1, 'read', 'ok')), toolRow(6, 'delegate', 'running')]
  assert.equal(waitsOnChild(rows), true)
})

check('the scan stays inside a bounded tail, so a stale card cannot resurrect it', () => {
  // 60 settled cards after the delegation: its turn is long over, and the
  // window that finds the CURRENT holder does not reach back to it.
  const rows = [toolRow(1, 'delegate', 'running'), ...Array.from({ length: 60 }, (_, i) => toolRow(i + 2, 'read', 'ok'))]
  assert.equal(waitsOnChild(rows), false)
})

// 4. Live rosters
check('only unsettled children count', () => {
  assert.equal(liveChildCount([job({})], [child({})]), 2)
  assert.equal(liveChildCount([job({ status: 'stopping' })], [child({ status: 'starting' })]), 2)
  assert.equal(liveChildCount([job({ status: 'completed' })], [child({ status: 'completed' })]), 0)
  assert.equal(liveChildCount([job({ status: 'failed' })], [child({ status: 'failed' })]), 0)
  assert.equal(liveChildCount(undefined, undefined), 0)
})

// 5. Shared turn latch
check('a fresh latch has seen nothing', () => {
  const latch = createTurnLatch('s1', 0)
  assert.deepEqual(latch, { sessionId: 's1', generation: 0, sawTurn: false })
  const { latch: folded, reset } = foldTurnLatch(latch, { sessionId: 's1', generation: 0, working: false, liveTurnEnds: 0 })
  assert.equal(reset, false)
  assert.equal(folded.sawTurn, false)
  assert.equal(folded, latch, 'an unchanged fold returns the same object')
})

check('a live turn marks the latch, and so does a live turn end', () => {
  const latch = createTurnLatch('s1', 0)
  assert.equal(foldTurnLatch(latch, { sessionId: 's1', generation: 0, working: true, liveTurnEnds: 0 }).latch.sawTurn, true)
  assert.equal(foldTurnLatch(latch, { sessionId: 's1', generation: 0, working: false, liveTurnEnds: 1 }).latch.sawTurn, true)
})

check('a switched session or a rebind starts a fresh latch', () => {
  const seen = foldTurnLatch(createTurnLatch('s1', 0), { sessionId: 's1', generation: 0, working: true, liveTurnEnds: 0 }).latch
  assert.equal(seen.sawTurn, true)
  const switched = foldTurnLatch(seen, { sessionId: 's2', generation: 0, working: false, liveTurnEnds: 0 })
  assert.equal(switched.reset, true)
  assert.equal(switched.latch.sawTurn, false)
  assert.equal(switched.latch.sessionId, 's2')
  const rebound = foldTurnLatch(seen, { sessionId: 's1', generation: 1, working: false, liveTurnEnds: 0 })
  assert.equal(rebound.reset, true)
  assert.equal(rebound.latch.sawTurn, false)
})

check('a resumed session carries no work into the latch', () => {
  // History replay sets `working = false` and a bind-zeroes `liveTurnEnds`; the
  // folded answer must stay neutral even though the session has turns in its log.
  const { latch } = foldTurnLatch(createTurnLatch('resumed', 3), { sessionId: 'resumed', generation: 3, working: false, liveTurnEnds: 0 })
  assert.equal(terminalTitleState({ working: false, waitingOnChild: false, liveChildren: 0, sawTurn: latch.sawTurn }), 'neutral')
})

if (failures > 0) {
  console.log(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall terminal-title checks passed')
