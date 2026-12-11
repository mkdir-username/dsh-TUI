/**
 * verify-commit-phase — the commit phase of a real render must be measured.
 *
 * The reported `phases.commit` was always 0 for open and streaming frames:
 * `_commitStart` was only set by `markCommitStart()`, whose single caller is
 * the scrollbar mutation. A commit that changed the transcript therefore had
 * no duration at all, and every phase split built on it lied.
 *
 * `phases.commit` is read from `onFrame` and the counters are reset right
 * after (ink.tsx), so the assertion has to look at the frame callback and not
 * at `getLastCommitMs()` afterwards.
 *
 * Run: node --import tsx/esm scripts/verify-commit-phase.tsx
 */
process.env.FORCE_COLOR = '3'

const [assertModule, React, { Writable, PassThrough }, { render }, { default: Text }, { Terminal: XTerm }] = await Promise.all([
  import('node:assert/strict'), import('react'), import('node:stream'),
  import('../src/ui.js'), import('../src/ink/components/Text.js'), import('@xterm/headless'),
])

const assert = assertModule.default
const COLS = 40, ROWS = 10
const term = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
class FakeStdout extends Writable {
  columns = COLS; rows = ROWS; isTTY = true
  _write(chunk: unknown, _e: BufferEncoding, cb: () => void) { term.write(String(chunk), cb) }
}
class FakeStderr extends Writable { isTTY = true; _write(_c: unknown, _e: BufferEncoding, cb: () => void) { cb() } }
class FakeStdin extends PassThrough { isTTY = true; setRawMode() { return this }; ref() { return this }; unref() { return this } }

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const stdout = new FakeStdout(), stdin = new FakeStdin(), stderr = new FakeStderr()
const commits: number[] = []
const inst = await render(<Text>first</Text>, {
  stdout: stdout as any,
  stdin: stdin as any,
  stderr: stderr as any,
  exitOnCtrlC: false,
  patchConsole: false,
  onFrame: (frame: { phases: { commit: number } }) => { commits.push(frame.phases.commit) },
})
await sleep(150)
inst.rerender(<Text>{'second '.repeat(40)}</Text>)
await sleep(150)
await inst.unmount()

console.log(`frames=${commits.length} commitMs=[${commits.map(v => v.toFixed(2)).join(', ')}]`)
const measured = commits.filter(v => v > 0)
assert.ok(measured.length > 0, `commit phase must be measured for a transcript-changing commit, got [${commits.join(', ')}]`)
console.log('commit phase measured PASS')
