/**
 * perf-resume-pty — wall time of a real cold resume, measured under a PTY.
 *
 * The TUI refuses to boot without a terminal (src/ink/terminal.ts), and a
 * resume of a long session is exactly what users call "opening lags". This
 * probe launches the installed profile against a COPY of a session log in an
 * isolated HOME, so the drift healer can rewrite at will without touching the
 * user's store, and reports time to first paint, time to quiet and time to a
 * clean exit — plus p50/p95 over repeats.
 *
 * Run: node scripts/perf-resume-pty.mjs [--session <id>] [--reps 5] [--keep]
 * Env: DSH_TUI_NODE_PTY for hosts where node-pty does not resolve from dsh.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { createRequire } from 'node:module'

const argv = process.argv.slice(2)
const flag = name => argv.indexOf(name)
const opt = (name, fallback) => {
  const at = flag(name)
  return at >= 0 ? argv[at + 1] : fallback
}
const reps = Number(opt('--reps', '5'))
const keep = flag('--keep') >= 0
const quietMs = Number(opt('--quiet-ms', '700'))
// `--tui-lib <dir>` swaps the installed package's build for a working tree's
// `lib`, so the same probe measures before and after a source change.
const tuiLib = opt('--tui-lib', undefined)
// `--runtime-root <dir>` boots a different (isolated or cloned) runtime root
// instead of the installed one, so a candidate release can be measured
// without publishing it.
const runtimeRoot = opt('--runtime-root', undefined)

const executable = name => {
  const found = (process.env.PATH ?? '').split(delimiter).map(dir => join(dir, name)).find(existsSync)
  if (found === undefined) throw new Error(`missing launcher: ${name}`)
  return found
}
const dshEntry = realpathSync(executable('dsh'))

const pty = (() => {
  const override = process.env.DSH_TUI_NODE_PTY
  const anchors = override === undefined
    ? [dshEntry, executable('dsh'), join(dirname(dshEntry), '..', '..', '..'), process.cwd()]
    : [override]
  const tried = []
  for (const anchor of anchors) {
    try { return createRequire(anchor)('node-pty') } catch (error) { tried.push(`${anchor}: ${error.message}`) }
  }
  throw new Error(`cannot resolve node-pty; set DSH_TUI_NODE_PTY\n${tried.join('\n')}`)
})()

const sourceHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const profile = join(sourceHome, 'profiles', 'dsh-tui')
if (!existsSync(profile)) throw new Error(`no installed dsh-tui profile at ${profile}`)

/** Locate a session id in the real store and return { id, workspace, log }. */
function locate(id) {
  const root = join(sourceHome, 'sessions')
  for (const workspace of readdirSync(root, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue
    if (id !== undefined && workspace.name.includes('') && !existsSync(join(root, workspace.name, id))) continue
    const sessions = id === undefined ? [] : [id]
    for (const session of sessions) {
      const dir = join(root, workspace.name, session)
      if (!existsSync(dir)) continue
      const log = readdirSync(dir).find(name => name.startsWith('session.v4') && name.endsWith('.zstd'))
      if (log !== undefined) return { id: session, workspace: workspace.name, log: join(dir, log) }
    }
  }
  if (id === undefined) {
    // heaviest session overall
    let best
    for (const workspace of readdirSync(root, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue
      for (const session of readdirSync(join(root, workspace.name), { withFileTypes: true })) {
        if (!session.isDirectory()) continue
        for (const name of readdirSync(join(root, workspace.name, session.name))) {
          if (!name.startsWith('session.v4') || !name.endsWith('.zstd')) continue
          const file = join(root, workspace.name, session.name, name)
          const size = readFileSync(file).length
          if (best === undefined || size > best.size) best = { id: session.name, workspace: workspace.name, log: file, size }
        }
      }
    }
    if (best === undefined) throw new Error('no session log found in the store')
    return best
  }
  throw new Error(`session ${id} not found under ${root}`)
}

const target = locate(opt('--session', undefined))
console.log(`session ${target.id} (${(readFileSync(target.log).length / 1024 / 1024).toFixed(1)} MB) in ${target.workspace}`)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function once(rep) {
  const root = mkdtempSync(join(tmpdir(), `resume-${rep}-`))
  const dshHome = join(root, '.dsh')
  const targetProfile = join(dshHome, 'profiles', 'dsh-tui')
  mkdirSync(targetProfile, { recursive: true, mode: 0o700 })
  for (const file of ['cordis.yml', 'cordis.patch.yml', 'package.json']) {
    if (existsSync(join(profile, file))) cpSync(join(profile, file), join(targetProfile, file))
  }
  if (tuiLib === undefined) {
    symlinkSync(join(profile, 'node_modules'), join(targetProfile, 'node_modules'), 'dir')
  } else {
    // A node_modules tree whose only real difference is the tui package build.
    const modules = join(targetProfile, 'node_modules')
    mkdirSync(join(modules, '@mkdir-username'), { recursive: true })
    for (const entry of readdirSync(join(profile, 'node_modules'))) {
      if (entry === '@mkdir-username' || entry.startsWith('.')) continue
      symlinkSync(join(profile, 'node_modules', entry), join(modules, entry), 'dir')
    }
    for (const entry of readdirSync(join(profile, 'node_modules', '@mkdir-username'))) {
      if (entry === 'dsh-tui') continue
      symlinkSync(join(profile, 'node_modules', '@mkdir-username', entry), join(modules, '@mkdir-username', entry), 'dir')
    }
    const patched = join(root, 'patched-tui')
    cpSync(join(profile, 'node_modules', '@mkdir-username', 'dsh-tui'), patched, {
      recursive: true,
      verbatimSymlinks: true,
      filter: source => !source.includes(`${join('dsh-tui', 'lib')}`),
    })
    symlinkSync(tuiLib, join(patched, 'lib'), 'dir')
    symlinkSync(patched, join(modules, '@mkdir-username', 'dsh-tui'), 'dir')
  }
  const fallback = join(sourceHome, 'profiles', 'node_modules')
  if (existsSync(fallback)) symlinkSync(fallback, join(dshHome, 'profiles', 'node_modules'), 'dir')
  // The launcher boots the managed runtime release; link it read-only instead
  // of copying, so the probe measures the same build a user runs.
  for (const shared of ['runtime', 'bin']) {
    const from = shared === 'runtime' && runtimeRoot !== undefined ? runtimeRoot : join(sourceHome, shared)
    if (existsSync(from)) symlinkSync(from, join(dshHome, shared), 'dir')
  }
  const sessionDir = join(dshHome, 'sessions', target.workspace, target.id)
  mkdirSync(sessionDir, { recursive: true })
  const copiedLog = join(sessionDir, 'session.v4.jsonl.zstd')
  copyFileSync(target.log, copiedLog)
  writeFileSync(join(sessionDir, 'session.lock'), '')

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    DSH_HOME: dshHome,
    DSH_TUI_TASK_NOTIFICATIONS: 'off',
    DSH_TELEMETRY_MODE: 'DISABLED',
    TERM: 'xterm-256color',
    NODE_ENV: 'production',
  }
  // The launcher picks the release through DSH_RUNTIME_ROOT: point it at the
  // linked root so an isolated or cloned release is the one that boots.
  if (runtimeRoot !== undefined) env.DSH_RUNTIME_ROOT = join(dshHome, 'runtime')
  for (const key of ['DSH_TUI_RESUME_SESSION', 'DSH_TUI_RESTART_CHILD', 'DSH_TUI_RESTART_SESSION']) delete env[key]

  const startedAt = performance.now()
  const child = pty.spawn(process.execPath, [dshEntry, '--profile', 'dsh-tui', '--resume', target.id], {
    name: 'xterm-256color', cols: 100, rows: 32, cwd: process.cwd(), env,
  })
  let firstByte = 0
  let lastByte = startedAt
  let bytes = 0
  let output = ''
  let exit
  child.onData(data => {
    bytes += data.length
    output = (output + data).slice(-8000)
    const now = performance.now()
    if (firstByte === 0) firstByte = now - startedAt
    lastByte = now
  })
  child.onExit(event => { exit = event })

  // quiet: no output for quietMs after the first byte, or an early exit
  const deadline = startedAt + 120_000
  while (performance.now() < deadline) {
    if (exit !== undefined) break
    if (firstByte > 0 && performance.now() - lastByte >= quietMs) break
    await sleep(25)
  }
  const toQuiet = performance.now() - startedAt
  const crashedEarly = exit !== undefined

  let toExit = 0
  let silentTailMs = 0
  if (!crashedEarly) {
    child.write('/quit')
    await sleep(300)
    child.write('\r')
    const exitDeadline = performance.now() + 30_000
    while (performance.now() < exitDeadline && exit === undefined) await sleep(25)
    toExit = performance.now() - startedAt
    // How much of the shutdown was spent with no terminal output at all: a long
    // silent tail means the process waits on something instead of working.
    silentTailMs = performance.now() - lastByte
    if (exit === undefined) { child.kill(); await sleep(300) }
    if (exit === undefined) child.kill('SIGKILL')
  }

  const logBytes = existsSync(copiedLog) ? readFileSync(copiedLog).length : 0
  const result = {
    rep,
    firstPaintMs: Math.round(firstByte),
    quietMs: Math.round(toQuiet),
    exitMs: Math.round(toExit),
    bytes,
    exitCode: exit?.exitCode ?? null,
    logBytes,
    logUnchanged: logBytes === readFileSync(target.log).length,
    silentTailMs: Math.round(silentTailMs),
  }
  if (!keep) rmSync(root, { recursive: true, force: true })
  else console.log(`kept HOME at ${root}`)
  if (result.exitCode !== 0) {
    console.log(`--- output tail (rep ${rep}) ---`)
    console.log(output.replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, '').slice(-2500))
    console.log('--- end ---')
  }
  return result
}

const results = []
for (let rep = 1; rep <= reps; rep += 1) {
  const result = await once(rep)
  results.push(result)
  console.log(JSON.stringify(result))
}

const quartile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))]
}
for (const key of ['firstPaintMs', 'quietMs', 'exitMs']) {
  const values = results.map(r => r[key])
  console.log(`${key.padEnd(13)} p50=${quartile(values, 0.5)} p95=${quartile(values, 0.95)} min=${Math.min(...values)} max=${Math.max(...values)}`)
}
const bad = results.filter(r => r.exitCode !== 0)
if (bad.length > 0) {
  console.log(`FAIL ${bad.length}/${results.length} reps exited non-zero: ${JSON.stringify(bad)}`)
  process.exit(1)
}
console.log('resume probe PASS')
