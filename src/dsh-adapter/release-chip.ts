/**
 * The footer's version chip: neutral while this window runs the release the
 * launcher points at, a warning marker the moment a newer one lands.
 *
 * The chip is a plugin footer field (`tuiStatus.setField`), so it lives beside
 * every other footer cell and follows the same admission rules. It re-reads the
 * runtime directory on a timer because the drift appears *after* boot: publishing
 * once at mount would leave a window silent exactly when the answer changed.
 *
 * @module
 */

import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { installedTuiVersion } from '../update.js'
import { resolveReleaseDrift, releaseChip, shortReleaseId, type ReleaseDrift } from './release-drift.js'
import type { TuiStatusRuntime } from './status.js'

/** The chip's own footer key; another plugin may shadow it, never collide with it. */
export const RELEASE_CHIP_KEY = 'release'

/** How often the runtime directory is re-read. A release lands every few hours. */
export const RELEASE_CHIP_INTERVAL_MS = 10_000

/** Text cap: `⚠️ v` plus a semver fits well inside it, and the row shrinks. */
const MAX_CELLS = 24

/**
 * Publish the version chip and keep it honest while the process lives.
 *
 * A composition without the status service (a bare embed, an older patch) gets
 * no-op behaviour: the footer simply has no chip, never a broken one.
 * @param ctx - the TUI plugin's context, which owns the service and the effect.
 * @param options - drift reader and period overrides (probe seams).
 */
export function mountReleaseChip(
  ctx: Context,
  options: {
    readonly readDrift?: () => ReleaseDrift | undefined
    readonly intervalMs?: number
  } = {},
): void {
  const status = ctx.get('tuiStatus') as TuiStatusRuntime | undefined
  if (status === undefined || typeof status.setField !== 'function') return
  const readDrift = options.readDrift ?? (() => resolveReleaseDrift())
  const version = installedTuiVersion()
  const releasePath = process.env.DSH_RUNTIME_RELEASE
  const booted = process.env.DSH_RUNTIME_BOOT_ID && releasePath && process.argv[1] === join(releasePath, 'boot.mjs')
    ? shortReleaseId(releasePath)
    : undefined
  let text: string | undefined
  let detail: string | undefined
  let dispose: (() => void) | undefined
  let stopped = false

  const tick = (): void => {
    if (stopped) return
    let drift: ReleaseDrift | undefined
    try {
      drift = readDrift()
    } catch {
      drift = undefined
    }
    const chip = releaseChip(version, drift, booted)
    if (chip?.text === text && chip?.detail === detail) return
    text = chip?.text
    detail = chip?.detail
    const previous = dispose
    dispose = undefined
    if (chip !== undefined) {
      dispose = status.setField(RELEASE_CHIP_KEY, chip.text, {
        slot: 'right-tail',
        tone: chip.tone,
        maxCells: MAX_CELLS,
        ...chip.detail === undefined ? {} : { detail: chip.detail },
      })
    }
    previous?.()
  }

  tick()
  const timer = setInterval(tick, options.intervalMs ?? RELEASE_CHIP_INTERVAL_MS)
  timer.unref?.()
  ctx.effect(() => () => {
    stopped = true
    clearInterval(timer)
    dispose?.()
    dispose = undefined
  }, 'dsh-tui: release chip')
}
