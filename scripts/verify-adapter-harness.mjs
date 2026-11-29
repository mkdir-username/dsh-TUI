/**
 * The adapter harness lives in dotfiles: it slices the channel source and
 * transpiles it in place. The build must run it itself, otherwise a new source
 * outruns the check and only a manual run ever sees red.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const harness = join(homedir(), '.claude/dotfiles/dsh/bin/__tests__/compact-rp-handler.test.mjs')
if (!existsSync(harness)) {
  console.log('adapter harness: skipped, dotfiles are not present on this machine')
  process.exit(0)
}
const run = spawnSync(process.execPath, ['--test', harness], { stdio: 'inherit' })
process.exit(run.status ?? 1)
