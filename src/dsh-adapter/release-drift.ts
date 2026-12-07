/**
 * Is this window behind the runtime release on disk?
 *
 * The launcher publishes releases and points `~/.dsh/runtime/current` at the
 * newest one, but a running process keeps the release it booted with: an open
 * window can sit on yesterday's build for hours while every patch after it
 * looks broken there. The footer says which version this window runs, so it is
 * also the place that has to say when that version is behind.
 *
 * Order, not inequality, decides: a window booted from a release *newer* than
 * the pointer (a rollback) is not stale, and warning about it would ask for a
 * restart into an older build. Directory mtime answers the order; when either
 * side cannot be measured the answer is "current", because a false alarm here
 * would nag every window on every tick.
 *
 * @module
 */

import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** Where the launcher records boots and where the pointer sits. */
export const DEFAULT_LIFECYCLE = join(homedir(), '.dsh', 'runtime', 'lifecycle.jsonl')
export const DEFAULT_RELEASE_POINTER = join(homedir(), '.dsh', 'runtime', 'current')

/** The window's release and the release the pointer names. */
export interface ReleaseDrift {
  /** Release this process booted with, as a short id. */
  readonly booted: string
  /** Release the pointer names now, as a short id. */
  readonly current: string
}

/** What the footer chip says and how it is painted. */
export interface ReleaseChip {
  readonly text: string
  readonly tone: 'dim' | 'warning'
  readonly detail?: string
}

/**
 * Short id of a release directory. `…/releases/<uuid>` keeps the uuid; a
 * managed pointer resolves to a directory literally named `release`, which
 * names nothing, so its parent hash segment is the identity.
 * @param path - absolute release directory.
 * @returns the id, or an empty string when the path has no last segment.
 */
export function shortReleaseId(path: string): string {
  const base = basename(path)
  if (base !== 'release') return base
  const parent = basename(dirname(path))
  return parent === '' || parent === '.' ? '' : parent
}

/**
 * Release of the newest boot record for one pid.
 *
 * Records are appended, and a pid can boot more than once (an in-place restart
 * re-execs without changing it), so the last matching line wins. The scan is
 * string-based on purpose: the file grows past a megabyte and this runs on a
 * timer, while the record shape is a fixed JSON line.
 * @param text - whole lifecycle log.
 * @param pid - process id the launcher recorded.
 * @returns the release short id, or undefined when no boot record matches.
 */
export function bootReleaseOf(text: string, pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  const needle = `"pid":${pid},`
  const trailing = `"pid":${pid}}`
  let found: string | undefined
  for (const line of text.split('\n')) {
    if (!line.startsWith('{"event":"boot"')) continue
    if (!line.includes(needle) && !line.includes(trailing)) continue
    const match = /"release":"([^"]+)"/.exec(line)
    if (match === null) continue
    const id = shortReleaseId(match[1]!)
    if (id !== '') found = id
  }
  return found
}

/**
 * Release the pointer names, through the realpath a managed pointer needs.
 * @param pointer - absolute path of the `current` entry.
 * @param resolve - realpath resolver (a test seam).
 * @returns the release short id, or undefined when the pointer is unusable.
 */
export function currentReleaseOf(pointer: string, resolve: (path: string) => string = path => realpathSync(path)): string | undefined {
  try {
    const id = shortReleaseId(resolve(pointer))
    return id === '' ? undefined : id
  } catch {
    return undefined
  }
}

/** Directory mtime, or undefined when the release directory is gone. */
function modifiedAt(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs
  } catch {
    return undefined
  }
}

/**
 * Compare the window's release with the pointer's release.
 * @param booted - short id this process booted with.
 * @param current - short id the pointer names.
 * @param bootedAt - booted release directory mtime, when readable.
 * @param currentAt - current release directory mtime, when readable.
 * @returns the pair only when the window is behind, otherwise undefined.
 */
export function releaseDrift(
  booted: string | undefined,
  current: string | undefined,
  bootedAt: number | undefined,
  currentAt: number | undefined,
): ReleaseDrift | undefined {
  if (booted === undefined || current === undefined) return undefined
  if (booted === current) return undefined
  if (bootedAt === undefined || currentAt === undefined) return undefined
  return bootedAt < currentAt ? { booted, current } : undefined
}

/**
 * Whether this process is behind, read from the runtime directory.
 * @param options - pid, lifecycle path and pointer path (tests override them).
 * @returns the drift pair, or undefined for a current window (and for any read
 *   that cannot answer: a missing log is not evidence of being behind).
 */
export function resolveReleaseDrift(options: {
  readonly pid?: number
  readonly lifecycle?: string
  readonly pointer?: string
} = {}): ReleaseDrift | undefined {
  const pid = options.pid ?? process.pid
  const lifecycle = options.lifecycle ?? DEFAULT_LIFECYCLE
  const pointer = options.pointer ?? DEFAULT_RELEASE_POINTER
  let text: string
  try {
    text = readFileSync(lifecycle, 'utf8')
  } catch {
    return undefined
  }
  const booted = bootReleaseOf(text, pid)
  const current = currentReleaseOf(pointer)
  if (booted === undefined || current === undefined) return undefined
  return releaseDrift(
    booted,
    current,
    modifiedAt(releaseDirectory(lifecycle, booted)),
    modifiedAt(currentReleasePath(pointer)),
  )
}

/**
 * Footer chip for a version: neutral while current, a warning once the window
 * is behind. Both states carry the version the window runs — the marker is what
 * changes, so a glance answers "am I up to date?" without a settings trip.
 * @param version - the running build's version, or undefined when unreadable.
 * @param drift - the drift pair, or undefined for a current window.
 * @param booted - immutable release id recorded by the launcher at boot.
 * @returns the chip, or undefined when there is no version to show.
 */
export function releaseChip(version: string | undefined, drift: ReleaseDrift | undefined, booted?: string): ReleaseChip | undefined {
  if (version === undefined || version === '') return undefined
  const label = booted ? `v${version}+${booted.slice(0, 8)}` : `v${version}`
  if (drift === undefined) return {
    text: label, tone: 'dim',
    ...(booted ? { detail: `running release ${booted}` } : {}),
  }
  return {
    text: `⚠️ ${label}`,
    tone: 'warning',
    detail: `running release ${drift.booted}, current release ${drift.current} — /restart loads it`,
  }
}

/** Release directory a short id names, beside the lifecycle log's `releases/`. */
function releaseDirectory(lifecycle: string, id: string): string {
  return join(dirname(lifecycle), 'releases', id)
}

/** The release directory the pointer resolves to. */
function currentReleasePath(pointer: string): string {
  try {
    return realpathSync(pointer)
  } catch {
    return pointer
  }
}

/** The sentence the chip's hover and the per-turn injection both start from. */
export function releaseDriftSummary(drift: ReleaseDrift): string {
  return `running release ${drift.booted}, current release ${drift.current}`
}

/** The notice heading; the healer matches rows by this exact signature. */
export const RELEASE_DRIFT_HEADING = '## Release drift — MUST'

/**
 * The per-turn instruction for a window that is behind.
 *
 * The text names both releases and one action, because the failure it repairs
 * is invisible from inside the window: a patch that is already shipped simply
 * is not there, and re-diagnosing its absence wastes the turn.
 * @param drift - the drift pair read for this window.
 * @returns one markdown block, model-facing.
 */
export function releaseRestartPrompt(drift: ReleaseDrift): string {
  return [
    RELEASE_DRIFT_HEADING,
    '',
    `This session's process booted runtime release \`${drift.booted}\`; \`~/.dsh/runtime/current\` is \`${drift.current}\`.`,
    'Everything patched into the runtime after the booted release is missing from this window, so a fix that is',
    'already shipped still looks broken here.',
    '',
    `MUST: call \`restart_session\` now — reason "stale runtime release ${drift.booted} → ${drift.current}" —`,
    'before any further work, then continue the task after the boot message. Until the replacement runs, do not',
    're-diagnose a failure this window reports.',
  ].join('\n')
}
