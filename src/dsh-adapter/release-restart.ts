/**
 * The per-turn instruction for a window that runs an older release.
 *
 * A window keeps the release it booted with, so a patch published afterwards is
 * simply absent, and the agent inside cannot tell "not shipped yet" from "does
 * not work". The footer says so to the human; this says it to the model, once
 * per turn, through the agent's own next-step inbox — the same place the hook
 * bridge puts its per-prompt context, without a hook process and without the
 * block/deny semantics an exit code carries.
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  releaseDriftSummary,
  releaseRestartPrompt,
  resolveReleaseDrift,
  type ReleaseDrift,
} from './release-drift.js'

/** How long one drift answer is reused; a release lands every few hours. */
export const RELEASE_RESTART_DRIFT_TTL_MS = 10_000

/** The message shape `Agent.inject` accepts, narrowed to what this module sets. */
export interface InjectedMessage {
  readonly id: string
  readonly role: 'user'
  /** A durable inbox message outlives this process, so the log must be able to name who wrote it. */
  readonly source: { readonly kind: 'release-drift' }
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
}

/** The agent surface this module needs, narrowed from the vendor type at the seam. */
interface InjectableAgent {
  readonly id?: unknown
  inject?(message: InjectedMessage): void
}

/**
 * Build the queued message for one drift pair.
 * @param drift - the drift read for this window.
 * @returns a user message the inbox accepts as-is.
 */
export function releaseRestartMessage(drift: ReleaseDrift): InjectedMessage {
  return {
    id: crypto.randomUUID(),
    role: 'user',
    source: { kind: 'release-drift' },
    content: [{ type: 'text', text: releaseRestartPrompt(drift) }],
  }
}

/**
 * Inject the restart instruction into the window's own agent once per turn
 * while its release is behind.
 *
 * Only the owning agent is addressed: a subagent inherits the process and must
 * not restart it, and a second window's agent is not this plugin's to prod. The
 * drift answer is cached for a few seconds because the check reads the runtime
 * directory, and a turn can hold several steps.
 * @param ctx - the TUI plugin's context, which owns the listener and the effect.
 * @param deps - the owning agent lookup and a drift reader (probe seams).
 */
export function mountReleaseRestart(
  ctx: Context,
  deps: {
    readonly ownerAgentId: () => string | undefined
    readonly readDrift?: () => ReleaseDrift | undefined
    readonly driftTtlMs?: number
    readonly now?: () => number
  },
): void {
  const readDrift = deps.readDrift ?? (() => resolveReleaseDrift())
  const ttl = deps.driftTtlMs ?? RELEASE_RESTART_DRIFT_TTL_MS
  const now = deps.now ?? (() => Date.now())
  const owner = deps.ownerAgentId
  let cached: { readonly at: number; readonly drift: ReleaseDrift | undefined } | undefined
  let lastTurn: number | undefined

  const driftFor = (): ReleaseDrift | undefined => {
    const at = now()
    if (cached !== undefined && at - cached.at < ttl) return cached.drift
    let drift: ReleaseDrift | undefined
    try {
      drift = readDrift()
    } catch {
      drift = undefined
    }
    cached = { at, drift }
    return drift
  }

  // A waterfall listener must hand the step on: this one only queues a message,
  // it has no opinion on which messages the step itself starts with.
  ctx.on('agent/pre-step', (payload, next) => {
    const turn = payload.turn
    if (turn === lastTurn) return next()
    const agent = payload.agent as unknown as InjectableAgent | undefined
    if (agent === undefined || typeof agent.inject !== 'function' || agent.id !== owner()) return next()
    const drift = driftFor()
    if (drift === undefined) return next()
    lastTurn = turn
    try {
      agent.inject(releaseRestartMessage(drift))
      ctx.logger?.info?.(`dsh-tui: release drift — asked the agent to restart (${releaseDriftSummary(drift)})`)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-tui: release drift injection failed: ${String(error)}`)
    }
    return next()
  })
}
