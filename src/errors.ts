/**
 * The workflows package's error codes, issue messages and its error class.
 *
 * Every problem the API answers with (RFC 9457, RFC-0003) carries a stable, lowercase `snake_case`
 * `code` and a hint that says how to fix it; a validation problem carries every issue at once.
 * Titles, hints and issue messages come from the fixed catalogs below: they never echo request
 * input, stored payloads, SQL or stack traces.
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'

/**
 * The stable problem codes (RFC-0041 §7).
 *
 * @example
 * const code: WorkflowsErrorCode = 'workflows_not_found'
 */
export type WorkflowsErrorCode =
  | 'workflows_invalid_config'
  | 'workflows_invalid_definition'
  | 'workflows_not_installed'
  | 'workflows_unknown_definition'
  | 'workflows_invalid_query'
  | 'workflows_validation_failed'
  | 'workflows_unauthenticated'
  | 'workflows_forbidden'
  | 'workflows_self_approval'
  | 'workflows_tenant_required'
  | 'workflows_not_found'
  | 'workflows_invalid_transition'
  | 'workflows_transition_blocked'
  | 'workflows_state_conflict'
  | 'workflows_already_decided'
  | 'workflows_not_waiting'
  | 'workflows_run_finished'
  | 'workflows_payload_too_large'
  | 'workflows_payload_secret'
  | 'workflows_limit_exceeded'
  | 'workflows_unavailable'

/**
 * Codes a run can end with (stored in `workflow_runs.error_code`, never shown with data).
 *
 * @example
 * const code: RunErrorCode = 'workflows_step_failed'
 */
export type RunErrorCode =
  | 'workflows_step_failed'
  | 'workflows_step_timeout'
  | 'workflows_result_invalid'
  | 'workflows_wait_timed_out'
  | 'workflows_approval_rejected'
  | 'workflows_definition_missing'
  | 'workflows_definition_changed'
  | 'workflows_limit_exceeded'

/**
 * What each run-level code means (shown with a run's `errorCode`; never with data).
 *
 * @example
 * RUN_ERRORS.workflows_approval_rejected.title // 'An approval was rejected or expired'
 */
export const RUN_ERRORS: Readonly<
  Record<RunErrorCode, { readonly title: string; readonly hint: string }>
> = Object.freeze({
  workflows_step_failed: {
    title: 'A step failed on its last attempt',
    hint: 'The app log (module workflows) names the step and the error; fix it and start a new run.',
  },
  workflows_step_timeout: {
    title: 'A step ran longer than its timeout',
    hint: 'Make the step finish within its timeout (1 to 75 seconds), or split it, and honour ctx.signal.',
  },
  workflows_result_invalid: {
    title: 'A step returned a result that can not be stored',
    hint: 'Return plain JSON within the size limit, without secret-looking keys.',
  },
  workflows_wait_timed_out: {
    title: 'The event the run waited for did not come in time',
    hint: 'Send the event with workflows().signal() before the wait times out, or give it a longer timeout.',
  },
  workflows_approval_rejected: {
    title: 'An approval was rejected or expired',
    hint: 'The approval history says who decided; start a new run to ask again.',
  },
  workflows_definition_missing: {
    title: "The run's workflow version is no longer registered",
    hint: 'Register that version again next to the new one: register(V1, V2). The run resumes on its own.',
  },
  workflows_definition_changed: {
    title: "The run's workflow steps changed under the same version",
    hint: 'Restore the old steps and register the change as a new version; the run resumes on its own.',
  },
  workflows_limit_exceeded: {
    title: 'The run went past its change budget',
    hint: 'Keep loops and retries within the limits in config/workflows.ts.',
  },
})

/** One catalog entry: the HTTP status, the title and how to fix it. */
export interface WorkflowsProblem {
  readonly status: number
  readonly title: string
  readonly hint: string
}

/**
 * The problem catalog.
 *
 * @example
 * PROBLEMS.workflows_not_found.status // 404
 */
export const PROBLEMS: Readonly<Record<WorkflowsErrorCode, WorkflowsProblem>> = Object.freeze({
  workflows_invalid_config: {
    status: 500,
    title: 'Workflows are misconfigured',
    hint: 'Fix the setting named in the message in config/workflows.ts.',
  },
  workflows_invalid_definition: {
    status: 500,
    title: 'A workflow or state machine definition is invalid',
    hint: 'Fix the definition named in the message (states, transitions, steps or limits).',
  },
  workflows_not_installed: {
    status: 500,
    title: 'Workflows are not installed',
    hint: 'List WorkflowsServiceProvider in bootstrap/providers.ts (node strut install:workflows does it).',
  },
  workflows_unknown_definition: {
    status: 500,
    title: 'This definition is not registered',
    hint: 'Register it in a provider boot(): workflows().register(MyWorkflow).',
  },
  workflows_invalid_query: {
    status: 400,
    title: 'Invalid query parameter',
    hint: 'Use only the documented parameters, each once, with the documented values.',
  },
  workflows_validation_failed: {
    status: 422,
    title: 'The request is invalid',
    hint: 'Fix every issue listed in issues.',
  },
  workflows_unauthenticated: {
    status: 401,
    title: 'Sign in to use workflows',
    hint: 'Send the request as a signed-in user.',
  },
  workflows_forbidden: {
    status: 403,
    title: 'Not allowed',
    hint: "Ask for the permission: transition<Name> on the model's policy, the assignment for an approval, or app/policies/workflow-run.policy.ts for runs.",
  },
  workflows_self_approval: {
    status: 403,
    title: 'You can not decide your own request',
    hint: 'Another assignee must decide it (separation of duties).',
  },
  workflows_tenant_required: {
    status: 403,
    title: 'Workflows are kept per team',
    hint: 'Send the request as a member of a team (tenant).',
  },
  workflows_not_found: {
    status: 404,
    title: 'Not found',
    hint: 'It does not exist, or you may not view it.',
  },
  workflows_invalid_transition: {
    status: 409,
    title: 'This transition is not possible from the current state',
    hint: 'Read the record again: its state allows other transitions.',
  },
  workflows_transition_blocked: {
    status: 409,
    title: 'This transition is blocked',
    hint: "The transition's condition is not met for this record.",
  },
  workflows_state_conflict: {
    status: 409,
    title: 'The record changed at the same time',
    hint: 'Read the record again and retry.',
  },
  workflows_already_decided: {
    status: 409,
    title: 'This approval is already decided',
    hint: 'Read it again to see the decision.',
  },
  workflows_not_waiting: {
    status: 409,
    title: 'The run is not waiting for this event',
    hint: 'Send the event while the run waits for it.',
  },
  workflows_run_finished: {
    status: 409,
    title: 'The run has finished',
    hint: 'A finished run can not change.',
  },
  workflows_payload_too_large: {
    status: 413,
    title: 'The workflow data is too large',
    hint: 'Pass ids and load the rest in the step (limits in config/workflows.ts).',
  },
  workflows_payload_secret: {
    status: 422,
    title: 'The workflow data has a secret-looking key',
    hint: 'Never store passwords, tokens or keys in a run: pass an id and load the secret in the step.',
  },
  workflows_limit_exceeded: {
    status: 422,
    title: 'A workflow limit was exceeded',
    hint: 'Keep definitions and data within the limits in config/workflows.ts.',
  },
  workflows_unavailable: {
    status: 503,
    title: 'Workflows are not available',
    hint: 'Run node strut migrate to create the workflow tables; the app log (module workflows) has the details.',
  },
})

/**
 * Every issue code (RFC-0041 §7). Each has a catalog message, so an uncatalogued code doesn't
 * compile.
 *
 * @example
 * const code: IssueCode = 'too_long'
 */
export type IssueCode =
  | 'required'
  | 'invalid_type'
  | 'unknown_key'
  | 'empty'
  | 'too_long'
  | 'invalid_characters'
  | 'not_json'
  | 'too_deep'
  | 'too_large'
  | 'secret_key'
  | 'reserved_key'
  | 'schema'

/**
 * Issue codes and their messages (`:attribute` is the field's label, `:max` a limit of ours).
 *
 * @example
 * ISSUE_MESSAGES.too_long // 'The :attribute may have at most :max characters.'
 */
export const ISSUE_MESSAGES: Readonly<Record<IssueCode, string>> = Object.freeze({
  required: 'The :attribute is required.',
  invalid_type: 'The :attribute has the wrong type.',
  unknown_key: 'This field is not accepted.',
  empty: 'The :attribute is empty.',
  too_long: 'The :attribute may have at most :max characters.',
  invalid_characters: 'The :attribute contains invisible or control characters.',
  not_json: 'The :attribute must be plain JSON data.',
  too_deep: 'The :attribute is nested more than :max levels deep.',
  too_large: 'The :attribute may be at most :max bytes as JSON.',
  secret_key: 'This key looks like a secret; secrets are never stored in a run.',
  reserved_key: 'This key is reserved.',
  schema: 'The :attribute does not match the workflow input schema.',
})

/** The most issues one problem carries. */
export const MAX_ISSUES = 20

/**
 * One issue with its message from the catalog.
 *
 * @example
 * issue(['comment'], 'too_long', { max: 2000 }, 'comment')
 */
export function issue(
  path: readonly (string | number)[],
  code: IssueCode,
  params: Readonly<Record<string, string | number>> = {},
  attribute = 'value',
): ValidationIssue {
  let message: string = ISSUE_MESSAGES[code]
  for (const [name, value] of Object.entries({ attribute, ...params }))
    message = message.replaceAll(`:${name}`, String(value))
  return {
    path: [...path],
    field: path.join('.'),
    code,
    ...(Object.keys(params).length === 0 ? {} : { params: { ...params } }),
    message,
  }
}

/**
 * An error the workflows package raises on purpose: a code, a fixed message, a hint and, for
 * validation, the issues.
 *
 * @example
 * throw new WorkflowsError('workflows_not_found')
 */
export class WorkflowsError extends Error {
  /** The stable, lowercase code. */
  readonly code: WorkflowsErrorCode
  /** How to fix it. */
  readonly hint: string
  /** The HTTP status this error answers with. */
  readonly status: number
  /** For `workflows_validation_failed`: every issue (at most {@link MAX_ISSUES}). */
  readonly issues: readonly ValidationIssue[]

  constructor(
    code: WorkflowsErrorCode,
    options: {
      readonly message?: string
      readonly hint?: string
      readonly issues?: readonly ValidationIssue[]
    } = {},
  ) {
    const known = PROBLEMS[code]
    super(options.message ?? known.title)
    this.name = 'WorkflowsError'
    this.code = code
    this.hint = options.hint ?? known.hint
    this.status = known.status
    this.issues = (options.issues ?? []).slice(0, MAX_ISSUES)
  }
}

/**
 * Is `value` a {@link WorkflowsError}?
 *
 * @example
 * if (isWorkflowsError(error)) return problemFrom(error)
 */
export function isWorkflowsError(value: unknown): value is WorkflowsError {
  return value instanceof WorkflowsError
}

/**
 * A validation error for a list of issues.
 *
 * @example
 * throw invalid([issue(['reason'], 'required')])
 */
export function invalid(issues: readonly ValidationIssue[]): WorkflowsError {
  return new WorkflowsError('workflows_validation_failed', { issues })
}

/**
 * A definition error naming what is wrong (thrown when a definition is built or registered).
 *
 * @example
 * throw definitionError('invoice-status: transition pay goes to an unknown state')
 */
export function definitionError(message: string): WorkflowsError {
  return new WorkflowsError('workflows_invalid_definition', { message })
}

/**
 * Did the ORM refuse a statement because no tenant is active? Checked by name and code: the
 * framework has two `TenantRequiredError` classes (still on 0.5.8; RFC-0041 §11 gap 5).
 *
 * @example
 * if (isTenantRequired(error)) return problem('workflows_tenant_required')
 */
export function isTenantRequired(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return error.name === 'TenantRequiredError' || code === 'tenant_required'
}

/**
 * Did the database refuse a duplicate (the ORM's `UniqueViolationError`, or a driver error)?
 * This is how the compare-and-set of the event logs reports a lost race.
 *
 * @example
 * if (isUniqueViolation(error)) return 'conflict'
 */
export function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return (
    error.name === 'UniqueViolationError' ||
    code === 'unique_violation' ||
    code === '23505' ||
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    code === 'ER_DUP_ENTRY'
  )
}

/** The error and its causes, at most five deep (drivers' errors arrive wrapped by the ORM). */
function* chain(error: unknown): Generator<Error> {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    yield current
    current = (current as { readonly cause?: unknown }).cause
  }
}

function codeOf(error: Error): unknown {
  return (error as { readonly code?: unknown }).code
}

/**
 * Did the database end a transaction because it raced another one: a deadlock or a
 * serialization failure (PostgreSQL `40001` / `40P01`, MySQL 1213 / 1205)? A transition answers
 * these like a lost compare-and-set: `409 workflows_state_conflict`, retry after reading again.
 *
 * @example
 * if (isConcurrencyFailure(error)) throw new WorkflowsError('workflows_state_conflict')
 */
export function isConcurrencyFailure(error: unknown): boolean {
  for (const link of chain(error)) {
    const code = codeOf(link)
    const errno = (link as { readonly errno?: unknown }).errno
    if (
      code === '40001' ||
      code === '40P01' ||
      code === 'ER_LOCK_DEADLOCK' ||
      code === 'ER_LOCK_WAIT_TIMEOUT' ||
      errno === 1213 ||
      errno === 1205
    )
      return true
  }
  return false
}

/** SQLSTATE classes of connection and server failures (08, 53, 57, 58) and a missing table. */
const SQLSTATE_UNAVAILABLE = /^(?:08|53|57|58)[0-9A-Z]{3}$|^42P01$/

/** Driver and network codes of the same failures. */
const DRIVER_UNAVAILABLE = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_CANTOPEN',
  'SQLITE_FULL',
  'SQLITE_IOERR',
  'PROTOCOL_CONNECTION_LOST',
  'ER_CON_COUNT_ERROR',
  'ER_NO_SUCH_TABLE',
  'ER_SERVER_SHUTDOWN',
])

/** Framework errors that mean the database or a driver could not serve the request. */
const UNAVAILABLE_NAMES = new Set([
  'ServiceUnavailableError',
  'QueryAbortedError',
  'StatementCancelledError',
  'QueueError',
])

/** SQLite primary result codes of the same failures: busy, locked, I/O, full, can't open. */
const SQLITE_UNAVAILABLE = new Set([5, 6, 10, 13, 14])

/**
 * A `node:sqlite` error for one of those, or for a missing table (the generic code 1, told apart
 * by its fixed message prefix; the message is only classified, never logged or returned).
 */
function isSqliteUnavailable(error: Error): boolean {
  if (codeOf(error) !== 'ERR_SQLITE_ERROR') return false
  const errcode = (error as { readonly errcode?: unknown }).errcode
  if (typeof errcode !== 'number') return false
  if (SQLITE_UNAVAILABLE.has(errcode & 0xff)) return true
  return errcode === 1 && error.message.startsWith('no such table')
}

/**
 * Is `error` a database or driver failure (unreachable, overloaded, a missing table, a queue
 * driver error)? Only these answer `503 workflows_unavailable`; any other unexpected error goes to
 * the framework's `500`, so a bug is never reported as "try again later".
 *
 * @example
 * if (isDatabaseFailure(error)) return problem('workflows_unavailable')
 */
export function isDatabaseFailure(error: unknown): boolean {
  for (const link of chain(error)) {
    if (UNAVAILABLE_NAMES.has(link.name) || isSqliteUnavailable(link)) return true
    const code = codeOf(link)
    if (typeof code !== 'string') continue
    if (SQLSTATE_UNAVAILABLE.test(code) || DRIVER_UNAVAILABLE.has(code)) return true
    if (code.startsWith('SQLITE_IOERR')) return true
  }
  return false
}

/**
 * The name and code of an error, for logs: never its message (a database or app error message can
 * quote data).
 *
 * @example
 * logger.warn('workflows: a step failed', describe(error))
 */
export function describe(error: unknown): { readonly error: string; readonly code?: string } {
  const name = error instanceof Error ? error.name.slice(0, 64) : typeof error
  const raw = error instanceof Error ? (error as { readonly code?: unknown }).code : undefined
  const code = typeof raw === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(raw) ? raw : undefined
  return code === undefined ? { error: name } : { error: name, code }
}
