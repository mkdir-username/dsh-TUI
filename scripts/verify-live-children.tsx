/**
 * Live children in the status footer: one chip per roster that is running.
 *
 * The footer counted background jobs (`● N`) but a delegated child had no
 * indication at all — a turn could wait for a subagent, or a child could keep
 * working after the turn closed, with nothing on screen saying so. The agents
 * chip (`◆ N`) mirrors the live subagent roster at every depth (foreground and
 * background alike) and, with the jobs chip, carries the oldest live entry's
 * age once that roster is older than a minute. Hovering either chip lists that
 * chip's whole live roster; settled children never count and never appear.
 *
 * Run: node --import tsx/esm scripts/verify-live-children.tsx
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fakeHome = mkdtempSync(join(tmpdir(), 'verify-live-children-'))
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome
process.env.DSH_TUI_LANG = 'en'

// Ages are rendered from Date.now(), so a fixture age is asserted with a
// tolerance of a few seconds instead of freezing the clock: the test helpers
// poll with Date.now() deadlines, and a frozen clock never expires.
const NOW = Date.now()

const [{ PassThrough, Writable }, React, { Terminal: XTerm }, ui, termTest] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('./lib/term-test.mjs'),
])
const { render, AlternateScreen } = ui
const { sleep, settled, screenHas, findText, viewportLines } = termTest
const { StatusLine } = await import('../src/screens/StatusLine.js')
const { DEFAULT_STATUS_BAR } = await import('../src/tuiDisplayPrefs.js')

let failed = 0
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra === '' ? '' : `  (${extra})`}`)
  if (!ok) failed += 1
}

/** Only the fields this footer needs on: the chips are not preference-gated,
 *  and every other metric is out of the picture so the row stays readable. */
const STATUS_BAR = {
  ...DEFAULT_STATUS_BAR,
  model: true,
  thinking: false,
  cwd: false,
  contextUsage: false,
  cache: false,
  tokens: false,
  cost: false,
  tps: false,
  gitBranch: false,
  sessionTitle: false,
  sessionId: false,
  goal: false,
  mode: false,
  contextBar: false,
  activity: false,
  trajectory: false,
  shortcutHint: false,
}

function makeChannel(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    statusBar: STATUS_BAR,
    agentId: 'parent-agent',
    model: 'probe-model',
    cwd: '/tmp/live-children-probe',
    displayCwd: '/tmp/live-children-probe',
    provider: 'deepseek',
    tokens: { input: 10, output: 20 },
    lastUsage: { input: 1_000, cacheRead: 0, cacheWrite: 0, output: 20 },
    contextWindow: 64_000,
    contextSegments: { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 },
    reasoningEffort: 'high',
    mode: { id: 'default', plan: false },
    modeIndex: 0,
    tps: 0,
    tpsSamples: [],
    sessionTitle: 'live children probe',
    activityFrames: [],
    working: true,
    contextBarEnabled: false,
    backgroundJobs: [],
    subagents: [],
    ...overrides,
  }
}

function liveAgent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentId: 'child-1',
    description: 'review the regressions',
    name: 'reviewer/checker',
    status: 'running',
    startedAt: NOW - 252_000,
    output: [],
    outputEvents: [],
    toolCalls: [],
    ...overrides,
  }
}

function liveJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'bash-2',
    kind: 'bash',
    label: 'sleep 300',
    status: 'running',
    startedAt: NOW - 180_000,
    outputLines: [],
    ...overrides,
  }
}

function makeRig(cols: number, rows: number) {
  const term = new XTerm({ cols, rows, scrollback: 50, allowProposedApi: true })
  class FakeStdout extends Writable {
    columns = cols
    rows = rows
    isTTY = true
    _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
      term.write(String(chunk), callback)
    }
  }
  class FakeStdin extends PassThrough {
    isTTY = true
    setRawMode(): this { return this }
    ref(): this { return this }
    unref(): this { return this }
  }
  return { term, stdout: new FakeStdout(), stdin: new FakeStdin() }
}

function KeySink(): React.ReactNode {
  // Mouse dispatch needs an input subscriber; the footer itself draws no keys.
  ui.useInput(() => {})
  return null
}

async function mount(channel: Record<string, unknown>, cols = 160) {
  const rig = makeRig(cols, 12)
  const instance = await render(
    <AlternateScreen>
      <KeySink />
      <StatusLine channel={channel as never} />
    </AlternateScreen>,
    {
      stdout: rig.stdout as never,
      stdin: rig.stdin as never,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  // 固定窗:pacing — the first footer frame has no pollable anchor.
  await sleep(300)
  return {
    ...rig,
    screen: (): string => viewportLines(rig.term).join('\n'),
    unmount: async (): Promise<void> => {
      await instance.unmount()
      rig.term.dispose()
    },
  }
}

/** SGR mode-1003 motion with no buttons → dispatchHover. Coordinates 1-based. */
const hover = (stdin: PassThrough, col: number, row: number): void =>
  stdin.write(`\x1b[<35;${col};${row}M`)

const LIVE = [
  liveAgent(),
  liveAgent({ agentId: 'child-2', description: 'collect evidence', name: 'bg-worker', status: 'starting', startedAt: NOW - 5_000 }),
  liveAgent({ agentId: 'child-3', description: 'nested check', name: 'worker/checker', depth: 2, startedAt: NOW - 60_000 }),
  liveAgent({ agentId: 'child-4', description: 'done-agent', name: 'done-agent', status: 'completed', completedAt: NOW - 1_000 }),
]

// 1. Both rosters count their live entries only, and the oldest age rides the
//    chip: a turn can wait for minutes, and the count alone would not say so.
{
  const rig = await mount(makeChannel({
    subagents: LIVE,
    backgroundJobs: [liveJob(), liveJob({ id: 'bash-1', label: 'make ci', status: 'completed', finishedAt: NOW - 2_000 })],
  }))
  try {
    check('1a: the agents chip counts every live child', screenHas(rig.term, '◆ 3'), rig.screen())
    check('1b: the agents chip carries the oldest live age', /◆ 3 4m1[2-5]s/u.test(rig.screen()))
    check('1c: the jobs chip keeps its own live count and age', /● 1 3m[0-5]s/u.test(rig.screen()))
    check('1d: the settled child never counts', !screenHas(rig.term, '◆ 4'))
    check('1e: the settled job never counts', !screenHas(rig.term, '● 2'))
    check('1f: the settled child name is not on screen', !screenHas(rig.term, 'done-agent'))
    // Hover the agents chip: the whole live roster becomes one detail line.
    const at = findText(rig.term, '◆ 3')
    if (at === null) throw new Error('agents chip not found')
    hover(rig.stdin, at.col + 1, at.row + 1)
    check('1g: the agents hover lists the deepest live child', await settled(() => screenHas(rig.term, 'worker/checker')))
    check('1h: the agents hover lists a background child', screenHas(rig.term, 'bg-worker'))
    check('1i: the agents hover says what the child is doing', screenHas(rig.term, 'running'))
    check('1j: the settled child stays out of the hover', !screenHas(rig.term, 'done-agent'))
    // Move off, then the jobs chip has its own roster.
    hover(rig.stdin, 1, 1)
    // 固定窗:pacing — one pointer move must land before the next hover.
    await sleep(120)
    const jobsAt = findText(rig.term, '● 1')
    if (jobsAt === null) throw new Error('jobs chip not found')
    hover(rig.stdin, jobsAt.col + 1, jobsAt.row + 1)
    check('1k: the jobs hover keeps its own roster by operation name', await settled(() => screenHas(rig.term, 'Wait 300s') && !screenHas(rig.term, 'bash-2')))
    check('1l: the settled job stays out of its hover', !screenHas(rig.term, 'make ci'))
  } finally {
    await rig.unmount()
  }
}

// 2. Ages shorter than a minute add no width: a fresh delegation is the common
//    case, and the footer already competes for the row.
{
  const rig = await mount(makeChannel({
    subagents: [liveAgent({ startedAt: NOW - 5_000 })],
    backgroundJobs: [],
  }))
  try {
    check('2a: a young agents roster shows the count alone', screenHas(rig.term, '◆ 1'))
    check('2b: a young roster prints no age', !/◆ 1 \d+s/u.test(rig.screen()))
  } finally {
    await rig.unmount()
  }
}

// 3. Nothing live → no chip. A silent zero is not information.
{
  const rig = await mount(makeChannel({
    subagents: [liveAgent({ status: 'completed', completedAt: NOW - 1_000 })],
    backgroundJobs: [liveJob({ status: 'failed', finishedAt: NOW - 1_000 })],
  }))
  try {
    check('3a: no live child leaves no agents chip', !screenHas(rig.term, '◆'))
    check('3b: no live job leaves no jobs chip', !screenHas(rig.term, '●'))
  } finally {
    await rig.unmount()
  }
}

// 4. The chip is an indicator, not chrome: width pressure must shrink the
//    model/cwd fields first, never drop the live roster off the row.
{
  const rig = await mount(makeChannel({
    subagents: [liveAgent(), liveAgent({ agentId: 'child-2', name: 'bg-worker' })],
    backgroundJobs: [liveJob()],
  }), 64)
  try {
    check('4a: the agents chip survives a narrow footer', screenHas(rig.term, '◆ 2'))
    check('4b: the jobs chip survives a narrow footer', screenHas(rig.term, '● 1'))
  } finally {
    await rig.unmount()
  }
}

console.log(failed === 0 ? '\nLIVE_CHILDREN_OK' : `\nLIVE_CHILDREN_FAIL ${failed}`)
process.exit(failed === 0 ? 0 : 1)
