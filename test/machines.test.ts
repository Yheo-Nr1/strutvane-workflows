/**
 * State machines on real engines: the fixed order of checks, guards, reasons, hooks, history,
 * the compare-and-set, and approval-gated transitions (granted, rejected, expired, escalated,
 * moved meanwhile).
 */
import { sql } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { isWorkflowsError } from '../src/errors.ts'
import { actor, Contract, type EngineName, Invoice, type Row, workflowsApp } from './helpers/app.ts'
import { ContractState, hookCalls, InvoiceStatus } from './helpers/definitions.ts'

const engines: EngineName[] = ['sqlite', 'pglite']

async function setup(engine: EngineName) {
  const t = await workflowsApp({ engine })
  await t.as(undefined, async (s) => {
    s.register(InvoiceStatus, ContractState)
  })
  const invoice = (fields: Record<string, unknown> = {}) =>
    t.app.run(() => Invoice.forceCreate({ status: 'draft', total: 10, owner_id: '7', ...fields }))
  const reload = (id: unknown) => t.app.run(() => Invoice.find(id)) as Promise<Row>
  const codeOf = async (work: Promise<unknown>) => {
    try {
      await work
      return 'ok'
    } catch (error) {
      if (isWorkflowsError(error)) return error.code
      throw error
    }
  }
  return { t, invoice, reload, codeOf }
}

describe.each(engines)('state machines on %s', (engine) => {
  it('applies a permitted transition and records history', async () => {
    const { t, invoice, reload } = await setup(engine)
    const row = await invoice()
    const result = await t.as(undefined, (s) =>
      s.transition(InvoiceStatus, row, 'submit', { actor: actor('7') }),
    )
    expect(result).toMatchObject({
      kind: 'applied',
      state: 'submitted',
      entry: { seq: 1, from: 'draft', to: 'submitted', actorId: '7' },
    })
    expect((await reload(row['id']))['status']).toBe('submitted')
    const history = await t.as(undefined, (s) => s.history(InvoiceStatus, row['id'], actor('7')))
    expect(history?.data.map((e) => e.transition)).toEqual(['submit'])
  })

  it('checks view, then the ability, then the state, then the guard', async () => {
    const { t, invoice, codeOf } = await setup(engine)
    const row = await invoice()
    const as = (who: ReturnType<typeof actor>, name: string, id: unknown = row) =>
      codeOf(t.as(undefined, (s) => s.transition(InvoiceStatus, id, name, { actor: who })))
    expect(await as(actor('8'), 'submit')).toBe('workflows_not_found') // can't see it
    expect(await as(actor('7'), 'submit', 999)).toBe('workflows_not_found') // missing
    expect(await as(actor('7'), 'submit', 'x')).toBe('workflows_not_found') // malformed
    expect(await as(actor('7'), 'void')).toBe('workflows_forbidden') // no ability
    expect(await as(actor('7'), 'reopen')).toBe('workflows_forbidden') // policy has no method: denied
    expect(await as(actor('1', ['admin']), 'boom')).toBe('workflows_forbidden') // policy throws: denied
    expect(await as(actor('7'), 'nope')).toBe('workflows_forbidden') // unknown names are denied, not revealed
    expect(await as(actor('9', ['finance']), 'pay')).toBe('workflows_not_found') // finance can't view it
    expect(await as(actor(' ', []), 'submit')).toBe('workflows_not_found')
    expect(
      await codeOf(
        t.as(undefined, (s) => s.transition(InvoiceStatus, row, 'submit', { actor: null })),
      ),
    ).toBe('workflows_not_found')
    const admin = actor('1', ['admin', 'finance'])
    expect(await as(admin, 'pay')).toBe('workflows_invalid_transition') // draft → pay not allowed
    const free = await invoice({ status: 'approved', total: 0 })
    expect(await as(admin, 'pay', free)).toBe('workflows_transition_blocked') // guard: total 0
  })

  it('requires and cleans reasons', async () => {
    const { t, invoice, codeOf } = await setup(engine)
    const row = await invoice()
    const admin = actor('1', ['admin'])
    expect(
      await codeOf(
        t.as(undefined, (s) => s.transition(InvoiceStatus, row, 'void', { actor: admin })),
      ),
    ).toBe('workflows_validation_failed')
    expect(
      await codeOf(
        t.as(undefined, (s) =>
          s.transition(InvoiceStatus, row, 'void', { actor: admin, reason: 'dup\u202E' }),
        ),
      ),
    ).toBe('workflows_validation_failed')
    expect(
      await codeOf(
        t.as(undefined, (s) =>
          s.transition(InvoiceStatus, row, 'void', { actor: admin, reason: 'x'.repeat(501) }),
        ),
      ),
    ).toBe('workflows_validation_failed')
    const done = await t.as(undefined, (s) =>
      s.transition(InvoiceStatus, row, 'void', { actor: admin, reason: '  Duplicate  ' }),
    )
    expect(done).toMatchObject({ kind: 'applied', entry: { reason: 'Duplicate' } })
    const optional = await invoice()
    const submitted = await t.as(undefined, (s) =>
      s.transition(InvoiceStatus, optional, 'submit', { actor: actor('7'), reason: '' }),
    )
    expect(submitted).toMatchObject({ entry: { reason: null } })
  })

  it('runs trusted system transitions without a policy but with the guard', async () => {
    const { t, invoice, codeOf } = await setup(engine)
    const row = await invoice({ status: 'approved', total: 0 })
    expect(
      await codeOf(
        t.as(undefined, (s) =>
          s.transition(InvoiceStatus, row, 'pay', { actor: null, trusted: true }),
        ),
      ),
    ).toBe('workflows_transition_blocked')
    const ok = await invoice({ status: 'void' })
    const result = await t.as(undefined, (s) =>
      s.transition(InvoiceStatus, ok, 'reopen', { actor: null, trusted: true }),
    )
    expect(result).toMatchObject({ kind: 'applied', entry: { actorId: null } })
  })

  it('runs hooks: before can refuse, after failures never undo', async () => {
    const { t, invoice, reload, codeOf } = await setup(engine)
    const finance = actor('9', ['finance', 'admin'])
    hookCalls.length = 0
    const refused = await invoice({ status: 'approved', owner_id: 'refuse-before' })
    expect(
      await codeOf(
        t.as(undefined, (s) => s.transition(InvoiceStatus, refused, 'pay', { actor: finance })),
      ),
    ).toBe('workflows_transition_blocked')
    expect((await reload(refused['id']))['status']).toBe('approved')
    const failing = await invoice({ status: 'approved', owner_id: 'after-throws' })
    await t.as(undefined, (s) => s.transition(InvoiceStatus, failing, 'pay', { actor: finance }))
    expect((await reload(failing['id']))['status']).toBe('paid')
    expect(hookCalls).toEqual([
      `before:pay:${String(refused['id'])}`,
      `before:pay:${String(failing['id'])}`,
      `after:pay:${String(failing['id'])}`,
    ])
    expect(t.logger.messages('warn')).toContain(
      'workflows: an after hook failed (the transition stays)',
    )
    expect(t.logger.messages('warn')).toContain('workflows: a before hook refused a transition')
  })

  it('lists only the transitions the actor may take now', async () => {
    const { t, invoice } = await setup(engine)
    const row = await invoice()
    const owner = await t.as(undefined, (s) => s.available(InvoiceStatus, row['id'], actor('7')))
    expect(owner).toEqual({
      state: 'draft',
      transitions: [
        {
          name: 'submit',
          to: 'submitted',
          label: 'submit',
          needsReason: false,
          needsApproval: false,
        },
      ],
    })
    const admin = await t.as(undefined, (s) =>
      s.available(InvoiceStatus, row['id'], actor('1', ['admin'])),
    )
    expect(admin?.transitions.map((x) => x.name)).toEqual(['void'])
    expect(
      await t.as(undefined, (s) => s.available(InvoiceStatus, row['id'], actor('8'))),
    ).toBeUndefined()
    const odd = await invoice({ status: 'archived' })
    expect(await t.as(undefined, (s) => s.available(InvoiceStatus, odd['id'], actor('7')))).toEqual(
      { state: null, transitions: [] },
    )
  })

  it('pages history newest first', async () => {
    const { t, invoice } = await setup(engine)
    const row = await invoice()
    const admin = actor('1', ['admin', 'finance'])
    await t.as(undefined, (s) =>
      s.transition(InvoiceStatus, row, 'void', { actor: admin, reason: 'a' }),
    )
    await t.as(undefined, (s) =>
      s.transition(InvoiceStatus, row, 'reopen', { actor: null, trusted: true }),
    )
    await t.as(undefined, (s) =>
      s.transition(InvoiceStatus, row, 'void', { actor: admin, reason: 'b' }),
    )
    const first = await t.as(undefined, (s) => s.history(InvoiceStatus, row, admin, { limit: 2 }))
    expect(first?.data.map((e) => e.seq)).toEqual([3, 2])
    expect(first?.nextCursor).toBe('2')
    const second = await t.as(undefined, (s) =>
      s.history(InvoiceStatus, row, admin, { before: 2, limit: 2 }),
    )
    expect(second).toMatchObject({ data: [{ seq: 1 }], nextCursor: null })
    expect(await t.as(undefined, (s) => s.history(InvoiceStatus, row, actor('8')))).toBeUndefined()
  })

  it('refuses a transition that lost the race (the history seq is the compare-and-set)', async () => {
    const { t, invoice, reload, codeOf } = await setup(engine)
    const { defineStateMachine } = await import('../src/machine.ts')
    const { packageModel } = await import('../src/orm.ts')
    // A competing writer commits the same seq after this one read it: simulated in the before
    // hook, which runs between reading the last seq and writing the history row.
    const Racer = defineStateMachine({
      name: 'racer',
      model: InvoiceStatus.model as never,
      column: 'owner_id',
      states: ['a', 'b'],
      transitions: { swap: { from: 'a', to: 'b' } },
      before: {
        swap: async ({ record }) => {
          await packageModel('transitions').forceCreate({
            machine: 'racer',
            record_id: String((record as Row)['id']),
            seq: 1,
            transition: 'swap',
            from_state: 'a',
            to_state: 'b',
          })
        },
      },
    })
    await t.as(undefined, async (s) => {
      s.register(Racer)
    })
    const row = await invoice({ owner_id: 'a' })
    expect(
      await codeOf(
        t.as(undefined, (s) => s.transition(Racer, row, 'swap', { actor: null, trusted: true })),
      ),
    ).toBe('workflows_state_conflict')
    expect((await reload(row['id']))['owner_id']).toBe('a')
    const history = await t.raw(sql`SELECT count(*) AS n FROM workflow_transitions`)
    expect(Number(history[0]?.['n'])).toBe(0)
  })

  it('works with UUID records', async () => {
    const { t } = await setup(engine)
    const contract = await t.app.run(() => Contract.forceCreate({ state: 'draft' }))
    const result = await t.as(undefined, (s) =>
      s.transition(ContractState, String(contract['id']), 'sign', { actor: actor('3') }),
    )
    expect(result).toMatchObject({ kind: 'applied', state: 'signed' })
  })

  it('refuses unregistered machines', async () => {
    const { t, invoice, codeOf } = await setup(engine)
    const row = await invoice()
    const { defineStateMachine } = await import('../src/machine.ts')
    const other = defineStateMachine({
      name: 'other',
      model: InvoiceStatus.model as never,
      column: 'total',
      states: ['a'],
      transitions: { go: { from: 'a', to: 'a' } },
    })
    expect(
      await codeOf(t.as(undefined, (s) => s.transition(other, row, 'go', { actor: actor('7') }))),
    ).toBe('workflows_unknown_definition')
  })
})
