/**
 * Inbound messages are transcript rows.
 *
 * A producer-supplied message is a `user/message` with a durable `source.form`
 * (the web client's context contract: instructions|catalog|snapshot|notice|
 * relay|recall). The translator used to flatten every one of them into the
 * opaque `injected` source and the projector dropped the ones without a
 * controller heading, so a delegation's STOP never reached the transcript
 * (2026-11-29, seq 5991 of session 61ef6336).
 *
 * Run: node --import tsx/esm scripts/verify-dsh-notices.ts
 */
process.env.DSH_TUI_LANG = 'en'

const [{ createDshTranslator }, { createChannelProjection }, { createInitialChannelView }] = await Promise.all([
  import('../src/dsh-adapter/backend/translate.ts'),
  import('../src/channel/projection.ts'),
  import('../src/dsh-adapter/channel/state.ts'),
])

let failures = 0
let total = 0
const check = (name: string, ok: boolean, detail?: unknown): void => {
  total += 1
  if (ok) {
    console.log(`PASS ${name}`)
    return
  }
  failures += 1
  console.log(`FAIL ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
}

const translator = () => createDshTranslator({ tools: () => undefined, scope: () => ({}), attachments: () => undefined })

const message = (source: Record<string, unknown>, text: string, seq = 42) => ({
  type: 'user/message',
  seq,
  time: 1_795_970_000_000,
  data: { id: `msg-${seq}`, role: 'user', content: [{ type: 'text', text }], source },
} as unknown as Parameters<ReturnType<typeof createDshTranslator>['translateEvent']>[0])

const notice = (kind: string, form: string | undefined, text: string, summary?: string) =>
  message({ kind, ...(form === undefined ? {} : { form }), ...(summary === undefined ? {} : { summary }) }, text)

type Event = { source?: string; noticeKind?: string; noticeForm?: string; noticeSummary?: string; text?: string; label?: string }

// ── A: the translator keeps the producer ───────────────────────────────
{
  const [translated] = translator().translateEvent(
    notice(
      'subagent-settled',
      'notice',
      'Background subagent 7f finished and will do no further work unless you send it more.\nIts closing message:\nverdict: STOP',
      'Background subagent 7f finished',
    ),
  )
  const event = translated as Event
  check('translate: a settlement notice is a notification, not injected', event.source === 'notification', event.source)
  check('translate: producer kind and form survive', event.noticeKind === 'subagent-settled' && event.noticeForm === 'notice', event)
  check('translate: the producer summary survives', event.noticeSummary === 'Background subagent 7f finished', event.noticeSummary)
  check('translate: the event text survives with its block breaks', (event.text ?? '').includes('\nIts closing message:') && (event.text ?? '').includes('verdict: STOP'), event.text)
}
{
  const [translated] = translator().translateEvent(
    message({ kind: 'hooks-claude-code' }, 'КОНТРОЛЬ СДАЧИ ХОДА №1 (hook stop-handoff-control-dsh, вердикт STOP, уверенность 0.9)'),
  )
  const event = translated as Event
  check('translate: a hook injection keeps the controller marker path', event.source === 'injected' && event.label === 'dsh-hook', event)
}
{
  const [translated] = translator().translateEvent(message({ kind: 'time-context', form: 'snapshot' }, 'Now: 2026-11-29 19:45'))
  const event = translated as Event
  check('translate: a context snapshot keeps its form', event.source === 'notification' && event.noticeForm === 'snapshot' && event.noticeKind === 'time-context', event)
}

// ── B: the projector gives the message a row ───────────────────────────
const projectorFor = (backgroundJobs: readonly unknown[] = []) => {
  const state = { ...createInitialChannelView({ model: 'm', provider: 'p', cwd: '/fixture' }, { agentId: 'a', sessionId: 's', mode: { id: 'normal', name: 'Normal' } as never, cwdDescription: '/fixture' }), emit: () => undefined, backgroundJobs } as unknown as Parameters<typeof createChannelProjection>[0]
  const projector = createChannelProjection(state, {
    rowIds: { value: 0 },
    resetContextWarning: () => undefined,
    checkContextWarning: () => undefined,
    notify: () => () => undefined,
    jobs: { onOutputSeen: () => undefined, onStarted: () => undefined },
    inputConvergence: { cancelInFlight: false },
    selectionAttached: () => undefined,
  })
  return { state, projector }
}

const replay = (events: readonly unknown[]) => {
  const { state, projector } = projectorFor()
  projector.apply(events as never, { replay: true })
  return state.rows
}

{
  // A settled job's notice names the operation once the roster knows the job;
  // an unknown id (resume before the roster loads) keeps the producer summary.
  const jobs = [{ id: 'bash-7', kind: 'bash', label: 'sleep 30', status: 'completed', startedAt: 0, outputLines: [] }]
  const events = translator().translateEvent(
    notice('tool-jobs', 'notice', 'Background job bash-7 completed.', 'bash-7 completed'),
  )
  const { state, projector } = projectorFor(jobs)
  projector.apply(events as never, { replay: true })
  const row = state.rows.find(candidate => candidate.kind === 'notice')
  check('project: a job notice names the operation', (row?.noticeTitle ?? '') === '⚡ tool-jobs · Wait 30s completed', row?.noticeTitle)
}
{
  const events = translator().translateEvent(
    notice('tool-jobs', 'notice', 'Background job bash-7 completed.', 'bash-7 completed'),
  )
  const rows = replay(events as readonly unknown[])
  const row = rows.find(candidate => candidate.kind === 'notice')
  check('project: an unknown job keeps the producer summary', (row?.noticeTitle ?? '') === '⚡ tool-jobs · bash-7 completed', row?.noticeTitle)
}

{
  const events = translator().translateEvent(
    notice('subagent-settled', 'notice', 'Background subagent 7f finished.\nIts closing message:\nverdict: STOP', 'Background subagent 7f finished'),
  )
  const rows = replay(events as readonly unknown[])
  const row = rows.find(candidate => candidate.kind === 'notice' && (candidate.noticeTitle ?? '').includes('subagent-settled'))
  check('project: a settlement notice gets its own row', row !== undefined, rows.map(candidate => candidate.text))
  check('project: the row carries the event text', (row?.text ?? '').includes('verdict: STOP'), row?.text)
  check('project: the header names the producer and its summary', (row?.noticeTitle ?? '') === '⚡ subagent-settled · Background subagent 7f finished', row?.noticeTitle)
}
{
  const events = translator().translateEvent(message({ kind: 'skill-catalog', form: 'catalog' }, 'x'.repeat(30_000)))
  const rows = replay(events as readonly unknown[])
  const row = rows.find(candidate => candidate.kind === 'notice')
  check('project: a context injection gets a header row', (row?.text ?? '').includes('catalog'), row?.text)
  check('project: the context body is not stored in the row', row !== undefined && (row.text ?? '').length < 200 && !(row.text ?? '').includes('xxxx'), row?.text)
}
{
  const events = translator().translateEvent(message({ kind: 'agent-message', form: 'relay' }, 'Peer A: the migration is done, review the diff.'))
  const rows = replay(events as readonly unknown[])
  check('project: a relay body is shown, not just its size', (rows[0]?.text ?? '').includes('review the diff'), rows.map(candidate => candidate.text))
}
{
  const events = translator().translateEvent(message({ kind: 'delegation-handoff' }, 'Handoff from the reviewer: the plan contradicts itself on the fallback condition.'))
  const rows = replay(events as readonly unknown[])
  check('project: an unknown producer without a form still shows its text', (rows[0]?.text ?? '').includes('fallback condition'), rows.map(candidate => candidate.text))
}

{
  const events = translator().translateEvent(
    message({ kind: 'hooks-claude-code' }, 'STATUSLINE GOAL — a new turn, the goal of the last turn is stale.\nUpdate it with the first call.'),
  )
  const rows = replay(events as readonly unknown[])
  const row = rows.find(candidate => candidate.kind === 'notice')
  check('project: a plain hook injection gets a hook row', (row?.noticeTitle ?? '').startsWith('⚡ hook · STATUSLINE GOAL'), row?.noticeTitle)
  check('project: the hook row carries the delivered text', (row?.text ?? '').includes('Update it with the first call'), row?.text)
}

console.log(failures === 0 ? `PASS ${total}/${total} checks` : `FAIL ${failures}/${total} checks`)
process.exit(failures === 0 ? 0 : 1)
