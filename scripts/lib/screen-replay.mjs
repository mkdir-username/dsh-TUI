#!/usr/bin/env node
/**
 * Replay a captured PTY byte stream through a terminal emulator and report
 * whether a phrase ever reached the visible screen.
 *
 * A TUI redraws by diff: it writes cursor moves and only the cells that
 * changed, so a raw-byte regex over the capture misses text that is split
 * across writes or overwritten later. The screen, not the stream, is the
 * observable a probe must assert on.
 *
 * Usage: node scripts/lib/screen-replay.mjs <raw> <cols> <rows> <phrase>
 * Prints {"framesWithPhrase":N,"firstRow":"..."}; exit 0 when N > 0.
 */
import { readFileSync } from 'node:fs'
import xterm from '@xterm/headless'

const [rawPath, colsArg, rowsArg, ...phraseParts] = process.argv.slice(2)
if (rawPath === undefined || phraseParts.length === 0) {
  console.error('usage: screen-replay.mjs <raw> <cols> <rows> <phrase>')
  process.exit(2)
}
const cols = Number(colsArg ?? 120)
const rows = Number(rowsArg ?? 40)
const phrase = phraseParts.join(' ')
const raw = readFileSync(rawPath)
const term = new xterm.Terminal({ cols, rows, scrollback: 0, allowProposedApi: true })

const viewport = () => {
  const lines = []
  for (let y = 0; y < rows; y += 1) lines.push(term.buffer.active.getLine(y)?.translateToString(true) ?? '')
  return lines
}

let frames = 0
let firstRow = ''
const step = 4096
for (let offset = 0; offset < raw.length; offset += step) {
  await new Promise(resolve => term.write(raw.subarray(offset, offset + step), resolve))
  const row = viewport().find(line => line.includes(phrase))
  if (row !== undefined) {
    frames += 1
    if (firstRow === '') firstRow = row
  }
}
console.log(JSON.stringify({ cols, rows, bytes: raw.length, framesWithPhrase: frames, firstRow }))
process.exit(frames > 0 ? 0 : 1)
