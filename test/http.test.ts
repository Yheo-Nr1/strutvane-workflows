/**
 * The JSON API through a real booted Application: 401 for guests, the same 404 for everything
 * hidden, deny by default, strict queries and bodies, problem and list shapes, and attack-style
 * requests (mass assignment, prototype pollution, oversized and malformed input, forged ids).
 */
import { describe, expect, it } from 'vitest'
import { actor, Invoice, type Row } from './helpers/app.ts'
import { Expense } from './helpers/definitions.ts'
import { type FlowApp, flowApp } from './helpers/flow.ts'

const P = '/api/_workflows'
const OWNER = actor('7')
const STRANGER = actor('8')
const ADMIN = actor('1', ['admin'])
const MANAGER = actor('5', ['manager'])
const FINANCE_MANAGER = actor('6', ['finance-manager'])
const MISSING = '0194d2a0-0000-7000-8000-000000000001'

async function invoice(t: FlowApp, fields: Record<string, unknown> = {}): Promise<Row> {
  return t.app.run(() =>
    Invoice.forceCreate({ status: 'draft', total: 10, owner_id: '7', ...fields }),
  )
}

async function waitingRun(t: FlowApp) {
  const run = await t.run((s) => s.start(Expense, { expenseId: 1, amount: 1 }, { actor: OWNER }))
  await t.drain()
  const inbox = await t.run((s) => s.approvals.inbox(MANAGER, 'pending', undefined, 10))
  return { run, approvalId: inbox.data[0]?.id ?? '' }
}

describe('workflows API', () => {
  it('answers 401 to guests on every route', async () => {
    const t = await flowApp()
    for (const [method, path] of [
      ['GET', `${P}/machines/invoice-status/1`],
      ['GET', `${P}/machines/invoice-status/1/history`],
      ['POST', `${P}/machines/invoice-status/1/transitions/submit`],
      ['GET', `${P}/approvals`],
      ['GET', `${P}/approvals/${MISSING}`],
      ['POST', `${P}/approvals/${MISSING}/approve`],
      ['POST', `${P}/approvals/${MISSING}/reject`],
      ['GET', `${P}/runs`],
      ['GET', `${P}/runs/${MISSING}`],
      ['POST', `${P}/runs/${MISSING}/cancel`],
    ] as const) {
      const res = await t.json(method, path, method === 'POST' ? { body: {} } : {})
      expect([path, res.status, res.body['code']]).toEqual([path, 401, 'workflows_unauthenticated'])
    }
  })

  it('shows a record state and moves it', async () => {
    const t = await flowApp()
    const row = await invoice(t)
    const id = String(row['id'])
    const state = await t.json('GET', `${P}/machines/invoice-status/${id}`, { actor: OWNER })
    expect(state).toEqual({
      status: 200,
      body: {
        data: {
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
        },
      },
    })
    const moved = await t.json('POST', `${P}/machines/invoice-status/${id}/transitions/submit`, {
      actor: OWNER,
    })
    expect(moved).toMatchObject({
      status: 200,
      body: { data: { state: 'submitted', entry: { seq: 1, to: 'submitted' } } },
    })
    const asked = await t.json('POST', `${P}/machines/invoice-status/${id}/transitions/approve`, {
      actor: OWNER,
      body: { reason: 'Month end' },
    })
    expect(asked).toMatchObject({
      status: 202,
      body: { data: { approval: { status: 'pending', transition: 'approve' } } },
    })
    const history = await t.json('GET', `${P}/machines/invoice-status/${id}/history?limit=1`, {
      actor: OWNER,
    })
    expect(history).toMatchObject({
      status: 200,
      body: { data: [{ seq: 1 }], meta: { page: { size: 1, hasMore: false, nextCursor: null } } },
    })
  })

  it('answers the same 404 for hidden, missing, malformed and unknown things', async () => {
    const t = await flowApp()
    const row = await invoice(t)
    const id = String(row['id'])
    const notFound = async (method: string, path: string, who = STRANGER) => {
      const res = await t.json(method, path, {
        actor: who,
        ...(method === 'POST' ? { body: {} } : {}),
      })
      return [path, res.status, res.body['code']]
    }
    for (const path of [
      `${P}/machines/invoice-status/${id}`,
      `${P}/machines/invoice-status/${id}/history`,
      `${P}/machines/invoice-status/999999/history`,
      `${P}/machines/invoice-status/abc`,
      `${P}/machines/nope/${id}`,
      `${P}/machines/Bad%20Name/${id}`,
      `${P}/approvals/${MISSING}`,
      `${P}/approvals/not-a-uuid`,
      `${P}/runs/${MISSING}`,
      `${P}/runs/not-a-uuid`,
    ])
      expect(await notFound('GET', path)).toEqual([path, 404, 'workflows_not_found'])
    expect(await notFound('POST', `${P}/machines/invoice-status/${id}/transitions/submit`)).toEqual(
      [expect.any(String), 404, 'workflows_not_found'],
    )
  })

  it('denies by default and names conflicts', async () => {
    const t = await flowApp()
    const row = await invoice(t)
    const id = String(row['id'])
    const post = (name: string, who = OWNER, body: unknown = {}) =>
      t.json('POST', `${P}/machines/invoice-status/${id}/transitions/${name}`, { actor: who, body })
    expect((await post('void')).body['code']).toBe('workflows_forbidden')
    expect((await post('reopen')).body['code']).toBe('workflows_forbidden')
    expect((await post('nope')).body['code']).toBe('workflows_invalid_transition')
    expect((await post('Bad-Name')).body['code']).toBe('workflows_invalid_transition')
    const voided = await post('void', ADMIN)
    expect(voided).toMatchObject({
      status: 422,
      body: { code: 'workflows_validation_failed', fieldErrors: { reason: [expect.any(String)] } },
    })
  })

  it('refuses unknown body keys, prototype tricks, non-objects and unknown query parameters', async () => {
    const t = await flowApp()
    const row = await invoice(t)
    const url = `${P}/machines/invoice-status/${String(row['id'])}/transitions/submit`
    const bad = async (init: { body?: unknown; raw?: string }, path = url) => {
      const res = await t.call('POST', path, { actor: OWNER, ...init })
      return [res.status, ((await res.json()) as { code: string }).code]
    }
    expect(await bad({ body: { status: 'paid' } })).toEqual([422, 'workflows_validation_failed'])
    expect(await bad({ raw: '{"__proto__":{"admin":true}}' })).toEqual([400, 'forbidden_json_key'])
    expect(await bad({ raw: '{"constructor":{"prototype":{}}}' })).toEqual([
      400,
      'forbidden_json_key',
    ])
    expect(await bad({ raw: '{bad' })).toEqual([400, 'invalid_json'])
    expect(await bad({ body: [1] })).toEqual([422, 'workflows_validation_failed'])
    expect(await bad({ body: { reason: 5 } })).toEqual([422, 'workflows_validation_failed'])
    expect(await bad({ body: {} }, `${url}?as=admin`)).toEqual([400, 'workflows_invalid_query'])
    const list = await t.json('GET', `${P}/approvals?status=open`, { actor: OWNER })
    expect(list).toMatchObject({ status: 400, body: { code: 'workflows_invalid_query' } })
    expect((await t.json('GET', `${P}/approvals?limit=1000`, { actor: OWNER })).status).toBe(400)
    expect((await t.json('GET', `${P}/runs?sort=id`, { actor: ADMIN })).status).toBe(400)
    expect((await t.json('GET', `${P}/approvals/${MISSING}?x=1`, { actor: OWNER })).status).toBe(
      400,
    )
  })

  it('lists, shows and decides approvals for assignees only', async () => {
    const t = await flowApp()
    const { run, approvalId } = await waitingRun(t)
    const inbox = await t.json('GET', `${P}/approvals`, { actor: MANAGER })
    expect(inbox).toMatchObject({
      status: 200,
      body: {
        data: [{ id: approvalId, runId: run.id }],
        meta: { page: { size: 25, hasMore: false } },
      },
    })
    expect((await t.json('GET', `${P}/approvals`, { actor: STRANGER })).body['data']).toEqual([])
    expect((await t.json('GET', `${P}/approvals/${approvalId}`, { actor: OWNER })).status).toBe(200) // the requester
    expect((await t.json('GET', `${P}/approvals/${approvalId}`, { actor: STRANGER })).status).toBe(
      404,
    )
    expect(
      (await t.json('POST', `${P}/approvals/${approvalId}/approve`, { actor: STRANGER, body: {} }))
        .status,
    ).toBe(404)
    expect(
      (
        await t.json('POST', `${P}/approvals/${approvalId}/approve`, {
          actor: actor('7', ['manager']),
          body: {},
        })
      ).body['code'],
    ).toBe('workflows_self_approval')
    expect(
      (await t.json('POST', `${P}/approvals/${approvalId}/reject`, { actor: MANAGER, body: {} }))
        .body['code'],
    ).toBe('workflows_validation_failed')
    expect(
      (
        await t.json('POST', `${P}/approvals/${approvalId}/approve`, {
          actor: MANAGER,
          body: { comment: 'ok', decision: 'reject' },
        })
      ).status,
    ).toBe(422)
    const approved = await t.json('POST', `${P}/approvals/${approvalId}/approve`, {
      actor: MANAGER,
      body: { comment: 'ok' },
    })
    expect(approved).toMatchObject({
      status: 200,
      body: { data: { status: 'approved', decidedBy: '5', comment: 'ok' } },
    })
    const again = await t.json('POST', `${P}/approvals/${approvalId}/reject`, {
      actor: MANAGER,
      body: { comment: 'no' },
    })
    expect(again).toMatchObject({ status: 409, body: { code: 'workflows_already_decided' } })
    const empty = await t.call('POST', `${P}/approvals/${approvalId}/approve`, { actor: MANAGER })
    expect(empty.status).toBe(409)
  })

  it('decides a gated transition over HTTP', async () => {
    const t = await flowApp()
    const row = await invoice(t, { status: 'submitted' })
    const asked = await t.json(
      'POST',
      `${P}/machines/invoice-status/${String(row['id'])}/transitions/approve`,
      { actor: OWNER },
    )
    const id = (asked.body['data'] as { approval: { id: string } }).approval.id
    expect(
      (await t.json('POST', `${P}/approvals/${id}/approve`, { actor: FINANCE_MANAGER, body: {} }))
        .status,
    ).toBe(200)
    expect((await t.app.run(() => Invoice.find(row['id'])))?.['status']).toBe('approved')
  })

  it('shows runs to whom the policy allows, results only with viewResults', async () => {
    const t = await flowApp()
    const { run } = await waitingRun(t)
    await t.run((s) => s.start(Expense, { expenseId: 2, amount: 1 }, { actor: actor('3') }))
    const mine = await t.json('GET', `${P}/runs`, { actor: OWNER })
    expect((mine.body['data'] as { id: string }[]).map((r) => r.id)).toEqual([run.id])
    const all = await t.json('GET', `${P}/runs?workflow=expense&status=waiting`, { actor: ADMIN })
    expect((all.body['data'] as unknown[]).length).toBe(1)
    const page = await t.json('GET', `${P}/runs?limit=1`, { actor: ADMIN })
    expect(page.body['meta']).toMatchObject({ page: { size: 1, hasMore: true } })
    const cursor = (page.body['meta'] as { page: { nextCursor: string } }).page.nextCursor
    const next = await t.json('GET', `${P}/runs?limit=1&cursor=${cursor}`, { actor: ADMIN })
    expect((next.body['data'] as { id: string }[])[0]?.id).not.toBe(cursor)
    const own = await t.json('GET', `${P}/runs/${run.id}`, { actor: OWNER })
    expect(own.status).toBe(200)
    expect(own.body['data']).not.toHaveProperty('input')
    expect(JSON.stringify(own.body)).not.toContain('expenseId')
    const full = await t.json('GET', `${P}/runs/${run.id}`, { actor: ADMIN })
    expect(full.body['data']).toMatchObject({
      input: { expenseId: 1 },
      results: { check: { within: true } },
    })
    expect((await t.json('GET', `${P}/runs/${run.id}`, { actor: STRANGER })).status).toBe(404)
  })

  it('cancels runs for admins only', async () => {
    const t = await flowApp()
    const { run } = await waitingRun(t)
    expect(
      (await t.json('POST', `${P}/runs/${run.id}/cancel`, { actor: OWNER, body: {} })).body['code'],
    ).toBe('workflows_forbidden')
    expect(
      (await t.json('POST', `${P}/runs/${run.id}/cancel`, { actor: ADMIN, body: { force: true } }))
        .status,
    ).toBe(422)
    const done = await t.json('POST', `${P}/runs/${run.id}/cancel`, { actor: ADMIN, body: {} })
    expect(done).toMatchObject({ status: 200, body: { data: { status: 'cancelled' } } })
    expect(
      (await t.json('POST', `${P}/runs/${run.id}/cancel`, { actor: ADMIN })).body['code'],
    ).toBe('workflows_run_finished')
  })

  it('answers 503 without details when storage fails, and logs no message text', async () => {
    const t = await flowApp()
    await t.raw((await import('@strutvane/framework/database')).sql`DROP TABLE workflow_approvals`)
    const res = await t.json('GET', `${P}/approvals`, { actor: MANAGER })
    expect(res).toMatchObject({ status: 503, body: { code: 'workflows_unavailable' } })
    expect(JSON.stringify(res.body)).not.toMatch(/sqlite|no such table/i)
    expect(t.logger.messages('warn')).toContain('workflows: a request failed')
    expect(JSON.stringify(t.logger.entries)).not.toMatch(/no such table/i)
  })

  it('serves nothing when routes are off', async () => {
    const t = await flowApp('sqlite', { settings: { routes: false } })
    expect((await t.call('GET', `${P}/approvals`, { actor: MANAGER })).status).toBe(404)
  })
})
