#!/usr/bin/env node
/**
 * The refusals `scripts/release.mjs` promises in `docs/releasing.en.md`, proven
 * against throwaway repositories: a dirty tree, a foreign branch, a version npm
 * already has, a pushed-but-unpublished tag, a read-only check, a dry run, and
 * the absence of any push to the read-only remote.
 *
 *   node scripts/verify-release-flow.mjs
 *
 * Why offline: a check that reads tags from `mine` and versions from npm would
 * turn a red network into a red gate. The script accepts a recorded snapshot
 * for exactly this, and every case below passes one.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./release.mjs', import.meta.url))
const failures = []
let checks = 0

function repo(version = '0.21.2') {
  const directory = mkdtempSync(join(tmpdir(), 'release-flow-'))
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'release-flow@example.invalid')
  git('config', 'user.name', 'release flow')
  writeFileSync(join(directory, 'package.json'), `${JSON.stringify({ name: '@mkdir-username/dsh-tui', version }, null, 2)}\n`)
  writeFileSync(join(directory, 'state-fixture'), 'baseline\n')
  git('add', 'package.json', 'state-fixture')
  git('commit', '-qm', 'init')
  return { directory, git }
}

function snapshot(directory, data) {
  const path = join(directory, 'snapshot.json')
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`)
  return path
}

function run(caseName, { directory, args, offline }) {
  const result = spawnSync('node', [script, '--root', directory, '--offline', offline, ...args], { encoding: 'utf8' })
  checks += 1
  const text = `${result.stdout}\n${result.stderr}`
  return { caseName, result, text }
}

function expect(caseName, text, needle) {
  checks += 1
  if (!text.includes(needle)) failures.push(`${caseName}: expected ${JSON.stringify(needle)} in the output`)
}

const baseline = { remoteTags: [], versions: ['0.21.1'] }

// 1. A dirty tree refuses and names the path.
{
  const workspace = repo()
  writeFileSync(join(workspace.directory, 'state-fixture'), 'changed\n')
  const { result, text } = run('dirty tree', { ...workspace, args: ['--check'], offline: snapshot(workspace.directory, baseline) })
  if (result.status === 0) failures.push('dirty tree: expected a non-zero exit')
  expect('dirty tree', text, 'dirty')
  expect('dirty tree', text, 'state-fixture')
  rmSync(workspace.directory, { recursive: true, force: true })
}

// 2. A foreign branch refuses: a release is pushed from main.
{
  const workspace = repo()
  workspace.git('checkout', '-qb', 'feat/side')
  const { result, text } = run('foreign branch', { ...workspace, args: ['--check'], offline: snapshot(workspace.directory, baseline) })
  if (result.status === 0) failures.push('foreign branch: expected a non-zero exit')
  expect('foreign branch', text, 'main')
  rmSync(workspace.directory, { recursive: true, force: true })
}

// 3. A version npm already has refuses and sends the caller to a new patch.
{
  const workspace = repo()
  const { result, text } = run('published version', {
    ...workspace,
    args: ['--check'],
    offline: snapshot(workspace.directory, { remoteTags: ['v0.21.2'], versions: ['0.21.1', '0.21.2'] }),
  })
  if (result.status === 0) failures.push('published version: expected a non-zero exit')
  expect('published version', text, 'already published')
  expect('published version', text, 'new patch version')
  rmSync(workspace.directory, { recursive: true, force: true })
}

// 4. A pushed tag whose version is missing on npm resumes instead of refusing.
{
  const workspace = repo()
  const { result, text } = run('unpublished tag', {
    ...workspace,
    args: ['--resume'],
    offline: snapshot(workspace.directory, { remoteTags: ['v0.21.2'], versions: ['0.21.1'] }),
  })
  checks += 1
  if (result.status !== 0) failures.push(`unpublished tag: expected exit 0, got ${result.status}`)
  expect('unpublished tag', text, 'Re-run all jobs')
  rmSync(workspace.directory, { recursive: true, force: true })
}

// 5. A check prints the commands and changes nothing.
{
  const workspace = repo()
  const before = workspace.git('rev-parse', 'HEAD')
  const { result, text } = run('clean check', { ...workspace, args: ['--check'], offline: snapshot(workspace.directory, baseline) })
  checks += 1
  if (result.status !== 0) failures.push(`clean check: expected exit 0, got ${result.status}`)
  expect('clean check', text, 'git push mine main')
  expect('clean check', text, 'git tag -a v0.21.2 -m v0.21.2')
  expect('clean check', text, 'nothing was changed')
  checks += 1
  if (workspace.git('tag', '--list') !== '') failures.push('clean check: a check created a tag')
  checks += 1
  if (workspace.git('rev-parse', 'HEAD') !== before) failures.push('clean check: a check moved HEAD')
  rmSync(workspace.directory, { recursive: true, force: true })
}

// 6. --go --dry-run prints the plan and creates no tag.
{
  const workspace = repo()
  const { result, text } = run('dry run', { ...workspace, args: ['--go', '--dry-run'], offline: snapshot(workspace.directory, baseline) })
  checks += 1
  if (result.status !== 0) failures.push(`dry run: expected exit 0, got ${result.status}`)
  expect('dry run', text, '--dry-run — the commands above were not run')
  checks += 1
  if (workspace.git('tag', '--list') !== '') failures.push('dry run: --go --dry-run created a tag')
  rmSync(workspace.directory, { recursive: true, force: true })
}

// 7. The script can only push the writable remote, and never by force.
{
  const source = readFileSync(script, 'utf8')
  const writes = [...source.matchAll(/git\('push', ([^)]*)\)/g)].map((match) => match[1])
  checks += 1
  if (writes.length === 0) failures.push('remote guard: the script no longer pushes anything, the guard would be vacuous')
  checks += 1
  if (writes.some((args) => args.includes('origin'))) failures.push('remote guard: a push targets origin, which is read-only')
  checks += 1
  if (/\bforce\b|\s-f\b/.test(source)) failures.push('remote guard: the script must never force-push')
  expect('remote guard', source, "const REMOTE = 'mine'")
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`✗ ${failure}`)
  console.error(`\nrelease flow FAILED (${failures.length} of ${checks} checks)`)
  process.exit(1)
}
console.log(`release flow OK (${checks} checks)`)
