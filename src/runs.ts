/**
 * Durable runs (RFC-0041 §5): starting, advancing, signalling and cancelling workflow runs.
 *
 * A run is a row with a cursor over its definition's steps. `advance(runId)` (the body of the
 * `workflows.advance` queue job) looks at the run and does what its state asks: set up a sleep or
 * a wait, finish a wait whose time is up, or **claim → execute → record** one `step`:
 *
 * 1. **Claim** (a transaction): append `step_started` with `seq + 1` and set a lease. A duplicate
 *    delivery racing it loses on the event log's unique `(subject, subject_id, seq)` and stops.
 * 2. **Execute** the step function outside any transaction, aborted at its timeout.
 * 3. **Record** (a transaction): only if the run's `seq` is still the claim's; otherwise the run
 *    was cancelled or another worker took over after the lease ran out, and the result is dropped.
 *
 * Each step's result is recorded at most once and never overwritten; the step's *effect* is
 * at-least-once (a crash between 2 and 3 runs it again), which is what `idempotencyKey` is for.
 *
 * Every state that needs attention later has a `wake` timer row, so a lost queue job only delays
 * a run until the next `workflows:tick` (§5.6).
 *
 * @module
 */
import type { AuthUser } from '@strutvane/framework'
import { resolveApproval } from './approval-spec.ts'
import type { ApprovalService } from './approvals.ts'
import type { Deps } from './deps.ts'
import { describe, isUniqueViolation, type RunErrorCode, WorkflowsError } from './errors.ts'
import {
  checkJson,
  isPlainObject,
  type JsonObject,
  type JsonValue,
  jsonBytes,
  jsonIssues,
} from './json.ts'
import { EVENT_NAME, MAX_EVENT_NAME, UUID } from './names.ts'
import { type Row, workflowModel } from './orm.ts'
import { actorOf } from './policy.ts'
import {
  appendEvent,
  clearTimers,
  type EventFields,
  idOf,
  int,
  iso,
  json,
  millis,
  setTimer,
  tenantNow,
  text,
} from './store.ts'
import type {
  AnyWorkflow,
  RunContext,
  StepContext,
  WorkflowDefinition,
  WorkflowStep,
} from './workflow.ts'

/** The statuses of a run. */
export type RunStatus =
  | 'running'
  | 'sleeping'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'rejected'
  | 'stalled'

/** Statuses a run never leaves. */
export const FINISHED: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'rejected',
])

/** Extra seconds a lease outlives the step timeout (a slow commit is not a crash). */
export const LEASE_GRACE_SECONDS = 30

/** How long a stalled run waits before the tick looks at it again. */
export const STALLED_RECHECK_SECONDS = 3600

/**
 * A run as the API shows it. `input` and `results` are present only when the caller may see them.
 *
 * @example
 * view.status // 'waiting'
 */
export interface RunView {
  readonly id: string
  readonly workflow: string
  readonly version: number
  readonly status: RunStatus
  readonly step: string | null
  readonly cursor: number
  readonly attempt: number
  readonly waitingFor: string | null
  readonly wakeAt: string | null
  readonly errorCode: string | null
  readonly startedBy: string | null
  readonly createdAt: string | null
  readonly updatedAt: string | null
  readonly finishedAt: string | null
  readonly input?: JsonValue
  readonly results?: JsonValue
}

/** One event of a run's log, as the API shows it (`data` only when the caller may see results). */
export interface RunEventView {
  readonly seq: number
  readonly kind: string
  readonly step: string | null
  readonly attempt: number | null
  readonly actorId: string | null
  readonly at: string | null
  readonly data?: JsonValue
}

/** What `advance` did, for tests and the job's log line. */
export type AdvanceOutcome =
  | 'missing'
  | 'finished'
  | 'not-due'
  | 'leased'
  | 'superseded'
  | 'conflict'
  | 'stalled'
  | 'progressed'

/** Options of {@link RunService.start}. */
export interface StartOptions {
  /** Who starts it (stored as `started_by`; `null` for the system). */
  readonly actor?: AuthUser | null
}

/**
 * The run service.
 *
 * @example
 * const run = await runs.start(ExpenseApproval, { expenseId: 42 })
 * await runs.advance(run.id)
 */
export class RunService {
  readonly #deps: Deps
  readonly #approvals: () => ApprovalService

  constructor(deps: Deps, approvals: () => ApprovalService) {
    this.#deps = deps
    this.#approvals = approvals
  }

  /**
   * Start a run of the highest registered version of `workflow` (a definition or its name).
   *
   * @throws WorkflowsError `workflows_unknown_definition`, `workflows_validation_failed` (input
   *   schema or shape), `workflows_payload_secret`, `workflows_payload_too_large`
   * @example
   * const run = await runs.start('expense-approval', { expenseId: 42 }, { actor: user })
   */
  async start(
    workflow: AnyWorkflow | string,
    input: unknown,
    options: StartOptions = {},
  ): Promise<RunView> {
    const name = typeof workflow === 'string' ? workflow : workflow.name
    const definition = this.#deps.registry.latest(name)
    if (
      definition === undefined ||
      (typeof workflow !== 'string' &&
        this.#deps.registry.workflow(name, workflow.version) !== (workflow as unknown))
    )
      throw new WorkflowsError('workflows_unknown_definition', {
        message: `Workflow ${name.slice(0, 64)} is not registered.`,
      })
    const checked = await this.#input(definition, input)
    const startedBy = actorOf(options.actor ?? null)?.id ?? null
    const row = await workflowModel('runs').transaction(async () => {
      const created = await workflowModel('runs').forceCreate({
        workflow: definition.name,
        version: definition.version,
        fingerprint: definition.fingerprint,
        status: 'running',
        cursor: 0,
        seq: 1,
        attempt: 0,
        advances: 0,
        input: checked,
        results: {},
        wake_at: null,
        lease_until: null,
        waiting_for: null,
        error_code: null,
        started_by: startedBy,
        finished_at: null,
      })
      await appendEvent('run', idOf(created), 1, 'started', { actorId: startedBy })
      await this.#schedule(created)
      await this.#event('workflows.run.started', created)
      return created
    })
    return this.view(row, true)
  }

  /**
   * A run by id in the current tenant (`undefined` for a malformed id or a missing row).
   *
   * @example
   * const row = await runs.find(id)
   */
  async find(id: string): Promise<Row | undefined> {
    if (typeof id !== 'string' || !UUID.test(id)) return undefined
    return workflowModel('runs').query().find(id)
  }

  /**
   * Move a run forward (see the module docs). Safe to call any number of times, at any moment,
   * concurrently: it only acts when the run is due, and every change is compare-and-set.
   *
   * @param signal The queue job's abort signal (worker shutdown), joined with each step's timeout.
   * @example
   * await runs.advance(runId)
   */
  async advance(runId: string, signal?: AbortSignal): Promise<AdvanceOutcome> {
    // One action per call: every change reschedules the run (a new job), so a job never runs two
    // steps and a long chain of instant actions never holds one worker.
    try {
      const plan = await workflowModel('runs').transaction(() => this.#plan(runId))
      if (plan.kind !== 'execute') return plan.outcome
      return await this.#execute(plan.runId, plan.seq, plan.step, plan.ctx, signal)
    } catch (error) {
      // Another delivery changed the run first: it carries on from there.
      if (isUniqueViolation(error)) return 'conflict'
      throw error
    }
  }

  /**
   * Deliver an event a run waits for (`waitForEvent`). Recorded once: the step's result is the
   * payload.
   *
   * @throws WorkflowsError `workflows_not_found`, `workflows_run_finished`, `workflows_not_waiting`,
   *   `workflows_validation_failed` / `workflows_payload_secret` / `workflows_payload_too_large`
   * @example
   * await runs.signal(run.id, 'receipt.uploaded', { fileId: 9 })
   */
  async signal(runId: string, event: string, payload: unknown = {}): Promise<RunView> {
    if (typeof event !== 'string' || event.length > MAX_EVENT_NAME || !EVENT_NAME.test(event))
      throw new WorkflowsError('workflows_not_waiting')
    const data = checkJson(payload ?? {}, ['payload'], this.#deps.settings.limits.maxResultBytes)
    try {
      return await workflowModel('runs').transaction(async () => {
        const row = await this.find(runId)
        if (row === undefined) throw new WorkflowsError('workflows_not_found')
        if (FINISHED.has(String(row['status']))) throw new WorkflowsError('workflows_run_finished')
        if (row['status'] !== 'waiting' || row['waiting_for'] !== `event:${event}`)
          throw new WorkflowsError('workflows_not_waiting')
        const step = this.#definition(row)?.steps[int(row['cursor'])]
        if (step?.kind !== 'event') throw new WorkflowsError('workflows_not_waiting')
        this.#fitsContext(row, data)
        await this.#completeStep(row, step.name, data, { kind: 'event_received' })
        return this.view(row, false)
      })
    } catch (error) {
      if (isUniqueViolation(error)) throw new WorkflowsError('workflows_not_waiting')
      throw error
    }
  }

  /**
   * Cancel a run: its pending approval is cancelled and its timers removed. A step executing at
   * that moment finishes, and its result is dropped.
   *
   * @throws WorkflowsError `workflows_not_found`, `workflows_run_finished`
   * @example
   * await runs.cancel(run.id, user)
   */
  async cancel(runId: string, actor: AuthUser | null = null): Promise<RunView> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await workflowModel('runs').transaction(async () => {
          const row = await this.find(runId)
          if (row === undefined) throw new WorkflowsError('workflows_not_found')
          if (FINISHED.has(String(row['status'])))
            throw new WorkflowsError('workflows_run_finished')
          await this.#mutate(row, 'cancelled', { actorId: actorOf(actor)?.id ?? null }, () => {
            row['status'] = 'cancelled'
            row['finished_at'] = new Date(this.#deps.now())
            row['lease_until'] = null
            row['wake_at'] = null
            row['waiting_for'] = null
          })
          await this.#approvals().cancelForRun(idOf(row))
          await this.#event('workflows.run.cancelled', row)
          return this.view(row, false)
        })
      } catch (error) {
        // The run moved at the same moment (a step finished): read it again and retry.
        if (!isUniqueViolation(error)) throw error
      }
    }
    throw new WorkflowsError('workflows_state_conflict')
  }

  /**
   * Continue a run whose approval was decided. Called inside the deciding transaction.
   *
   * @example
   * await runs.onApproval(approvalRow)
   */
  async onApproval(approval: Row): Promise<void> {
    const runId = text(approval['run_id'])
    const stepName = text(approval['step'])
    if (runId === null || stepName === null) return
    const row = await this.find(runId)
    if (
      row === undefined ||
      row['status'] !== 'waiting' ||
      row['waiting_for'] !== `approval:${stepName}`
    )
      return
    const step = this.#definition(row)?.steps[int(row['cursor'])]
    if (step?.kind !== 'approval' || step.name !== stepName) return
    const status = text(approval['status'])
    const result: JsonObject = {
      decision: status === 'approved' ? 'approved' : status === 'expired' ? 'expired' : 'rejected',
      by: text(approval['decided_by']),
      at: iso(approval['decided_at']),
      comment: text(approval['comment']),
    }
    if (status === 'approved' || step.onReject === 'continue') {
      await this.#completeStep(row, step.name, result, { kind: 'approval_decided' })
      return
    }
    await this.#finish(row, 'rejected', 'workflows_approval_rejected', 'workflows.run.rejected', {
      step: step.name,
    })
  }

  /**
   * A page of runs, newest first (keyset over UUIDv7 ids). Filtering by policy happens in the
   * caller; this reads at most `scan` rows.
   *
   * @example
   * const rows = await runs.page({ workflow: 'expense-approval' }, undefined, 50)
   */
  async page(
    filter: { readonly workflow?: string; readonly status?: string },
    after: string | undefined,
    scan: number,
  ): Promise<Row[]> {
    let query = workflowModel('runs').query()
    if (filter.workflow !== undefined) query = query.where('workflow', filter.workflow)
    if (filter.status !== undefined) query = query.where('status', filter.status)
    if (after !== undefined) query = query.where('id', '<', after)
    return query.orderBy('id', 'desc').limit(scan).get()
  }

  /**
   * A run's event log, oldest first (at most 500 entries).
   *
   * @example
   * const events = await runs.events(run.id, false)
   */
  async events(runId: string, withData: boolean): Promise<RunEventView[]> {
    const rows = await workflowModel('events')
      .query()
      .where('subject', 'run')
      .where('subject_id', runId)
      .orderBy('seq', 'asc')
      .limit(500)
      .get()
    return rows.map((row) => ({
      seq: int(row['seq']),
      kind: text(row['kind']) ?? '',
      step: text(row['step']),
      attempt: row['attempt'] === null || row['attempt'] === undefined ? null : int(row['attempt']),
      actorId: text(row['actor_id']),
      at: iso(row['created_at']),
      ...(withData ? { data: json(row['data']) } : {}),
    }))
  }

  // ---------------------------------------------------------------------------------------------

  /** Decide and apply what the run needs now, in one transaction; or claim a step to execute. */
  async #plan(runId: string): Promise<
    | { readonly kind: 'done'; readonly outcome: AdvanceOutcome }
    | {
        readonly kind: 'execute'
        readonly runId: string
        readonly seq: number
        readonly step: Extract<WorkflowStep, { kind: 'step' }>
        readonly ctx: Omit<StepContext, 'signal' | 'log'>
      }
  > {
    const done = (outcome: AdvanceOutcome) => ({ kind: 'done' as const, outcome })
    const row = await this.find(runId)
    if (row === undefined) {
      // Gone (or never in this tenant): drop this tenant's wake timer for it, so the sweep stops
      // pushing it. Limited to the current tenant's rows (store.ts).
      if (UUID.test(runId)) await clearTimers(runId, ['wake'])
      return done('missing')
    }
    const status = String(row['status'])
    if (FINISHED.has(status)) {
      await clearTimers(runId, ['wake'])
      return done('finished')
    }
    const now = this.#deps.now()
    const definition = this.#deps.registry.workflow(String(row['workflow']), int(row['version']))
    if (definition === undefined || definition.fingerprint !== row['fingerprint']) {
      const code =
        definition === undefined ? 'workflows_definition_missing' : 'workflows_definition_changed'
      if (status !== 'stalled' || row['error_code'] !== code)
        await this.#mutate(
          row,
          'stalled',
          { data: { code } },
          () => {
            row['status'] = 'stalled'
            row['error_code'] = code
            row['lease_until'] = null
          },
          'workflows.run.stalled',
        )
      else await setTimer('wake', runId, now + STALLED_RECHECK_SECONDS * 1000)
      return done('stalled')
    }
    const limit = advanceLimit(definition)
    if (int(row['advances']) >= limit) {
      await this.#finish(row, 'failed', 'workflows_limit_exceeded', 'workflows.run.failed', {})
      return done('progressed')
    }
    if (status === 'stalled') {
      // The definition is back (redeployed): continue where the run stopped.
      await this.#mutate(row, 'resumed', {}, () => {
        row['status'] =
          row['waiting_for'] !== null ? 'waiting' : row['wake_at'] !== null ? 'sleeping' : 'running'
        row['error_code'] = null
      })
      return done('progressed')
    }
    const cursor = int(row['cursor'])
    const step = definition.steps[cursor]
    if (step === undefined) {
      await this.#finish(row, 'completed', null, 'workflows.run.completed', {})
      return done('progressed')
    }
    const wakeAt = millis(row['wake_at'])
    const leaseUntil = millis(row['lease_until'])
    if (status === 'sleeping') {
      if (wakeAt !== null && wakeAt > now) return done('not-due')
      await this.#completeStep(row, step.name, null, { kind: 'woke' })
      return done('progressed')
    }
    if (status === 'waiting') {
      if (step.kind === 'event' && wakeAt !== null && wakeAt <= now) {
        if (step.onTimeout === 'continue')
          await this.#completeStep(row, step.name, { timedOut: true }, { kind: 'wait_timed_out' })
        else
          await this.#finish(row, 'failed', 'workflows_wait_timed_out', 'workflows.run.failed', {
            step: step.name,
          })
        return done('progressed')
      }
      return done('not-due')
    }
    // status === 'running'
    if (leaseUntil !== null && leaseUntil > now) return done('leased')
    if (wakeAt !== null && wakeAt > now) return done('not-due')
    const ctx = this.#context(row, definition)
    switch (step.kind) {
      case 'sleep': {
        if (step.seconds === 0) await this.#completeStep(row, step.name, null, { kind: 'woke' })
        else
          await this.#mutate(row, 'sleeping', { step: step.name }, () => {
            row['status'] = 'sleeping'
            row['wake_at'] = new Date(now + step.seconds * 1000)
          })
        return done('progressed')
      }
      case 'event': {
        await this.#mutate(row, 'waiting', { step: step.name, data: { event: step.event } }, () => {
          row['status'] = 'waiting'
          row['waiting_for'] = `event:${step.event}`
          row['wake_at'] =
            step.timeoutSeconds === null ? null : new Date(now + step.timeoutSeconds * 1000)
        })
        return done('progressed')
      }
      case 'approval': {
        let spec: ReturnType<typeof resolveApproval>
        try {
          const raw = typeof step.spec === 'function' ? step.spec(ctx) : step.spec
          spec = resolveApproval(raw, this.#deps.settings.limits.maxDurationSeconds, {
            dynamic: typeof step.spec === 'function',
          })
        } catch (error) {
          this.#deps.logger.warn('workflows: an approval spec is invalid', {
            runId,
            step: step.name,
            ...describe(error),
          })
          await this.#finish(row, 'failed', 'workflows_step_failed', 'workflows.run.failed', {
            step: step.name,
          })
          return done('progressed')
        }
        await this.#mutate(row, 'waiting', { step: step.name }, () => {
          row['status'] = 'waiting'
          row['waiting_for'] = `approval:${step.name}`
          row['wake_at'] = null
        })
        await this.#approvals().create(
          spec,
          { kind: 'run', runId, step: step.name },
          text(row['started_by']),
        )
        return done('progressed')
      }
      case 'step': {
        const attempt = int(row['attempt']) + 1
        if (attempt > step.tries) {
          // The last attempt's worker crashed (its lease ran out): no attempts are left.
          await this.#finish(row, 'failed', 'workflows_step_failed', 'workflows.run.failed', {
            step: step.name,
          })
          return done('progressed')
        }
        const seq = await this.#mutate(row, 'step_started', { step: step.name, attempt }, () => {
          row['attempt'] = attempt
          row['wake_at'] = null
          row['lease_until'] = new Date(now + (step.timeoutSeconds + LEASE_GRACE_SECONDS) * 1000)
        })
        return {
          kind: 'execute' as const,
          runId,
          seq,
          step,
          ctx: { ...ctx, step: step.name, attempt, idempotencyKey: `wf:${runId}:${step.name}` },
        }
      }
    }
  }

  async #execute(
    runId: string,
    seq: number,
    step: Extract<WorkflowStep, { kind: 'step' }>,
    base: Omit<StepContext, 'signal' | 'log'>,
    outer: AbortSignal | undefined,
  ): Promise<AdvanceOutcome> {
    const controller = new AbortController()
    const signal =
      outer === undefined ? controller.signal : AbortSignal.any([outer, controller.signal])
    const log = this.#deps.logger.child({
      runId,
      workflow: base.workflow,
      step: step.name,
      attempt: base.attempt,
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    let result: JsonValue | undefined
    let failure: RunErrorCode | undefined
    let error: unknown
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new StepTimeout())
        }, step.timeoutSeconds * 1000)
      })
      const value = await Promise.race([
        Promise.resolve().then(() => step.run({ ...base, signal, log })),
        timeout,
      ])
      result = value === undefined ? null : (value as JsonValue)
    } catch (caught) {
      error = caught
      failure = caught instanceof StepTimeout ? 'workflows_step_timeout' : 'workflows_step_failed'
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    if (
      failure === undefined &&
      jsonIssues(result, ['result'], this.#deps.settings.limits.maxResultBytes).length > 0
    )
      failure = 'workflows_result_invalid'
    try {
      return await workflowModel('runs').transaction(async () => {
        const row = await this.find(runId)
        if (row === undefined || int(row['seq']) !== seq || row['status'] !== 'running') {
          log.info('workflows: a step result was dropped (the run moved on)')
          return 'superseded' as const
        }
        if (failure === undefined && !this.#fits(row, result ?? null))
          failure = 'workflows_limit_exceeded'
        if (failure === undefined) {
          await this.#completeStep(row, step.name, result ?? null, {
            kind: 'step_completed',
            attempt: base.attempt,
          })
          return 'progressed' as const
        }
        if (error !== undefined) log.warn('workflows: a step failed', describe(error))
        const attempt = int(row['attempt'])
        const retryable =
          failure !== 'workflows_limit_exceeded' && failure !== 'workflows_result_invalid'
        if (retryable && attempt < step.tries) {
          const delay = backoffSeconds(step.backoff, attempt)
          await this.#mutate(
            row,
            'step_failed',
            { step: step.name, attempt, data: { code: failure, ...describeData(error) } },
            () => {
              row['lease_until'] = null
              row['wake_at'] = new Date(this.#deps.now() + delay * 1000)
            },
          )
          return 'progressed' as const
        }
        await appendEvent('run', idOf(row), int(row['seq']) + 1, 'step_failed', {
          step: step.name,
          attempt,
          data: { code: failure, ...describeData(error) },
        })
        row['seq'] = int(row['seq']) + 1
        await this.#finish(row, 'failed', failure, 'workflows.run.failed', { step: step.name })
        return 'progressed' as const
      })
    } catch (caught) {
      if (isUniqueViolation(caught)) return 'superseded'
      throw caught
    }
  }

  /** Record a step's result, move the cursor and schedule the next look. */
  async #completeStep(
    row: Row,
    step: string,
    result: JsonValue,
    fields: { readonly kind: string; readonly attempt?: number },
  ): Promise<void> {
    const results = { ...asObject(json(row['results'])), [step]: result }
    await this.#mutate(
      row,
      fields.kind,
      { step, data: result, ...(fields.attempt === undefined ? {} : { attempt: fields.attempt }) },
      () => {
        row['results'] = results
        row['cursor'] = int(row['cursor']) + 1
        row['attempt'] = 0
        row['status'] = 'running'
        row['wake_at'] = null
        row['lease_until'] = null
        row['waiting_for'] = null
      },
    )
  }

  /** End a run. */
  async #finish(
    row: Row,
    status: 'completed' | 'failed' | 'rejected',
    code: RunErrorCode | null,
    event: 'workflows.run.completed' | 'workflows.run.failed' | 'workflows.run.rejected',
    fields: EventFields,
  ): Promise<void> {
    await this.#mutate(
      row,
      status,
      { ...fields, ...(code === null ? {} : { data: { code } }) },
      () => {
        row['status'] = status
        row['error_code'] = code
        row['finished_at'] = new Date(this.#deps.now())
        row['lease_until'] = null
        row['wake_at'] = null
        row['waiting_for'] = null
      },
      event,
    )
  }

  /**
   * The one way a run changes: append the event with `seq + 1` (the compare-and-set), apply the
   * change, count the delivery, save, and reschedule. Returns the new `seq`.
   */
  async #mutate(
    row: Row,
    kind: string,
    fields: EventFields,
    change: () => void,
    event?:
      | 'workflows.run.completed'
      | 'workflows.run.failed'
      | 'workflows.run.rejected'
      | 'workflows.run.stalled',
  ): Promise<number> {
    const seq = int(row['seq']) + 1
    await appendEvent('run', idOf(row), seq, kind, fields)
    change()
    row['seq'] = seq
    if (kind !== 'cancelled') row['advances'] = int(row['advances']) + 1
    await row.save()
    await this.#schedule(row)
    if (event !== undefined) await this.#event(event, row)
    return seq
  }

  /** Keep the run's `wake` timer (and its queue job) in step with its state. */
  async #schedule(row: Row): Promise<void> {
    const id = idOf(row)
    const status = String(row['status'])
    const now = this.#deps.now()
    if (FINISHED.has(status) || (status === 'waiting' && row['wake_at'] === null)) {
      await clearTimers(id, ['wake'])
      return
    }
    if (status === 'stalled') {
      await setTimer('wake', id, now + STALLED_RECHECK_SECONDS * 1000)
      return
    }
    const lease = millis(row['lease_until'])
    if (lease !== null) {
      // A step is executing: only the lease's end needs a look (a crashed worker).
      await setTimer('wake', id, lease)
      return
    }
    const due = millis(row['wake_at']) ?? now
    await setTimer('wake', id, due)
    await this.#deps.dispatch(id, Math.max(0, Math.ceil((due - now) / 1000)))
  }

  async #event(
    type:
      | 'workflows.run.started'
      | 'workflows.run.completed'
      | 'workflows.run.failed'
      | 'workflows.run.cancelled'
      | 'workflows.run.rejected'
      | 'workflows.run.stalled',
    row: Row,
  ): Promise<void> {
    // `version` is the payload's own (RFC-0041 §9); the definition's version is workflowVersion.
    await this.#deps.emit(type, `run:${idOf(row)}:${int(row['seq'])}`, {
      runId: idOf(row),
      workflow: text(row['workflow']),
      workflowVersion: int(row['version']),
      ...(row['error_code'] === null || row['error_code'] === undefined
        ? {}
        : { errorCode: text(row['error_code']) }),
      tenantId: tenantNow(),
    })
  }

  /**
   * A run row as the API shows it, with the name of its current step.
   *
   * @example
   * runs.view(row, false).step // 'manager'
   */
  view(row: Row, withData: boolean): RunView {
    const step = FINISHED.has(String(row['status']))
      ? undefined
      : this.#definition(row)?.steps[int(row['cursor'])]
    return viewOf(row, withData, step?.name ?? null)
  }

  #definition(row: Row): WorkflowDefinition<JsonObject> | undefined {
    const found = this.#deps.registry.workflow(String(row['workflow']), int(row['version']))
    return found?.fingerprint === row['fingerprint'] ? found : undefined
  }

  #context(row: Row, definition: WorkflowDefinition<JsonObject>): RunContext {
    return {
      runId: idOf(row),
      workflow: definition.name,
      version: definition.version,
      input: asObject(json(row['input'])),
      results: asObject(json(row['results'])),
      tenantId: tenantNow() ?? undefined,
    }
  }

  async #input(definition: WorkflowDefinition<JsonObject>, input: unknown): Promise<JsonObject> {
    let value: unknown = input ?? {}
    if (definition.input !== undefined) {
      const result = await definition.input['~standard'].validate(value)
      if (result.issues !== undefined)
        throw new WorkflowsError('workflows_validation_failed', {
          issues: result.issues.slice(0, 20).map((item) => ({
            path: [
              'input',
              ...(item.path ?? [])
                .map((part) =>
                  typeof part === 'object' && part !== null ? String(part.key) : String(part),
                )
                .slice(0, 8),
            ],
            field: 'input',
            code: 'schema',
            message: 'The input does not match the workflow input schema.',
          })),
        })
      value = result.value
    }
    if (!isPlainObject(value))
      throw new WorkflowsError('workflows_validation_failed', {
        issues: [
          {
            path: ['input'],
            field: 'input',
            code: 'invalid_type',
            message: 'The input has the wrong type.',
          },
        ],
      })
    return checkJson(value, ['input'], this.#deps.settings.limits.maxInputBytes) as JsonObject
  }

  /** Does adding `result` keep the run's results within `maxContextBytes`? */
  #fits(row: Row, result: JsonValue): boolean {
    return (
      jsonBytes({ ...asObject(json(row['results'])), _: result }) <=
      this.#deps.settings.limits.maxContextBytes
    )
  }

  #fitsContext(row: Row, result: JsonValue): void {
    if (!this.#fits(row, result)) throw new WorkflowsError('workflows_payload_too_large')
  }
}

/**
 * The most changes a run of `definition` may make: two per step attempt or wait, two more per
 * step, and a margin of 20. Past it the run fails with `workflows_limit_exceeded`
 * (RFC-0041 §5.7): no definition, delivery storm or bug can keep a run going forever.
 *
 * @example
 * advanceLimit(defineWorkflow({ name: 'a', version: 1, steps: [sleep('s', 1)] })) // 24
 */
export function advanceLimit(definition: WorkflowDefinition<JsonObject>): number {
  // A step attempt is two changes (started, failed or completed); a wait is two (set up, done).
  return (
    definition.steps.reduce(
      (sum, item) => sum + (item.kind === 'step' ? 2 * item.tries : 2) + 2,
      0,
    ) + 20
  )
}

/**
 * The delay before retry `attempt` (1-based count of failed attempts so far).
 *
 * @example
 * backoffSeconds([10, 60], 1) // 10
 * backoffSeconds('exponential', 3) // 8
 */
export function backoffSeconds(
  backoff: readonly number[] | 'exponential',
  attempt: number,
): number {
  if (backoff === 'exponential') return Math.min(2 ** attempt, 3600)
  return backoff[Math.min(attempt, backoff.length) - 1] ?? backoff.at(-1) ?? 0
}

/**
 * A run row as the API shows it.
 *
 * @example
 * viewOf(row, false).input // undefined
 */
export function viewOf(row: Row, withData: boolean, step: string | null = null): RunView {
  const waiting = text(row['waiting_for'])
  return {
    id: idOf(row),
    workflow: text(row['workflow']) ?? '',
    version: int(row['version']),
    status: (text(row['status']) ?? 'running') as RunStatus,
    step,
    cursor: int(row['cursor']),
    attempt: int(row['attempt']),
    waitingFor: waiting,
    wakeAt: iso(row['wake_at']),
    errorCode: text(row['error_code']),
    startedBy: text(row['started_by']),
    createdAt: iso(row['created_at']),
    updatedAt: iso(row['updated_at']),
    finishedAt: iso(row['finished_at']),
    ...(withData ? { input: json(row['input']), results: json(row['results']) } : {}),
  }
}

class StepTimeout extends Error {
  override readonly name = 'StepTimeout'
}

function asObject(value: JsonValue): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : {}
}

function describeData(error: unknown): JsonObject {
  if (error === undefined) return {}
  const described = describe(error)
  return described.code === undefined
    ? { error: described.error }
    : { error: described.error, errorCode: described.code }
}
