/**
 * Helpers for run suites: a booted app with the shared definitions registered, a domain-event
 * recorder, and shortcuts that move the queue and the clock.
 */
import { EventBusToken } from '@strutvane/framework/core'
import { isWorkflowsError } from '../../src/errors.ts'
import type { WorkflowsService } from '../../src/service.ts'
import { type EngineName, type WorkflowsApp, workflowsApp } from './app.ts'
import { ContractState, Expense, InvoiceStatus, Single } from './definitions.ts'

/** What {@link flowApp} returns. */
export interface FlowApp extends WorkflowsApp {
  /** Domain events seen (type and payload), in order. */
  readonly events: { readonly type: string; readonly payload: Readonly<Record<string, unknown>> }[]
  /** Run work with the service (no tenant). */
  run<T>(work: (service: WorkflowsService) => Promise<T>): Promise<T>
  /** Move the clock by `ms`, then run every due job. */
  later(ms: number): Promise<number>
  /** The code of the WorkflowsError `work` rejects with ('ok' when it resolves). */
  codeOf(work: Promise<unknown>): Promise<string>
}

/** One hour, one day, in ms. */
export const HOUR = 3_600_000
export const DAY = 86_400_000

/** A booted app with every shared definition registered. */
export async function flowApp(
  engine: EngineName = 'sqlite',
  options: {
    readonly tenancy?: boolean
    readonly runtimeRole?: boolean
    readonly settings?: Readonly<Record<string, unknown>>
  } = {},
): Promise<FlowApp> {
  const t = await workflowsApp({ engine, ...options })
  const events: FlowApp['events'] = []
  const bus = t.app.make(EventBusToken)
  for (const type of [
    'workflows.transitioned',
    'workflows.approval.requested',
    'workflows.approval.escalated',
    'workflows.approval.decided',
    'workflows.run.started',
    'workflows.run.completed',
    'workflows.run.failed',
    'workflows.run.cancelled',
    'workflows.run.rejected',
    'workflows.run.stalled',
  ])
    bus.on(type, (event) => {
      events.push({ type, payload: event.payload as Readonly<Record<string, unknown>> })
    })
  await t.as(undefined, async (s) => {
    s.register(InvoiceStatus, ContractState, Expense, Single)
  })
  return {
    ...t,
    events,
    run: (work) => t.as(undefined, work),
    async later(ms) {
      t.clock.advance(ms)
      return t.drain()
    },
    async codeOf(work) {
      try {
        await work
        return 'ok'
      } catch (error) {
        if (isWorkflowsError(error)) return error.code
        throw error
      }
    },
  }
}
