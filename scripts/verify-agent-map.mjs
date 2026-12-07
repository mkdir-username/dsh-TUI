/**
 * Agent map gate: the map exists, parses, and every gate it names still
 * resolves; a broken map fails here instead of misleading an agent.
 * Run: node scripts/verify-agent-map.mjs
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { areaCoverage, gatesFor, loadMap, MAP_PATH, matchAreas, readPackageScripts, reachSources, resolvePaths, validateMap } from './lib/agent-map.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const loaded = loadMap(root)
assert.ok(loaded.map, `${MAP_PATH} must parse: ${JSON.stringify(loaded.issues)}`)

const scripts = readPackageScripts(root)
const issues = validateMap({ root, map: loaded.map, scripts })
assert.deepEqual(issues, [], `map issues:\n${issues.map(issue => `${issue.code}: ${issue.message}`).join('\n')}`)

const map = loaded.map

// Routing: a real file reaches its area, a stranger reports its top-level root
// instead of inheriting a neighbour's gates.
const byPath = resolvePaths({ map, files: ['src/screens/StatusLine.tsx', 'src/somewhere-new/thing.ts', 'docs/agent/map.json'] })
assert.deepEqual(byPath[0].areas, ['statusline'], 'the status line file belongs to the statusline area')
assert.equal(byPath[0].unmapped, null)
assert.deepEqual(byPath[1].areas, [], 'an unknown directory must not inherit an area')
assert.equal(byPath[1].unmapped, 'src/somewhere-new', 'an unknown file reports its top-level root')
assert.ok(byPath[2].areas.includes('repo-meta'), 'the map itself belongs to repo-meta')

// Symptoms: Russian and English phrases reach the same area, and a phrase that
// matches nothing returns an empty list instead of picking a neighbour.
const russian = matchAreas(map, 'статуслайн не обновляется')
assert.equal(russian[0]?.id, 'statusline', `a Russian symptom must reach its area, got ${JSON.stringify(russian)}`)
const english = matchAreas(map, 'the status line overflows at 60 columns')
assert.equal(english[0]?.id, 'statusline', `an English symptom must reach its area, got ${JSON.stringify(english)}`)
assert.deepEqual(matchAreas(map, 'zzz-no-such-thing'), [], 'an unmatched phrase returns no areas')
assert.ok(matchAreas(map, 'форк').length > 0, 'a Russian stem matches the fork area')
assert.ok(!matchAreas(map, 'система не работает').some(entry => entry.id === 'themes'), 'a keyword inside another word is not a hit')

// Gates: one command per area order, no duplicates, areas attributed.
const gated = gatesFor(map, ['statusline'])
assert.ok(gated.some(gate => gate.cmd === 'pnpm verify:status-fields'), 'the statusline area names its proving gate')
assert.equal(new Set(gated.map(gate => gate.cmd)).size, gated.length, 'the same command appears once')
assert.equal(gatesFor(map, ['statusline', 'statusline']).length, gated.length, 'a repeated area does not duplicate gates')
assert.ok(gated.every(gate => gate.areas.includes('statusline')), 'every gate carries its area')

// The gate catalogue is real: a gate command that resolves to scripts that read
// source must reach at least one file, otherwise the map is claiming proof it
// does not have.
assert.ok(reachSources(root, 'scripts/verify-fork-named.ts').includes('src/dsh-adapter/channel/session-fork.ts'), 'a gate reaches the source it exercises')

// Coverage is derived from the gates and never stored: the map cannot claim an
// area is proven when a path in it is reached by nothing.
const i18nArea = map.areas.find(area => area.id === 'i18n')
assert.equal(areaCoverage(root, i18nArea, scripts).coverage, 'focused', 'a single-file area whose gate imports it is focused')
const syntheticArea = { id: 'synthetic', keywords: ['synthetic'], paths: ['src/math'], gates: [{ cmd: 'pnpm verify:i18n' }] }
const syntheticCoverage = areaCoverage(root, syntheticArea, scripts)
assert.equal(syntheticCoverage.coverage, 'partial', 'an area with a path no gate reaches is partial')
assert.deepEqual(syntheticCoverage.unreached, ['src/math'], 'the partial verdict names the unproven path')
const launcherArea = map.areas.find(area => area.id === 'launcher-update')
const launcherCoverage = areaCoverage(root, launcherArea, scripts)
assert.equal(launcherCoverage.coverage, 'focused', 'a declared gate covers the area it names')
assert.ok(launcherCoverage.declared.every(entry => typeof entry.reason === 'string' && entry.reason.length > 0), 'every declared gate carries its reason')

const storedCoverage = structuredClone(map)
storedCoverage.areas[0].coverage = 'focused'
assert.ok(validateMap({ root, map: storedCoverage, scripts }).some(issue => issue.code === 'area-coverage'), 'a stored coverage field is rejected')

const silentDeclared = structuredClone(map)
delete silentDeclared.areas.find(area => area.id === 'launcher-update').gates[0].reason
assert.ok(validateMap({ root, map: silentDeclared, scripts }).some(issue => issue.code === 'gate-closure-reason'), 'a declared gate without a reason is rejected')

const storedGap = structuredClone(map)
storedGap.areas.find(area => area.id === 'statusline').paths = ['src/math']
assert.ok(validateMap({ root, map: storedGap, scripts }).some(issue => issue.code === 'area-unproven'), 'an area whose gates reach none of its paths is rejected')

// The entry an agent actually types: paths in, gates out.
const run = args => spawnSync(process.execPath, ['scripts/agent-map.mjs', ...args], { cwd: root, encoding: 'utf8' })
const check = run(['--check', 'src/screens/StatusLine.tsx'])
assert.equal(check.status, 0, `agent:map --check must exit 0: ${check.stderr}`)
assert.match(check.stdout, /statusline/, 'the check output names the area')
assert.match(check.stdout, /pnpm verify:status-fields/, 'the check output names the proving gate')
assert.match(check.stdout, /run:/, 'the check output ends with one copyable chain')
assert.doesNotMatch(check.stdout, /partial: statusline/, 'a covered area is not reported as partial')

const where = run(['--where', 'статуслайн не обновляется'])
assert.equal(where.status, 0, `agent:map --where must exit 0: ${where.stderr}`)
assert.match(where.stdout, /statusline/, 'the phrase query names the area')
assert.match(where.stdout, /run:/, 'the phrase query ends with one copyable chain')

const unmatched = run(['--where', 'zzz-no-such-thing'])
assert.equal(unmatched.status, 0, 'an unmatched phrase is not a failure')
assert.match(unmatched.stdout, /fallback: pnpm verify:build/, 'an unmatched phrase falls back to the full gate')

const unmapped = run(['--check', 'src/somewhere-new/thing.ts'])
assert.equal(unmapped.status, 0, 'an unmapped path is not a failure')
assert.match(unmapped.stdout, /unmapped: src\/somewhere-new/, 'an unmapped path is reported by its root')
assert.match(unmapped.stdout, /pnpm verify:build/, 'an unmapped path falls back to the full gate')

const rendered = run(['--md'])
assert.equal(rendered.status, 0, `agent:map --md must exit 0: ${rendered.stderr}`)
assert.match(rendered.stdout, /\| Area \| Coverage \| Paths \| Gates \|/, 'the rendered map carries a coverage column')
assert.match(rendered.stdout, /\| `i18n` \| focused \|/, 'a proven area renders as focused')
const census = Object.fromEntries(map.areas.map(area => [area.id, areaCoverage(root, area, scripts).coverage]))
const partialIds = Object.keys(census).filter(id => census[id] === 'partial')
if (partialIds.length > 0) {
  assert.ok(rendered.stdout.includes(`| \`${partialIds[0]}\` | partial |`), 'an area the coverage calls partial renders as partial')
} else {
  assert.doesNotMatch(rendered.stdout, /\| partial \|/, 'every area renders as focused when the coverage says so')
}

const validated = run(['--validate'])
assert.equal(validated.status, 0, `agent:map --validate must exit 0: ${validated.stderr}`)
assert.match(validated.stdout, /\d+ areas, \d+ gate commands/, 'the validator reports the map size')

// The map rides on the commit path, not on someone remembering to ask: the hook
// validates it and prints the proving gates, the installer puts the hook in place.
const hookSource = readFileSync(join(root, 'scripts/git/pre-commit.sh'), 'utf8')
assert.match(hookSource, /agent-map\.mjs --validate/, 'the commit hook validates the map')
assert.match(hookSource, /agent-map\.mjs --check --staged/, 'the commit hook prints the proving gates for the staged change')
assert.ok(existsSync(join(root, 'scripts/install-git-hooks.mjs')), 'the hook installer exists')
assert.match(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.prepare, /install-git-hooks\.mjs --auto/, 'the install lifecycle puts the hook in place, so a fresh clone needs no memory')

console.log('verify:agent-map OK')
