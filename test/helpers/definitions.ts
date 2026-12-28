/**
 * Definitions the suites share: an invoice state machine (policy-checked, guarded, approval-gated,
 * reason-required transitions) and workflows exercising every step kind.
 */

import type { JsonObject } from '../../src/json.ts'
import { defineStateMachine, type StateMachine } from '../../src/machine.ts'
import {
  defineWorkflow,
  sleep,
  step,
  type WorkflowDefinition,
  waitForApproval,
  waitForEvent,
} from '../../src/workflow.ts'
import { Contract, Invoice, type Row } from './app.ts'

/** Calls the hooks saw, for assertions. */
export const hookCalls: string[] = []

/** The invoice machine. */
export const InvoiceStatus: StateMachine<string, string, Row> = defineStateMachine({
  name: 'invoice-status',
  model: Invoice as unknown as {
    readonly table: string
    readonly name: string
    readonly prototype: Row
  },
  column: 'status',
  states: ['draft', 'submitted', 'approved', 'paid', 'void'],
  initial: 'draft',
  transitions: {
    submit: { from: 'draft', to: 'submitted' },
    approve: {
      from: 'submitted',
      to: 'approved',
      approval: {
        title: 'Approve invoice',
        assignees: { roles: ['finance-manager'] },
        deadline: '2d',
        escalate: { to: { roles: ['cfo'] }, deadline: '1d' },
      },
    },
    pay: { from: 'approved', to: 'paid', guard: ({ record }) => Number(record['total']) > 0 },
    void: { from: ['draft', 'submitted'], to: 'void', reason: 'required' },
    reopen: { from: 'void', to: 'draft' },
    boom: { from: 'draft', to: 'void' },
  },
  before: {
    pay: ({ record }) => {
      hookCalls.push(`before:pay:${String(record['id'])}`)
      if (record['owner_id'] === 'refuse-before') throw new Error('before refused')
    },
  },
  after: {
    pay: ({ record }) => {
      hookCalls.push(`after:pay:${String(record['id'])}`)
      if (record['owner_id'] === 'after-throws') throw new Error('after failed')
    },
  },
})

/** A second machine on UUID records. */
export const ContractState: StateMachine<string, string, Row> = defineStateMachine({
  name: 'contract-state',
  model: Contract as unknown as {
    readonly table: string
    readonly name: string
    readonly prototype: Row
  },
  column: 'state',
  states: ['draft', 'signed'],
  transitions: { sign: { from: 'draft', to: 'signed' } },
})

/** What step functions did (per idempotency key), for exactly-once assertions. */
export const effects: string[] = []

/** Behaviour switches for the flaky step. */
export const flaky = { failures: 0 }

/** Every step kind. */
export const Expense: WorkflowDefinition<JsonObject> = defineWorkflow<JsonObject>({
  name: 'expense',
  version: 1,
  steps: [
    step('check', ({ input }) => ({ within: Number(input['amount']) < 5000 })),
    waitForApproval('manager', ({ input }) => ({
      title: `Expense ${String(input['expenseId'])}`,
      assignees: { roles: ['manager'] },
      deadline: '2d',
      escalate: { to: { roles: ['director'] }, deadline: '1d' },
    })),
    waitForEvent('receipt', 'receipt.uploaded', { timeout: '7d' }),
    sleep('cool-off', '1h'),
    step(
      'pay',
      ({ idempotencyKey }) => {
        effects.push(idempotencyKey)
        if (flaky.failures > 0) {
          flaky.failures -= 1
          throw new Error('payment gateway down')
        }
        return { paid: true }
      },
      { tries: 3, backoff: [10, 60] },
    ),
  ],
})

/** A one-step workflow whose step does what the test sets. */
export const behaviour: { run: (input: JsonObject) => unknown } = { run: () => ({ ok: true }) }

/** One step, behaviour set per test. */
export const Single: WorkflowDefinition<JsonObject> = defineWorkflow<JsonObject>({
  name: 'single',
  version: 1,
  steps: [
    step('only', ({ input }) => behaviour.run(input) as never, {
      tries: 2,
      backoff: [5],
      timeout: 1,
    }),
  ],
})
