/**
 * Frame check for the in-flight compaction row: a note that appears mid-repaint
 * must not leave a cell of the previous timer behind.
 *
 * The live checkpoint probe caught the row as `Running restruct-plan… · 3checkpoint:
 * finish the section in flight… · 31s · Esc cancels` — one stale digit glued in front of
 * the note. The raw PTY capture of the same run interleaves spinner frames and timer
 * digits, so the byte stream cannot tell a screen residue from a diff artefact: the row
 * has to be rendered through a real terminal and the cell grid read back.
 *
 * Scenes: A — no preset, the timer runs before the note arrives; B — an `/activity`
 * preset owns the indicator slot, the shape the live probe ran with. Both start at a
 * two-digit timer so a one-cell shift is visible, then swap the note in.
 *
 * Usage: node --import tsx/esm scripts/verify-compaction-row-frame.mjs
 *
 * `DSH_REPLAY_STOCK_WIDTH=1` replays against the terminal's own Unicode 6 tables and
 * fails on scene B: the same run that reported a stale digit before the width
 * provider existed. A PASS therefore means the row is clean, not that the check is
 * blind.
 */
import { Writable } from 'node:stream'
import { createElement } from 'react'
import { createCellTerminal } from './lib/cell-terminal.mjs'
import { stringWidth } from '../src/ink/stringWidth.js'
import * as ui from '../src/ui.js'
import { CompactionStatusRow } from '../src/components/CompactionStatusRow.js'
import { t } from '../src/i18n.js'

const COLUMNS = 120
const ROWS = 8
const PHRASE = t('compact-phase-checkpoint')
const LABEL = t('compact-phase-restruct-plan')
/** A digit of the previous timer directly in front of the note is the defect. */
const STALE = new RegExp(`\\d${PHRASE.split(':')[0]}`)

class FakeStdout extends Writable {
  constructor() {
    super()
    this.columns = COLUMNS
    this.rows = ROWS
    this.isTTY = true
  }
  _write(chunk, _encoding, callback) {
    this.terminal.write(String(chunk), callback)
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const stage = (startedAt, note) => ({
  phase: 'restruct-plan',
  startedAt,
  cancellable: true,
  ...(note === undefined ? {} : { note }),
})

const frameOf = terminal => {
  const lines = []
  for (let y = 0; y < ROWS; y += 1) lines.push(terminal.buffer.active.getLine(y)?.translateToString(true) ?? '')
  return lines
}

/**
 * One scene: the timer runs for a moment, then the note is spliced into the row.
 * @param preset - `/activity` preset name, or undefined for the classic dot slot.
 */
async function scene(name, preset) {
  const terminal = await createCellTerminal({ cols: COLUMNS, rows: ROWS, width: stringWidth })
  const stdout = new FakeStdout()
  stdout.terminal = terminal
  const element = note => createElement(ui.ThemeProvider, { theme: 'dark' },
    createElement(CompactionStatusRow, {
      compaction: stage(Date.now() - 31_000, note),
      ...(preset === undefined ? {} : { activityPreset: preset }),
    }))
  const app = await ui.render(element(undefined), { stdout, exitOnCtrlC: false, patchConsole: false })
  await sleep(250)
  const before = frameOf(terminal)
  app.rerender(element('checkpoint'))
  await sleep(250)
  const after = frameOf(terminal)
  await app.unmount()

  const row = after.find(line => line.includes(LABEL)) ?? ''
  const seenBefore = before.some(line => line.includes(LABEL))
  const ok = seenBefore && row.includes(PHRASE) && !STALE.test(row)
  console.log(`scene ${name}: ${ok ? 'PASS' : 'FAIL'}`)
  console.log(`  before: ${JSON.stringify((before.find(line => line.includes(LABEL)) ?? '').trimEnd())}`)
  console.log(`  after:  ${JSON.stringify(row.trimEnd())}`)
  if (row.includes(PHRASE) && STALE.test(row)) console.log(`  stale cell in front of the note: ${row.match(STALE)[0]}`)
  return ok
}

const results = []
results.push(await scene('A classic dot', undefined))
results.push(await scene('B activity preset', 'pulse'))
const ok = results.every(Boolean)
console.log(ok ? '\ncompaction row frame OK' : '\ncompaction row frame FAILED')
process.exit(ok ? 0 : 1)
