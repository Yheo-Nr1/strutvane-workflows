/**
 * `workflows:tick`: the safety net under the queue (RFC-0041 §5.6).
 *
 * Delayed jobs are the fast path for sleeps, retries, timeouts and deadlines, but a job can be
 * lost (the `sync`/`memory` drivers, a flushed queue, a crash between commit and push). Every such
 * moment is also a row in the global `workflow_timers` table; the tick takes the oldest due rows
 * (at most `tick.batch`), and for each one, **inside the row's tenant**, dispatches the run's
 * advance or handles the approval's deadline. Each row is pushed a minute forward first, so a
 * failing subject is retried every minute, not on every tick, and duplicates are harmless.
 *
 * @module
 */
import { runWithoutTenant, runWithTenant } from '@strutvane/framework/database'
import type { Deps } from './deps.ts'
import { describe } from './errors.ts'
import { UUID } from './names.ts'
import { type DueTimer, dropTimer, dueTimers, postponeTimer } from './store.ts'

/** What one tick did. */
export interface TickResult {
  readonly due: number
  readonly woken: number
  readonly deadlines: number
  readonly failed: number
}

/** The actions the tick takes per timer kind. */
export interface TickActions {
  readonly wake: (runId: string) => Promise<void>
  readonly deadline: (approvalId: string) => Promise<void>
}

/**
 * Handle the due timers once.
 *
 * @example
 * const result = await tick(deps, { wake: (id) => deps.dispatch(id, 0), deadline: (id) => service.onDeadline(id) })
 */
export async function tick(deps: Deps, actions: TickActions): Promise<TickResult> {
  const now = deps.now()
  // The table is global (ids, kinds, times, tenant ids): read it outside any tenant on purpose.
  const due = await runWithoutTenant('workflows: sweep the global timer index', () =>
    dueTimers(now, deps.settings.tickBatch),
  )
  let woken = 0
  let deadlines = 0
  let failed = 0
  for (const timer of due) {
    try {
      await runWithoutTenant('workflows: postpone a timer of the global index', () =>
        postponeTimer(timer.id, now + 60_000),
      )
      await inTenant(deps, timer, async () => {
        if (timer.kind === 'deadline') {
          await actions.deadline(timer.subjectId)
          deadlines += 1
        } else {
          await actions.wake(timer.subjectId)
          woken += 1
        }
      })
    } catch (error) {
      failed += 1
      deps.logger.warn('workflows: a timer failed; it is retried in a minute', {
        kind: timer.kind,
        subjectId: timer.subjectId,
        ...describe(error),
      })
    }
  }
  return { due: due.length, woken, deadlines, failed }
}

/**
 * Act on a timer inside its tenant. A timer that can't be acted on safely is logged and dropped,
 * so it doesn't come back every minute and use up the batch: one without a tenant in a tenancy
 * app (never act outside a tenant), or one whose tenant key is not a tenant id (tenant ids are
 * lowercase UUIDs; such a row was not written by this package).
 */
async function inTenant(deps: Deps, timer: DueTimer, work: () => Promise<void>): Promise<void> {
  if (timer.tenantKey !== null && UUID.test(timer.tenantKey))
    return runWithTenant(timer.tenantKey, work)
  if (timer.tenantKey === null && !deps.tenancy()) return work()
  deps.logger.warn(
    timer.tenantKey === null
      ? 'workflows: a timer has no tenant; dropped'
      : 'workflows: a timer has an invalid tenant key; dropped',
    { kind: timer.kind, subjectId: timer.subjectId },
  )
  await runWithoutTenant('workflows: drop a timer of the global index it can not act on', () =>
    dropTimer(timer.id),
  )
}
