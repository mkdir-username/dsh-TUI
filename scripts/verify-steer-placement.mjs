/**
 * Steer placement: what the backend says, not what the composer hoped.
 *
 * A steer joins the live turn. When the running phase is already aborting, or
 * the agent is busy with maintenance work, the engine's `send()` silently
 * re-targets the message to `next-turn` — the text then waits for a turn it
 * never joined while the UI says "Steer requested". The DSH adapter now
 * refuses instead, and the channel parks the text in the dock with the reason,
 * so nothing is lost and nothing is promised twice.
 *
 * The matrix (fake DSH agent, `phase` is the driver's own field):
 *   running (not aborted) → steer
 *   aborting              → refused, docked with a reason
 *   maintenance           → refused, docked with a reason
 *   idle                  → followup (the turn ended a moment ago: this IS the
 *                           next turn, not a refusal)
 *   no phase (a proxy)    → steer, exactly as before the fix
 *   onAccepted            → fires only when the message really joined
 *
 * Run after build: `node scripts/verify-steer-placement.mjs`
 */
import './lib/fake-home.mjs' // must stay first: DATA_DIR resolves at import time
import { createChannel } from '../lib/types/dsh-adapter/channel.js'
import { setLang } from '../lib/types/i18n.js'

setLang('en')

let failed = 0
function check(name, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}
const flush = () => new Promise(resolve => setTimeout(resolve, 60))

function fixture(phase) {
  const handlers = new Map()
  const ctx = {
    on(event, handler) { handlers.set(event, handler); return () => handlers.delete(event) },
    get() { return undefined },
    logger: { warn() {} },
  }
  const calls = { steer: [], followup: [], cancel: [] }
  const agent = {
    id: 'steer-fixture',
    status: phase !== undefined && phase.kind === 'running' ? 'running' : 'idle',
    session: { id: 'steer-fixture-session', seq: 0, events: [] },
    ctx: { on: () => () => {} },
    steer(message) { calls.steer.push(message) },
    followup(message) { calls.followup.push(message) },
    cancel(cause, options) { calls.cancel.push({ cause, options }) },
    inbox: { remove: () => true },
    ...(phase === undefined ? {} : { phase }),
  }
  const channel = createChannel(ctx, agent, { model: 'deepseek-chat', cwd: '/tmp', provider: 'deepseek', activity: false })
  const lastNote = () => channel.notifications[channel.notifications.length - 1]?.text ?? ''
  return { channel, calls, lastNote, handlers, agent }
}

const running = fixture({ kind: 'running', abort: { signal: { aborted: false } } })
let accepted = 0
running.channel.steer('join the turn', [], { onAccepted: () => { accepted += 1 } })
await flush()
check('A a running turn takes the steer', running.calls.steer.length === 1 && running.calls.followup.length === 0, JSON.stringify({ steer: running.calls.steer.length, followup: running.calls.followup.length }))
check('A the preview says steer', running.channel.pending.length === 1 && running.channel.pending[0]?.placement === 'steer', JSON.stringify(running.channel.pending.map(p => p.placement)))
check('A onAccepted fires for a steer that joined', accepted === 1)

const aborting = fixture({ kind: 'running', abort: { signal: { aborted: true } } })
aborting.channel.steer('during the abort', [])
await flush()
check('B an aborting turn refuses the steer', aborting.calls.steer.length === 0 && aborting.calls.followup.length === 0, JSON.stringify({ steer: aborting.calls.steer.length, followup: aborting.calls.followup.length }))
check('B the refused text is docked, not lost', aborting.channel.pending.length === 1 && aborting.channel.pending[0]?.docked === true && aborting.channel.pending[0]?.orphaned === true, JSON.stringify(aborting.channel.pending))
check('B the refusal says why', /stopping|cannot join/.test(aborting.lastNote()), aborting.lastNote())

const maintenance = fixture({ kind: 'maintenance', abort: { signal: { aborted: false } } })
maintenance.channel.steer('during maintenance', [])
await flush()
check('C maintenance refuses the steer', maintenance.calls.steer.length === 0 && maintenance.calls.followup.length === 0)
check('C the refused text is docked', maintenance.channel.pending.length === 1 && maintenance.channel.pending[0]?.docked === true, JSON.stringify(maintenance.channel.pending))
check('C the refusal says why', /maintenance/.test(maintenance.lastNote()), maintenance.lastNote())

const idle = fixture({ kind: 'idle', abort: { signal: { aborted: false } } })
idle.channel.steer('the turn just ended', [])
await flush()
check('D an idle phase delivers the text as the next turn', idle.calls.followup.length === 1 && idle.calls.steer.length === 0, JSON.stringify({ steer: idle.calls.steer.length, followup: idle.calls.followup.length }))

const proxy = fixture(undefined)
proxy.channel.steer('a host that cannot tell', [])
await flush()
check('E a backend without phase keeps the old steer path', proxy.calls.steer.length === 1 && proxy.calls.followup.length === 0)

// ── F. a line still being assembled when the user stops ─────────────────
// The decision seam (`tui/input`, an `@` read) can park a delivery for as long
// as a plugin takes. If the user stops the agent in that window, delivering
// afterwards would wake the very turn they stopped: the fence parks the text.
{
  const { createInputDelivery } = await import('../lib/types/dsh-adapter/channel/input-delivery.js')
  let release
  let cancelSeq = 0
  const notes = []
  const pending = []
  const submitted = []
  const heldIds = []
  const composer = {
    stagedImageGeneration: () => 0,
    stageImage: async () => '',
    stageComposerImage: async () => ({}),
    hasStagedImage: () => false,
    discardStagedImage: () => {},
    stagedImage: () => undefined,
    stagedImageLimits: () => undefined,
    clearStagedImages: () => {},
    snapshot: () => new Map(),
    includeLegacyImageRefs: (_text, refs) => refs,
    captureDraftImages: (_text, refs) => refs,
  }
  const channelState = { cwd: '/tmp', workingDirectory: undefined, gitBranch: undefined, agentId: 'fence', agentBindingGeneration: 0, pending, emit: () => {} }
  const session = {
    ref: { backendId: 'fake', sessionId: 'fence' },
    status: 'running',
    capabilities: {},
    submit: input => { submitted.push(input); return Promise.resolve({ accepted: true }) },
  }
  const delivery = createInputDelivery(
    { get: () => undefined, logger: { warn() {} }, dispatchDecision: () => new Promise(resolve => { release = resolve }) },
    { current: () => true, own: () => () => {}, assertActive: () => {} },
    { session },
    () => channelState,
    (text, options) => notes.push({ text, options }),
    (message, placement) => { pending.push({ id: message.id, text: message.text, placement }) },
    (id, hold = false) => {
      if (hold) heldIds.push(id)
      const index = pending.findIndex(item => item.id === id)
      if (index !== -1) pending.splice(index, 1)
    },
    composer,
    () => undefined,
    () => {},
    undefined,
    undefined,
    undefined,
    () => cancelSeq,
  )
  delivery.dispatchUserText('stop arrived while this was in flight', 'steer', [])
  await flush()
  cancelSeq += 1 // the user pressed Esc while the decision was still parked
  release(undefined)
  await flush()
  check('F a line caught by a stop is not delivered', submitted.length === 0, JSON.stringify(submitted.map(input => input.text)))
  check('F and it is parked as a held row', heldIds.length === 1 && pending.length === 0, JSON.stringify({ held: heldIds.length, pending: pending.length }))
  check('F and the user is told where it went', notes.some(note => /held above the input/.test(note.text)), JSON.stringify(notes.map(note => note.text)))
}

console.log(failed === 0 ? '\nverify-steer-placement OK' : `\nverify-steer-placement FAILED (${failed})`)
process.exit(failed === 0 ? 0 : 1)
