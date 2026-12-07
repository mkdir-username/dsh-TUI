/**
 * CLI wrapper over the shipped drift-source heal: stamp the producer source
 * on drift restart notices written without one (release-restart.ts before
 * ba4101a4), so logs poisoned by an old release resume again.
 *
 * Run with: node --import tsx/esm scripts/repair-drift-source.mjs [--check] [--all] [log paths…]
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { scanDriftSourcesInLog, repairDriftSourcesInLog } from '../src/dsh-adapter/compat/driftSourceRepair.ts'

const cli = process.argv.slice(2)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const check = cli.includes('--check')
  const paths = cli.filter(arg => !arg.startsWith('--'))
  if (cli.includes('--all')) {
    const walk = dir => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else if (/^session(\.v[1-9][0-9]*)?\.jsonl(\.zstd)?$/.test(entry.name)) paths.push(path)
      }
    }
    walk(join(homedir(), '.dsh', 'sessions'))
  }
  for (const path of paths) {
    if (check) {
      const found = scanDriftSourcesInLog(path)
      if (found.length > 0) console.log(`${path}: ${found.map(f => `seq=${f.seq}[${f.index}]`).join(' ')}`)
      continue
    }
    console.log(`${path}: ${JSON.stringify(await repairDriftSourcesInLog(path))}`)
  }
}
