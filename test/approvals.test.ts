/**
 * Approvals on real engines: who may decide (assignees, never the requester), exactly one
 * decision, comments, deadlines with one escalation and expiry as a rejection, the inbox, and
 * approval-gated transitions (granted, rejected, moved meanwhile, idempotent requests).
 */
import { sql } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import type { ApprovalView } from '../src/approvals.ts'
import { actor, type EngineName, Invoice, type Row } from './helpers/app.ts'
import { Expense, InvoiceStatus } from './helpers/definitions.ts'
import { DAY, type FlowApp, flowApp } from './helpers/flow.ts'

const engines: EngineName[] = ['sqlite', 'pglite']

async function waitingExpense(t: FlowApp, requester = '7') {
  const run = await t.run((s) =>
    s.start(Expense, { expenseId: 1, amount: 1 }, { actor: actor(requester) }),
  )
  await t.drain()
  const pending = await t.run((s) =>
    s.approvals.inbox(actor('x', ['manager', 'director']), 'pending', undefined, 10),
  )
  const approval = pending.data.find((a) => a.runId === run.id) as ApprovalView
  return { run, approval }
}

describe.each(engines)('approvals on %s', (engine) => {
  it('lets only an assignee decide, never the requester', async () => {
    const t = await flowApp(engine)
    const { approval } = await waitingExpense(t)
    const decide = (
      who: ReturnType<typeof actor>,
      decision: 'approve' | 'reject' = 'approve',
      comment?: unknown,
    ) => t.codeOf(t.run((s) => s.decide(approval.id, who, decision, comment)))
    expect(await decide(actor('8'))).toBe('workflows_not_found') // a stranger
    expect(await decide(actor('7'))).toBe('workflows_forbidden') // the requester without the role
    expect(await decide(actor('7', ['manager']))).toBe('workflows_self_approval')
    expect(await t.codeOf(t.run((s) => s.decide(approval.id, null, 'approve')))).toBe(
      'workflows_unauthenticated',
    )
    expect(
      await t.codeOf(t.run((s) => s.decide('not-an-id', actor('5', ['manager']), 'approve'))),
    ).toBe('workflows_not_found')
    expect(await decide(actor('5', ['manager']), 'reject')).toBe('workflows_validation_failed') // comment required
    expect(await decide(actor('5', ['manager']), 'reject', 'x\u202E')).toBe(
      'workflows_validation_failed',
    )
    expect(await decide(actor('5', ['manager']), 'reject', 'x'.repeat(2001))).toBe(
      'workflows_validation_failed',
    )
    expect(await decide(actor('5', ['manager']), 'approve', 7)).toBe('workflows_validation_failed')
    expect(
      await decide(actor('5', ['manager']), 'reject', 'Missing receipt\nPlease attach it'),
    ).toBe('ok')
    expect(await decide(actor('6', ['manager']), 'approve')).toBe('workflows_already_decided')
  })

  it('a rejection ends the run as rejected', async () => {
    const t = await flowApp(engine)
    const { run, approval } = await waitingExpense(t)
    const decided = await t.run((s) =>
      s.decide(approval.id, actor('5', ['manager']), 'reject', 'No'),
    )
    expect(decided).toMatchObject({ status: 'rejected', decidedBy: '5', comment: 'No' })
    expect(await t.run((s) => s.run(run.id))).toMatchObject({
      status: 'rejected',
      errorCode: 'workflows_approval_rejected',
    })
    expect(t.events.map((e) => e.type)).toContain('workflows.run.rejected')
  })

  it('exactly one of two racing decisions wins', async () => {
    const t = await flowApp(engine)
    const { approval } = await waitingExpense(t)
    const results = await Promise.all([
      t.codeOf(t.run((s) => s.decide(approval.id, actor('5', ['manager']), 'approve'))),
      t.codeOf(t.run((s) => s.decide(approval.id, actor('6', ['manager']), 'reject', 'no'))),
    ])
    expect(results.sort()).toEqual(['ok', 'workflows_already_decided'])
    const events = await t.raw(
      sql`SELECT kind FROM workflow_events WHERE subject = 'approval' ORDER BY seq`,
    )
    expect(events.map((e) => e['kind'])).toHaveLength(2)
  })

  it('escalates once at the deadline, then expires as a rejection', async () => {
    const t = await flowApp(engine)
    const { run, approval } = await waitingExpense(t)
    t.clock.advance(2 * DAY)
    expect(await t.run((s) => s.tick())).toMatchObject({ deadlines: 1 })
    const escalated = await t.run(async (s) => s.approvals.find(approval.id))
    expect(escalated?.['escalated_at']).not.toBeNull()
    expect(
      await t.codeOf(t.run((s) => s.decide(approval.id, actor('5', ['manager']), 'approve'))),
    ).toBe('workflows_not_found')
    const director = await t.run((s) =>
      s.approvals.inbox(actor('9', ['director']), 'pending', undefined, 10),
    )
    expect(director.data.map((a) => a.id)).toEqual([approval.id])
    expect(t.events.map((e) => e.type)).toContain('workflows.approval.escalated')
    t.clock.advance(DAY)
    await t.run((s) => s.tick())
    expect(await t.run((s) => s.run(run.id))).toMatchObject({
      status: 'rejected',
      errorCode: 'workflows_approval_rejected',
      results: { check: { within: true } },
    })
    const after = await t.run(async (s) => s.approvals.find(approval.id))
    expect(after?.['status']).toBe('expired')
    // Deadlines that are not due, and approvals already decided, are left alone.
    expect(await t.run((s) => s.approvals.onDeadline(approval.id))).toBeUndefined()
  })

  it('a deadline that is not yet due does nothing', async () => {
    const t = await flowApp(engine)
    const { approval } = await waitingExpense(t)
    expect(await t.run((s) => s.approvals.onDeadline(approval.id))).toBeUndefined()
    expect((await t.run(async (s) => s.approvals.find(approval.id)))?.['status']).toBe('pending')
  })

  it('pages the inbox per assignee, newest first, and shows requests to their requester', async () => {
    const t = await flowApp(engine)
    const ids: string[] = []
    for (let i = 0; i < 3; i++) ids.push((await waitingExpense(t)).approval.id)
    const page1 = await t.run((s) =>
      s.approvals.inbox(actor('5', ['manager']), 'pending', undefined, 2),
    )
    expect(page1.data.map((a) => a.id)).toEqual([ids[2], ids[1]])
    expect(page1.nextCursor).toBe(ids[1])
    const page2 = await t.run((s) =>
      s.approvals.inbox(actor('5', ['manager']), 'pending', page1.nextCursor ?? undefined, 2),
    )
    expect(page2).toMatchObject({ data: [{ id: ids[0] }], nextCursor: null })
    expect(
      (await t.run((s) => s.approvals.inbox(actor('5', ['clerk']), 'all', undefined, 10))).data,
    ).toEqual([])
    await t.run((s) => s.decide(ids[0] ?? '', actor('5', ['manager']), 'approve'))
    expect(
      (
        await t.run((s) => s.approvals.inbox(actor('5', ['manager']), 'decided', undefined, 10))
      ).data.map((a) => a.id),
    ).toEqual([ids[0]])
    const row = await t.run(async (s) => s.approvals.find(ids[1] ?? ''))
    expect(
      row !== undefined && (await t.run(async (s) => s.approvals.mayView(row, actor('7')))),
    ).toBe(true)
    expect(
      row !== undefined && (await t.run(async (s) => s.approvals.mayView(row, actor('8')))),
    ).toBe(false)
    expect(row !== undefined && (await t.run(async (s) => s.approvals.mayView(row, null)))).toBe(
      false,
    )
  })

  describe('approval-gated transitions', () => {
    const owner = actor('7')
    const manager = actor('5', ['finance-manager'])

    async function submitted(t: FlowApp, fields: Record<string, unknown> = {}): Promise<Row> {
      return t.app.run(() =>
        Invoice.forceCreate({ status: 'submitted', total: 10, owner_id: '7', ...fields }),
      )
    }

    it('asks for an approval, returns the pending one again, and applies it as the approver', async () => {
      const t = await flowApp(engine)
      const invoice = await submitted(t)
      const first = await t.run((s) =>
        s.transition(InvoiceStatus, invoice, 'approve', { actor: owner, reason: 'Month end' }),
      )
      expect(first).toMatchObject({
        kind: 'approval',
        approval: {
          status: 'pending',
          subject: 'transition',
          machine: 'invoice-status',
          transition: 'approve',
          requestedBy: '7',
        },
      })
      const again = await t.run((s) =>
        s.transition(InvoiceStatus, invoice, 'approve', { actor: owner }),
      )
      expect(
        again.kind === 'approval' &&
          first.kind === 'approval' &&
          again.approval.id === first.approval.id,
      ).toBe(true)
      expect((await t.app.run(() => Invoice.find(invoice['id'])))?.['status']).toBe('submitted')
      const id = first.kind === 'approval' ? first.approval.id : ''
      await t.run((s) => s.decide(id, manager, 'approve'))
      expect((await t.app.run(() => Invoice.find(invoice['id'])))?.['status']).toBe('approved')
      const history = await t.run((s) => s.history(InvoiceStatus, invoice, owner))
      expect(history?.data[0]).toMatchObject({
        transition: 'approve',
        actorId: '5',
        approvalId: id,
        reason: 'Month end',
      })
      expect(t.events.map((e) => e.type)).toEqual([
        'workflows.approval.requested',
        'workflows.approval.decided',
        'workflows.transitioned',
      ])
    })

    it('leaves the record as it was when rejected', async () => {
      const t = await flowApp(engine)
      const invoice = await submitted(t)
      const asked = await t.run((s) =>
        s.transition(InvoiceStatus, invoice, 'approve', { actor: owner }),
      )
      const id = asked.kind === 'approval' ? asked.approval.id : ''
      await t.run((s) => s.decide(id, manager, 'reject', 'Wrong amount'))
      expect((await t.app.run(() => Invoice.find(invoice['id'])))?.['status']).toBe('submitted')
    })

    it('keeps the decision but not the move when the record changed meanwhile', async () => {
      const t = await flowApp(engine)
      const invoice = await submitted(t)
      const asked = await t.run((s) =>
        s.transition(InvoiceStatus, invoice, 'approve', { actor: owner }),
      )
      const id = asked.kind === 'approval' ? asked.approval.id : ''
      await t.run((s) =>
        s.transition(InvoiceStatus, invoice, 'void', {
          actor: actor('1', ['admin']),
          reason: 'dup',
        }),
      )
      const decided = await t.run((s) => s.decide(id, manager, 'approve'))
      expect(decided.status).toBe('approved')
      expect((await t.app.run(() => Invoice.find(invoice['id'])))?.['status']).toBe('void')
      const notes = await t.raw(
        sql`SELECT kind, data FROM workflow_events WHERE subject = 'approval' ORDER BY seq`,
      )
      expect(notes.map((n) => n['kind'])).toEqual(['requested', 'approved', 'not_applied'])
    })

    it('rechecks the guard as the approver', async () => {
      const t = await flowApp(engine)
      const { defineStateMachine } = await import('../src/machine.ts')
      let allow = true
      const Gated = defineStateMachine({
        name: 'gated',
        model: InvoiceStatus.model as never,
        column: 'owner_id',
        states: ['a', 'b'],
        transitions: {
          go: {
            from: 'a',
            to: 'b',
            guard: () => allow,
            approval: () => ({ title: 'Go', assignees: { users: [5] } }),
          },
        },
      })
      await t.run(async (s) => {
        s.register(Gated)
      })
      const invoice = await submitted(t, { owner_id: 'a' })
      const asked = await t.run((s) =>
        s.transition(Gated, invoice, 'go', { actor: null, trusted: true }),
      )
      allow = false
      await t.run((s) =>
        s.decide(asked.kind === 'approval' ? asked.approval.id : '', actor('5'), 'approve'),
      )
      expect((await t.app.run(() => Invoice.find(invoice['id'])))?.['owner_id']).toBe('a')
    })
  })
})
