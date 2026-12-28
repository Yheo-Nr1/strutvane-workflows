/**
 * The storage primitives every service shares: the append-only event log that doubles as the
 * compare-and-set, the durable timer index, and small readers for stored values.
 *
 * **Why an event log as the lock?** The ORM has no `UPDATE … WHERE seq = ?` and no row lock
 * (RFC-0041 §11 gap 2). Every change to a run or an approval appends an event with `seq + 1` and
 * saves the row in the same transaction; the unique index `(subject, subject_id, seq)` lets exactly
 * one of two racing writers commit. It works the same on SQLite, PostgreSQL and MySQL, and the log
 * is the audit trail anyway.
 *
 * @module
 */
import { currentTenant } from '@strutvane/framework/database'
import type { JsonValue } from './json.ts'
import { type Row, type RowQuery, workflowModel } from './orm.ts'

/** What an event log entry is about. */
export type Subject = 'run' | 'approval' | 'request'

/** The optional fields of an event. */
export interface EventFields {
  readonly step?: string
  readonly attempt?: number
  readonly data?: JsonValue
  readonly actorId?: string | null
}

/**
 * Append one event. A duplicate `(subject, subjectId, seq)` throws the ORM's unique violation:
 * the caller lost a race.
 *
 * @example
 * await appendEvent('run', run.id, 3, 'step_started', { step: 'pay', attempt: 1 })
 */
export async function appendEvent(
  subject: Subject,
  subjectId: string,
  seq: number,
  kind: string,
  fields: EventFields = {},
): Promise<void> {
  await workflowModel('events').forceCreate({
    subject,
    subject_id: subjectId,
    seq,
    kind,
    step: fields.step ?? null,
    attempt: fields.attempt ?? null,
    data: fields.data ?? null,
    actor_id: fields.actorId ?? null,
  })
}

/**
 * The timer kinds (RFC-0041 §5.6): `wake` is "look at this run again at this time" (a sleep's
 * end, a retry, a lease running out, an event timeout, a lost job); `deadline` is an approval's.
 */
export type TimerKind = 'wake' | 'deadline'

/** The current tenant id, or `null` (no tenancy, or outside a tenant). */
export function tenantNow(): string | null {
  return currentTenant() ?? null
}

/**
 * Create or move the timer `(kind, subjectId)` to `dueAt` (epoch ms), tagged with the current
 * tenant so the sweep can act inside it. Call it in the same transaction as the change it belongs to.
 *
 * @example
 * await setTimer('wake', run.id, now + 60_000)
 */
export async function setTimer(kind: TimerKind, subjectId: string, dueAt: number): Promise<void> {
  const Timers = workflowModel('timers')
  const existing = await ownTimers().where('kind', kind).where('subject_id', subjectId).first()
  if (existing !== undefined) {
    existing['due_at'] = new Date(dueAt)
    await existing.save()
    return
  }
  await Timers.forceCreate({
    tenant_key: tenantNow(),
    kind,
    subject_id: subjectId,
    due_at: new Date(dueAt),
  })
}

/**
 * Remove the timers of a subject (all kinds, or the ones given); returns how many there were.
 * With `dryRun`, only counts.
 *
 * @example
 * await clearTimers(run.id, ['wake'])
 */
export async function clearTimers(
  subjectId: string,
  kinds?: readonly TimerKind[],
  dryRun = false,
): Promise<number> {
  const rows = await ownTimers().where('subject_id', subjectId).get()
  let removed = 0
  for (const row of rows) {
    if (kinds !== undefined && !kinds.includes(row['kind'] as TimerKind)) continue
    removed += 1
    if (!dryRun) await row.delete()
  }
  return removed
}

/**
 * The timer rows of the current tenant (or the tenant-less ones outside a tenant). The index is
 * global, so every write is limited to the caller's own rows: a job or request in one tenant
 * can never move or delete another tenant's timer, whatever id it names.
 */
function ownTimers(): RowQuery {
  const tenant = tenantNow()
  const query = workflowModel('timers').query()
  return tenant === null ? query.whereNull('tenant_key') : query.where('tenant_key', tenant)
}

/**
 * Delete one due timer by its row id: the sweep's clean-up for a timer whose subject is gone or
 * that can't be acted on safely.
 *
 * @example
 * await dropTimer(timer.id)
 */
export async function dropTimer(id: number): Promise<void> {
  const row = await workflowModel('timers').query().find(id)
  if (row !== undefined) await row.delete()
}

/** A due timer, as the sweep sees it. */
export interface DueTimer {
  readonly id: number
  readonly kind: TimerKind
  readonly subjectId: string
  readonly tenantKey: string | null
}

/**
 * The oldest timers due at `now`, at most `limit`. The table is global (ids only), so this works
 * outside any tenant.
 *
 * @example
 * const due = await dueTimers(Date.now(), 100)
 */
export async function dueTimers(now: number, limit: number): Promise<DueTimer[]> {
  const rows = await workflowModel('timers')
    .query()
    .where('due_at', '<=', new Date(now))
    .orderBy('due_at', 'asc')
    .limit(limit)
    .get()
  return rows.map((row) => ({
    id: Number(row['id']),
    kind: row['kind'] as TimerKind,
    subjectId: String(row['subject_id']),
    tenantKey: typeof row['tenant_key'] === 'string' ? row['tenant_key'] : null,
  }))
}

/**
 * Push a timer row forward (the sweep does this after acting, so a lost job is retried a minute
 * later rather than every tick).
 *
 * @example
 * await postponeTimer(timer.id, now + 60_000)
 */
export async function postponeTimer(id: number, dueAt: number): Promise<void> {
  const row = await workflowModel('timers').query().find(id)
  if (row === undefined) return
  row['due_at'] = new Date(dueAt)
  await row.save()
}

/**
 * A stored timestamp as epoch ms (`null` when empty). Accepts a `Date`, an ISO string or a number,
 * since engines and casts differ.
 *
 * @example
 * millis(row['wake_at']) // 1766900000000 | null
 */
export function millis(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

/** A stored timestamp as ISO 8601 (`null` when empty). */
export function iso(value: unknown): string | null {
  const ms = millis(value)
  return ms === null ? null : new Date(ms).toISOString()
}

/** A stored integer (0 when empty). */
export function int(value: unknown): number {
  const n =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(n) ? n : 0
}

/** A stored JSON value: parsed by the ORM's cast, or text from an engine without one. */
export function json(value: unknown): JsonValue {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as JsonValue
    } catch {
      return null
    }
  }
  return (value ?? null) as JsonValue
}

/** A stored text column (`null` when empty). */
export function text(value: unknown): string | null {
  return typeof value === 'string'
    ? value
    : value === null || value === undefined
      ? null
      : String(value)
}

/** The row's id as text. */
export function idOf(row: Row): string {
  return String(row['id'])
}
