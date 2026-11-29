/**
 * The adapter harness lives in dotfiles: it slices the channel source and
 * transpiles it in place. The build must run it against the bytes it just
 * produced, otherwise a broken compile still leaves the channel unchecked.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const harness = join(homedir(), '.claude/dotfiles/dsh/bin/__tests__/compact-rp-handler.test.mjs')
if (!existsSync(harness)) {
  console.log('adapter harness: skipped, dotfiles are not present on this machine')
  process.exit(0)
}
// The artifact is what the running TUI loads; the source slice stays the default
// for the commit trigger, where no build has necessarily happened.
const artifact = fileURLToPath(new URL('../lib/types/dsh-adapter/channel/compaction.js', import.meta.url))
const run = spawnSync(process.execPath, ['--test', harness], {
  stdio: 'inherit',
  env: { ...process.env, COMPACT_RP_ARTIFACT: process.env.COMPACT_RP_ARTIFACT || artifact },
})
process.exit(run.status ?? 1)
