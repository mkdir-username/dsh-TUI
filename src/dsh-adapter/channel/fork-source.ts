/**
 * Named-source `/fork`: which stored session the user named, and where its log
 * may be cut. Pure on purpose — the action owns the I/O, this file owns the rules.
 */

import type { TitleSource } from '../../adapter/ports/channel-session.js'
import { normalizeWorkspaceCwd } from '../../sessions/view.js'

/** The subset of a session row this resolution needs; `SessionSummary` satisfies it. */
export interface ForkSessionRow {
  readonly id: string
  readonly title: { readonly text: string; readonly source?: TitleSource }
  readonly cwd: string
  readonly agentPreset: string | undefined
  readonly kind: { readonly kind: string }
  readonly updatedAt?: number
  readonly createdAt?: number
}

/** Which tier answered: an id settles on a partial catalog, a name never does. */
export type ForkMatchVia = 'id' | 'title'

export type ForkSourceMatch<T extends ForkSessionRow> =
  | { readonly kind: 'match'; readonly row: T; readonly via: ForkMatchVia; readonly others: readonly T[] }
  | { readonly kind: 'ambiguous'; readonly rows: readonly T[] }
  | { readonly kind: 'missing' }

const QUOTE_PAIRS: readonly (readonly [string, string])[] = [['"', '"'], ["'", "'"], ['“', '”'], ['„', '“'], ['«', '»']]

/** Below this length an id fragment is a word, not an id. */
const MIN_ID_PREFIX = 6

/** Query words shorter than this carry no signal and would match everything. */
const MIN_TOKEN = 2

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

/** Case, punctuation and ё are noise in a name: `SDUI_TS` and `sdui ts` are the same name. */
function fold(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

/**
 * How strongly a title answers the query. Tiers, not a fuzzy distance: a weaker
 * match must never outrank a stronger one just because it is newer.
 */
const STRENGTH = { exact: 4, folded: 3, contained: 2, words: 1 } as const

function strengthOf(title: string, foldedQuery: string, rawQuery: string): number {
  if (title.trim().toLowerCase() === rawQuery.toLowerCase()) return STRENGTH.exact
  const foldedTitle = fold(title)
  if (foldedTitle === foldedQuery) return STRENGTH.folded
  if (foldedTitle.includes(foldedQuery)) return STRENGTH.contained
  const words = foldedQuery.split(' ').filter(word => word.length >= MIN_TOKEN)
  if (words.length > 0 && words.every(word => foldedTitle.includes(word))) return STRENGTH.words
  return 0
}

/**
 * The judgement `/fork` makes on its own instead of asking the user: of several
 * sessions sharing a name, which one is meant. Order — the session you are in,
 * your own workspace, the stronger name, a real title over a folder-name
 * stand-in, then the freshest, then the newest, then id. Every key is already
 * in the catalog, so the same catalog always yields the same pick.
 */
function rank<T extends ForkSessionRow>(rows: readonly T[], cwd: string | undefined, selfId: string | undefined): readonly T[] {
  const own = cwd === undefined ? '' : normalizeWorkspaceCwd(cwd)
  const key = (row: T): readonly number[] => [
    selfId !== undefined && row.id === selfId ? 1 : 0,
    own !== '' && normalizeWorkspaceCwd(row.cwd) === own ? 1 : 0,
    row.title.source === 'fallback' ? 0 : 1,
  ]
  return [...rows].sort((left, right) => {
    const a = key(left)
    const b = key(right)
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return b[index]! - a[index]!
    }
    if ((left.updatedAt ?? 0) !== (right.updatedAt ?? 0)) return (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
    if ((left.createdAt ?? 0) !== (right.createdAt ?? 0)) return (right.createdAt ?? 0) - (left.createdAt ?? 0)
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
}

/**
 * Ids win over titles — a sub-agent run stays forkable by id. Title matching
 * skips sub-agent runs: they are delegation artifacts, not conversations, and
 * their labels are generated, so naming one by label would be a false positive.
 *
 * An id prefix shared by two sessions stays a refusal: the user typed an id, and
 * nothing distinguishes the two but more characters. A name never refuses — it is
 * ranked, and the alternatives travel with the pick so the action can report them.
 */
export function resolveForkSource<T extends ForkSessionRow>(
  rows: readonly T[],
  query: string,
  cwd?: string,
  selfId?: string,
): ForkSourceMatch<T> {
  const needle = query.trim()
  if (needle === '') return { kind: 'missing' }
  const lower = needle.toLowerCase()
  const byId = rows.find(row => row.id.toLowerCase() === lower)
  if (byId !== undefined) return { kind: 'match', row: byId, via: 'id', others: [] }
  if (needle.length >= MIN_ID_PREFIX) {
    const prefixed = rows.filter(row => row.id.toLowerCase().startsWith(lower))
    if (prefixed.length > 0) {
      return prefixed.length === 1
        ? { kind: 'match', row: prefixed[0]!, via: 'id', others: [] }
        : { kind: 'ambiguous', rows: prefixed }
    }
  }
  const foldedQuery = fold(needle)
  if (foldedQuery === '') return { kind: 'missing' }
  const scored = rows
    .filter(row => row.kind.kind !== 'subagent')
    .map(row => ({ row, strength: strengthOf(row.title.text, foldedQuery, needle) }))
    .filter(entry => entry.strength > 0)
  if (scored.length === 0) return { kind: 'missing' }
  const strongest = Math.max(...scored.map(entry => entry.strength))
  const ordered = rank(scored.filter(entry => entry.strength === strongest).map(entry => entry.row), cwd, selfId)
  return { kind: 'match', row: ordered[0]!, via: 'title', others: ordered.slice(1) }
}

/**
 * Split a stored log into the completed prefix and the still-open tail. Only
 * `turn/start` opens a turn, so trailing policy, title and model rows stay in
 * the copy; a tail with no `turn/start` is not an open turn at all.
 */
export function splitCompletedTurns<T extends { readonly type: string }>(events: readonly T[]): { cut: T[]; openTail: T[] } {
  const lastEnd = events.findLastIndex(event => event.type === 'turn/end')
  const lastStart = events.findLastIndex(event => event.type === 'turn/start')
  if (lastStart > lastEnd) return { cut: events.slice(0, lastStart), openTail: events.slice(lastStart) }
  return { cut: [...events], openTail: [] }
}
