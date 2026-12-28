/**
 * `defineWorkflow` and its step builders: `step`, `sleep`, `waitForApproval`, `waitForEvent`
 * (RFC-0041 §5.1).
 *
 * A definition is a **straight list of named steps**: a run moves a cursor over it and keeps each
 * step's recorded result. Nothing re-executes app code to rebuild state (no replay), which is what
 * makes runs safe to resume after a crash or a deploy. A step may read earlier results and decide
 * what to do; branching inside the definition is not part of 0.1.
 *
 * Every definition carries a fingerprint of its steps (kinds and names, in order). A run stores it,
 * so a definition edited without a version bump is detected and the run is held (`stalled`)
 * instead of being continued on the wrong steps.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import type { Logger, StandardSchemaV1 } from '@strutvane/framework/contracts'
import type { ApprovalSpec } from './approval-spec.ts'
import { type Duration, parseDuration } from './duration.ts'
import { definitionError } from './errors.ts'
import type { JsonObject, JsonValue } from './json.ts'
import { DEFINITION_NAME, EVENT_NAME, MAX_EVENT_NAME, STEP_NAME } from './names.ts'

/** What every step function and spec function receives. */
export interface RunContext<TInput extends JsonObject = JsonObject> {
  readonly runId: string
  readonly workflow: string
  readonly version: number
  readonly input: TInput
  /** Every earlier step's recorded result, by step name. */
  readonly results: Readonly<Record<string, JsonValue>>
  /** The current tenant, when the app has tenancy. */
  readonly tenantId: string | undefined
}

/** What a `step` function receives. */
export interface StepContext<TInput extends JsonObject = JsonObject> extends RunContext<TInput> {
  readonly step: string
  /** 1-based; a crashed attempt counts. */
  readonly attempt: number
  /**
   * `wf:<runId>:<step>`, the same on every attempt: pass it to anything with side effects
   * (payments, mail), because a step can run again after a crash (RFC-0041 §5.2).
   */
  readonly idempotencyKey: string
  /** Aborted at the step's timeout: pass it to `fetch` and long loops. */
  readonly signal: AbortSignal
  /** The app logger with the run's context. Never log the input or results. */
  readonly log: Logger
}

/** A step function: returns the step's result (plain JSON) or nothing. */
export type StepFunction<TInput extends JsonObject> = (
  ctx: StepContext<TInput>,
  // biome-ignore lint/suspicious/noConfusingVoidType: `void` lets a step written as `async () => { … }` (returning nothing) type-check; its result is recorded as null.
) => Promise<JsonValue | undefined | void> | JsonValue | undefined | void

/** Options of a `step`. */
export interface StepOptions {
  /** Attempts in total, 1–10. Default 3. */
  readonly tries?: number
  /** Seconds before each retry (the last repeats), or `'exponential'`. Default `[10, 60, 300]`. */
  readonly backoff?: readonly number[] | 'exponential'
  /**
   * Seconds one attempt may take, 1–75 (default 30). The advance job must finish inside the
   * queue's reservation (90 s by default), so longer work belongs in its own job: dispatch it from
   * a step and `waitForEvent` its completion.
   */
  readonly timeout?: number
}

/** A resolved step of any kind. */
export type WorkflowStep<TInput extends JsonObject = JsonObject> =
  | {
      readonly kind: 'step'
      readonly name: string
      readonly run: StepFunction<TInput>
      readonly tries: number
      readonly backoff: readonly number[] | 'exponential'
      readonly timeoutSeconds: number
    }
  | { readonly kind: 'sleep'; readonly name: string; readonly seconds: number }
  | {
      readonly kind: 'approval'
      readonly name: string
      readonly spec: ApprovalSpec | ((ctx: RunContext<TInput>) => ApprovalSpec)
      readonly onReject: 'fail' | 'continue'
    }
  | {
      readonly kind: 'event'
      readonly name: string
      readonly event: string
      readonly timeoutSeconds: number | null
      readonly onTimeout: 'fail' | 'continue'
    }

/** The longest step timeout, in seconds (see {@link StepOptions.timeout}). */
export const MAX_STEP_TIMEOUT = 75

/** The most attempts a step may have. */
export const MAX_TRIES = 10

/** The most steps any definition may have, whatever the config says. */
export const MAX_STEPS = 200

/**
 * A step that runs app code and records its result.
 *
 * @experimental The durable runner may change in 0.2 (RFC-0041 §15.4, §16).
 * @example
 * step('charge', async ({ input, idempotencyKey }) => payments.charge(input.orderId, { idempotencyKey }), { tries: 5 })
 */
export function step<TInput extends JsonObject = JsonObject>(
  name: string,
  run: StepFunction<TInput>,
  options: StepOptions = {},
): WorkflowStep<TInput> {
  checkName(name)
  if (typeof run !== 'function') throw definitionError(`Step ${name}: the step needs a function.`)
  const tries = options.tries ?? 3
  if (!Number.isInteger(tries) || tries < 1 || tries > MAX_TRIES)
    throw definitionError(`Step ${name}: tries must be a whole number from 1 to ${MAX_TRIES}.`)
  const backoff = options.backoff ?? [10, 60, 300]
  if (
    backoff !== 'exponential' &&
    (!Array.isArray(backoff) ||
      backoff.length === 0 ||
      backoff.length > MAX_TRIES ||
      !backoff.every((s) => Number.isInteger(s) && s >= 0 && s <= 86_400))
  )
    throw definitionError(
      `Step ${name}: backoff must be 'exponential' or 1–10 whole seconds up to a day.`,
    )
  const timeout = options.timeout ?? 30
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_STEP_TIMEOUT)
    throw definitionError(
      `Step ${name}: timeout must be 1–${MAX_STEP_TIMEOUT} seconds; dispatch longer work as its own job.`,
    )
  return Object.freeze({
    kind: 'step' as const,
    name,
    run,
    tries,
    backoff: backoff === 'exponential' ? backoff : Object.freeze([...backoff]),
    timeoutSeconds: timeout,
  })
}

/**
 * Wait for a duration (a durable timer: it survives restarts; the run continues at or after it).
 *
 * @experimental The durable runner may change in 0.2 (RFC-0041 §15.4, §16).
 * @example
 * sleep('cool-off', '1h')
 */
export function sleep<TInput extends JsonObject = JsonObject>(
  name: string,
  duration: Duration,
): WorkflowStep<TInput> {
  checkName(name)
  const seconds = parseDuration(duration)
  if (seconds === undefined)
    throw definitionError(
      `Step ${name}: the duration must be like '30s', '15m', '2h', '3d' or whole seconds.`,
    )
  return Object.freeze({ kind: 'sleep' as const, name, seconds })
}

/**
 * Wait until an approval is decided. Its result is `{ decision, by, at, comment }`. A rejection
 * (or an expired deadline) ends the run as `rejected`, unless `onReject: 'continue'`.
 *
 * @experimental The durable runner may change in 0.2 (RFC-0041 §15.4, §16).
 * @example
 * waitForApproval('manager', ({ input }) => ({ title: `Expense ${String(input.id)}`, assignees: { roles: ['manager'] }, deadline: '2d' }))
 */
export function waitForApproval<TInput extends JsonObject = JsonObject>(
  name: string,
  spec: ApprovalSpec | ((ctx: RunContext<TInput>) => ApprovalSpec),
  options: { readonly onReject?: 'fail' | 'continue' } = {},
): WorkflowStep<TInput> {
  checkName(name)
  if (typeof spec !== 'function' && (typeof spec !== 'object' || spec === null))
    throw definitionError(`Step ${name}: give an approval spec or a function returning one.`)
  const onReject = options.onReject ?? 'fail'
  if (onReject !== 'fail' && onReject !== 'continue')
    throw definitionError(`Step ${name}: onReject must be 'fail' or 'continue'.`)
  return Object.freeze({ kind: 'approval' as const, name, spec, onReject })
}

/**
 * Wait until app code signals an event (`workflows().signal(runId, event, payload)`). Its result
 * is the payload. Without a timeout it waits until cancelled; at the timeout the run fails
 * (`workflows_wait_timed_out`) unless `onTimeout: 'continue'` (result `{ timedOut: true }`).
 *
 * @experimental The durable runner may change in 0.2 (RFC-0041 §15.4, §16).
 * @example
 * waitForEvent('receipt', 'receipt.uploaded', { timeout: '7d' })
 */
export function waitForEvent<TInput extends JsonObject = JsonObject>(
  name: string,
  event: string,
  options: { readonly timeout?: Duration; readonly onTimeout?: 'fail' | 'continue' } = {},
): WorkflowStep<TInput> {
  checkName(name)
  if (typeof event !== 'string' || event.length > MAX_EVENT_NAME || !EVENT_NAME.test(event))
    throw definitionError(
      `Step ${name}: the event name must be dotted lowercase words, such as receipt.uploaded.`,
    )
  let timeoutSeconds: number | null = null
  if (options.timeout !== undefined) {
    const seconds = parseDuration(options.timeout)
    if (seconds === undefined || seconds < 1)
      throw definitionError(`Step ${name}: the timeout must be a duration such as '7d'.`)
    timeoutSeconds = seconds
  }
  const onTimeout = options.onTimeout ?? 'fail'
  if (onTimeout !== 'fail' && onTimeout !== 'continue')
    throw definitionError(`Step ${name}: onTimeout must be 'fail' or 'continue'.`)
  return Object.freeze({ kind: 'event' as const, name, event, timeoutSeconds, onTimeout })
}

/** The definition `defineWorkflow` takes. */
export interface WorkflowConfig<TInput extends JsonObject> {
  /** `^[a-z][a-z0-9-]{0,62}$`. */
  readonly name: string
  /** 1–1,000,000. Bump it whenever the steps change; keep the old one registered for its runs. */
  readonly version: number
  /** Validates the input at `start()` (any Standard Schema: Zod, Valibot…). */
  readonly input?: StandardSchemaV1<unknown, TInput>
  readonly steps: readonly WorkflowStep<TInput>[]
}

/**
 * A checked workflow definition.
 *
 * @example
 * ExpenseApproval.fingerprint // 'a3f…' (changes whenever steps change)
 */
export interface WorkflowDefinition<TInput extends JsonObject = JsonObject> {
  readonly kind: 'workflow'
  readonly name: string
  readonly version: number
  readonly input: StandardSchemaV1<unknown, TInput> | undefined
  readonly steps: readonly WorkflowStep<TInput>[]
  readonly fingerprint: string
}

/**
 * Any workflow definition, whatever its input type: what `register()` and `start()` accept.
 * (A definition's step functions take its own input, so definitions with different inputs are
 * not assignable to one another; these members are what the registry reads first.)
 *
 * @example
 * const any: AnyWorkflow = ExpenseApproval
 */
export interface AnyWorkflow {
  readonly kind: 'workflow'
  readonly name: string
  readonly version: number
  readonly fingerprint: string
}

/**
 * Define a workflow (see the module docs).
 *
 * @throws WorkflowsError `workflows_invalid_definition`, naming what is wrong
 * @experimental The durable runner may change in 0.2 (RFC-0041 §15.4, §16).
 * @example
 * export const ExpenseApproval = defineWorkflow({
 *   name: 'expense-approval',
 *   version: 1,
 *   steps: [
 *     waitForApproval('manager', { title: 'Expense', assignees: { roles: ['manager'] } }),
 *     step('pay', async ({ input, idempotencyKey }) => pay(input, idempotencyKey)),
 *   ],
 * })
 */
export function defineWorkflow<TInput extends JsonObject = JsonObject>(
  config: WorkflowConfig<TInput>,
): WorkflowDefinition<TInput> {
  const name = typeof config.name === 'string' ? config.name : ''
  if (!DEFINITION_NAME.test(name))
    throw definitionError('A workflow name must match ^[a-z][a-z0-9-]{0,62}$.')
  if (!Number.isInteger(config.version) || config.version < 1 || config.version > 1_000_000)
    throw definitionError(`Workflow ${name}: version must be a whole number from 1 to 1000000.`)
  if (config.input !== undefined && typeof config.input['~standard']?.validate !== 'function')
    throw definitionError(`Workflow ${name}: input must be a Standard Schema (Zod, Valibot, …).`)
  const steps = Array.isArray(config.steps) ? [...config.steps] : []
  if (steps.length === 0 || steps.length > MAX_STEPS)
    throw definitionError(`Workflow ${name}: give 1–${MAX_STEPS} steps.`)
  const seen = new Set<string>()
  for (const item of steps) {
    if (
      typeof item !== 'object' ||
      item === null ||
      typeof item.name !== 'string' ||
      !['step', 'sleep', 'approval', 'event'].includes(item.kind)
    )
      throw definitionError(
        `Workflow ${name}: every step must come from step(), sleep(), waitForApproval() or waitForEvent().`,
      )
    if (seen.has(item.name))
      throw definitionError(`Workflow ${name}: step ${item.name} is listed twice.`)
    seen.add(item.name)
  }
  return Object.freeze({
    kind: 'workflow' as const,
    name,
    version: config.version,
    input: config.input,
    steps: Object.freeze(steps),
    fingerprint: fingerprintOf(steps),
  })
}

/**
 * The fingerprint of a step list: SHA-256 over the kinds, names and wait targets, in order (32 hex).
 *
 * @example
 * fingerprintOf([sleep('a', 1)]) // '…'
 */
export function fingerprintOf(steps: readonly WorkflowStep<never>[]): string {
  const hash = createHash('sha256')
  for (const item of steps)
    hash.update(`${item.kind}:${item.name}:${item.kind === 'event' ? item.event : ''}\n`)
  return hash.digest('hex').slice(0, 32)
}

function checkName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || !STEP_NAME.test(name))
    throw definitionError('A step name must match ^[a-z][a-z0-9_-]{0,62}$.')
}
