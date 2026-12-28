/**
 * Checks a state machine's model against the app's schema (RFC-0041 §4.2): the state column must
 * exist, must not be mass-assignable and must default to a valid state; records must be keyed by
 * `id`; the model must share the workflow tables' connection; and in a tenancy app its table must
 * be tenant-scoped.
 *
 * Why:
 * - a state column the generated CRUD API may write (`fillable`) lets anyone with `update` set
 *   any state with `PATCH /api/invoices/42 {"status":"approved"}`, skipping the transition's
 *   policy, guard, approval and history;
 * - a record created through that API can't set the column, so its database default is the state
 *   every new record starts in: it must be `initial` (when given), and one of `states`;
 * - history rows are keyed by the record's `id`: a model keyed by another column would put every
 *   record's history under one key;
 * - under tenancy, history and its compare-and-set are per tenant: on a global table two tenants
 *   would share one record's `seq` while each saw only its own history rows.
 */

import { definitionError } from './errors.ts'
import type { StateMachine } from './machine.ts'
import { workflowModel } from './orm.ts'

interface FieldInfo {
  readonly name: string
  readonly fillable: boolean
}

interface ModelMetadata {
  readonly primaryKey: string
  readonly fields: readonly FieldInfo[]
}

/** What the schema says about one column (the framework's `ColumnDef`, the members we read). */
interface ColumnInfo {
  readonly default?: unknown
  readonly tenant?: unknown
}

/** The table's columns from `Model.info()`, or `undefined` when it can't be read. */
function columnsOf(model: object): ReadonlyMap<string, ColumnInfo> | undefined {
  const read = (model as { readonly info?: unknown }).info
  if (typeof read !== 'function') return undefined
  try {
    const columns = ((read as () => unknown).call(model) as { readonly columns?: unknown }).columns
    return columns instanceof Map ? (columns as ReadonlyMap<string, ColumnInfo>) : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether `model` uses the same connection as this package's tables (a transition writes the
 * record and its history in one transaction). `true` when it can't be told (no app scope yet).
 */
function sameConnection(model: object): boolean {
  const read = (model as { readonly connection?: unknown }).connection
  if (typeof read !== 'function') return true
  try {
    return (read as () => unknown).call(model) === workflowModel('transitions').connection()
  } catch {
    return true
  }
}

/** The model's resource metadata, or `undefined` when the schema isn't known yet. */
function metadataOf(model: object): ModelMetadata | undefined {
  const read = (model as { readonly metadata?: unknown }).metadata
  if (typeof read !== 'function') return undefined
  try {
    const meta = (read as () => unknown).call(model)
    if (typeof meta !== 'object' || meta === null) return undefined
    const { primaryKey, fields } = meta as { primaryKey?: unknown; fields?: unknown }
    if (typeof primaryKey !== 'string' || !Array.isArray(fields)) return undefined
    return { primaryKey, fields: fields as FieldInfo[] }
  } catch {
    // Not in the schema (yet): checked again before the first transition.
    return undefined
  }
}

/**
 * Check `machine`'s model. With `required`, a model whose schema can't be read is refused too
 * (fail closed before a transition); without it (at `register()`, which may run before the
 * schema is loaded), the check waits.
 *
 * @returns whether the check ran
 * @throws WorkflowsError `workflows_invalid_definition`, saying how to fix the model
 * @example
 * checkMachineModel(InvoiceStatus, true, false)
 */
export function checkMachineModel(
  machine: StateMachine<string, string, unknown>,
  required: boolean,
  tenancy: boolean,
): boolean {
  const where = `State machine ${machine.name}`
  const meta = metadataOf(machine.model)
  const columns = columnsOf(machine.model)
  if (meta === undefined || columns === undefined) {
    if (required)
      throw definitionError(
        `${where}: the model ${machine.model.name} can't be read: ${machine.table} is not in the schema, or has no id column (t.id() or t.uuid('id').primary()). Run node strut migrate.`,
      )
    return false
  }
  if (meta.primaryKey !== 'id')
    throw definitionError(
      `${where}: ${machine.table} must be keyed by an id column (t.id() or t.uuid('id').primary()); its key is ${meta.primaryKey}.`,
    )
  const field = meta.fields.find((candidate) => candidate.name === machine.column)
  if (field === undefined)
    throw definitionError(`${where}: ${machine.table} has no column ${machine.column}.`)
  if (!sameConnection(machine.model))
    throw definitionError(
      `${where}: ${machine.model.name} uses another database connection than the workflow tables, so a transition and its history row could not commit together. Keep the model on the default connection.`,
    )
  if (field.fillable)
    throw definitionError(
      `${where}: ${machine.table}.${machine.column} is fillable, so the generated CRUD API could set any state and skip every transition rule. Remove ${machine.column} from fillable in the ${machine.model.name} model.`,
    )
  if (tenancy && ![...columns.values()].some((column) => column.tenant === true))
    throw definitionError(
      `${where}: the app has tenancy but ${machine.table} is not tenant-scoped (no t.tenant() column). State machines on global tables are not supported in 0.1: history and its compare-and-set are kept per tenant.`,
    )
  const fallback = columns.get(machine.column)?.default
  const wanted = machine.initial ?? undefined
  const valid =
    typeof fallback === 'string' &&
    machine.states.includes(fallback) &&
    (wanted === undefined || fallback === wanted)
  if (!valid)
    throw definitionError(
      `${where}: ${machine.table}.${machine.column} must default to ${wanted === undefined ? 'one of its states' : `its initial state "${wanted}"`} in the migration (.default('${wanted ?? machine.states[0] ?? ''}')), so a record created through the API starts in a valid state.`,
    )
  return true
}
