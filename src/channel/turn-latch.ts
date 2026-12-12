/**
 * Whether the session on screen has run a turn since this view adopted it.
 *
 * Two terminal-facing surfaces need that same answer: the OSC 7501 program
 * status, which must not report a resumed session's persisted outcome as a
 * fresh `done`, and the terminal-tab title, which stays neutral until the tab
 * has actually been given something to do. The state is view-local by design:
 * a different session, or a rebind of the same one, starts a fresh latch —
 * which is exactly the resume and `/new` case.
 *
 * Pure and hook-free so both callers keep their own refs: the program status
 * has its own session-scoped bookkeeping to drop on the very same edge.
 */

/** One view's latch, tagged with the session it describes. */
export interface TurnLatch {
  readonly sessionId: string
  readonly generation: number
  readonly sawTurn: boolean
}

/** A latch that has observed nothing yet. */
export function createTurnLatch(sessionId: string, generation: number): TurnLatch {
  return { sessionId, generation, sawTurn: false }
}

/** The facts one render contributes. */
export interface TurnLatchInput {
  readonly sessionId: string
  readonly generation: number
  /**
   * Turn ends seen live since the session was adopted.
   *
   * Deliberately NOT the channel's `working`: the channel raises that state
   * from the session status, so a resumed backend that merely reports
   * `running` and then `idle` would arm the latch without a single turn
   * having run here — and the persisted outcome of its last turn would be
   * reported as a fresh `done`.
   */
  readonly liveTurnEnds: number
}

/**
 * Fold one render into the latch.
 *
 * A synchronous start/end batch, or a resumed running turn, may finish before
 * `working` ever renders true; a live end still differs from replayed history,
 * so it counts as evidence all the same.
 * @param previous - The latch from the previous render.
 * @param input - This render's session and activity facts.
 * @returns The next latch (the same object when nothing changed) and whether
 *   the caller's own session-scoped bookkeeping belongs to another session now.
 */
export function foldTurnLatch(
  previous: TurnLatch,
  input: TurnLatchInput,
): { latch: TurnLatch; reset: boolean } {
  const reset = previous.sessionId !== input.sessionId || previous.generation !== input.generation
  const base = reset ? createTurnLatch(input.sessionId, input.generation) : previous
  const sawTurn = base.sawTurn || input.liveTurnEnds > 0
  return { latch: sawTurn === base.sawTurn ? base : { ...base, sawTurn }, reset }
}
