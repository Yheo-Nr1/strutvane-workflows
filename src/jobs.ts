/**
 * The queue job that moves runs: `workflows.advance`, carrying only `{ runId }`, so the queue
 * payload never holds a run's data (RFC-0041 §5.2).
 *
 * The job has one try: retries belong to the run's steps (with their own backoff), and a lost or
 * failed delivery is picked up again by `workflows:tick`. Its timeout is above every step's
 * timeout (at most 75 s) and leaves the framework's 5 s reservation margin under the default
 * `retryAfter` of 90 s (a connection with a shorter `retryAfter` refuses the push; the tick then
 * still advances runs, and the warning names the setting).
 *
 * @module
 */
import { defineJob, type JobDefinition } from '@strutvane/framework/queue'
import { UUID } from './names.ts'

/** The job's name. */
export const ADVANCE_JOB = 'workflows.advance'

/** What the job carries. */
export interface AdvanceData {
  readonly runId: string
}

/**
 * Build the job for a handler.
 *
 * @example
 * const job = advanceJob((runId, signal) => service.advance(runId, signal))
 */
export function advanceJob(
  handle: (runId: string, signal: AbortSignal) => Promise<unknown>,
): JobDefinition<AdvanceData> {
  return defineJob<AdvanceData>({
    name: ADVANCE_JOB,
    tries: 1,
    timeout: 80,
    schema: {
      '~standard': {
        version: 1,
        vendor: 'strutvane-workflows',
        validate: (value: unknown) =>
          typeof value === 'object' &&
          value !== null &&
          Object.keys(value).length === 1 &&
          typeof (value as { readonly runId?: unknown }).runId === 'string' &&
          UUID.test((value as { readonly runId: string }).runId)
            ? { value: { runId: (value as { readonly runId: string }).runId } }
            : { issues: [{ message: 'workflows.advance carries { runId } only.' }] },
      },
    },
    async handle(data, ctx) {
      await handle(data.runId, ctx.signal)
    },
  })
}
