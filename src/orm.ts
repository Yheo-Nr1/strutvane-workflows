/**
 * The one bridge from the framework's ORM to the narrow shapes this package uses.
 *
 * **Why a bridge?** `Model(table)` is typed against the app's generated `TableRegistry`, which a
 * package can't see (and must not augment: the app's own generated types declare these tables too,
 * and two declarations would conflict). So the package calls `Model` through this one audited cast
 * and describes only the members it calls (RFC-0041 §11 gap 8; RFC-0029's `packageModel()` will
 * replace it). At runtime it is the real ORM: tenant scope, row-level security on PostgreSQL,
 * casts (JSON columns, timestamps as `Date`), generated UUIDv7 keys, the current app's connection.
 *
 * @module
 */
import { Model } from '@strutvane/framework/database'
import { TABLES } from './names.ts'

/** A stored row as a model instance: its columns as properties, plus the members we call. */
export interface Row {
  [column: string]: unknown
  save(): Promise<unknown>
  delete(): Promise<void>
}

/** The comparison operators this package uses. */
export type Operator = '=' | '<' | '<=' | '>' | '>=' | '!='

/**
 * The query-builder members this package uses.
 *
 * @example
 * await runs().query().where('status', 'running').orderBy('id', 'desc').limit(10).get()
 */
export interface RowQuery {
  where(column: string, value: unknown): RowQuery
  where(column: string, operator: Operator, value: unknown): RowQuery
  whereIn(column: string, values: readonly unknown[]): RowQuery
  whereNull(column: string): RowQuery
  whereNotNull(column: string): RowQuery
  orderBy(column: string, direction: 'asc' | 'desc'): RowQuery
  limit(count: number): RowQuery
  get(): Promise<Row[]>
  first(): Promise<Row | undefined>
  find(key: unknown): Promise<Row | undefined>
  count(): Promise<number>
}

/**
 * The model-class members this package uses.
 *
 * @example
 * await events().forceCreate({ subject: 'run', subject_id: id, seq: 1, kind: 'started' })
 */
export interface RowModel {
  readonly table: string
  query(): RowQuery
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<Row>
  transaction<T>(work: () => Promise<T>): Promise<T>
  /** The connection the model's queries use. */
  connection(): unknown
}

/**
 * An app's model class (`Invoice`, a class from `Model('invoices')`), as far as a state machine
 * needs it: its table, its class name (the policy's name), and the ORM statics behind it.
 *
 * @example
 * const model: ModelClassLike = Invoice
 */
export interface ModelClassLike {
  readonly table: string
  readonly name: string
  readonly prototype: object
}

type UntypedModel = (table: string, options?: Readonly<Record<string, unknown>>) => RowModel

const untyped = Model as unknown as UntypedModel

/**
 * A model class for one of this package's tables.
 *
 * @example
 * const Run = workflowModel('runs')
 */
export function workflowModel(table: keyof typeof TABLES): RowModel {
  return untyped(TABLES[table])
}

/**
 * The app's own model class, seen through {@link RowModel}: the real class, so its global scopes,
 * casts and connection apply when the record is loaded and saved.
 *
 * @example
 * const record = await appModel(Invoice).query().find(42)
 */
export function appModel(model: ModelClassLike): RowModel {
  return model as unknown as RowModel
}

/**
 * Is `table` in the app's schema (its migration has run)? Used for the boot warning only.
 *
 * @example
 * if (!tableKnown('runs')) logger.warn('…run node strut migrate')
 */
export function tableKnown(table: keyof typeof TABLES): boolean {
  try {
    ;(untyped(TABLES[table]) as unknown as { info(): unknown }).info()
    return true
  } catch {
    return false
  }
}

/**
 * Are all of this package's tables in the app's schema (read from the schema snapshot, no query)?
 *
 * @example
 * if (!tablesKnown()) return problem('workflows_unavailable')
 */
export function tablesKnown(): boolean {
  return (Object.keys(TABLES) as (keyof typeof TABLES)[]).every((table) => tableKnown(table))
}
