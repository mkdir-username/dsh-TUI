/**
 * Named-source `/fork`: which stored session the user named, and where its log
 * may be cut. Pure on purpose — the action owns the I/O, this file owns the rules.
 */

/** The subset of a session row this resolution needs; `SessionSummary` satisfies it. */
export interface ForkSessionRow {
  readonly id: string
  readonly title: { readonly text: string }
  readonly cwd: string
  readonly agentPreset: string | undefined
  readonly kind: { readonly kind: string }
}

export type ForkSourceMatch<T extends ForkSessionRow> =
  | { readonly kind: 'match'; readonly row: T }
  | { readonly kind: 'ambiguous'; readonly rows: readonly T[] }
  | { readonly kind: 'missing' }

const QUOTE_PAIRS: readonly (readonly [string, string])[] = [['"', '"'], ["'", "'"], ['“', '”'], ['„', '“'], ['«', '»']]

/** Below this length an id fragment is a word, not an id. */
const MIN_ID_PREFIX = 6

/** The text after `/fork`, without the quotes a user types around a title. */
export function parseForkArgument(raw: string): string | undefined {
  let text = raw.trim()
  for (const [open, close] of QUOTE_PAIRS) {
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
      text = text.slice(open.length, text.length - close.length).trim()
      break
    }
  }
  return text === '' ? undefined : text
}

/**
 * Ids win over titles — a sub-agent run stays forkable by id. Title matching
 * skips sub-agent runs: they are delegation artifacts, not conversations, and
 * their labels are generated, so naming one by label would be a false positive.
 */
export function resolveForkSource<T extends ForkSessionRow>(rows: readonly T[], query: string): ForkSourceMatch<T> {
  const needle = query.trim()
  if (needle === '') return { kind: 'missing' }
  const lower = needle.toLowerCase()
  const byId = rows.find(row => row.id.toLowerCase() === lower)
  if (byId !== undefined) return { kind: 'match', row: byId }
  if (needle.length >= MIN_ID_PREFIX) {
    const prefixed = rows.filter(row => row.id.toLowerCase().startsWith(lower))
    if (prefixed.length > 0) return prefixed.length === 1 ? { kind: 'match', row: prefixed[0]! } : { kind: 'ambiguous', rows: prefixed }
  }
  const titled = rows.filter(row => row.kind.kind !== 'subagent')
  const titleOf = (row: T): string => row.title.text.trim().toLowerCase()
  const exactly = titled.filter(row => titleOf(row) === lower)
  if (exactly.length > 0) return exactly.length === 1 ? { kind: 'match', row: exactly[0]! } : { kind: 'ambiguous', rows: exactly }
  const inside = titled.filter(row => titleOf(row).includes(lower))
  if (inside.length === 1) return { kind: 'match', row: inside[0]! }
  return inside.length > 1 ? { kind: 'ambiguous', rows: inside } : { kind: 'missing' }
}

/**
 * Split a stored log into the completed prefix and the still-open tail. Only
 * `turn/start` opens a turn, so trailing policy, title and model rows stay in
 * the copy; a tail with no `turn/start` is not an open turn at all.
 */
export function splitCompletedTurns<T extends { readonly type: string }>(events: readonly T[]): { readonly cut: T[]; readonly openTail: T[] } {
  const lastEnd = events.findLastIndex(event => event.type === 'turn/end')
  const lastStart = events.findLastIndex(event => event.type === 'turn/start')
  if (lastStart > lastEnd) return { cut: events.slice(0, lastStart), openTail: events.slice(lastStart) }
  return { cut: [...events], openTail: [] }
}
