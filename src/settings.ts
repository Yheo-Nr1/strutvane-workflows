/**
 * `config/workflows.ts`, validated once at boot.
 *
 * Unknown keys are refused (a typo such as `limit` for `limits` must not silently keep a default
 * the app meant to change), and so is every value outside its documented shape: a wrong setup is
 * a boot error that names the setting, never a quiet hole.
 *
 * @module
 */
import { MAX_DURATION_SECONDS, parseDuration } from './duration.ts'
import { WorkflowsError } from './errors.ts'
import { isPlainObject } from './json.ts'

/** The config key (`config/workflows.ts`). */
export const CONFIG_KEY = 'workflows'

/** The default API path. Its last segment starts with `_` so it never meets a resource route. */
export const DEFAULT_PATH = '/api/_workflows'

/** The resolved limits (RFC-0041 §5.7). */
export interface WorkflowLimits {
  readonly maxSteps: number
  readonly maxInputBytes: number
  readonly maxResultBytes: number
  readonly maxContextBytes: number
  /** The longest sleep, deadline or event timeout, in seconds. */
  readonly maxDurationSeconds: number
}

/**
 * The resolved settings.
 *
 * @example
 * resolveSettings({}).limits.maxSteps // 50
 */
export interface WorkflowsSettings {
  readonly path: string
  readonly routes: boolean
  readonly screens: boolean
  /** The queue connection for the advance job (`null`: the app's default). */
  readonly connection: string | null
  readonly queue: string
  readonly tickSchedule: boolean
  readonly tickBatch: number
  readonly requireRejectComment: boolean
  readonly limits: WorkflowLimits
}

/** The defaults, also what an absent config means. */
export const DEFAULT_LIMITS: WorkflowLimits = Object.freeze({
  maxSteps: 50,
  maxInputBytes: 16_384,
  maxResultBytes: 16_384,
  maxContextBytes: 131_072,
  maxDurationSeconds: 365 * 86_400,
})

const KNOWN = ['path', 'routes', 'screens', 'queue', 'tick', 'approvals', 'limits'] as const
const QUEUE_KEYS = ['connection', 'queue'] as const
const TICK_KEYS = ['schedule', 'batch'] as const
const APPROVAL_KEYS = ['requireRejectComment'] as const
const LIMIT_KEYS = [
  'maxSteps',
  'maxInputBytes',
  'maxResultBytes',
  'maxContextBytes',
  'maxDuration',
] as const
const QUEUE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

/**
 * Validate `config/workflows.ts` (or nothing: every value has a default).
 *
 * @throws WorkflowsError `workflows_invalid_config`, naming the setting
 * @example
 * resolveSettings({ queue: { queue: 'workflows' }, limits: { maxSteps: 20 } })
 */
export function resolveSettings(input: unknown): WorkflowsSettings {
  const raw = section(input ?? {}, '(root)', KNOWN)
  const queue = section(raw['queue'] ?? {}, 'queue', QUEUE_KEYS)
  const tick = section(raw['tick'] ?? {}, 'tick', TICK_KEYS)
  const approvals = section(raw['approvals'] ?? {}, 'approvals', APPROVAL_KEYS)
  const limits = section(raw['limits'] ?? {}, 'limits', LIMIT_KEYS)
  const connection = queue['connection']
  if (
    connection !== undefined &&
    connection !== null &&
    !(typeof connection === 'string' && QUEUE_NAME.test(connection))
  )
    throw setting('queue.connection', 'null or a queue connection name from config/queue.ts')
  const queueName = queue['queue'] ?? 'default'
  if (typeof queueName !== 'string' || !QUEUE_NAME.test(queueName))
    throw setting('queue.queue', 'a queue name such as default')
  const maxDuration =
    limits['maxDuration'] === undefined
      ? DEFAULT_LIMITS.maxDurationSeconds
      : parseDuration(limits['maxDuration'], MAX_DURATION_SECONDS)
  if (maxDuration === undefined || maxDuration < 60)
    throw setting('limits.maxDuration', "a duration from '60s' to '3650d', such as '365d'")
  return Object.freeze({
    path: path(raw['path']),
    routes: bool(raw['routes'], 'routes', true),
    screens: bool(raw['screens'], 'screens', true),
    connection: typeof connection === 'string' ? connection : null,
    queue: queueName,
    tickSchedule: bool(tick['schedule'], 'tick.schedule', true),
    tickBatch: int(tick['batch'], 'tick.batch', 100, 1, 1000),
    requireRejectComment: bool(
      approvals['requireRejectComment'],
      'approvals.requireRejectComment',
      true,
    ),
    limits: Object.freeze({
      maxSteps: int(limits['maxSteps'], 'limits.maxSteps', DEFAULT_LIMITS.maxSteps, 1, 200),
      maxInputBytes: int(
        limits['maxInputBytes'],
        'limits.maxInputBytes',
        DEFAULT_LIMITS.maxInputBytes,
        2,
        262_144,
      ),
      maxResultBytes: int(
        limits['maxResultBytes'],
        'limits.maxResultBytes',
        DEFAULT_LIMITS.maxResultBytes,
        4,
        262_144,
      ),
      maxContextBytes: int(
        limits['maxContextBytes'],
        'limits.maxContextBytes',
        DEFAULT_LIMITS.maxContextBytes,
        2,
        1_048_576,
      ),
      maxDurationSeconds: maxDuration,
    }),
  })
}

function section(
  value: unknown,
  name: string,
  keys: readonly string[],
): Readonly<Record<string, unknown>> {
  if (!isPlainObject(value)) throw setting(name, 'an object')
  for (const key of Object.keys(value))
    if (!keys.includes(key)) {
      const where = name === '(root)' ? key.slice(0, 64) : `${name}.${key.slice(0, 64)}`
      throw setting(where, `one of the known settings (${keys.join(', ')})`)
    }
  return value
}

function path(raw: unknown): string {
  if (raw === undefined) return DEFAULT_PATH
  if (typeof raw !== 'string' || !/^(?:\/[A-Za-z0-9_-]{1,50}){1,5}$/.test(raw))
    throw setting('path', `a path such as ${DEFAULT_PATH} (segments of letters, digits, _ and -)`)
  if (!(raw.split('/').at(-1) ?? '').startsWith('_'))
    throw setting(
      'path',
      `a path whose last segment starts with _ (such as ${DEFAULT_PATH}), so it never shadows a resource route`,
    )
  return raw
}

function bool(raw: unknown, name: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback
  if (typeof raw !== 'boolean') throw setting(name, 'true or false')
  return raw
}

function int(raw: unknown, name: string, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max)
    throw setting(name, `a whole number from ${min} to ${max}`)
  return raw
}

function setting(name: string, expected: string): WorkflowsError {
  return new WorkflowsError('workflows_invalid_config', {
    message: `config/workflows.ts: ${name} must be ${expected}.`,
  })
}
