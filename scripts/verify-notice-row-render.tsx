/**
 * verify-notice-row-render — a producer-supplied message reaches the screen.
 *
 * The projector gives every inbound message a `notice` row (see
 * verify-dsh-notices); this regression mounts the real MessageList in a
 * headless terminal and asserts what the eye must find: the divider header
 * naming the producer, the dim line naming the body, and the event text
 * itself. Without `noticeTitle` the row is the old controller shape, so the
 * branch is the one that made a delegation's STOP visible (2026-11-29).
 *
 * Run: node --import tsx/esm scripts/verify-notice-row-render.tsx
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_THEME = 'dark'

const [{ Writable }, React, { Terminal: XTerm }, { render }] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
])
const { MessageList } = await import('../src/components/MessageList.js')
const { setLang } = await import('../src/i18n.js')
const { settled } = await import('./lib/term-test.mjs')

setLang('en')

const COLS = 96
const ROWS = 24
const term = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
class FakeStdout extends Writable {
  columns = COLS
  rows = ROWS
  isTTY = true
  _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    term.write(String(chunk), callback)
  }
}
class FakeStderr extends Writable {
  isTTY = true
  _write(_chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    callback()
  }
}
class FakeStdin extends Writable {
  isTTY = true
  setRawMode(): this { return this }
  ref(): this { return this }
  unref(): this { return this }
}

let failures = 0
const check = (name: string, ok: boolean, detail?: string): void => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ` — ${detail}`}`)
  if (!ok) failures += 1
}

const screen = (): string => {
  const buffer = term.buffer.active
  const out: string[] = []
  for (let y = 0; y < ROWS; y += 1) out.push(buffer.getLine(y)?.translateToString(true) ?? '')
  return out.join('\n')
}

const row = {
  id: 1,
  kind: 'notice' as const,
  text: 'Background subagent 7f finished and will do no further work.\nIts closing message:\nverdict: STOP',
  noticeTitle: '⚡ subagent-settled · Background subagent 7f finished',
  noticeLabel: 'Session event',
  seq: 42,
}

const instance = await render(<MessageList
  rows={[row]}
  expanded={false}
  expandedRows={new Set()}
  selectedId={null}
  onToggleRow={() => {}}
  streamFoldedRows={new Set()}
  onToggleStreamFold={() => {}}
  model="deepseek-chat"
  showAll
  onToggleAll={() => {}}
/>, {
  stdout: new FakeStdout(),
  stderr: new FakeStderr(),
  stdin: new FakeStdin(),
  exitOnCtrlC: false,
  patchConsole: false,
})

await settled(() => screen().includes('verdict: STOP'))
const drawn = screen()
await instance.unmount()

check('render: the divider names the producer', drawn.includes('⚡ subagent-settled · Background subagent 7f finished'), drawn)
check('render: the dim line names the body', drawn.includes('Session event'), drawn)
check('render: the settlement text is on screen', drawn.includes('Its closing message:') && drawn.includes('verdict: STOP'), drawn)

console.log(failures === 0 ? 'PASS 3/3 checks' : `FAIL ${failures}/3 checks`)
process.exit(failures === 0 ? 0 : 1)
