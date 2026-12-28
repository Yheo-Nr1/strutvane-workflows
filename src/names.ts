/**
 * Table names and the name patterns every definition, URL segment and stored value is checked
 * against. One module, so the definitions, the HTTP parsers and the tests agree on one rule each.
 *
 * @module
 */

/** The package's tables (RFC-0041 §6). */
export const TABLES: {
  readonly runs: 'workflow_runs'
  readonly events: 'workflow_events'
  readonly approvals: 'workflow_approvals'
  readonly transitions: 'workflow_transitions'
  readonly timers: 'workflow_timers'
} = Object.freeze({
  runs: 'workflow_runs',
  events: 'workflow_events',
  approvals: 'workflow_approvals',
  transitions: 'workflow_transitions',
  timers: 'workflow_timers',
} as const)

/** A machine or workflow name: lowercase words joined by `-` (it appears in URLs). */
export const DEFINITION_NAME: RegExp = /^[a-z][a-z0-9-]{0,62}$/

/** A state name. */
export const STATE_NAME: RegExp = /^[a-z][a-z0-9_-]{0,62}$/

/**
 * A transition name: lowerCamelCase letters and digits, because it becomes a policy ability
 * (`submit` → `transitionSubmit`, `markPaid` → `transitionMarkPaid`).
 */
export const TRANSITION_NAME: RegExp = /^[a-z][a-zA-Z0-9]{0,62}$/

/** A step name (also the key of its result in `results`). */
export const STEP_NAME: RegExp = /^[a-z][a-z0-9_-]{0,62}$/

/** An event name for `waitForEvent` and `signal`: dotted lowercase words (`receipt.uploaded`). */
export const EVENT_NAME: RegExp = /^[a-z][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)*$/

/** The longest event name. */
export const MAX_EVENT_NAME = 100

/** A role name in an approval's assignees. */
export const ROLE_NAME: RegExp = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

/** A user id in an approval's assignees, or an actor id as stored (text, at most 64). */
export const USER_ID: RegExp = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,63}$/

/** A column name (the state column of a machine). */
export const COLUMN_NAME: RegExp = /^[a-z][a-z0-9_]{0,62}$/

/** A canonical UUID (runs and approvals use UUIDv7 ids). */
export const UUID: RegExp = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A record id in a URL: an integer or a UUID (stored as text, at most 64 characters). */
export const RECORD_ID: RegExp =
  /^(?:[1-9][0-9]{0,17}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/

/**
 * The policy ability for a transition: `transition` + the name with its first letter upper-cased.
 *
 * @example
 * abilityFor('submit') // 'transitionSubmit'
 */
export function abilityFor(transition: string): string {
  return `transition${transition.charAt(0).toUpperCase()}${transition.slice(1)}`
}

/** The policy target for runs (`app/policies/workflow-run.policy.ts`). */
export const RUN_TARGET: { readonly name: 'WorkflowRun' } = Object.freeze({ name: 'WorkflowRun' })
