/**
 * Tool calls that WAIT rather than work: the turn is held by the card until
 * something outside it reports back. The background key parks them exactly as
 * it parks a foreground command, and the terminal-tab title reads the same set
 * to tell "the agent is working" from "the session waits on a child".
 *
 * Name-based on purpose: the row carries nothing else the UI may trust — the
 * plugin that owns the tool owns its name and its arguments. A shell card is
 * not one of these: a command runs INSIDE its call, so counting it would flip
 * the tab on every quick command.
 */

/** A `job_output` call whose args ask for a blocking wait. */
export function isJobOutputWait(name: string | undefined, argsJson: string | undefined): boolean {
  if (name !== 'job_output' || argsJson === undefined) return false
  try {
    const args = JSON.parse(argsJson) as { wait?: unknown }
    return args.wait === true
  } catch {
    return false
  }
}

/** A delegation call: the child runs in the plugin, not inside the call. */
export function isDelegationCall(name: string | undefined): boolean {
  return name === 'delegate' || name === 'delegate_fork'
}

/** A workflow: the run holds the call while the batch fans out. */
export function isWorkflowCall(name: string | undefined): boolean {
  return name === 'workflow'
}

/** The core's `wait_agent`: holds the turn until the next input, a completion
 *  or its timeout. */
export function isAgentWaitCall(name: string | undefined): boolean {
  return name === 'wait_agent'
}

/** The call holds the turn on a child or a job instead of running it. */
export function isChildWait(name: string | undefined, argsJson: string | undefined): boolean {
  return isJobOutputWait(name, argsJson) || isDelegationCall(name) || isWorkflowCall(name) || isAgentWaitCall(name)
}
