/**
 * Type-level tests: misuse of the public API fails to compile.
 */
import { describe, expectTypeOf, it } from 'vitest'
import { WorkflowsError, type WorkflowsErrorCode } from '../src/errors.ts'
import { defineStateMachine } from '../src/machine.ts'
import type { RunView } from '../src/runs.ts'
import type { WorkflowsService } from '../src/service.ts'
import type { WorkflowsSettings } from '../src/settings.ts'
import { defineWorkflow, type StepContext, sleep, step, waitForEvent } from '../src/workflow.ts'

interface InvoiceRow {
  readonly id: number
  readonly status: string
  readonly total: number
}
declare const Invoice: {
  readonly table: string
  readonly name: string
  readonly prototype: InvoiceRow
}
declare const service: WorkflowsService

const Status = defineStateMachine({
  name: 'invoice-status',
  model: Invoice,
  column: 'status',
  states: ['draft', 'sent', 'paid'],
  transitions: {
    send: { from: 'draft', to: 'sent', guard: ({ record }) => record.total > 0 },
    pay: { from: ['sent'], to: 'paid' },
  },
  after: {
    pay: ({ record }) => {
      expectTypeOf(record).toEqualTypeOf<InvoiceRow>()
    },
  },
})

describe('public types', () => {
  it('error codes are a closed union', () => {
    // @ts-expect-error: not an error code
    const bad = new WorkflowsError('workflows_whatever')
    expectTypeOf(bad.code).toEqualTypeOf<WorkflowsErrorCode>()
  })

  it('state machines check states and transition names', () => {
    defineStateMachine({
      name: 'x',
      model: Invoice,
      column: 'status',
      states: ['a', 'b'],
      // @ts-expect-error: 'c' is not a state
      transitions: { go: { from: 'a', to: 'c' } },
    })
    defineStateMachine({
      name: 'x',
      model: Invoice,
      column: 'status',
      states: ['a', 'b'],
      transitions: { go: { from: 'a', to: 'b' } },
      // @ts-expect-error: no transition named stop
      before: { stop: () => undefined },
    })
    void service.transition(Status, 1, 'send', { actor: null })
    // @ts-expect-error: no transition named refund
    void service.transition(Status, 1, 'refund', { actor: null })
  })

  it('workflow steps see the typed input, and start checks it', () => {
    const Expense = defineWorkflow<{ readonly amount: number }>({
      name: 'expense',
      version: 1,
      steps: [
        step('check', ({ input, idempotencyKey }) => {
          expectTypeOf(input.amount).toEqualTypeOf<number>()
          expectTypeOf(idempotencyKey).toEqualTypeOf<string>()
          return { ok: input.amount < 100 }
        }),
        sleep('wait', '1h'),
        waitForEvent('receipt', 'receipt.uploaded'),
      ],
    })
    expectTypeOf(service.start(Expense, { amount: 5 })).toEqualTypeOf<Promise<RunView>>()
    // @ts-expect-error: amount must be a number
    void service.start(Expense, { amount: 'x' })
    // @ts-expect-error: results must be plain JSON
    step('bad', () => new Date())
    // @ts-expect-error: durations are seconds or '30s' | '15m' | '2h' | '3d'
    sleep('bad', '1w')
    expectTypeOf<StepContext['signal']>().toEqualTypeOf<AbortSignal>()
  })

  it('views and settings are read-only', () => {
    const view = {} as RunView
    // @ts-expect-error: readonly
    view.status = 'completed'
    const settings = {} as WorkflowsSettings
    // @ts-expect-error: readonly
    settings.path = '/x'
  })
})
