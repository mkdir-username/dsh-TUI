/** One human ask for the turn, two routes to the next step boundary: the
 *  background key and a steer both release the oldest wait holding the turn.
 *  Sharing the ask keeps one toast per released call, whatever ended it. */
import { t } from '../i18n.js'
import { describeOperation } from '../jobOperation.js'
import type { BackgroundJobState, JobControl, NotificationItem } from '../adapter/ports/channel-view.js'

export interface ForegroundParkHost {
  /** Absent on a stub channel (verify harnesses) — the ask is then a no-op. */
  readonly jobControl?: Pick<JobControl, 'parkWait' | 'parkAny'>
  readonly backgroundJobs?: readonly BackgroundJobState[]
  notify(text: string, options?: { readonly color?: NotificationItem['color']; readonly timeoutMs?: number }): unknown
}

/**
 * End the oldest foreground wait and name it in a toast. A `job_output` wait
 * is asked first (its own ticket); otherwise the call holding the turn is
 * asked — a shell command, a delegation or a workflow. Returns true when a
 * wait ended: the call returns an ack and its work keeps running.
 */
export function parkForegroundWait(host: ForegroundParkHost): boolean {
  const wait = host.jobControl?.parkWait?.()
  if (wait !== undefined && wait !== null) {
    const job = host.backgroundJobs?.find(candidate => candidate.id === wait.jobId)
    host.notify(t('job-wait-park-started', { title: job === undefined ? t('job-op-unnamed') : describeOperation(job) }), { color: 'success', timeoutMs: 5000 })
    return true
  }
  const parked = host.jobControl?.parkAny?.()
  if (parked === undefined || parked === null) return false
  host.notify(t('tool-park-started', { command: parked.command }), { color: 'success', timeoutMs: 5000 })
  return true
}
