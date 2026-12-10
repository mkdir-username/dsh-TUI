/**
 * One Esc ladder for stopping a running turn, shared by the two input layers
 * that can see the key: Chat's global handler (which normally owns it) and the
 * composer (`PromptInput`, which receives it whenever the global layer yields
 * the keyboard or lags a beat behind).
 *
 * Why a module: the composer used to own only idle meanings (clear the draft,
 * then `Esc again to rewind`), so a live turn reaching it could never be
 * stopped — repeated presses just opened the rewind picker while the turn ran
 * on. Both layers now call this one decision, so "Esc stops" cannot depend on
 * which of them happened to receive the key.
 *
 * What counts as live is the agent's own phase, not the projected turn: an
 * adopted agent reports `running` before its first `turn.start` arrives, and a
 * maintenance phase (the `/compact` cycle, a host job) never projects a turn at
 * all while still being work the user is entitled to stop. Reading only the
 * projection made both of those look idle, which turned Enter into a queue and
 * Esc into the rewind gesture.
 *
 * Queued messages keep the Claude Code meaning: the interrupt aborts the turn
 * and DOCKS the previews; the composer's dock hint offers `↑` to edit one or
 * `⏎` to send them all, and nothing re-delivers on its own.
 */
import { t } from '../i18n.js'

/**
 * The live phase a backend can report for its driver. `maintenance` is work
 * between turns (a compaction cycle, a host job): it never opens a turn, so
 * the projected `working` flag cannot represent it.
 */
export type TurnPhase = 'idle' | 'running' | 'aborting' | 'maintenance'

/** `manual` — the `/compact` cycle this screen owns (it releases its own
 *  input hold); `background` — the conversation's automatic compaction. */
export type CompactionCancel = 'manual' | 'background'

/** The slice of the channel this decision reads; both layers satisfy it. */
export interface TurnInterruptChannel {
  readonly working: boolean
  /** Session status as the channel holds it: a live driver reports `running`
   *  before its first turn is projected. */
  readonly status?: string
  /** The backend's own phase, when it reports one (DSH does; a backend that
   *  cannot stays undefined and liveness falls back to the projection). */
  agentPhase?(): TurnPhase | undefined
  readonly cancelPending: boolean
  readonly pending: readonly { readonly docked?: boolean }[]
  /** The channel's own compaction state; derived into {@link compactionCancel}
   *  when the caller does not pass it (the composer and Chat both hold these). */
  readonly compaction?: { readonly cancellable?: boolean } | undefined
  readonly manualCompactionStage?: { readonly cancellable?: boolean } | undefined
  /** Set when a compaction is what Esc can cancel: the manual cycle owns its
   *  own cancellation, an automatic one is only reachable while nothing else
   *  is live. */
  readonly compactionCancel?: CompactionCancel
  cancel(cause?: 'user' | 'maintenance'): void
  interruptAndDock(): number
  cancelCompact?(): void
  notify(text: string, options?: { readonly color?: 'warning'; readonly timeoutMs?: number }): void
}

/** The compaction Esc would cancel here, if any (one derivation for both
 *  layers: the manual cycle first, an automatic compaction second). */
export function compactionCancelOf(channel: {
  readonly compaction?: { readonly cancellable?: boolean } | undefined
  readonly manualCompactionStage?: { readonly cancellable?: boolean } | undefined
}): CompactionCancel | undefined {
  if (channel.manualCompactionStage?.cancellable === true) return 'manual'
  if (channel.compaction?.cancellable === true) return 'background'
  return undefined
}

/**
 * Whether the agent is doing something the user may stop. The projection is
 * the fallback, never the authority: the backend's phase and the session
 * status outrank it, and an abort already in flight is live by definition
 * (its `turn.end` may never come).
 */
export function turnIsLive(channel: TurnInterruptChannel): boolean {
  if (channel.cancelPending) return true
  if (channel.working) return true
  if (channel.status === 'running' || channel.status === 'requires-action') return true
  const phase = channel.agentPhase?.()
  return phase !== undefined && phase !== 'idle'
}

/**
 * Apply Esc's stop meaning to the turn in flight.
 * @param channel - live channel state; an idle channel makes this a no-op.
 * @param options - `stuck` adds the watchdog's stronger wording once the abort
 *   has been pending long enough that the turn looks wedged.
 * @returns true when Esc was consumed as a stop, so the caller must not arm or
 *   run any idle meaning (clear the draft, rewind) for this press.
 */
export function interruptTurnFromEscape(
  channel: TurnInterruptChannel,
  options: { readonly stuck?: boolean } = {},
): boolean {
  // The caller may hand the derivation over; otherwise read it off the channel
  // both layers already hold (one authority, two sources).
  const compaction = channel.compactionCancel ?? compactionCancelOf(channel)
  // A manual /compact cycle owns its own cancellation: its input hold and its
  // parked queue are released by cancelCompact(), and an agent abort would
  // latch the user stop for a turn nobody was running.
  if (compaction === 'manual') {
    channel.cancelCompact?.()
    return true
  }
  if (turnIsLive(channel)) {
    // Work between turns outranks the dock: an abort keeps the queue, so the
    // parked previews stay ordinary pending rows and run afterwards. Docking
    // them here would pair a `stop` cancel with a phase that cancelled no
    // turn, and the next human turn would carry a note about a phantom one.
    if (channel.agentPhase?.() === 'maintenance') {
      channel.cancel('maintenance')
      return true
    }
    // Docking starts its own interrupt; when it docked nothing (everything
    // already parked) the turn still needs its plain abort.
    const undocked = channel.pending.some(item => item.docked !== true)
    if (undocked) {
      if (channel.interruptAndDock() === 0 && !channel.cancelPending) channel.cancel()
      return true
    }
    if (channel.cancelPending) {
      // The abort is already in flight: `cancel()`/`interruptAndDock()` ignore
      // repeats by contract, so answer the press instead of swallowing it. Past
      // the watchdog window the turn is wedged and the warning names `/restart`
      // (allowed mid-turn) as the way out.
      channel.notify(t(options.stuck === true ? 'interrupt-stuck' : 'interrupt-pending'), {
        color: 'warning',
        timeoutMs: options.stuck === true ? 10_000 : 4_000,
      })
      return true
    }
    channel.cancel()
    return true
  }
  // Nothing else is live: an automatic compaction is the only work Esc can
  // still stop here (a manual cycle was handled first).
  if (compaction === 'background') {
    channel.cancelCompact?.()
    return true
  }
  return false
}
