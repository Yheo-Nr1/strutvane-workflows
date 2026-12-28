/**
 * Checks a state machine's model against the app's schema (RFC-0041 §4.2): the state column must
 * exist and must not be mass-assignable, and records must be keyed by `id`.
 *
 * Why: a state column the generated CRUD API may write (`fillable`) lets anyone with `update`
 * set any state with `PATCH /api/invoices/42 {"status":"approved"}`, skipping the transition's
 * policy, guard, approval and history. And history rows are keyed by the record's `id`: a model
 * keyed by another column would put every record's history under one key.
 */

import { definitionError } from './errors.ts'
import type { StateMachine } from './machine.ts'
import { packageModel } from './orm.ts'

interface FieldInfo {
  readonly name: string
  readonly fillable: boolean
}

interface ModelMetadata {
  readonly primaryKey: string
  readonly fields: readonly FieldInfo[]
}

/**
 * Whether `model` uses the same connection as this package's tables (a transition writes the
 * record and its history in one transaction). `true` when it can't be told (no app scope yet).
 */
function sameConnection(model: object): boolean {
  const read = (model as { readonly connection?: unknown }).connection
  if (typeof read !== 'function') return true
  try {
    return (read as () => unknown).call(model) === packageModel('transitions').connection()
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
 * checkMachineModel(InvoiceStatus, true)
 */
export function checkMachineModel(
  machine: StateMachine<string, string, unknown>,
  required: boolean,
): boolean {
  const where = `State machine ${machine.name}`
  const meta = metadataOf(machine.model)
  if (meta === undefined) {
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
  return true
}
