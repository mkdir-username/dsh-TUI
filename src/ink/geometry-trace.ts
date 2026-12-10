/**
 * Geometry forensics — per-frame scroll-geometry trace (issues #421/#433).
 *
 * `DSH_TUI_GEOMETRY_TRACE=<file>` appends one JSON line per painted frame:
 * the frame's trigger cause, every ScrollBox's resolved geometry (scrollTop
 * before/after follow + drain + virtual clamp, scrollHeight/maxScroll
 * prev/cur, sticky/shrunk/grew flags, clamp bounds), the MessageList
 * virtualization window, and aux counters (e.g. PromptInput content rows).
 *
 * Zero overhead when the env is unset: every entry point returns on a
 * module-const boolean, so the disabled path is a single predictable branch.
 *
 * Navigation notes (scrollTo / scrollToElement / scrollToBottom) carry the
 * caller that took the reader's intent: `wheelDir` shows the follow is off,
 * this shows who turned it off, which a frame dump alone cannot answer.
 *
 * Ordering contract: causes and React-side notes (list geometry, aux) land
 * BETWEEN frames — at event/commit time, before the throttled paint. The
 * renderer adds scroll geometry during the paint; endGeometryFrame flushes
 * and resets. First-noted cause wins (the origin of the frame chain); no
 * note at paint time means a plain reconciler commit.
 */
import { appendFileSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export type FrameCause =
  | 'react-commit'
  | 'animation'
  | 'scroll'
  | 'scroll-drain'
  | 'overlay-shrink'
  | 'measure'
  | 'resize'
  | 'reanchor'
  | 'immediate'

export const GEOMETRY_TRACE_ENABLED = process.env.DSH_TUI_GEOMETRY_TRACE !== undefined &&
  process.env.DSH_TUI_GEOMETRY_TRACE !== ''

const TRACE_PATH = process.env.DSH_TUI_GEOMETRY_TRACE ?? ''

export type ScrollGeometryNote = {
  sticky: boolean
  shrunk: boolean
  grew: boolean
  atBottom: boolean
  /** Direction of the reader's last wheel notch: -1 up, 1 down, 0 explicit navigation. */
  wheelDir: number
  /** scrollTop captured before at-bottom follow (the user's logical view). */
  scrollTopBeforeFollow: number
  /** scrollTop after pendingScrollDelta drain, before clamps. */
  cur: number
  /** scrollTop written back to the DOM node (post follow/drain, pre virtual clamp). */
  scrollTop: number
  /** What actually gets painted this frame (post cMin/cMax virtual clamp). */
  renderScrollTop: number
  scrollHeight: number
  prevScrollHeight: number
  innerHeight: number
  maxScroll: number
  prevMaxScroll: number
  clampMin: number | null
  clampMax: number | null
}

export type ListGeometryNote = {
  start: number
  end: number
  topPad: number
  bottomPad: number
  /** Estimated total content height from cached row heights. */
  total: number
  base: number
  sticky: boolean
  pending: number
  viewport: number
  termRows: number
  columns: number
  rowCount: number
}

/**
 * Why the reader's anchor did or did not move this commit. The eye's question
 * after a scroll jump is never "what is scrollTop" but "did the correction
 * that should have held my row fire, and what dropped it" — the guards in
 * MessageList decide that, and they are otherwise invisible in a frame dump.
 *
 * `predicted` is the render-pass delta (estimate-space, used to scan the mount
 * window); `applied` is what the post-commit write actually moved. A frame
 * with `applied === 0` and a non-zero `predicted` paints the reader's rows
 * displaced by `predicted` until a later commit corrects them — the class of
 * one-frame 1-3 row bounce this note exists to name.
 */
export type AnchorTraceNote = {
  rowId: number | null
  /** The anchor row's content-space top recorded last commit. */
  prevTop: number | null
  /** The anchor row's top on the layout this commit rendered. */
  measuredTop: number | null
  /** Render-pass estimate delta (positive = content above grew). */
  predicted: number
  /** Rows the committed position was shifted by this commit. */
  applied: number
  drop: 'none' | 'no-anchor' | 'sticky' | 'moved' | 'row-gone' | 'edge'
  /** A wheel drain was in flight for this commit. */
  draining: boolean
  /** Committed position after the correction. */
  scrollTop: number
}

/**
 * An explicit navigation (`scrollTo` / `scrollToElement` / `scrollToBottom`)
 * and the source that asked for it. These are the only entry points that reset
 * the reader's wheel intent, so this note answers "the follow re-attached — who
 * did it" without a debugger attached to a live trackpad gesture.
 */
export type NavigationTraceNote = {
  kind: 'to' | 'element' | 'bottom'
  /** First caller outside node_modules and this renderer pair, as `dir/file:line`. */
  from: string
}

interface TraceState {
  frame: number
  cause: FrameCause | null
  scroll: ScrollGeometryNote[]
  list: ListGeometryNote | null
  anchor: AnchorTraceNote | null
  nav: NavigationTraceNote[]
  aux: Record<string, number>
}

let state: TraceState = {
  frame: -1,
  cause: null,
  scroll: [],
  list: null,
  anchor: null,
  nav: [],
  aux: {}
}

/** Tag the origin of the next painted frame. First note in the window wins. */
export function noteFrameCause(cause: FrameCause): void {
  if (!GEOMETRY_TRACE_ENABLED) return
  if (state.cause === null) state.cause = cause
}

/** Renderer-side note, one per ScrollBox encountered during the paint. */
export function noteScrollGeometry(note: ScrollGeometryNote): void {
  if (!GEOMETRY_TRACE_ENABLED) return
  state.scroll.push(note)
}

/** React-side note from MessageList's virtualization pass (latest wins). */
export function noteListGeometry(note: ListGeometryNote): void {
  if (!GEOMETRY_TRACE_ENABLED) return
  state.list = note
}

/** React-side anchor decision for this commit (latest wins). */
export function noteAnchorTrace(note: AnchorTraceNote): void {
  if (!GEOMETRY_TRACE_ENABLED) return
  state.anchor = note
}

/** Scalar forensics (PromptInput content rows, …). Latest wins. */
export function noteAuxNumber(key: string, value: number): void {
  if (!GEOMETRY_TRACE_ENABLED) return
  state.aux[key] = value
}

/** Frames that are the trace itself, never the answer to "who asked for this". */
const SKIPPED_CALLERS = ['/ink/components/ScrollBox.', '/ink/geometry-trace.']

/**
 * `dir/file:line` of the code that called into the scroll box. React's own
 * dispatcher is skipped along with node_modules: it names the component being
 * re-rendered, not the line that decided to pin the transcript.
 */
function navigationCaller(): string {
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 30
  const stack = new Error().stack ?? ''
  Error.stackTraceLimit = limit
  for (const line of stack.split('\n').slice(1)) {
    if (line.includes('node_modules')) continue
    if (SKIPPED_CALLERS.some(skip => line.includes(skip))) continue
    const match = /\(?([^()\s]+):(\d+):\d+\)?$/.exec(line)
    if (match === null) continue
    return `${match[1]!.split('/').slice(-2).join('/')}:${match[2]}`
  }
  return 'unknown'
}

/** Tag a navigation with its caller. Per frame, not latest-wins: two
 *  navigations landing before one paint are exactly the case worth seeing both. */
export function noteNavigation(kind: NavigationTraceNote['kind']): void {
  const note = { kind, from: navigationCaller() }
  // Recorded with the trace off as well: the report this exists for arrives
  // long after the session started, and the navigation that caused it is gone
  // by then. A handful of entries per session, so the stack read is affordable.
  NAV_HISTORY.push(note)
  if (NAV_HISTORY.length > NAV_HISTORY_LIMIT) NAV_HISTORY.shift()
  if (!GEOMETRY_TRACE_ENABLED) return
  state.nav.push(note)
}

/** The navigations the reader's session actually performed, newest last. */
const NAV_HISTORY: NavigationTraceNote[] = []
const NAV_HISTORY_LIMIT = 5

export type FollowReattachDetail = {
  cause: string
  /** scrollTop captured before the follow moved the view. */
  from: number
  /** Where the follow pinned it. */
  to: number
  maxScroll: number
  prevMaxScroll: number
  scrollHeight: number
  prevScrollHeight: number
  innerHeight: number
  clampMin: number | undefined
  clampMax: number | undefined
}

const FORENSICS_PATH = join(homedir(), '.dsh-tui', 'scroll-forensics.jsonl')
const FORENSICS_LIMIT_BYTES = 128 * 1024
let forensicsTruncated = false

/**
 * The reader asked to stay put (a wheel notch broke the follow, no navigation
 * and no wheel came after) and the follow re-attached anyway, moving the view by
 * `to - from` rows. That movement is indistinguishable from "my scroll drifted"
 * at the terminal, and it cannot be reproduced on demand — so it writes itself
 * down instead. Bounded file, never throws: rendering must survive forensics.
 */
export function recordFollowReattach(detail: FollowReattachDetail): void {
  try {
    mkdirSync(dirname(FORENSICS_PATH), { recursive: true })
    if (forensicsTruncated) return
    const size = statSync(FORENSICS_PATH, { throwIfNoEntry: false })?.size ?? 0
    if (size > FORENSICS_LIMIT_BYTES) {
      forensicsTruncated = true
      return
    }
    appendFileSync(FORENSICS_PATH, JSON.stringify({
      t: new Date().toISOString(),
      pid: process.pid,
      ...detail,
      moved: detail.to - detail.from,
      nav: NAV_HISTORY
    }) + '\n')
  } catch {
    // Forensics never break rendering.
  }
}

/** Paint begins: just tag the frame id — inter-frame notes belong to it. */
export function beginGeometryFrame(frame: number): void {
  if (!GEOMETRY_TRACE_ENABLED) return
  state.frame = frame
}

/** Paint ends: flush one JSON line and reset the inter-frame window. */
export function endGeometryFrame(durationMs: number): void {
  if (!GEOMETRY_TRACE_ENABLED) return
  if (state.frame >= 0) {
    const line = JSON.stringify({
      t: new Date().toISOString(),
      frame: state.frame,
      cause: state.cause ?? 'react-commit',
      ms: Math.round(durationMs * 10) / 10,
      scroll: state.scroll,
      list: state.list,
      anchor: state.anchor,
      nav: state.nav,
      aux: state.aux
    })
    try {
      appendFileSync(TRACE_PATH, line + '\n')
    } catch {
      // Unwritable path etc. — forensics must never break rendering.
    }
  }
  state = { frame: -1, cause: null, scroll: [], list: null, anchor: null, nav: [], aux: {} }
}
