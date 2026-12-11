/**
 * analyse-cpuprofile — inclusive and self time from a V8 `.cpuprofile`.
 *
 * Inclusive time has to be deduplicated per FUNCTION, not per profile node:
 * a recursive call produces a new node at every depth, so summing by node id
 * charges one recursive function once per stack level. That mistake reported
 * `layoutNode` at 74% while its only entry point `calculateLayout` sat at 6%.
 *
 * Run: node scripts/analyse-cpuprofile.mjs <file.cpuprofile> [topN] [filter]
 */
import { readFileSync } from 'node:fs'

const file = process.argv[2]
if (file === undefined) {
  console.error('usage: node scripts/analyse-cpuprofile.mjs <file.cpuprofile> [topN] [filter]')
  process.exit(2)
}
const topN = Number(process.argv[3] ?? 20)
const filter = new RegExp(process.argv[4] ?? '.', 'i')

const prof = JSON.parse(readFileSync(file, 'utf8'))
const byId = new Map(prof.nodes.map(n => [n.id, n]))
const parent = new Map()
for (const n of prof.nodes) for (const c of n.children ?? []) parent.set(c, n.id)

const shortUrl = url => (url || '').replace(/^.*\/(dsh-tui-fork|node_modules)\//, '$1/')
const label = n => `${n.callFrame.functionName || '(anon)'} @ ${shortUrl(n.callFrame.url)}:${n.callFrame.lineNumber + 1}`

const total = prof.samples.length
const incl = new Map()
const self = new Map()
for (const id of prof.samples) {
  const seen = new Set()
  for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
    const n = byId.get(cur)
    if (n === undefined) break
    const k = label(n)
    if (seen.has(k)) continue
    seen.add(k)
    incl.set(k, (incl.get(k) ?? 0) + 1)
  }
  const leaf = byId.get(id)
  if (leaf !== undefined) self.set(label(leaf), (self.get(label(leaf)) ?? 0) + 1)
}

const pct = v => `${((v / total) * 100).toFixed(1).padStart(6)}%`
const print = (title, m) => {
  console.log(`=== ${title} ===`)
  for (const [k, v] of [...m].filter(([k]) => filter.test(k)).sort((a, b) => b[1] - a[1]).slice(0, topN)) {
    console.log(`${pct(v)}  ${k}`)
  }
}
print('INCLUSIVE (per function, recursion deduplicated)', incl)
print('SELF', self)
console.log(`samples=${total}`)
