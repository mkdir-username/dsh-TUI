/**
 * Prefix sums of row heights for the mount window, computed incrementally.
 *
 * The window's geometry needs the running top of every row: the mount window
 * itself, the spacers above and below it, the scroll anchor's comparison and the
 * turn rail's measured tops. Every one of those reads the scan, so it runs on
 * every render — and it is a height lookup per row, which made a frame's cost
 * follow the transcript's length (12k lookups on a 12k-row session).
 *
 * A lookup is only needed when one of the scan's inputs moved: heights come from
 * a Map that bumps `heightsGen` at every mutation, and the row list is rebuilt
 * under a new `windowGen` (a filtered, folded or appended window is a different
 * list). While both versions and the row count stand, the previous sums are the
 * current sums.
 */
import type { ChatRow } from '../dsh-adapter/channel.js'

/** A prefix scan, plus the versions it was computed under. */
export interface RowOffsetsScan {
  /** Row index → content-space top. The buffer is reused by the next scan. */
  readonly offsets: number[]
  /** Content-space height of the whole list. */
  readonly total: number
  readonly heightsGen: number
  readonly windowGen: number
  readonly length: number
}

/**
 * @param previous - The previous scan, or undefined for the first one.
 * @param rows - The visible window, in display order.
 * @param heightOf - A row's measured height, or its fallback estimate.
 * @param heightsGen - Bumped whenever a measured height changes.
 * @param windowGen - Bumped whenever the visible window is rebuilt.
 */
export function rowOffsets(
  previous: RowOffsetsScan | undefined,
  rows: readonly ChatRow[],
  heightOf: (row: ChatRow) => number,
  heightsGen: number,
  windowGen: number,
): RowOffsetsScan {
  if (
    previous !== undefined &&
    previous.heightsGen === heightsGen &&
    previous.windowGen === windowGen &&
    previous.length === rows.length
  ) return previous
  const offsets = previous?.offsets ?? []
  const length = rows.length
  offsets.length = length
  let total = 0
  for (let index = 0; index < length; index += 1) {
    offsets[index] = total
    total += heightOf(rows[index]!)
  }
  return { offsets, total, heightsGen, windowGen, length }
}
