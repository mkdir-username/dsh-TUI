/**
 * Pure core of the agent map.
 *
 * The map answers the question an agent asks at the start of every task:
 * given these paths (or this symptom), which curated gates prove the change?
 * It is data (`docs/agent/map.json`), not a second repository layout: a path
 * outside every area is reported as unmapped instead of inheriting a
 * neighbour's gates, so a missing entry can never look green.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

export const MAP_PATH = 'docs/agent/map.json'

const posixPath = path => path.split(sep).join('/')
const SHELL_SPLIT = /\s*(?:&&|\|\|)\s*/
const COMMENT_BLOCK = /^\s*\/\*[\s\S]*?\*\//gm
const COMMENT_LINE = /^\s*(?:\/\/|\*)[^\n]*$/gm
// A comment that quotes an import is not an import; only line-anchored comments
// are stripped, so a glob or URL inside a string survives.
const stripComments = source => source.replace(COMMENT_BLOCK, '').replace(COMMENT_LINE, '')
const IMPORT_SPEC = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"](\.[^'"]+)['"]/g
const SCRIPT_SUFFIXES = ['', '.ts', '.tsx', '.mjs', '.js', '/index.ts', '/index.tsx']

export function loadMap(root) {
  const file = join(root, MAP_PATH)
  if (!existsSync(file)) return { map: null, file, issues: [{ code: 'map-missing', message: `${MAP_PATH} does not exist` }] }
  try {
    return { map: JSON.parse(readFileSync(file, 'utf8')), file, issues: [] }
  } catch (error) {
    return { map: null, file, issues: [{ code: 'map-json', message: `${MAP_PATH} is not valid JSON: ${error.message}` }] }
  }
}

export function readPackageScripts(root) {
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts ?? {}
}

export function gateScripts(command, scripts, seen = new Set()) {
  const out = []
  for (const part of command.split(SHELL_SPLIT)) {
    const tokens = part.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    const alias = npmAlias(tokens, scripts, seen)
    if (alias) {
      out.push(...gateScripts(scripts[alias], scripts, seen))
      continue
    }
    const script = tokens.find(token => /^(?:scripts|cli|bin)\//.test(token) && /(?:\.mjs|[cm]?[jt]sx?)$/.test(token))
    if (script && tokens.includes('node')) out.push(posixPath(script))
  }
  return out
}

function npmAlias(tokens, scripts, seen) {
  if (tokens[0] !== 'npm' && tokens[0] !== 'pnpm') return null
  const name = tokens[1] === 'run' ? tokens[2] : tokens[1]
  if (!name || !scripts[name] || seen.has(name)) return null
  seen.add(name)
  return name
}

export function directImports(root, scriptPath) {
  const absolute = join(root, scriptPath)
  if (!existsSync(absolute)) return []
  const directory = dirname(absolute)
  const found = []
  for (const match of stripComments(readFileSync(absolute, 'utf8')).matchAll(IMPORT_SPEC)) {
    const base = resolve(directory, match[1])
    for (const suffix of SCRIPT_SUFFIXES) {
      const candidate = `${base.replace(/\.js$/, '')}${suffix}`
      if (!existsSync(candidate) || !statSync(candidate).isFile()) continue
      found.push(posixPath(relative(root, candidate)))
      break
    }
  }
  return found
}

const HARNESS_PREFIXES = ['scripts/lib/', 'scripts/fixtures/', 'lib/types/', 'cli/test/']

const isHarness = file => HARNESS_PREFIXES.some(prefix => file.startsWith(prefix))

// `lib/types/**` is the compiled form of `src/**`; a gate that imports the built
// layer still exercises the source it was compiled from.
function toSourcePath(root, file) {
  if (!file.startsWith('lib/types/')) return null
  const stem = file.replace(/^lib\/types\//, '').replace(/\.[cm]?[jt]sx?$/, '')
  for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const candidate = `src/${stem}${suffix}`
    if (existsSync(join(root, candidate))) return candidate
  }
  return null
}

/**
 * Source files a gate actually exercises: its own imports, following harness
 * modules (`scripts/lib`, `lib/types`) until they reach `src/`, `cli/` or
 * `bin/`. A gate with nothing here proves nothing by import, so the map must
 * say how it proves its area instead.
 */
export function reachSources(root, scriptPath, seen = new Set()) {
  if (seen.has(scriptPath)) return []
  seen.add(scriptPath)
  const out = []
  for (const imported of directImports(root, scriptPath)) {
    const source = toSourcePath(root, imported)
    if (source) {
      out.push(source)
      continue
    }
    if (/^(?:src|cli|bin)\//.test(imported)) {
      out.push(imported)
      continue
    }
    if (isHarness(imported)) out.push(...reachSources(root, imported, seen))
  }
  return out
}

export function matchesArea(area, file) {
  return (area.paths ?? []).some(path => matchesPath(path, file))
}

function matchesPath(path, file) {
  const base = path.replace(/\/$/, '')
  return file === base || file.startsWith(`${base}/`)
}

/**
 * How much of an area its gates actually prove. Derived, never stored: an area
 * is `focused` when an import-verifiable gate reaches every path it claims, and
 * `partial` otherwise, naming the paths nothing reaches. A gate that cannot be
 * import-verified (`closure`) never counts as covering a path.
 */
export function areaCoverage(root, area, scripts) {
  const reached = new Set()
  const declared = []
  for (const gate of area.gates ?? []) {
    if (typeof gate !== 'string' && gate.closure !== undefined) {
      declared.push({ cmd: gate.cmd, closure: gate.closure, reason: gate.reason })
      continue
    }
    const command = typeof gate === 'string' ? gate : gate.cmd
    for (const script of gateScripts(command, scripts)) {
      for (const file of reachSources(root, script)) reached.add(file)
    }
  }
  // Walk inside the area: a gate that imports one file of the area also exercises
  // the neighbours that file imports, and calling that uncovered would be noise.
  const inside = file => (area.paths ?? []).some(path => matchesPath(path, file))
  for (const seed of [...reached].filter(inside)) {
    const queue = [seed]
    while (queue.length > 0) {
      const current = queue.pop()
      for (const imported of directImports(root, current)) {
        if (!inside(imported) || reached.has(imported)) continue
        reached.add(imported)
        queue.push(imported)
      }
    }
  }
  const unreached = (area.paths ?? []).filter(path => ![...reached].some(file => matchesPath(path, file)))
  // A declared gate names the mechanism it proves the area with, so an area that
  // relies on one is as honest as an imported one — and the reason stays visible.
  return { coverage: unreached.length === 0 || declared.length > 0 ? 'focused' : 'partial', unreached, declared }
}

export function validateMap({ root, map, scripts }) {
  if (!map || !Array.isArray(map.areas)) return [{ code: 'map-shape', message: 'map must carry an "areas" array' }]
  const issues = []
  const add = (code, message) => issues.push({ code, message })
  const seen = new Set()
  for (const area of map.areas) {
    const where = `area "${area.id ?? '?'}"`
    if (!area.id) add('area-id', `${where}: missing id`)
    else if (seen.has(area.id)) add('area-dup', `${where}: duplicate id`)
    else seen.add(area.id)
    if (area.coverage !== undefined) {
      add('area-coverage', `${where}: coverage is derived from the gates; remove the field`)
    }
    if (!Array.isArray(area.paths) || area.paths.length === 0) add('area-paths', `${where}: needs at least one path`)
    for (const path of area.paths ?? []) {
      if (path.startsWith('/') || path.includes('..')) add('path-outside', `${where}: path ${path} must be repo-relative`)
      else if (!existsSync(join(root, path))) add('path-missing', `${where}: path ${path} does not exist`)
    }
    if (!Array.isArray(area.keywords) || area.keywords.length === 0) add('area-keywords', `${where}: needs at least one keyword`)
    if (area.doc && !existsSync(join(root, area.doc))) add('doc-missing', `${where}: doc ${area.doc} does not exist`)
    if (!Array.isArray(area.gates) || area.gates.length === 0) add('area-gates', `${where}: needs at least one gate`)
    const reached = new Set()
    let importVerifiable = 0
    for (const gate of area.gates ?? []) {
      const command = typeof gate === 'string' ? gate : gate.cmd
      if (!command) {
        add('gate-shape', `${where}: gate without cmd`)
        continue
      }
      if (gate.closure !== undefined && gate.closure !== 'subprocess' && gate.closure !== 'text') {
        add('gate-closure', `${where}: closure must be "subprocess" or "text" when present`)
      }
      if (gate.closure !== undefined && typeof gate.reason !== 'string') {
        add('gate-closure-reason', `${where}: a declared gate needs a reason naming what it proves instead of importing`)
      }
      const resolved = gateScripts(command, scripts)
      if (resolved.length === 0) {
        add('gate-unknown', `${where}: "${command}" resolves to no package.json script and no scripts/ file`)
        continue
      }
      for (const script of resolved) {
        if (!existsSync(join(root, script))) add('gate-script-missing', `${where}: "${command}" runs ${script}, which does not exist`)
      }
      if (gate.closure !== undefined) continue
      importVerifiable += 1
      const touched = resolved.flatMap(script => reachSources(root, script))
      if (touched.length === 0) {
        add('gate-closure-missing', `${where}: "${command}" imports no source; declare closure: "subprocess" or "text"`)
        continue
      }
      for (const file of touched) reached.add(file)
    }
    const sourcePaths = (area.paths ?? []).filter(path => path.startsWith('src/'))
    if (importVerifiable > 0 && sourcePaths.length > 0) {
      const proven = sourcePaths.filter(path => {
        const base = path.replace(/\/$/, '')
        return [...reached].some(file => file === base || file.startsWith(`${base}/`))
      })
      if (proven.length === 0) {
        add('area-unproven', `${where}: none of its src paths is reached by an import-verifiable gate; gates: ${(area.gates ?? []).map(gate => (typeof gate === 'string' ? gate : gate.cmd)).join(', ')}`)
      }
    }
  }
  return issues
}

export function topLevelRoot(file) {
  const parts = file.split('/')
  return parts[0] === 'src' && parts[1] ? `src/${parts[1]}` : parts[0]
}

export function resolvePaths({ map, files }) {
  return files.map(file => {
    const areas = (map?.areas ?? []).filter(area => matchesArea(area, file)).map(area => area.id)
    return { file, areas, unmapped: areas.length === 0 ? topLevelRoot(file) : null }
  })
}

export function matchAreas(map, text) {
  const lower = text.toLowerCase()
  const words = lower.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  return (map?.areas ?? [])
    .map(area => ({
      id: area.id,
      hits: (area.keywords ?? []).filter(keyword => {
        const key = keyword.toLowerCase()
        if (key.includes(' ')) return lower.includes(key)
        return words.some(word => word.startsWith(key))
      }),
    }))
    .filter(entry => entry.hits.length > 0)
    .map(entry => ({ ...entry, score: entry.hits.length }))
    .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
}

export function gatesFor(map, areaIds) {
  const ordered = []
  const byCommand = new Map()
  for (const area of map?.areas ?? []) {
    if (!areaIds.includes(area.id)) continue
    for (const gate of area.gates ?? []) {
      const cmd = typeof gate === 'string' ? gate : gate.cmd
      if (!byCommand.has(cmd)) {
        const entry = { cmd, areas: [], closure: typeof gate === 'string' ? undefined : gate.closure }
        byCommand.set(cmd, entry)
        ordered.push(entry)
      }
      byCommand.get(cmd).areas.push(area.id)
    }
  }
  return ordered
}

export function renderMarkdown(map, coverageById = {}) {
  const lines = ['# Agent map', '', 'Generated by `pnpm agent:map --md` from `docs/agent/map.json`; edit the JSON, not this output.', '', '| Area | Coverage | Paths | Gates |', '| --- | --- | --- | --- |']
  for (const area of map?.areas ?? []) {
    const gates = (area.gates ?? []).map(gate => {
      const declared = typeof gate === 'string' ? undefined : gate.reason
      return `\`${typeof gate === 'string' ? gate : gate.cmd}\`${declared ? ` (${declared})` : ''}`
    }).join('<br>')
    const coverage = coverageById[area.id] === 'focused' ? 'focused' : 'partial'
    lines.push(`| \`${area.id}\` | ${coverage} | ${(area.paths ?? []).map(path => `\`${path}\``).join('<br>')} | ${gates} |`)
  }
  return `${lines.join('\n')}\n`
}
