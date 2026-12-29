/**
 * Regression tests for the security review of 0.1, each for its whole class: state columns the
 * CRUD API could write, records not keyed by id, deadlines that pass without the sweep, timers
 * across tenants or without a subject, racing approval requests, actors that aren't people,
 * titles built from data, and the installer's tenancy guess.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sql } from '@strutvane/framework/database'
import { runInstaller } from '@strutvane/framework/devkit'
import { describe, expect, it } from 'vitest'
import { installer } from '../src/installer.ts'
import { defineStateMachine } from '../src/machine.ts'
import type { WorkflowsService } from '../src/service.ts'
import { cleanText, sanitizeText } from '../src/text.ts'
import { defineWorkflow, waitForApproval } from '../src/workflow.ts'
import {
  actor,
  FillableInvoice,
  Gadget,
  Invoice,
  type Row,
  TENANT_A,
  TENANT_B,
  tempDir,
  workflowsApp,
} from './helpers/app.ts'
import { Expense, InvoiceStatus } from './helpers/definitions.ts'
import { DAY, flowApp } from './helpers/flow.ts'

const engines = ['sqlite', 'pglite'] as const

describe.each(engines)('hardening on %s', (engine) => {
  it('refuses a machine on a fillable state column, a table not keyed by id, or a missing column', async () => {
    const base = await workflowsApp({ engine })
    const t = {
      ...base,
      run: <T>(work: (s: WorkflowsService) => Promise<T>) => base.as(undefined, work),
      codeOf: (await flowApp(engine)).codeOf,
    }
    const machine = (model: unknown, column = 'status') =>
      defineStateMachine({
        name: `m-${column}`,
        model: model as never,
        column,
        states: ['draft', 'done'],
        transitions: { finish: { from: 'draft', to: 'done' } },
      })
    const register = (m: ReturnType<typeof machine>) =>
      t.codeOf(
        t.run(async (s) => {
          s.register(m)
        }),
      )
    expect(await register(machine(FillableInvoice))).toBe('workflows_invalid_definition')
    expect(await register(machine(Invoice, 'colour'))).toBe('workflows_invalid_definition')
    // A table without an id can't be read yet at register (the framework refuses the model):
    // refused before its first transition instead.
    const gadgets = machine(Gadget, 'state')
    expect(await register(gadgets)).toBe('ok')
    expect(
      await t.codeOf(
        t.run((s) =>
          s.transition(gadgets, '0194d2a0-0000-7000-8000-000000000001', 'finish', {
            actor: null,
            trusted: true,
          }),
        ),
      ),
    ).toBe('workflows_invalid_definition')
    const error = await t
      .run(async (s) => s.register(machine(FillableInvoice)))
      .catch((e: unknown) => e)
    expect(String((error as Error).message)).toContain(
      'Remove status from fillable in the FillableInvoice model',
    )
  })

  it('takes a passed deadline into account when someone decides, without the sweep', async () => {
    const t = await flowApp(engine)
    const run = await t.run((s) =>
      s.start(Expense, { expenseId: 1, amount: 1 }, { actor: actor('7') }),
    )
    await t.drain()
    const [approval] = (
      await t.run((s) => s.approvals.inbox(actor('5', ['manager']), 'pending', undefined, 10))
    ).data
    const id = approval?.id ?? ''
    t.clock.advance(2 * DAY) // the deadline passed; no tick ran
    // The original assignee lost the request at the escalation: hidden from them now.
    expect(await t.codeOf(t.run((s) => s.decide(id, actor('5', ['manager']), 'approve')))).toBe(
      'workflows_not_found',
    )
    const row = await t.run(async (s) => s.approvals.find(id))
    expect(row?.['escalated_at']).not.toBeNull()
    t.clock.advance(DAY) // the escalation's deadline passed too
    expect(await t.codeOf(t.run((s) => s.decide(id, actor('9', ['director']), 'approve')))).toBe(
      'workflows_already_decided',
    )
    expect(await t.run((s) => s.run(run.id))).toMatchObject({
      status: 'rejected',
      errorCode: 'workflows_approval_rejected',
    })
  })

  it('never lets a service actor decide as the user with its id', async () => {
    const t = await flowApp(engine)
    await t.run((s) => s.start(Expense, { expenseId: 1, amount: 1 }, { actor: actor('7') }))
    await t.drain()
    const [approval] = (
      await t.run((s) => s.approvals.inbox(actor('5', ['manager']), 'pending', undefined, 10))
    ).data
    const service = { ...actor('5', ['manager']), type: 'service' } as never
    expect(await t.codeOf(t.run((s) => s.decide(approval?.id ?? '', service, 'approve')))).toBe(
      'workflows_not_found',
    )
  })

  it('returns one pending approval for concurrent requests of the same transition', async () => {
    const t = await flowApp(engine)
    const invoice = await t.app.run(() =>
      Invoice.forceCreate({ status: 'submitted', total: 10, owner_id: '7' }),
    )
    const results = await Promise.all(
      [1, 2, 3].map(() =>
        t.run((s) => s.transition(InvoiceStatus, invoice, 'approve', { actor: actor('7') })),
      ),
    )
    const ids = new Set(results.map((r) => (r.kind === 'approval' ? r.approval.id : 'applied')))
    expect(ids.size).toBe(1)
    const pending = await t.raw(
      sql`SELECT count(*) AS n FROM workflow_approvals WHERE status = 'pending'`,
    )
    expect(Number(pending[0]?.['n'])).toBe(1)
  })

  it('makes titles built from data safe instead of failing the run or the transition', async () => {
    const t = await flowApp(engine)
    const Titled = defineWorkflow<{ readonly name: string }>({
      name: 'titled',
      version: 1,
      steps: [
        waitForApproval('ok', ({ input }) => ({
          title: `Approve ${input.name}`,
          assignees: { roles: ['manager'] },
        })),
      ],
    })
    await t.run(async (s) => {
      s.register(Titled)
    })
    const run = await t.run((s) => s.start(Titled, { name: `evil\u202E${'x'.repeat(300)}` }))
    await t.drain()
    expect(await t.run((s) => s.run(run.id))).toMatchObject({ status: 'waiting' })
    const [approval] = (
      await t.run((s) => s.approvals.inbox(actor('5', ['manager']), 'pending', undefined, 10))
    ).data
    expect(approval?.title).toMatch(/^Approve evil x+…$/)
    expect([...(approval?.title ?? '')].length).toBe(200)
  })

  it('drops the wake timer of a run that is gone', async () => {
    const t = await flowApp(engine)
    const run = await t.run((s) => s.start(Expense, { expenseId: 1, amount: 1 }))
    await t.raw(sql`DELETE FROM workflow_runs`)
    expect(await t.run((s) => s.advance(run.id))).toBe('missing')
    const timers = await t.raw(sql`SELECT count(*) AS n FROM workflow_timers`)
    expect(Number(timers[0]?.['n'])).toBe(0)
  })
})

describe('timers across tenants', () => {
  it('a request in one tenant never moves or drops another tenant’s timers, and tenant-less timers are dropped', async () => {
    const t = await flowApp('pglite', { tenancy: true, runtimeRole: true })
    await t.as(TENANT_B, (s) =>
      s.start(Expense, { expenseId: 2, amount: 1 }, { actor: actor('7') }),
    )
    await t.drain()
    const approvalB =
      (
        await t.as(TENANT_B, (s) =>
          s.approvals.inbox(actor('5', ['manager'], TENANT_B), 'pending', undefined, 10),
        )
      ).data[0]?.id ?? ''
    // Tenant A names B's approval and run ids: nothing of B's changes.
    t.clock.advance(2 * DAY)
    expect(
      await t.codeOf(
        t.as(TENANT_A, (s) => s.decide(approvalB, actor('5', ['manager'], TENANT_A), 'approve')),
      ),
    ).toBe('workflows_not_found')
    const before = await t.raw(
      sql`SELECT count(*) AS n FROM workflow_timers WHERE kind = 'deadline'`,
    )
    expect(Number(before[0]?.['n'])).toBe(1)
    await t.raw(
      sql`INSERT INTO workflow_timers (tenant_key, kind, subject_id, due_at) VALUES (NULL, 'wake', ${'0194d2a0-0000-7000-8000-000000000009'}, ${new Date(t.clock.now() - 1000)})`,
    )
    const result = await t.as(undefined, (s) => s.tick())
    expect(result.deadlines).toBe(1)
    expect(t.logger.messages('warn')).toContain('workflows: a timer has no tenant; dropped')
    const left = await t.raw(
      sql`SELECT count(*) AS n FROM workflow_timers WHERE tenant_key IS NULL`,
    )
    expect(Number(left[0]?.['n'])).toBe(0)
  })
})

describe('text and installer', () => {
  it('refuses line and paragraph separators and Hangul fillers in single-line text, and sanitizes data', () => {
    for (const bad of ['a\u2028b', 'a\u2029b', '\u3164x', 'x\u115F', 'x\uFFA0'])
      expect(cleanText(bad, 10)).toEqual({ ok: false, problem: 'invalid_characters' })
    expect(sanitizeText('  a\u202E\n\tb  ', 10)).toBe('a b')
    expect(sanitizeText('\u202E', 10)).toBeUndefined()
    expect(sanitizeText(5, 10)).toBeUndefined()
    expect(sanitizeText('abcdef', 4)).toBe('abc…')
  })

  it('asks instead of guessing when config/tenancy.ts sets enabled from an expression', async () => {
    const root = tempDir('workflows-install-env-')
    for (const dir of [
      'bootstrap',
      'config',
      join('database', 'migrations'),
      join('app', 'policies'),
    ])
      mkdirSync(join(root, dir), { recursive: true })
    writeFileSync(
      join(root, 'bootstrap', 'providers.ts'),
      "import type { AnyProvider } from '@strutvane/framework'\n\nconst providers: readonly AnyProvider[] = []\n\nexport default providers\n",
    )
    writeFileSync(
      join(root, 'config', 'index.ts'),
      "import type { ConfigFiles } from '@strutvane/framework'\n\nexport default {} satisfies ConfigFiles\n",
    )
    writeFileSync(
      join(root, 'config', 'tenancy.ts'),
      "export default { enabled: process.env['TEAMS'] === 'on', column: 'tenant_id' }\n",
    )
    writeFileSync(join(root, 'package.json'), '{ "name": "x", "private": true }\n')
    await expect(runInstaller(installer, { projectRoot: root })).rejects.toThrow(
      /--tenancy or --no-tenancy/,
    )
    const ok = await runInstaller(installer, { projectRoot: root, answers: { tenancy: true } })
    expect(ok.committed).toBe(true)
  })
})

void (null as unknown as Row)
