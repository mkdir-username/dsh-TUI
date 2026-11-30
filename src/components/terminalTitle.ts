/**
 * What the terminal tab says about this session, as one glyph.
 *
 * The tab is the only part of the UI visible while the user works elsewhere, so
 * it answers one question at a glance: is this session busy, waiting on
 * something that will report back, or at rest? The glyph leads the title and
 * costs two cells, so the title itself keeps the rest of the room.
 *
 * `neutral` is the state a tab OPENS in: nothing has been asked of this tab
 * yet (a fresh session, `/new`, or an existing one resumed). It deliberately
 * does not read history — a resumed session's last turn is not work this tab
 * did, and claiming it as `at-rest` would say the user's task is done before
 * they typed anything.
 */
import type { BackgroundJobState, ChatRow, SubagentState } from '../adapter/ports/channel-view.js'
import { isChildWait } from './messages/toolWait.js'

/** The four states a tab can be in. */
export type TerminalTitleState = 'neutral' | 'working' | 'waiting' | 'at-rest'

/** The glyph each state shows. Wide (two cells) in every terminal, and each
 *  one readable without colour — the tab is often a sliver of a window. */
export const TERMINAL_TITLE_GLYPH: Readonly<Record<TerminalTitleState, string>> = {
  neutral: '🐋',
  working: '🔄',
  waiting: '⌛',
  'at-rest': '✅',
}

/** How many trailing rows the child-wait scan reads: the call holding the turn
 *  is always among the last cards (the auto-background policy scans the same
 *  window for the same reason). */
const WAIT_SCAN_ROWS = 40

/** A job still doing work (`stopping` is not done yet). */
function isLiveJob(job: BackgroundJobState): boolean {
  return job.status === 'running' || job.status === 'stopping'
}

/** A child still doing work (`starting` has not reported back either). */
function isLiveSubagent(agent: SubagentState): boolean {
  return agent.status === 'running' || agent.status === 'starting'
}

/** Children the session is still waiting on, foreground and background alike. */
export function liveChildCount(
  jobs: readonly BackgroundJobState[] | undefined,
  subagents: readonly SubagentState[] | undefined,
): number {
  let live = 0
  for (const job of jobs ?? []) if (isLiveJob(job)) live += 1
  for (const subagent of subagents ?? []) if (isLiveSubagent(subagent)) live += 1
  return live
}

/** Whether a running call on the main lane is holding the turn on a child/job. */
export function waitsOnChild(rows: readonly ChatRow[]): boolean {
  const floor = Math.max(0, rows.length - WAIT_SCAN_ROWS)
  for (let i = rows.length - 1; i >= floor; i -= 1) {
    const row = rows[i]
    if (row === undefined || row.kind !== 'tool' || row.tool === undefined) continue
    if (row.tool.status !== 'running') continue
    if (isChildWait(row.tool.name, row.tool.argsFull ?? row.tool.argsText)) return true
  }
  return false
}

/** The facts one render contributes to the state. */
export interface TerminalTitleFacts {
  /** A turn is live (the backend may still be settling the previous one). */
  working: boolean
  /** A running call holds the turn on a child or a job wait. */
  waitingOnChild: boolean
  /** Jobs and subagents that will report back to this session. */
  liveChildren: number
  /** This tab has already run a turn (the shared latch's answer). */
  sawTurn: boolean
}

/**
 * The tab's state.
 *
 * A live turn means busy; one whose call holds the turn on a child or a job
 * wait means waiting, since nothing of the turn's own is moving. A turn that
 * ended with children still running is waiting too — their results come back
 * to this session. Only a tab that has done something and owes nothing is
 * `at-rest`; otherwise it is still `neutral`.
 * @param facts - this render's activity facts.
 * @returns the state whose glyph leads the title.
 */
export function terminalTitleState(facts: TerminalTitleFacts): TerminalTitleState {
  if (facts.working) return facts.waitingOnChild ? 'waiting' : 'working'
  if (facts.liveChildren > 0) return 'waiting'
  return facts.sawTurn ? 'at-rest' : 'neutral'
}

/**
 * The whole tab title: the state glyph, then the session title.
 * @param state - this render's state.
 * @param title - the session title, '' before one is minted.
 * @returns `'🐋 session'`, or the bare glyph while the session is untitled.
 */
export function terminalTitleText(state: TerminalTitleState, title: string): string {
  const glyph = TERMINAL_TITLE_GLYPH[state]
  return title === '' ? glyph : `${glyph} ${title}`
}
