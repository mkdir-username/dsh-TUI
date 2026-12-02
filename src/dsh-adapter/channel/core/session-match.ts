import type { SessionSummary } from '../../../adapter/ports/channel-session.js'

const normalize = (value: string): string => value.replace(/\s+/gu, ' ').trim().toLowerCase()

export type SessionMatch =
  | { readonly kind: 'one'; readonly id: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'many'; readonly ids: readonly string[] }

/** `/fork <name|id>`: the id wins, then an exact title; a partial title is refused. */
export function matchSessionByName(argument: string, rows: readonly SessionSummary[]): SessionMatch {
  const wanted = normalize(argument)
  if (wanted === '') return { kind: 'none' }
  const byId = rows.find(row => row.id === argument.trim())
  if (byId !== undefined) return { kind: 'one', id: byId.id }
  const matches = rows.filter(row => normalize(row.title.text) === wanted)
  if (matches.length === 0) return { kind: 'none' }
  if (matches.length > 1) return { kind: 'many', ids: matches.map(row => row.id) }
  return { kind: 'one', id: matches[0]!.id }
}
