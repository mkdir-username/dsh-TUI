#!/usr/bin/env node
/**
 * Install this repository's git hooks into the clone, without touching the
 * machine-wide hook chain.
 *
 *   node scripts/install-git-hooks.mjs           # install (idempotent)
 *   node scripts/install-git-hooks.mjs --check   # exit 1 when not installed
 *   node scripts/install-git-hooks.mjs --auto    # from `prepare`: never fails an install
 *
 * The hooks live in `scripts/git/` and are symlinked into this clone's git
 * hooks directory. The global core.hooksPath delegates there, so the machine's
 * own hooks keep running; pointing core.hooksPath at this repository would
 * disable them for every repository on the machine.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const HOOKS = ['pre-commit']

const hooksDirectory = () => join(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim(), 'hooks')

function state(target, expected) {
  try {
    return lstatSync(target).isSymbolicLink() && readlinkSync(target) === expected ? 'installed' : 'foreign'
  } catch {
    return 'missing'
  }
}

function main() {
  const checkOnly = process.argv.includes('--check')
  const auto = process.argv.includes('--auto')
  let directory
  try {
    directory = hooksDirectory()
  } catch {
    console.log('git hooks: not a git worktree, nothing to install')
    return
  }
  const entries = HOOKS.map(name => {
    const source = join('scripts', 'git', `${name}.sh`)
    if (!existsSync(join(root, source))) throw new Error(`${source} is missing`)
    const expected = `../../${source}`
    const target = join(directory, name)
    return { name, source, expected, target, state: state(target, expected) }
  })

  const missing = entries.filter(entry => entry.state === 'missing')
  const foreign = entries.filter(entry => entry.state === 'foreign')

  if (checkOnly) {
    if (missing.length > 0) console.error(`git hooks not installed: ${missing.map(entry => entry.name).join(', ')} — run \`pnpm hooks:install\``)
    if (foreign.length > 0) console.error(`git hook owned by something else: ${foreign.map(entry => entry.target).join(', ')}`)
    if (missing.length + foreign.length > 0) process.exit(1)
    console.log('git hooks installed')
    return
  }

  if (foreign.length > 0) {
    const message = `${foreign.map(entry => entry.target).join(', ')} exists and is not this repository's hook; move it away first`
    if (!auto) throw new Error(message)
    console.log(`git hooks: ${message}`)
    return
  }
  if (missing.length === 0) {
    console.log(`git hooks already installed in ${directory}`)
    return
  }
  mkdirSync(directory, { recursive: true })
  for (const entry of missing) {
    chmodSync(join(root, entry.source), 0o755)
    symlinkSync(entry.expected, entry.target)
    console.log(`installed ${entry.name} -> ${entry.expected}`)
  }
}

main()
