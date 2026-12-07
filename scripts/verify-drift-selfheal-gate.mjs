#!/usr/bin/env node
/**
 * MUST gate: every `agents.resume(` call site in src is preceded by a
 * healSessionDriftSources( call in the same function window, and the
 * readPersistedSession door file carries the heal. Comment lines are not
 * call sites (presets.ts documents agents.resume in prose). A door that
 * forgets the heal reintroduces the unresumable-log incident silently.
 * Run: node scripts/verify-drift-selfheal-gate.mjs
 */
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

export function checkRoot(root) {
  const violations = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.ts')) {
        const lines = readFileSync(path, 'utf8').split('\n')
        // Commented-out heals are not heals: strip comment lines before matching.
        const live = lines.map(l => {
          const t = l.trim()
          return t.startsWith('*') || t.startsWith('//') || t.startsWith('/*') ? '' : l
        })
        if (entry.name === 'persistence.ts' && path.includes(join('compat', 'persistence.ts'))) {
          if (!live.some(l => l.includes('healSessionDriftSources('))) violations.push(`${path}:readPersistedSession`)
        }
        lines.forEach((line, i) => {
          const trimmed = line.trim()
          if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) return
          if (!/agents\.resume\(/.test(line)) return
          const window = live.slice(Math.max(0, i - 40), i).join('\n')
          if (!window.includes('healSessionDriftSources(')) violations.push(`${path}:${i + 1}`)
        })
      }
    }
  }
  walk(root)
  return violations
}

const dir = mkdtempSync(join(tmpdir(), 'drift-gate-'))
mkdirSync(join(dir, 'ok'), { recursive: true })
mkdirSync(join(dir, 'bad'), { recursive: true })
mkdirSync(join(dir, 'comment'), { recursive: true })
mkdirSync(join(dir, 'persist-bad', 'compat'), { recursive: true })
mkdirSync(join(dir, 'commented', 'compat'), { recursive: true })
writeFileSync(join(dir, 'ok', 'a.ts'), 'healSessionDriftSources(id)\nconst h = await agents.resume({})\n')
writeFileSync(join(dir, 'bad', 'b.ts'), 'const h = await agents.resume({})\n')
writeFileSync(join(dir, 'comment', 'c.ts'), ' * Resume feeds this back into `agents.resume({ agentOptions })` so the\n')
writeFileSync(join(dir, 'persist-bad', 'compat', 'persistence.ts'), 'export async function readPersistedSession(source, id) {\n  return source.load(id)\n}\n')
writeFileSync(join(dir, 'commented', 'd.ts'), '// healSessionDriftSources(id)\nconst h = await agents.resume({})\n')
writeFileSync(join(dir, 'commented', 'compat', 'persistence.ts'), 'export async function readPersistedSession(source, id) {\n  // healSessionDriftSources(String(id))\n  return source.load(id)\n}\n')
const okV = checkRoot(join(dir, 'ok'))
const badV = checkRoot(join(dir, 'bad'))
const commentV = checkRoot(join(dir, 'comment'))
const persistV = checkRoot(join(dir, 'persist-bad'))
const commentedV = checkRoot(join(dir, 'commented'))
rmSync(dir, { recursive: true, force: true })
if (okV.length !== 0 || badV.length !== 1 || commentV.length !== 0 || persistV.length !== 1 || commentedV.length !== 2) {
  console.error('gate self-test failed', okV, badV, commentV, persistV, commentedV)
  process.exit(1)
}
const violations = checkRoot(join(process.cwd(), 'src'))
if (violations.length > 0) {
  console.error('resume door without prior heal:', violations)
  process.exit(1)
}
console.log('verify-drift-selfheal-gate: ok')
