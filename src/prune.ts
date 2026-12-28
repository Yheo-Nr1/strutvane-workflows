/**
 * Retention for finished runs (RFC-0041 §6.1, decided at acceptance): `workflows:prune --days=N`
 * clears the personal data of runs that finished before the cutoff and keeps the audit rows.
 *
 * For each such run, in the current tenant: `input` and `results` become NULL, the `data` of its
 * events and of its approvals' events becomes NULL, its approvals' `comment`s are cleared, and
 * leftover timers are deleted. Run rows, event kinds, approval decisions and
 * `workflow_transitions` stay: they are the audit trail. State-machine history is not touched.
 *
 * Idempotent (a run already pruned is not read again) and bounded (pages of {@link PRUNE_PAGE} runs in
 * id order, so memory stays flat however many runs there are). Each run is pruned in its own
 * transaction, so a failure part-way keeps everything before it and a second run finishes it.
 *
 * @module
 */
import type { RowQuery } from './orm.ts'
import { workflowModel } from './orm.ts'
import { FINISHED } from './runs.ts'
import { clearTimers, idOf } from './store.ts'

/** Runs read per page. */
export const PRUNE_PAGE = 200

/** What a prune did (or, with `dryRun`, would do). */
export interface PruneResult {
  /** Runs whose input and results were cleared. */
  readonly runs: number
  /** Events (of those runs and their approvals) whose data was cleared. */
  readonly events: number
  /** Approval comments cleared. */
  readonly comments: number
  /** Leftover timers deleted. */
  readonly timers: number
}

/**
 * Prune the runs of the current tenant that finished before `cutoff` (epoch ms).
 *
 * @example
 * const result = await pruneRuns(Date.now() - 90 * 86_400_000, { dryRun: false })
 */
export async function pruneRuns(
  cutoff: number,
  options: { readonly dryRun: boolean },
): Promise<PruneResult> {
  const totals = { runs: 0, events: 0, comments: 0, timers: 0 }
  let after: string | undefined
  for (;;) {
    let query = workflowModel('runs')
      .query()
      .whereIn('status', [...FINISHED])
      .where('finished_at', '<', new Date(cutoff))
      // Runs already pruned are skipped: input is set when a run starts and cleared, together with
      // its results, events and comments, in one transaction here.
      .whereNotNull('input')
    if (after !== undefined) query = query.where('id', '>', after)
    const page = await query.orderBy('id', 'asc').limit(PRUNE_PAGE).get()
    for (const run of page) {
      after = idOf(run)
      const done = await workflowModel('runs').transaction(() => pruneOne(run, options.dryRun))
      totals.runs += done.runs
      totals.events += done.events
      totals.comments += done.comments
      totals.timers += done.timers
    }
    if (page.length < PRUNE_PAGE) return totals
  }
}

async function pruneOne(
  run: Awaited<ReturnType<RowQuery['get']>>[number],
  dryRun: boolean,
): Promise<PruneResult> {
  const runId = idOf(run)
  let runs = 0
  if (run['input'] !== null || run['results'] !== null) {
    runs = 1
    if (!dryRun) {
      run['input'] = null
      run['results'] = null
      await run.save()
    }
  }
  let events = await clearEventData('run', runId, dryRun)
  let comments = 0
  let timers = await clearTimers(runId, undefined, dryRun)
  const approvals = await workflowModel('approvals').query().where('run_id', runId).get()
  for (const approval of approvals) {
    const approvalId = idOf(approval)
    events += await clearEventData('approval', approvalId, dryRun)
    timers += await clearTimers(approvalId, undefined, dryRun)
    if (approval['comment'] === null || approval['comment'] === undefined) continue
    comments += 1
    if (!dryRun) {
      approval['comment'] = null
      await approval.save()
    }
  }
  return { runs, events, comments, timers }
}

async function clearEventData(
  subject: 'run' | 'approval',
  subjectId: string,
  dryRun: boolean,
): Promise<number> {
  const rows = await workflowModel('events')
    .query()
    .where('subject', subject)
    .where('subject_id', subjectId)
    .whereNotNull('data')
    .get()
  if (!dryRun)
    for (const row of rows) {
      row['data'] = null
      await row.save()
    }
  return rows.length
}
