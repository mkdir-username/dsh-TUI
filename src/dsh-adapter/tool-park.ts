/**
 * "Move this run to the background" — the human's side of the park seam.
 *
 * A foreground shell call is parked on its job inside the core bash tool: it
 * registers the process as a job at its start and stops waiting only when the
 * wait horizon expires, so the call returns a `promoted` result and the
 * command keeps running as a job. `ctx.jobs` offers no detach, so a local
 * core patch (`patch-dsh-tool-park.mjs`) publishes the rendezvous below on
 * `globalThis`: one ticket per waiting call, asked once by this module.
 *
 * The request names no call. There is normally exactly one foreground call
 * holding the turn, and the harness — not the transcript — knows which one is
 * waiting; matching a row's card shape here would tie the key to a
 * presentation detail that drifts.
 *
 * A global symbol rather than a Cordis service: both sides already share this
 * process, the patched package must not import this one, and a
 * context-isolated event would not reach the agent's scope. `Symbol.for`
 * keeps the rendezvous stable across copies of the patch.
 */
export const TOOL_PARK = Symbol.for('dsh.tool-park')

/** One parked call: the ticket's id and the label it was handed. */
export interface ParkedToolCall {
  readonly callId: string
  /**
   * What the toast names: the command a shell call runs, the description a
   * delegated task was started with, or the name of a workflow. All read as
   * "the work moved to the background" in the same sentence, so the card and
   * the toast keep one shape.
   */
  readonly command: string
}

/** Hub the core patch installs; `requestAny` is the only method used here. */
interface ToolParkHub {
  requestAny?: () => { callId?: unknown; command?: unknown } | null | undefined
}

/**
 * Move the oldest in-flight foreground tool call to the background.
 * @returns the parked call (its id and the command it runs), or null when
 *   nothing waits: no core patch, or a process that has not spawned yet.
 */
export function parkAnyToolCall(): ParkedToolCall | null {
  const hub = Reflect.get(globalThis, TOOL_PARK) as ToolParkHub | undefined
  if (hub === undefined || typeof hub.requestAny !== 'function') return null
  try {
    const parked = hub.requestAny()
    if (parked == null || typeof parked.callId !== 'string') return null
    return { callId: parked.callId, command: typeof parked.command === 'string' ? parked.command : '' }
  } catch {
    return null
  }
}

/**
 * The `job_output` wait rendezvous — the second half of the same human seam.
 *
 * A wait on a background job is not a shell call, so the bash ticket above
 * never sees it: the core tool parks its own AbortController and publishes the
 * ticket under a symbol of its own (`patch-dsh-job-wait-park.mjs`). Both
 * tickets follow one contract: ask once, the wait ends, the producer keeps
 * running.
 */
export const JOB_WAIT_PARK = Symbol.for('dsh.job-wait-park')

export interface ParkedWait {
  readonly callId: string
  readonly jobId: string
}

/** Hub the core patch installs; `requestAny` is the only method used here. */
interface JobWaitHub {
  requestAny?: () => { callId?: unknown; jobId?: unknown } | null | undefined
}

/**
 * End the oldest in-flight `job_output` wait.
 * @returns the released call and the job it was reading, or null when nothing
 *   waits: no core patch, no `wait: true` call in flight, or a wait that
 *   already returned.
 */
export function parkAnyJobWait(): ParkedWait | null {
  const hub = Reflect.get(globalThis, JOB_WAIT_PARK) as JobWaitHub | undefined
  if (hub === undefined || typeof hub.requestAny !== 'function') return null
  try {
    const parked = hub.requestAny()
    if (parked == null || typeof parked.callId !== 'string' || typeof parked.jobId !== 'string') return null
    return { callId: parked.callId, jobId: parked.jobId }
  } catch {
    return null
  }
}

/**
 * The delegation plugin's ticket — the third producer on the same human seam.
 *
 * A `delegate` call waits for its child inside the plugin, not inside a core
 * tool, and it holds a delegation slot until the child settles. The plugin
 * publishes this ticket only while the call waits; asking once makes the call
 * return an ack at once, keeps the child running (and its slot held), and
 * delivers the real handoff as a message when the child finishes. Same
 * contract as the two tickets above: ask once, the wait ends, the producer
 * keeps running.
 */
export const DELEGATE_PARK = Symbol.for('dsh.delegate-park')

/** Hub the delegation plugin installs; `requestAny` is the only method used here. */
interface DelegateParkHub {
  requestAny?: () => { callId?: unknown; description?: unknown } | null | undefined
}

/**
 * Move the oldest waiting delegation to the background.
 * @returns the parked call (its id and the task description), or null when
 *   nothing waits: no delegation plugin, or a call that has not started yet
 *   (a call still queued for a slot has no ticket).
 */
export function parkAnyDelegation(): ParkedToolCall | null {
  const hub = Reflect.get(globalThis, DELEGATE_PARK) as DelegateParkHub | undefined
  if (hub === undefined || typeof hub.requestAny !== 'function') return null
  try {
    const parked = hub.requestAny()
    if (parked == null || typeof parked.callId !== 'string') return null
    return { callId: parked.callId, command: typeof parked.description === 'string' ? parked.description : '' }
  } catch {
    return null
  }
}

/**
 * The workflow tool's ticket — the fourth producer on the same human seam.
 *
 * A foreground workflow waits for every subagent of the batch inside the core
 * tool. That tool already knows how to hand the run to jobs (`canPromote` →
 * `startBackgroundRun`), it just has no way to be told "now"; the core patch
 * `patch-dsh-workflow-steer.mjs` publishes this ticket while the call waits.
 * Same contract as the other three: ask once, the wait ends, the run lives on.
 */
export const WORKFLOW_PARK = Symbol.for('dsh.workflow-park')

/** Hub the workflow core patch installs; `requestAny` is the only method used here. */
interface WorkflowParkHub {
  requestAny?: () => { callId?: unknown; label?: unknown } | null | undefined
}

/**
 * Move the oldest waiting foreground workflow to the background.
 * @returns the parked call (its id and the workflow name), or null when
 *   nothing waits: no core patch, or a run that already settled.
 */
export function parkAnyWorkflow(): ParkedToolCall | null {
  const hub = Reflect.get(globalThis, WORKFLOW_PARK) as WorkflowParkHub | undefined
  if (hub === undefined || typeof hub.requestAny !== 'function') return null
  try {
    const parked = hub.requestAny()
    if (parked == null || typeof parked.callId !== 'string') return null
    return { callId: parked.callId, command: typeof parked.label === 'string' ? parked.label : '' }
  } catch {
    return null
  }
}

/**
 * The generic seat — the fifth and last producer on the human seam.
 *
 * The four tickets above release a wait whose producer keeps running natively.
 * A synchronous tool call (a slow `list_agents` over a big tree, an MCP call, a
 * wide grep) has no producer: the only place that can free the turn is the
 * dispatch pipeline itself, and the core patch `patch-dsh-any-tool-park.mjs`
 * installs it there. On the human's ask the call answers an ack, keeps running
 * as a `tool` job, and its real result reaches the model through `job_output`.
 *
 * Asked last on purpose: a native seat keeps the call's own semantics (its job
 * id, its progress), so the generic one only serves calls nothing else claims.
 */
export const ANY_CALL_PARK = Symbol.for('dsh.any-call-park')

interface AnyCallParkHub {
  requestAny?: () => { callId?: unknown; command?: unknown } | null | undefined
  parkable?: (name: string) => boolean
}

/**
 * Move the oldest running generic tool call to the background.
 * @returns the parked call (its id and the tool name), or null when nothing
 *   runs under the seat: no core patch, or no parkable call in flight.
 */
export function parkAnyCall(): ParkedToolCall | null {
  const hub = Reflect.get(globalThis, ANY_CALL_PARK) as AnyCallParkHub | undefined
  if (hub === undefined || typeof hub.requestAny !== 'function') return null
  try {
    const parked = hub.requestAny()
    if (parked == null || typeof parked.callId !== 'string') return null
    return { callId: parked.callId, command: typeof parked.command === 'string' ? parked.command : '' }
  } catch {
    return null
  }
}

/**
 * Whether the core seat accepts this tool at all. The card asks before it
 * advertises the key: a hint on a call the seat refuses would be a lie, and the
 * seat owns the deny list (interactive, lifecycle, control and native-seat
 * tools), not the UI.
 * @param name - the tool name as the transcript shows it.
 * @returns true only when the seat's own predicate accepts the name.
 */
export function parkableTool(name: string): boolean {
  const hub = Reflect.get(globalThis, ANY_CALL_PARK) as AnyCallParkHub | undefined
  if (hub === undefined || typeof hub.parkable !== 'function') return false
  try {
    return hub.parkable(name) === true
  } catch {
    return false
  }
}
