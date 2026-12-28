/**
 * `defineStateMachine`: a typed list of states and named transitions over one column of an app
 * model (RFC-0041 §4).
 *
 * The definition is checked when it is built (unknown states, bad names, missing transitions), so
 * a mistake fails at import, never on the first request. Applying a transition is the service's
 * job (`machines.ts`); this module only describes.
 *
 * @module
 */
import type { AuthUser } from '@strutvane/framework'
import type { ApprovalSpec } from './approval-spec.ts'
import { definitionError } from './errors.ts'
import { isPlainObject } from './json.ts'
import { abilityFor, COLUMN_NAME, DEFINITION_NAME, STATE_NAME, TRANSITION_NAME } from './names.ts'
import type { ModelClassLike } from './orm.ts'

/** What guards and hooks receive. */
export interface TransitionContext<TRecord> {
  /** The record, loaded through the app's model class in the caller's tenant. */
  readonly record: TRecord
  readonly machine: string
  readonly transition: string
  readonly from: string
  readonly to: string
  /** Who asked (for an approved transition: the approver); `null` for a trusted system call. */
  readonly actor: AuthUser | null
  readonly reason: string | null
}

/** A guard: only a literal `true` lets the transition happen; a throw blocks it. */
export type TransitionGuard<TRecord> = (
  ctx: TransitionContext<TRecord>,
) => boolean | Promise<boolean>

/** A hook: `before` runs in the transaction (a throw aborts), `after` after commit. */
export type TransitionHook<TRecord> = (ctx: TransitionContext<TRecord>) => void | Promise<void>

/**
 * One transition as written.
 *
 * @example
 * const pay: TransitionSpec<'approved' | 'paid', Invoice> = { from: 'approved', to: 'paid', guard: ({ record }) => record.total > 0 }
 */
export interface TransitionSpec<TState extends string, TRecord> {
  readonly from: TState | readonly TState[]
  readonly to: TState
  readonly guard?: TransitionGuard<TRecord>
  /** Must the caller give a reason (at most 500 characters)? Default `'optional'`. */
  readonly reason?: 'required' | 'optional'
  /** The transition happens only once this approval is granted (RFC-0041 §4.3). */
  readonly approval?: ApprovalSpec | ((ctx: TransitionContext<TRecord>) => ApprovalSpec)
  /** A short label for UIs (default: the name). */
  readonly label?: string
}

/** An app model class whose instances are `TRecord`. */
export interface MachineModel<TRecord> extends ModelClassLike {
  readonly prototype: TRecord & object
}

/**
 * The definition `defineStateMachine` takes.
 *
 * @example
 * const config: StateMachineConfig<'draft' | 'sent', 'send', Invoice> = { name: 'invoice-status', model: Invoice, column: 'status', states: ['draft', 'sent'], transitions: { send: { from: 'draft', to: 'sent' } } }
 */
export interface StateMachineConfig<TState extends string, TName extends string, TRecord> {
  /** `^[a-z][a-z0-9-]{0,62}$`, unique in the app; part of the URL. */
  readonly name: string
  readonly model: MachineModel<TRecord>
  /** The state column (a string column of the model's table). */
  readonly column: string
  readonly states: readonly TState[]
  readonly initial?: NoInfer<TState>
  readonly transitions: { readonly [K in TName]: TransitionSpec<NoInfer<TState>, TRecord> }
  readonly before?: { readonly [K in NoInfer<TName>]?: TransitionHook<TRecord> }
  readonly after?: { readonly [K in NoInfer<TName>]?: TransitionHook<TRecord> }
}

/** One transition, resolved. */
export interface ResolvedTransition<TRecord> {
  readonly name: string
  /** The policy ability (`transitionSubmit`). */
  readonly ability: string
  readonly from: ReadonlySet<string>
  readonly to: string
  readonly guard: TransitionGuard<TRecord> | undefined
  readonly reasonRequired: boolean
  readonly approval: TransitionSpec<string, TRecord>['approval']
  readonly label: string
  readonly before: TransitionHook<TRecord> | undefined
  readonly after: TransitionHook<TRecord> | undefined
}

/**
 * A checked state machine.
 *
 * @example
 * InvoiceStatus.transitions.get('submit')?.to // 'submitted'
 */
export interface StateMachine<
  TState extends string = string,
  TName extends string = string,
  TRecord = unknown,
> {
  readonly kind: 'machine'
  readonly name: string
  readonly model: ModelClassLike
  readonly table: string
  readonly column: string
  readonly states: readonly TState[]
  readonly initial: TState | undefined
  readonly transitions: ReadonlyMap<TName, ResolvedTransition<TRecord>>
}

/** The most states and the most transitions one machine has. */
export const MAX_STATES = 50
export const MAX_TRANSITIONS = 100

/**
 * Define a state machine (see the module docs).
 *
 * @throws WorkflowsError `workflows_invalid_definition`, naming what is wrong
 * @example
 * export const InvoiceStatus = defineStateMachine({
 *   name: 'invoice-status',
 *   model: Invoice,
 *   column: 'status',
 *   states: ['draft', 'submitted', 'paid'],
 *   transitions: {
 *     submit: { from: 'draft', to: 'submitted' },
 *     pay: { from: 'submitted', to: 'paid', guard: ({ record }) => Number(record.total) > 0 },
 *   },
 * })
 */
export function defineStateMachine<const TState extends string, TName extends string, TRecord>(
  config: StateMachineConfig<TState, TName, TRecord>,
): StateMachine<TState, TName, TRecord> {
  const name = typeof config.name === 'string' ? config.name : ''
  if (!DEFINITION_NAME.test(name))
    throw definitionError('A state machine name must match ^[a-z][a-z0-9-]{0,62}$.')
  const where = `State machine ${name}`
  const model: unknown = config.model
  if (typeof model !== 'function' || typeof (model as { table?: unknown }).table !== 'string')
    throw definitionError(
      `${where}: model must be the app's model class (class Invoice extends Model('invoices')).`,
    )
  if (!COLUMN_NAME.test(String(config.column)))
    throw definitionError(`${where}: column must be a column name.`)
  const states = [...(Array.isArray(config.states) ? config.states : [])]
  if (states.length === 0 || states.length > MAX_STATES)
    throw definitionError(`${where}: give 1–${MAX_STATES} states.`)
  const known = new Set<string>()
  for (const state of states) {
    if (typeof state !== 'string' || !STATE_NAME.test(state))
      throw definitionError(`${where}: a state name must match ^[a-z][a-z0-9_-]{0,62}$.`)
    if (known.has(state)) throw definitionError(`${where}: state ${state} is listed twice.`)
    known.add(state)
  }
  if (config.initial !== undefined && !known.has(config.initial))
    throw definitionError(`${where}: initial is not one of the states.`)
  if (!isPlainObject(config.transitions))
    throw definitionError(`${where}: transitions must be an object.`)
  const names = Object.keys(config.transitions)
  if (names.length === 0 || names.length > MAX_TRANSITIONS)
    throw definitionError(`${where}: give 1–${MAX_TRANSITIONS} transitions.`)
  const hooks = (raw: unknown, kind: string): Readonly<Record<string, unknown>> => {
    if (raw === undefined) return {}
    if (!isPlainObject(raw))
      throw definitionError(`${where}: ${kind} must be an object of hooks by transition.`)
    for (const [key, hook] of Object.entries(raw))
      if (!names.includes(key) || typeof hook !== 'function')
        throw definitionError(
          `${where}: ${kind}.${key.slice(0, 40)} must be a function for a declared transition.`,
        )
    return raw
  }
  const before = hooks(config.before, 'before')
  const after = hooks(config.after, 'after')
  const transitions = new Map<string, ResolvedTransition<TRecord>>()
  for (const transitionName of names) {
    if (!TRANSITION_NAME.test(transitionName))
      throw definitionError(
        `${where}: a transition name must match ^[a-z][a-zA-Z0-9]{0,62}$ (it becomes a policy ability).`,
      )
    const spec = (config.transitions as Readonly<Record<string, TransitionSpec<string, TRecord>>>)[
      transitionName
    ]
    const at = `${where}: transition ${transitionName}`
    if (!isPlainObject(spec)) throw definitionError(`${at} must be an object with from and to.`)
    for (const key of Object.keys(spec))
      if (!['from', 'to', 'guard', 'reason', 'approval', 'label'].includes(key))
        throw definitionError(`${at} has an unknown key (${key.slice(0, 40)}).`)
    const from =
      typeof spec.from === 'string' ? [spec.from] : Array.isArray(spec.from) ? [...spec.from] : []
    if (from.length === 0 || !from.every((state) => known.has(state)))
      throw definitionError(`${at}: from names an unknown state.`)
    if (!known.has(spec.to)) throw definitionError(`${at}: to names an unknown state.`)
    if (spec.guard !== undefined && typeof spec.guard !== 'function')
      throw definitionError(`${at}: guard must be a function.`)
    if (spec.reason !== undefined && spec.reason !== 'required' && spec.reason !== 'optional')
      throw definitionError(`${at}: reason must be 'required' or 'optional'.`)
    if (
      spec.approval !== undefined &&
      typeof spec.approval !== 'function' &&
      !isPlainObject(spec.approval)
    )
      throw definitionError(`${at}: approval must be an approval spec or a function returning one.`)
    if (
      spec.label !== undefined &&
      (typeof spec.label !== 'string' || spec.label.length === 0 || spec.label.length > 80)
    )
      throw definitionError(`${at}: label must be 1–80 characters.`)
    transitions.set(
      transitionName,
      Object.freeze({
        name: transitionName,
        ability: abilityFor(transitionName),
        from: new Set(from),
        to: spec.to,
        guard: spec.guard,
        reasonRequired: spec.reason === 'required',
        approval: spec.approval,
        label: spec.label ?? transitionName,
        before: before[transitionName] as TransitionHook<TRecord> | undefined,
        after: after[transitionName] as TransitionHook<TRecord> | undefined,
      }),
    )
  }
  return Object.freeze({
    kind: 'machine' as const,
    name,
    model: config.model,
    table: config.model.table,
    column: config.column,
    states: Object.freeze(states),
    initial: config.initial,
    transitions: transitions as unknown as ReadonlyMap<TName, ResolvedTransition<TRecord>>,
  })
}
