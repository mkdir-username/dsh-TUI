#!/usr/bin/env node
/**
 * Route a symptom or a set of changed paths to the curated gates that prove it.
 *
 *   node scripts/agent-map.mjs --where "статуслайн не обновляется"
 *   node scripts/agent-map.mjs --check src/screens/StatusLine.tsx
 *   node scripts/agent-map.mjs --check --staged
 *   node scripts/agent-map.mjs --md
 *   node scripts/agent-map.mjs --validate
 *
 * Exit codes: 0 answered (including "no match"), 1 the map itself is broken.
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { areaCoverage, gatesFor, loadMap, MAP_PATH, matchAreas, readPackageScripts, renderMarkdown, resolvePaths, validateMap } from './lib/agent-map.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const args = process.argv.slice(2)
const FLAGS = ['--json', '--validate', '--check', '--staged', '--md', '--where']
const loaded = loadMap(root)
if (!loaded.map) {
  console.error(`${MAP_PATH}: ${loaded.issues.map(issue => issue.message).join('; ')}`)
  process.exit(1)
}
const map = loaded.map
const json = args.includes('--json')
const rest = args.filter(arg => !FLAGS.includes(arg))

const changedFiles = () => {
  const staged = args.includes('--staged')
  const tracked = spawnSync('git', ['diff', '--name-only', ...(staged ? ['--cached'] : ['HEAD'])], { cwd: root, encoding: 'utf8' })
  const untracked = staged ? { stdout: '' } : spawnSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  return [...new Set(`${tracked.stdout ?? ''}\n${untracked.stdout ?? ''}`.split('\n').filter(Boolean))].sort()
}

const scripts = readPackageScripts(root)

const printChain = gates => {
  console.log('gates:')
  for (const gate of gates) console.log(`  - ${gate.cmd}  # ${gate.areas.join(', ')}`)
  console.log('run:')
  console.log(`  ${gates.map(gate => gate.cmd).join(' && ')}`)
}

const printCoverage = areaIds => {
  for (const id of areaIds) {
    const area = map.areas.find(candidate => candidate.id === id)
    if (!area) continue
    const { coverage, unreached } = areaCoverage(root, area, scripts)
    if (coverage === 'focused') continue
    console.log(`partial: ${id} — no import-verifiable gate reaches ${unreached.join(', ')}`)
  }
}

if (args.includes('--validate')) {
  const issues = validateMap({ root, map, scripts: readPackageScripts(root) })
  for (const issue of issues) console.error(`${issue.code}: ${issue.message}`)
  if (issues.length > 0) process.exit(1)
  console.log(`${MAP_PATH}: ${map.areas.length} areas, ${map.areas.reduce((sum, area) => sum + area.gates.length, 0)} gate commands`)
  process.exit(0)
}

if (args.includes('--md')) {
  const coverageById = Object.fromEntries(map.areas.map(area => [area.id, areaCoverage(root, area, scripts).coverage]))
  process.stdout.write(renderMarkdown(map, coverageById))
  process.exit(0)
}

if (args.includes('--check')) {
  const files = rest.length > 0 ? rest : changedFiles()
  if (files.length === 0) {
    console.log('no changed files: pass paths, or stage something and rerun with --check --staged')
    process.exit(0)
  }
  const resolved = resolvePaths({ map, files })
  const gates = gatesFor(map, resolved.flatMap(entry => entry.areas))
  if (json) {
    console.log(JSON.stringify({ files: resolved, gates, coverage: resolved.flatMap(entry => entry.areas).filter((id, index, all) => all.indexOf(id) === index).map(id => ({ id, ...areaCoverage(root, map.areas.find(area => area.id === id), scripts) })) }, null, 2))
    process.exit(0)
  }
  console.log(`changed: ${resolved.length}`)
  for (const entry of resolved) console.log(`  ${entry.file} -> ${entry.areas.length > 0 ? entry.areas.join(', ') : `unmapped (${entry.unmapped})`}`)
  if (gates.length > 0) printChain(gates)
  for (const entry of resolved.filter(item => item.unmapped)) console.log(`unmapped: ${entry.unmapped} has no area; fallback: pnpm verify:build`)
  printCoverage([...new Set(resolved.flatMap(entry => entry.areas))])
  process.exit(0)
}

const queryIndex = args.indexOf('--where')
const query = queryIndex >= 0 ? (args[queryIndex + 1] ?? '') : rest.join(' ')
if (query.trim() === '') {
  console.error('usage: agent-map.mjs --where "<symptom>" | --check [--staged] [paths…] | --md | --validate')
  process.exit(1)
}
const matched = matchAreas(map, query)
const gates = gatesFor(map, matched.map(entry => entry.id))
if (json) {
  console.log(JSON.stringify({ query, areas: matched, gates }, null, 2))
  process.exit(0)
}
console.log(`query: ${query}`)
if (matched.length === 0) {
  console.log(`no match among ${map.areas.length} areas`)
  console.log('fallback: pnpm verify:build')
  process.exit(0)
}
console.log('areas:')
for (const entry of matched) console.log(`  ${entry.id}  # keywords: ${entry.hits.join(', ')}`)
printChain(gates)
printCoverage(matched.map(entry => entry.id))
for (const doc of [...new Set(matched.map(entry => map.areas.find(area => area.id === entry.id)?.doc).filter(Boolean))]) console.log(`doc: ${doc}`)
