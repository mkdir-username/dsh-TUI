/** `<stem>_N`: the first copy is `_2`; the `_\d+` tail belongs to the copy, not the name. */
export function nextForkTitle(base: string, existing: Iterable<string>): string {
  const stem = base.trim().replace(/_\d+$/u, '')
  const used = new Set(existing)
  let index = 2
  while (used.has(`${stem}_${index}`)) index += 1
  return `${stem}_${index}`
}
