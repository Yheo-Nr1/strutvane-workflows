/**
 * What an approval asks for (RFC-0041 §5.3): a title, who may decide (users and/or roles), an
 * optional deadline and one escalation. Written in a workflow step or a transition, checked here
 * once, so a bad spec fails where it is written and never reaches the database half-valid.
 *
 * @module
 */
import { type Duration, parseDuration } from './duration.ts'
import { definitionError } from './errors.ts'
import { isPlainObject } from './json.ts'
import { ROLE_NAME, USER_ID } from './names.ts'
import { cleanText, sanitizeText } from './text.ts'

/** Who may decide. At least one user or role. */
export interface Assignees {
  readonly users?: readonly (string | number)[]
  readonly roles?: readonly string[]
}

/**
 * An approval as written in a definition.
 *
 * @example
 * const spec: ApprovalSpec = { title: 'Expense 42', assignees: { roles: ['manager'] }, deadline: '2d', escalate: { to: { roles: ['director'] }, deadline: '1d' } }
 */
export interface ApprovalSpec {
  /** 1–200 characters, plain text (shown to approvers). */
  readonly title: string
  readonly assignees: Assignees
  /** Without one, the approval waits until decided or cancelled. */
  readonly deadline?: Duration
  /** Used once, at the first deadline: the assignees become these, with a new deadline. */
  readonly escalate?: { readonly to: Assignees; readonly deadline?: Duration }
  /** May the requester decide their own request? Default `false` (separation of duties). */
  readonly allowSelfApproval?: boolean
}

/** The resolved assignees: ids and role names as stored (text). */
export interface ResolvedAssignees {
  readonly users: readonly string[]
  readonly roles: readonly string[]
}

/**
 * An approval spec, checked and resolved.
 *
 * @example
 * resolveApproval({ title: 'Pay', assignees: { users: [7] } }, 86_400).assignees.users // ['7']
 */
export interface ResolvedApproval {
  readonly title: string
  readonly assignees: ResolvedAssignees
  readonly deadlineSeconds: number | null
  readonly escalation: {
    readonly assignees: ResolvedAssignees
    readonly deadlineSeconds: number | null
  } | null
  readonly allowSelf: boolean
}

/** The most users and the most roles one approval names. */
export const MAX_ASSIGNEES = 50

/** The longest approval title. */
export const MAX_TITLE = 200

const SPEC_KEYS = ['title', 'assignees', 'deadline', 'escalate', 'allowSelfApproval']
const ESCALATE_KEYS = ['to', 'deadline']

/**
 * Check and resolve an approval spec. Durations are capped by `maxDurationSeconds`.
 *
 * @throws WorkflowsError `workflows_invalid_definition`, naming what is wrong
 * @example
 * resolveApproval({ title: 'Expense', assignees: { roles: ['manager'] }, deadline: '2d' }, 365 * 86_400)
 */
export function resolveApproval(
  spec: unknown,
  maxDurationSeconds: number,
  options: { readonly dynamic?: boolean } = {},
): ResolvedApproval {
  if (!isPlainObject(spec))
    throw definitionError('An approval must be an object with a title and assignees.')
  for (const key of Object.keys(spec))
    if (!SPEC_KEYS.includes(key))
      throw definitionError(`An approval has an unknown key (${key.slice(0, 40)}).`)
  // A title built at run time (from a record or a run's input) is made safe instead of refused,
  // so data a user controls can't make the transition or run fail; a fixed title is refused.
  const dynamic = options.dynamic === true ? sanitizeText(spec['title'], MAX_TITLE) : undefined
  const title =
    dynamic !== undefined
      ? { ok: true as const, text: dynamic }
      : cleanText(spec['title'], MAX_TITLE)
  if (!title.ok)
    throw definitionError(
      `An approval title must be 1–${MAX_TITLE} characters of plain text (${title.problem}).`,
    )
  const allowSelf = spec['allowSelfApproval'] ?? false
  if (typeof allowSelf !== 'boolean')
    throw definitionError('allowSelfApproval must be true or false.')
  let escalation: ResolvedApproval['escalation'] = null
  if (spec['escalate'] !== undefined) {
    const raw = spec['escalate']
    if (!isPlainObject(raw))
      throw definitionError('escalate must be an object such as { to: { roles: [...] } }.')
    for (const key of Object.keys(raw))
      if (!ESCALATE_KEYS.includes(key))
        throw definitionError(`escalate has an unknown key (${key.slice(0, 40)}).`)
    escalation = {
      assignees: assignees(raw['to'], 'escalate.to'),
      deadlineSeconds: duration(raw['deadline'], 'escalate.deadline', maxDurationSeconds),
    }
  }
  const deadlineSeconds = duration(spec['deadline'], 'deadline', maxDurationSeconds)
  if (escalation !== null && deadlineSeconds === null)
    throw definitionError(
      'An approval with escalate needs a deadline (the escalation happens at it).',
    )
  return Object.freeze({
    title: title.text,
    assignees: assignees(spec['assignees'], 'assignees'),
    deadlineSeconds,
    escalation,
    allowSelf,
  })
}

function assignees(raw: unknown, name: string): ResolvedAssignees {
  if (!isPlainObject(raw))
    throw definitionError(`${name} must be an object such as { roles: ['manager'] }.`)
  for (const key of Object.keys(raw))
    if (key !== 'users' && key !== 'roles')
      throw definitionError(`${name} has an unknown key (${key.slice(0, 40)}).`)
  const users = list(raw['users'], `${name}.users`, (item) =>
    typeof item === 'number' && Number.isSafeInteger(item) && item >= 0
      ? String(item)
      : typeof item === 'string' && USER_ID.test(item)
        ? item
        : undefined,
  )
  const roles = list(raw['roles'], `${name}.roles`, (item) =>
    typeof item === 'string' && ROLE_NAME.test(item) ? item : undefined,
  )
  if (users.length === 0 && roles.length === 0)
    throw definitionError(`${name} must name at least one user or role.`)
  return Object.freeze({ users, roles })
}

function list(
  raw: unknown,
  name: string,
  read: (item: unknown) => string | undefined,
): readonly string[] {
  if (raw === undefined) return Object.freeze([])
  if (!Array.isArray(raw) || raw.length > MAX_ASSIGNEES)
    throw definitionError(`${name} must be a list of at most ${MAX_ASSIGNEES} entries.`)
  const out = new Set<string>()
  for (const item of raw as unknown[]) {
    const value = read(item)
    if (value === undefined)
      throw definitionError(`${name} has an entry that is not a valid id or role name.`)
    out.add(value)
  }
  return Object.freeze([...out])
}

function duration(raw: unknown, name: string, max: number): number | null {
  if (raw === undefined) return null
  const seconds = parseDuration(raw, max)
  if (seconds === undefined || seconds < 1)
    throw definitionError(
      `${name} must be a duration from 1 second up to the configured limit, such as '2d'.`,
    )
  return seconds
}
