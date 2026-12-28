/**
 * Durable runs on real engines: the whole lifecycle, retries, timeouts, exactly-once results under
 * a lease takeover, cancellation, signals, versions, limits and the tick's safety net.
 */
import { sql } from '@strutvane/framework/database'
import { afterEach, describe, expect, it } from 'vitest'
import { actor, type EngineName } from './helpers/app.ts'
import { behaviour, Expense, effects, flaky, Single } from './helpers/definitions.ts'
import { DAY, flowApp, HOUR } from './helpers/flow.ts'

const engines: EngineName[] = ['sqlite', 'pglite']

afterEach(() => {
  effects.length = 0
  flaky.failures = 0
  behaviour.run = () => ({ ok: true })
})

describe.each(engines)('durable runs on %s', (engine) => {
  it('runs every step kind to completion, recording each result once', async () => {
    const t = await flowApp(engine)
    const run = await t.run((s) =>
      s.start(Expense, { expenseId: 42, amount: 120 }, { actor: actor('7') }),
    )
    expect(run).toMatchObject({
      status: 'running',
      step: 'check',
      startedBy: '7',
      input: { expenseId: 42, amount: 120 },
    })
    await t.drain()
    let view = await t.run((s) => s.run(run.id))
    expect(view).toMatchObject({
      status: 'waiting',
      step: 'manager',
      waitingFor: 'approval:manager',
      results: { check: { within: true } },
    })
    const inbox = await t.run((s) =>
      s.approvals.inbox(actor('5', ['manager']), 'pending', undefined, 10),
    )
    expect(inbox.data).toHaveLength(1)
    const approval = inbox.data[0]
    expect(approval).toMatchObject({
      title: 'Expense 42',
      requestedBy: '7',
      runId: run.id,
      step: 'manager',
      assignees: { roles: ['manager'] },
    })
    await t.run((s) => s.decide(approval?.id ?? '', actor('5', ['manager']), 'approve', 'ok'))
    await t.drain()
    view = await t.run((s) => s.run(run.id))
    expect(view).toMatchObject({ status: 'waiting', waitingFor: 'event:receipt.uploaded' })
    expect(view?.results).toMatchObject({
      manager: { decision: 'approved', by: '5', comment: 'ok' },
    })
    await t.run((s) => s.signal(run.id, 'receipt.uploaded', { fileId: 9 }))
    await t.drain()
    view = await t.run((s) => s.run(run.id))
    expect(view).toMatchObject({ status: 'sleeping', step: 'cool-off' })
    expect(await t.later(HOUR - 1000)).toBe(0)
    await t.later(1000)
    await t.drain()
    view = await t.run((s) => s.run(run.id))
    expect(view).toMatchObject({
      status: 'completed',
      step: null,
      errorCode: null,
      results: { receipt: { fileId: 9 }, 'cool-off': null, pay: { paid: true } },
    })
    expect(effects).toEqual([`wf:${run.id}:pay`])
    expect(t.events.map((e) => e.type)).toEqual([
      'workflows.run.started',
      'workflows.approval.requested',
      'workflows.approval.decided',
      'workflows.run.completed',
    ])
    for (const event of t.events) expect(JSON.stringify(event.payload)).not.toContain('expenseId')
    const log = await t.run((s) => s.runs.events(run.id, false))
    expect(log.map((e) => e.kind)).toEqual([
      'started',
      'step_started',
      'step_completed',
      'waiting',
      'approval_decided',
      'waiting',
      'event_received',
      'sleeping',
      'woke',
      'step_started',
      'step_completed',
      'completed',
    ])
    expect(log.every((e) => !('data' in e))).toBe(true)
    const timers = await t.raw(sql`SELECT count(*) AS n FROM workflow_timers`)
    expect(Number(timers[0]?.['n'])).toBe(0)
  })

  it('retries a failing step with its backoff, then fails it for good', async () => {
    const t = await flowApp(engine)
    flaky.failures = 2
    const run = await t.run((s) => s.start('expense', { expenseId: 1, amount: 1 }))
    // Skip to the pay step.
    await t.raw(sql`UPDATE workflow_runs SET cursor = 4`)
    await t.drain()
    let view = await t.run((s) => s.run(run.id))
    expect(view).toMatchObject({ status: 'running', attempt: 1 })
    expect(await t.later(9_000)).toBe(0)
    await t.later(1_000)
    view = await t.run((s) => s.run(run.id))
    expect(view).toMatchObject({ status: 'running', attempt: 2 })
    await t.later(60_000)
    view = await t.run((s) => s.run(run.id))
    expect(view?.status).toBe('completed')
    expect(effects).toEqual([`wf:${run.id}:pay`, `wf:${run.id}:pay`, `wf:${run.id}:pay`])
    expect(t.logger.messages('warn')).toContain('workflows: a step failed')
    expect(JSON.stringify(t.logger.entries)).not.toContain('payment gateway down')

    flaky.failures = 5
    const doomed = await t.run((s) => s.start('expense', { expenseId: 2, amount: 1 }))
    await t.raw(sql`UPDATE workflow_runs SET cursor = 4 WHERE status = 'running'`)
    await t.drain()
    await t.later(10_000)
    await t.later(60_000)
    view = await t.run((s) => s.run(doomed.id))
    expect(view).toMatchObject({ status: 'failed', errorCode: 'workflows_step_failed' })
    const kinds = (await t.run((s) => s.runs.events(doomed.id, true))).filter(
      (e) => e.kind === 'step_failed',
    )
    expect(kinds).toHaveLength(3)
    expect(kinds[0]?.data).toEqual({ code: 'workflows_step_failed', error: 'Error' })
    expect(t.events.at(-1)).toMatchObject({
      type: 'workflows.run.failed',
      payload: { runId: doomed.id, errorCode: 'workflows_step_failed' },
    })
  })

  it('times a step out, retries it, then fails the run', async () => {
    const t = await flowApp(engine)
    behaviour.run = () => new Promise(() => undefined)
    const run = await t.run((s) => s.start(Single, {}))
    const outcome = await t.run((s) => s.advance(run.id))
    expect(outcome).toBe('progressed')
    let view = await t.run((s) => s.run(run.id))
    expect(view).toMatchObject({ status: 'running', attempt: 1 })
    await t.later(5_000)
    view = await t.run((s) => s.run(run.id))
    expect(view).toMatchObject({ status: 'failed', errorCode: 'workflows_step_timeout' })
  })

  it('refuses results that are not plain JSON, or too large, without retrying', async () => {
    const t = await flowApp(engine, {
      settings: { limits: { maxResultBytes: 64, maxContextBytes: 100 } },
    })
    behaviour.run = () => ({ when: new Date(0) })
    const a = await t.run((s) => s.start(Single, {}))
    await t.drain()
    expect(await t.run((s) => s.run(a.id))).toMatchObject({
      status: 'failed',
      errorCode: 'workflows_result_invalid',
    })
    behaviour.run = () => ({ token: 'x' })
    const b = await t.run((s) => s.start(Single, {}))
    await t.drain()
    expect(await t.run((s) => s.run(b.id))).toMatchObject({
      status: 'failed',
      errorCode: 'workflows_result_invalid',
    })
    behaviour.run = () => ({ s: 'x'.repeat(200) })
    const c = await t.run((s) => s.start(Single, {}))
    await t.drain()
    expect(await t.run((s) => s.run(c.id))).toMatchObject({
      status: 'failed',
      errorCode: 'workflows_result_invalid',
    })
    behaviour.run = () => undefined
    const d = await t.run((s) => s.start(Single, {}))
    await t.drain()
    expect(await t.run((s) => s.run(d.id))).toMatchObject({
      status: 'completed',
      results: { only: null },
    })
  })

  it('records a step result once when a crashed worker comes back after a takeover', async () => {
    const t = await flowApp(engine)
    let calls = 0
    let release: (value: unknown) => void = () => undefined
    behaviour.run = () => {
      calls += 1
      if (calls === 1) return new Promise((resolve) => (release = resolve))
      return { attempt: 2 }
    }
    const run = await t.run((s) => s.start(Single, {}))
    const first = t.run((s) => s.advance(run.id))
    while (calls === 0) await new Promise((r) => setTimeout(r, 5))
    // The first worker is "stuck" past its lease (1 s timeout + 30 s grace): a second one takes over.
    t.clock.advance(32_000)
    expect(await t.run((s) => s.advance(run.id))).toBe('progressed')
    release({ attempt: 1 })
    expect(await first).toBe('superseded')
    await t.drain()
    const view = await t.run((s) => s.run(run.id))
    expect(view).toMatchObject({ status: 'completed', results: { only: { attempt: 2 } } })
    expect(calls).toBe(2)
  })

  it('cancels a waiting run and its approval; finished runs stay finished', async () => {
    const t = await flowApp(engine)
    const run = await t.run((s) =>
      s.start(Expense, { expenseId: 3, amount: 1 }, { actor: actor('7') }),
    )
    await t.drain()
    const [approval] = (
      await t.run((s) => s.approvals.inbox(actor('5', ['manager']), 'pending', undefined, 10))
    ).data
    const cancelled = await t.run((s) => s.cancel(run.id, actor('1', ['admin'])))
    expect(cancelled).toMatchObject({ status: 'cancelled', step: null })
    expect(
      await t.codeOf(
        t.run((s) => s.decide(approval?.id ?? '', actor('5', ['manager']), 'approve')),
      ),
    ).toBe('workflows_already_decided')
    expect(await t.codeOf(t.run((s) => s.cancel(run.id)))).toBe('workflows_run_finished')
    expect(await t.codeOf(t.run((s) => s.signal(run.id, 'receipt.uploaded', {})))).toBe(
      'workflows_run_finished',
    )
    expect(await t.codeOf(t.run((s) => s.cancel('0194d2a0-0000-7000-8000-000000000001')))).toBe(
      'workflows_not_found',
    )
    expect(await t.run((s) => s.advance(run.id))).toBe('finished')
    expect(t.events.map((e) => e.type)).toContain('workflows.run.cancelled')
  })

  it('accepts only the event a run waits for', async () => {
    const t = await flowApp(engine)
    const run = await t.run((s) => s.start(Expense, { expenseId: 4, amount: 1 }))
    expect(await t.codeOf(t.run((s) => s.signal(run.id, 'receipt.uploaded', {})))).toBe(
      'workflows_not_waiting',
    )
    await t.raw(sql`UPDATE workflow_runs SET cursor = 2`)
    await t.drain()
    expect(await t.codeOf(t.run((s) => s.signal(run.id, 'other.event', {})))).toBe(
      'workflows_not_waiting',
    )
    expect(await t.codeOf(t.run((s) => s.signal(run.id, 'Bad Event', {})))).toBe(
      'workflows_not_waiting',
    )
    expect(
      await t.codeOf(t.run((s) => s.signal(run.id, 'receipt.uploaded', { password: 'x' }))),
    ).toBe('workflows_payload_secret')
    expect(await t.codeOf(t.run((s) => s.signal('nope', 'receipt.uploaded', {})))).toBe(
      'workflows_not_found',
    )
    await t.run((s) => s.signal(run.id, 'receipt.uploaded'))
    expect(await t.codeOf(t.run((s) => s.signal(run.id, 'receipt.uploaded', {})))).toBe(
      'workflows_not_waiting',
    )
  })

  it('fails a wait at its timeout through the tick', async () => {
    const t = await flowApp(engine)
    const run = await t.run((s) => s.start(Expense, { expenseId: 5, amount: 1 }))
    await t.raw(sql`UPDATE workflow_runs SET cursor = 2`)
    await t.drain()
    t.clock.advance(7 * DAY)
    // The delayed job fires too; the tick is the net when it is lost.
    const result = await t.run((s) => s.tick())
    expect(result.woken).toBe(1)
    await t.drain()
    expect(await t.run((s) => s.run(run.id))).toMatchObject({
      status: 'failed',
      errorCode: 'workflows_wait_timed_out',
    })
  })

  it('holds runs whose definition changed or vanished, and resumes them', async () => {
    const t = await flowApp(engine)
    const run = await t.run((s) => s.start(Expense, { expenseId: 6, amount: 1 }))
    await t.raw(sql`UPDATE workflow_runs SET fingerprint = 'edited'`)
    expect(await t.run((s) => s.advance(run.id))).toBe('stalled')
    expect(await t.run((s) => s.run(run.id))).toMatchObject({
      status: 'stalled',
      errorCode: 'workflows_definition_changed',
    })
    expect(await t.run((s) => s.advance(run.id))).toBe('stalled')
    await t.raw(sql`UPDATE workflow_runs SET version = 99, fingerprint = ${Expense.fingerprint}`)
    expect(await t.run((s) => s.advance(run.id))).toBe('stalled')
    expect(await t.run((s) => s.run(run.id))).toMatchObject({
      errorCode: 'workflows_definition_missing',
    })
    await t.raw(sql`UPDATE workflow_runs SET version = 1`)
    expect(await t.run((s) => s.advance(run.id))).toBe('progressed')
    await t.drain()
    expect(await t.run((s) => s.run(run.id))).toMatchObject({ status: 'waiting', errorCode: null })
    expect(t.events.filter((e) => e.type === 'workflows.run.stalled')).toHaveLength(2)
  })

  it('enforces input checks and the change limit', async () => {
    const t = await flowApp(engine, { settings: { limits: { maxInputBytes: 64 } } })
    expect(await t.codeOf(t.run((s) => s.start(Single, { s: 'x'.repeat(100) })))).toBe(
      'workflows_payload_too_large',
    )
    expect(await t.codeOf(t.run((s) => s.start(Single, { apiToken: 'x' })))).toBe(
      'workflows_payload_secret',
    )
    expect(await t.codeOf(t.run((s) => s.start(Single, [1] as never)))).toBe(
      'workflows_validation_failed',
    )
    expect(await t.codeOf(t.run((s) => s.start('nope', {})))).toBe('workflows_unknown_definition')
    const run = await t.run((s) => s.start(Single, {}))
    await t.raw(sql`UPDATE workflow_runs SET advances = 1000`)
    await t.drain()
    expect(await t.run((s) => s.run(run.id))).toMatchObject({
      status: 'failed',
      errorCode: 'workflows_limit_exceeded',
    })
    expect(await t.run((s) => s.advance('not-a-uuid'))).toBe('missing')
  })

  it('validates the input with the definition schema', async () => {
    const t = await flowApp(engine)
    const { defineWorkflow, step } = await import('../src/workflow.ts')
    const Typed = defineWorkflow<{ readonly n: number }>({
      name: 'typed',
      version: 1,
      input: {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: (value: unknown) =>
            typeof value === 'object' &&
            value !== null &&
            typeof (value as { n?: unknown }).n === 'number'
              ? { value: { n: (value as { n: number }).n } }
              : {
                  issues: [{ message: 'n must be a number (got secret 42)', path: [{ key: 'n' }] }],
                },
        },
      },
      steps: [step('double', ({ input }) => ({ doubled: input.n * 2 }))],
    })
    await t.run(async (s) => {
      s.register(Typed)
    })
    const error = await t.run((s) => s.start('typed', { n: 'x' })).catch((e: unknown) => e)
    expect(JSON.stringify(error)).not.toContain('secret 42')
    expect((error as { issues: unknown[] }).issues).toEqual([
      {
        path: ['input', 'n'],
        field: 'input',
        code: 'schema',
        message: 'The input does not match the workflow input schema.',
      },
    ])
    const run = await t.run((s) => s.start('typed', { n: 4, extra: true }))
    await t.drain()
    expect(await t.run((s) => s.run(run.id))).toMatchObject({
      status: 'completed',
      input: { n: 4 },
      results: { double: { doubled: 8 } },
    })
  })

  it('wakes runs whose job was lost (the tick), and duplicates are harmless', async () => {
    const t = await flowApp(engine)
    const run = await t.run((s) => s.start(Single, {}))
    expect(await t.run((s) => s.tick())).toMatchObject({ due: 1, woken: 1, failed: 0 })
    // The original job, the tick's duplicate (a no-op or a lost race) and the finishing job.
    expect(await t.drain()).toBe(3)
    expect(await t.run((s) => s.run(run.id))).toMatchObject({ status: 'completed' })
    expect(await t.run((s) => s.tick())).toMatchObject({ due: 0 })
  })
})
