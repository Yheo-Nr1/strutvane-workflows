/**
 * Strict query-string and body parsers. Every parameter and body key has one documented shape;
 * anything else is refused (`400 workflows_invalid_query` for the query, `422` with every issue for
 * a body): an unknown or repeated parameter, a limit out of range, a malformed cursor or filter.
 * A typo must never silently widen a query.
 *
 * @module
 */
import { invalid, issue, WorkflowsError } from '../errors.ts'
import { isPlainObject } from '../json.ts'
import { DEFINITION_NAME, UUID } from '../names.ts'

/** The default and largest page size. */
export const DEFAULT_PAGE_SIZE = 25
export const MAX_PAGE_SIZE = 100

const RUN_STATUSES = [
  'running',
  'sleeping',
  'waiting',
  'completed',
  'failed',
  'cancelled',
  'rejected',
  'stalled',
] as const

/**
 * Parse `?cursor=&limit=` for a history (the cursor is a `seq`).
 *
 * @example
 * parseHistoryQuery(new URLSearchParams('limit=10')) // { before: undefined, limit: 10 }
 */
export function parseHistoryQuery(params: URLSearchParams): {
  readonly before: number | undefined
  readonly limit: number
} {
  const values = single(params, ['cursor', 'limit'])
  const cursor = values.get('cursor')
  if (cursor !== undefined && !/^[1-9][0-9]{0,8}$/.test(cursor))
    bad('cursor must be the nextCursor of a previous page')
  return {
    before: cursor === undefined ? undefined : Number(cursor),
    limit: limitOf(values.get('limit')),
  }
}

/**
 * Parse `?status=&cursor=&limit=` for the approvals inbox (`status`: `pending`, the default,
 * `decided` or `all`).
 *
 * @example
 * parseInboxQuery(new URLSearchParams('status=decided'))
 */
export function parseInboxQuery(params: URLSearchParams): {
  readonly status: 'pending' | 'decided' | 'all'
  readonly cursor: string | undefined
  readonly limit: number
} {
  const values = single(params, ['status', 'cursor', 'limit'])
  const status = values.get('status') ?? 'pending'
  if (status !== 'pending' && status !== 'decided' && status !== 'all')
    bad('status must be pending, decided or all')
  return { status, cursor: uuidCursor(values.get('cursor')), limit: limitOf(values.get('limit')) }
}

/**
 * Parse `?workflow=&status=&cursor=&limit=` for the runs list.
 *
 * @example
 * parseRunsQuery(new URLSearchParams('status=failed'))
 */
export function parseRunsQuery(params: URLSearchParams): {
  readonly workflow: string | undefined
  readonly status: string | undefined
  readonly cursor: string | undefined
  readonly limit: number
} {
  const values = single(params, ['workflow', 'status', 'cursor', 'limit'])
  const workflow = values.get('workflow')
  if (workflow !== undefined && !DEFINITION_NAME.test(workflow))
    bad('workflow must be a workflow name')
  const status = values.get('status')
  if (status !== undefined && !(RUN_STATUSES as readonly string[]).includes(status))
    bad(`status must be one of ${RUN_STATUSES.join(', ')}`)
  return {
    workflow,
    status,
    cursor: uuidCursor(values.get('cursor')),
    limit: limitOf(values.get('limit')),
  }
}

/**
 * Refuse any query string (routes that take none).
 *
 * @example
 * parseNoQuery(new URLSearchParams(''))
 */
export function parseNoQuery(params: URLSearchParams): void {
  single(params, [])
}

/**
 * Check a JSON body against an exact key list: `{}` (or no body) is fine; anything that is not an
 * object, and any other key (`__proto__` included), is refused with every issue.
 *
 * @example
 * const body = parseBody(await ctx.body(), ['comment'])
 */
export function parseBody(
  body: unknown,
  keys: readonly string[],
): Readonly<Record<string, unknown>> {
  if (body === undefined || body === null) return {}
  if (!isPlainObject(body)) throw invalid([issue([], 'invalid_type', {}, 'body')])
  const unknown = Object.keys(body).filter((key) => !keys.includes(key))
  if (unknown.length > 0)
    throw invalid(unknown.slice(0, 20).map((key) => issue([key.slice(0, 64)], 'unknown_key')))
  return body
}

function uuidCursor(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (!UUID.test(value)) bad('cursor must be the nextCursor of a previous page')
  return value
}

function limitOf(value: string | undefined): number {
  if (value === undefined) return DEFAULT_PAGE_SIZE
  if (!/^[1-9][0-9]{0,2}$/.test(value) || Number(value) > MAX_PAGE_SIZE)
    bad(`limit must be a whole number from 1 to ${MAX_PAGE_SIZE}`)
  return Number(value)
}

function single(params: URLSearchParams, allowed: readonly string[]): Map<string, string> {
  const values = new Map<string, string>()
  for (const [key, value] of params) {
    if (!allowed.includes(key))
      bad(
        `unknown parameter (${allowed.length === 0 ? 'this route takes none' : `use ${allowed.join(', ')}`})`,
      )
    if (values.has(key)) bad('each parameter may be given once')
    values.set(key, value)
  }
  return values
}

function bad(message: string): never {
  throw new WorkflowsError('workflows_invalid_query', {
    message: `Invalid query parameter: ${message}.`,
  })
}
