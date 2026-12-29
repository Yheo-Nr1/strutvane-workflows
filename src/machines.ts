/**
 * Applying state-machine transitions (RFC-0041 §4.2–4.3).
 *
 * The order of checks is fixed and fails closed: `view` on the record (else 404, the same as a
 * missing record), `transition<Name>` (else 403), the current state in `from` (else 409), the
 * reason, the guard returning a literal `true` (else 409).
 *
 * **Which class and policy:** with the framework's model catalog bound (0.6+), the machine's
 * class must be the one the catalog names for its table, and `view` / `transition<Name>` are
 * asked of the catalog's policy (the one the app's own API serves the table under); an unknown,
 * ambiguous or admin-only table, or another class, answers 404 and is logged once. On 0.5.8 the
 * definition's class is used with its policy by class name.
 *
 * **The compare-and-set:** a transition is one transaction that reads the record's last history
 * `seq` **before** loading the record, so under PostgreSQL's READ COMMITTED the record it then
 * loads reflects every transition committed up to that `seq`. It inserts the history row with
 * that `seq + 1`: the unique `(machine, record_id, seq)` lets one of two racing transitions
 * commit; the other, and a deadlock or serialization failure, answers `workflows_state_conflict`.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import type { AuthUser, Policy } from '@strutvane/framework'
import { afterCommit } from '@strutvane/framework/database'
import { type ResolvedApproval, resolveApproval } from './approval-spec.ts'
import type { ApprovalService, ApprovalView } from './approvals.ts'
import { viewOf as approvalView } from './approvals.ts'
import type { Deps } from './deps.ts'
import {
  describe,
  invalid,
  isConcurrencyFailure,
  issue,
  isUniqueViolation,
  WorkflowsError,
} from './errors.ts'
import type { ResolvedTransition, StateMachine, TransitionContext } from './machine.ts'
import { checkMachineModel } from './model-check.ts'
import { RECORD_ID } from './names.ts'
import { appModel, type Row, workflowModel } from './orm.ts'
import { actorOf, mayRecord, mayUnder } from './policy.ts'
import { appendEvent, idOf, int, iso, tenantNow, text } from './store.ts'
import { cleanText } from './text.ts'

/** The longest transition reason. */
export const MAX_REASON = 500

/**
 * One history entry as the API shows it.
 *
 * @example
 * entry.to // 'submitted'
 */
export interface HistoryEntry {
  readonly seq: number
  readonly transition: string
  readonly from: string
  readonly to: string
  readonly actorId: string | null
  readonly reason: string | null
  readonly approvalId: string | null
  readonly at: string | null
}

/** A transition an actor may take now. */
export interface AvailableTransition {
  readonly name: string
  readonly to: string
  readonly label: string
  readonly needsReason: boolean
  readonly needsApproval: boolean
}

/** Options of {@link MachineService.transition}. */
export type TransitionOptions =
  | { readonly actor: AuthUser | null; readonly reason?: string; readonly trusted?: false }
  | { readonly actor: null; readonly trusted: true; readonly reason?: string }

/**
 * Who answers `view` and `transition<Name>` for a machine's records: the catalog's policy
 * (framework 0.6+), `null` for the class-name lookup (0.5.8), or `'refused'` when the catalog
 * doesn't name the machine's class for its table (every check then denies).
 */
type Authority = { readonly policy: Policy<unknown> } | null | 'refused'

/** What a transition request did. */
export type TransitionResult =
  | { readonly kind: 'applied'; readonly state: string; readonly entry: HistoryEntry }
  | { readonly kind: 'approval'; readonly approval: ApprovalView }

/**
 * The machine service.
 *
 * @example
 * await machines.transition(InvoiceStatus, 42, 'submit', { actor: user })
 */
export class MachineService {
  readonly #deps: Deps
  readonly #approvals: () => ApprovalService
  readonly #modelsChecked = new WeakSet<object>()
  readonly #catalogWarned = new Set<string>()
  readonly #catalogFailed = new Set<string>()

  constructor(deps: Deps, approvals: () => ApprovalService) {
    this.#deps = deps
    this.#approvals = approvals
  }

  /**
   * Load a record of `machine` by id, in the current tenant, through the app's model class.
   * `undefined` for a malformed id or a missing record.
   *
   * @example
   * const invoice = await machines.load(InvoiceStatus, '42')
   */
  async load(
    machine: StateMachine<string, string, unknown>,
    id: unknown,
  ): Promise<Row | undefined> {
    this.#checked(machine)
    const key = recordKey(id)
    if (key === undefined) return undefined
    const record = await appModel(machine.model).query().find(key)
    // History is keyed by `id` (checked against the schema): a record without one is refused,
    // never stored under "undefined".
    return record !== undefined && recordKey(record['id']) !== undefined ? record : undefined
  }

  /** Check the machine's model once (fail closed: before its first use). */
  #checked(machine: StateMachine<string, string, unknown>): void {
    if (this.#modelsChecked.has(machine)) return
    checkMachineModel(machine, true, this.#deps.tenancy())
    this.#modelsChecked.add(machine)
  }

  /**
   * The policy that decides for `machine`'s records (see the module docs). Asked at first use, not
   * at boot: the catalog can't be read before the kernel boots.
   */
  async #authority(machine: StateMachine<string, string, unknown>): Promise<Authority> {
    const catalog = this.#deps.catalog()
    if (catalog === 'absent') return null
    if (catalog === 'unbound') {
      this.#warnOnce(this.#catalogFailed, `${machine.name}:unbound`, () =>
        this.#deps.logger.warn('workflows: the framework has a model catalog but none is bound', {
          machine: machine.name,
          hint: 'Boot the app through the v2 Application, which binds ModelCatalogToken.',
        }),
      )
      return 'refused'
    }
    let entry: Awaited<ReturnType<typeof catalog.forTable>>
    try {
      entry = await catalog.forTable(machine.table)
    } catch (error) {
      // Fail closed, and ask again next time (a build failure isn't kept by the framework either);
      // logged once per machine and error, so a lasting failure doesn't flood the log.
      const described = describe(error)
      this.#warnOnce(
        this.#catalogFailed,
        `${machine.name}:${described.error}:${described.code ?? ''}`,
        () =>
          this.#deps.logger.warn('workflows: the model catalog could not be read', {
            machine: machine.name,
            ...described,
          }),
      )
      return 'refused'
    }
    if (entry !== undefined && entry.model === machine.model) return { policy: entry.policy }
    this.#warnOnce(this.#catalogWarned, machine.name, () =>
      this.#deps.logger.warn(
        "workflows: a state machine's table is not served under its class; its records are refused",
        {
          machine: machine.name,
          table: machine.table,
          reason: entry === undefined ? 'unknown_or_admin_only' : 'other_class',
          hint: "Serve the table with the machine's model class (a ResourceController, or app.make(ModelCatalogToken).register(Model)), and use that class in defineStateMachine.",
        },
      ),
    )
    return 'refused'
  }

  #warnOnce(seen: Set<string>, key: string, warn: () => void): void {
    if (seen.has(key) || seen.size >= 1000) return
    seen.add(key)
    warn()
  }

  /**
   * May `actor` see the record, its state included? `view`, and the state column among the
   * policy's `readableFields` when it lists them (the framework hides a field left out there on
   * every read; this API must not show it either). Errors deny.
   */
  async #visible(
    authority: Authority,
    machine: StateMachine<string, string, unknown>,
    actor: AuthUser | null,
    record: Row,
  ): Promise<boolean> {
    if (!(await this.#may(authority, machine, 'view', actor, record))) return false
    if (authority === 'refused') return false
    try {
      const policy =
        authority === null
          ? await this.#deps.policies().discover({ name: machine.model.name })
          : authority.policy
      if (policy?.readableFields === undefined) return true
      const fields = await policy.readableFields(actor)
      return fields === undefined || fields.includes(machine.column)
    } catch {
      return false
    }
  }

  /**
   * The record's state and the transitions `actor` may take now (policy, `from` and guard).
   * Checks `view` first: `undefined` when the record is missing or not visible.
   *
   * @example
   * const info = await machines.available(InvoiceStatus, '42', user)
   */
  async available(
    machine: StateMachine<string, string, unknown>,
    id: unknown,
    actor: AuthUser | null,
  ): Promise<
    { readonly state: string | null; readonly transitions: AvailableTransition[] } | undefined
  > {
    const authority = await this.#authority(machine)
    if (authority === 'refused') return undefined
    const record = await this.load(machine, id)
    if (record === undefined || !(await this.#visible(authority, machine, actor, record)))
      return undefined
    const state = stateOf(record, machine)
    const transitions: AvailableTransition[] = []
    for (const transition of machine.transitions.values()) {
      if (state === null || !transition.from.has(state)) continue
      if (!(await this.#may(authority, machine, transition.ability, actor, record))) continue
      if (!(await this.#guard(machine, transition, record, state, actor, null))) continue
      transitions.push({
        name: transition.name,
        to: transition.to,
        label: transition.label,
        needsReason: transition.reasonRequired,
        needsApproval: transition.approval !== undefined,
      })
    }
    return { state, transitions }
  }

  /**
   * A record's history, newest first (keyset on `seq`). Checks `view`: `undefined` when the
   * record is missing or not visible.
   *
   * @example
   * const page = await machines.history(InvoiceStatus, '42', user, undefined, 25)
   */
  async history(
    machine: StateMachine<string, string, unknown>,
    id: unknown,
    actor: AuthUser | null,
    before: number | undefined,
    limit: number,
  ): Promise<{ readonly data: HistoryEntry[]; readonly nextCursor: string | null } | undefined> {
    const authority = await this.#authority(machine)
    if (authority === 'refused') return undefined
    const record = await this.load(machine, id)
    if (record === undefined || !(await this.#visible(authority, machine, actor, record)))
      return undefined
    let query = workflowModel('transitions')
      .query()
      .where('machine', machine.name)
      .where('record_id', keyText(record))
    if (before !== undefined) query = query.where('seq', '<', before)
    const rows = await query
      .orderBy('seq', 'desc')
      .limit(limit + 1)
      .get()
    const data = rows.slice(0, limit).map(entryOf)
    const last = data.at(-1)
    return { data, nextCursor: rows.length > limit && last !== undefined ? String(last.seq) : null }
  }

  /**
   * Request a transition (see the module docs). With an `approval`, the record does not move yet:
   * an approval is created (or the pending one returned) and the result is `{ kind: 'approval' }`.
   *
   * @throws WorkflowsError `workflows_not_found`, `workflows_forbidden`,
   *   `workflows_invalid_transition`, `workflows_transition_blocked`, `workflows_state_conflict`
   *   (a lost race, a deadlock or a serialization failure), `workflows_validation_failed` (reason)
   * @example
   * await machines.transition(InvoiceStatus, invoice.id, 'void', { actor: user, reason: 'Duplicate' })
   */
  async transition(
    machine: StateMachine<string, string, unknown>,
    id: unknown,
    name: string,
    options: TransitionOptions,
  ): Promise<TransitionResult> {
    const trusted = options.trusted === true
    const actor = options.actor
    const transition = typeof name === 'string' ? machine.transitions.get(name) : undefined
    // App code with an actor follows the same rule as the HTTP API; trusted calls use the class.
    const authority = trusted ? null : await this.#authority(machine)
    if (authority === 'refused') throw new WorkflowsError('workflows_not_found')
    // A gated transition retries once when another request for the same approval won the race:
    // the second pass finds the winner's pending approval and returns it.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#transitionOnce(
          machine,
          id,
          transition,
          { trusted, authority },
          actor,
          options,
        )
      } catch (error) {
        // A deadlock or serialization failure (MySQL 1213, PostgreSQL 40001) is a lost race too.
        if (isConcurrencyFailure(error)) throw new WorkflowsError('workflows_state_conflict')
        if (!isUniqueViolation(error)) throw error
        if (transition?.approval === undefined || attempt > 0)
          throw new WorkflowsError('workflows_state_conflict')
      }
    }
  }

  async #transitionOnce(
    machine: StateMachine<string, string, unknown>,
    id: unknown,
    transition: ResolvedTransition<unknown> | undefined,
    access: { readonly trusted: boolean; readonly authority: Authority },
    actor: AuthUser | null,
    options: TransitionOptions,
  ): Promise<TransitionResult> {
    const { trusted, authority } = access
    const key = recordKey(id)
    if (key === undefined) throw new WorkflowsError('workflows_not_found')
    const recordId = String(key)
    return await workflowModel('transitions').transaction(async () => {
      // The last seq first, then the record (see the module docs): a transition committed after
      // this read makes the insert below collide instead of applying on a stale state.
      const seq = (await lastSeq(machine.name, recordId)) + 1
      const record = await this.load(machine, key)
      if (record === undefined || keyText(record) !== recordId)
        throw new WorkflowsError('workflows_not_found')
      if (!trusted && !(await this.#visible(authority, machine, actor, record)))
        throw new WorkflowsError('workflows_not_found')
      // An unknown transition has no ability, so it is denied like one the caller may not take:
      // the answer never tells callers which transition names exist.
      if (transition === undefined)
        throw new WorkflowsError(trusted ? 'workflows_invalid_transition' : 'workflows_forbidden')
      if (!trusted && !(await this.#may(authority, machine, transition.ability, actor, record)))
        throw new WorkflowsError('workflows_forbidden')
      const state = stateOf(record, machine)
      if (state === null || !transition.from.has(state))
        throw new WorkflowsError('workflows_invalid_transition')
      // After the access checks: a caller who may not see or move the record learns nothing
      // about its transitions' rules.
      const reason = reasonOf(options.reason, transition.reasonRequired)
      if (!(await this.#guard(machine, transition, record, state, actor, reason)))
        throw new WorkflowsError('workflows_transition_blocked')
      if (transition.approval !== undefined)
        return this.#requestApproval(machine, transition, record, state, actor, reason)
      const entry = await this.#apply(machine, transition, record, state, actor, reason, null, seq)
      return { kind: 'applied' as const, state: transition.to, entry }
    })
  }

  /**
   * Apply the transition of a granted approval, as the approver. Called inside the deciding
   * transaction. `from` and the guard are checked again (the record may have moved while the
   * request waited); when they fail the approval keeps its decision, the record stays as it is,
   * and the approval's log says why.
   *
   * @example
   * await machines.onApproval(row, approver)
   */
  async onApproval(row: Row, approver: AuthUser | null): Promise<void> {
    if (row['status'] !== 'approved') return
    const machine = this.#deps.registry.machine(text(row['machine']) ?? '')
    const transition = machine?.transitions.get(text(row['transition']) ?? '')
    const approvals = this.#approvals()
    if (machine === undefined || transition === undefined) {
      await approvals.note(row, 'not_applied', { code: 'workflows_unknown_definition' })
      return
    }
    // As in transition(): the canonical key, its last seq before the record (so a transition
    // committed meanwhile makes this one collide instead of applying on a stale state), and the
    // loaded record must be under that same key.
    const key = recordKey(text(row['record_id']))
    const recordId = key === undefined ? '' : String(key)
    const seq = (await lastSeq(machine.name, recordId)) + 1
    const loaded = key === undefined ? undefined : await this.load(machine, key)
    const record = loaded !== undefined && keyText(loaded) === recordId ? loaded : undefined
    const state = record === undefined ? null : stateOf(record, machine)
    const request = await approvals.requestData(idOf(row))
    const reason = typeof request['reason'] === 'string' ? request['reason'] : null
    if (record === undefined || state === null || !transition.from.has(state)) {
      await approvals.note(row, 'not_applied', { code: 'workflows_invalid_transition' })
      return
    }
    if (!(await this.#guard(machine, transition, record, state, approver, reason))) {
      await approvals.note(row, 'not_applied', { code: 'workflows_transition_blocked' })
      return
    }
    await this.#apply(machine, transition, record, state, approver, reason, idOf(row), seq)
  }

  async #requestApproval(
    machine: StateMachine<string, string, unknown>,
    transition: ResolvedTransition<unknown>,
    record: Row,
    state: string,
    actor: AuthUser | null,
    reason: string | null,
  ): Promise<TransitionResult> {
    const approvals = this.#approvals()
    const recordId = keyText(record)
    // Requests for one (machine, record, transition) take turns through the event log's unique
    // (subject, subject_id, seq): of two concurrent requests one inserts the next seq, the other
    // fails and retries, finding the first one's pending approval.
    const key = requestKey(machine.name, recordId, transition.name)
    const last = await workflowModel('events')
      .query()
      .where('subject', 'request')
      .where('subject_id', key)
      .orderBy('seq', 'desc')
      .first()
    const pending = await approvals.pendingFor(machine.name, recordId, transition.name)
    if (pending !== undefined) return { kind: 'approval', approval: approvalView(pending) }
    await appendEvent(
      'request',
      key,
      (last === undefined ? 0 : int(last['seq'])) + 1,
      'requested',
      {
        actorId: actorOf(actor)?.id ?? null,
      },
    )
    let spec: ResolvedApproval
    try {
      const raw =
        typeof transition.approval === 'function'
          ? transition.approval(this.#context(machine, transition, record, state, actor, reason))
          : transition.approval
      spec = resolveApproval(raw, this.#deps.settings.limits.maxDurationSeconds, {
        dynamic: typeof transition.approval === 'function',
      })
    } catch (error) {
      this.#deps.logger.warn('workflows: an approval spec is invalid', {
        machine: machine.name,
        transition: transition.name,
        ...describe(error),
      })
      throw new WorkflowsError('workflows_invalid_definition', {
        message: `State machine ${machine.name}: the approval of ${transition.name} is invalid.`,
      })
    }
    const created = await approvals.create(
      spec,
      { kind: 'transition', machine: machine.name, recordId, transition: transition.name },
      actorOf(actor)?.id ?? null,
      reason === null ? {} : { reason },
    )
    return { kind: 'approval', approval: approvalView(created) }
  }

  async #apply(
    machine: StateMachine<string, string, unknown>,
    transition: ResolvedTransition<unknown>,
    record: Row,
    from: string,
    actor: AuthUser | null,
    reason: string | null,
    approvalId: string | null,
    seq: number,
  ): Promise<HistoryEntry> {
    const recordId = keyText(record)
    const ctx = this.#context(machine, transition, record, from, actor, reason)
    if (transition.before !== undefined) {
      try {
        await transition.before(ctx)
      } catch (error) {
        this.#deps.logger.warn('workflows: a before hook refused a transition', {
          machine: machine.name,
          transition: transition.name,
          ...describe(error),
        })
        throw new WorkflowsError('workflows_transition_blocked')
      }
    }
    const actorId = actorOf(actor)?.id ?? null
    const row = await workflowModel('transitions').forceCreate({
      machine: machine.name,
      record_id: recordId,
      seq,
      transition: transition.name,
      from_state: from,
      to_state: transition.to,
      actor_id: actorId,
      reason,
      approval_id: approvalId,
    })
    record[machine.column] = transition.to
    await record.save()
    const tenantId = tenantNow()
    const after = transition.after
    await afterCommit(async () => {
      if (after !== undefined) {
        try {
          await after(ctx)
        } catch (error) {
          this.#deps.logger.warn('workflows: an after hook failed (the transition stays)', {
            machine: machine.name,
            transition: transition.name,
            ...describe(error),
          })
        }
      }
    })
    await this.#deps.emit(
      'workflows.transitioned',
      `transition:${machine.name}:${recordId}:${seq}`,
      {
        machine: machine.name,
        table: machine.table,
        recordId,
        transition: transition.name,
        from,
        to: transition.to,
        actorId,
        tenantId,
      },
    )
    return entryOf(row)
  }

  async #may(
    authority: Authority,
    machine: StateMachine<string, string, unknown>,
    ability: string,
    actor: AuthUser | null,
    record: Row,
  ): Promise<boolean> {
    if (authority === 'refused') return false
    if (authority !== null) return mayUnder(authority.policy, ability, actor, record)
    return mayRecord(this.#deps.policies(), machine.model, ability, actor, record)
  }

  async #guard(
    machine: StateMachine<string, string, unknown>,
    transition: ResolvedTransition<unknown>,
    record: Row,
    from: string,
    actor: AuthUser | null,
    reason: string | null,
  ): Promise<boolean> {
    if (transition.guard === undefined) return true
    try {
      return (
        (await transition.guard(
          this.#context(machine, transition, record, from, actor, reason),
        )) === true
      )
    } catch (error) {
      this.#deps.logger.warn('workflows: a guard threw (counted as false)', {
        machine: machine.name,
        transition: transition.name,
        ...describe(error),
      })
      return false
    }
  }

  #context(
    machine: StateMachine<string, string, unknown>,
    transition: ResolvedTransition<unknown>,
    record: Row,
    from: string,
    actor: AuthUser | null,
    reason: string | null,
  ): TransitionContext<unknown> {
    return {
      record,
      machine: machine.name,
      transition: transition.name,
      from,
      to: transition.to,
      actor,
      reason,
    }
  }
}

/**
 * A stable UUID-shaped key for one (machine, record, transition): the event log's subject id for
 * approval requests (a hash, so any record id fits the uuid column).
 */
function requestKey(machine: string, recordId: string, transition: string): string {
  const hex = createHash('sha256')
    .update(`${machine}\u0000${recordId}\u0000${transition}`)
    .digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** The last history `seq` of a record (0 when it has none). */
async function lastSeq(machine: string, recordId: string): Promise<number> {
  const last = await workflowModel('transitions')
    .query()
    .where('machine', machine)
    .where('record_id', recordId)
    .orderBy('seq', 'desc')
    .first()
  return last === undefined ? 0 : int(last['seq'])
}

/** The record's key as stored in history and approvals (`load()` guarantees one). */
function keyText(record: Row): string {
  return String(recordKey(record['id']))
}

/**
 * A record id from a URL or app code: a positive integer (as a number), a UUID (as text), or a
 * loaded record (its `id`).
 *
 * @example
 * recordKey('42') // 42
 * recordKey('../x') // undefined
 * recordKey(invoice) // invoice.id
 */
export function recordKey(id: unknown): number | string | undefined {
  if (typeof id === 'object' && id !== null && !Array.isArray(id)) {
    const inner = (id as { readonly id?: unknown }).id
    return typeof inner === 'object' ? undefined : recordKey(inner)
  }
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0 ? id : undefined
  if (typeof id !== 'string' || !RECORD_ID.test(id)) return undefined
  if (/^[0-9]+$/.test(id)) {
    const n = Number(id)
    return Number.isSafeInteger(n) ? n : undefined
  }
  return id.toLowerCase()
}

function stateOf(record: Row, machine: StateMachine<string, string, unknown>): string | null {
  const value = record[machine.column]
  return typeof value === 'string' && machine.states.includes(value) ? value : null
}

function reasonOf(raw: unknown, required: boolean): string | null {
  if (raw === undefined || raw === null) {
    if (required) throw invalid([issue(['reason'], 'required', {}, 'reason')])
    return null
  }
  const result = cleanText(raw, MAX_REASON, { optional: !required })
  if (!result.ok) throw invalid([issue(['reason'], result.problem, { max: MAX_REASON }, 'reason')])
  return result.text === '' ? null : result.text
}

function entryOf(row: Row): HistoryEntry {
  return {
    seq: int(row['seq']),
    transition: text(row['transition']) ?? '',
    from: text(row['from_state']) ?? '',
    to: text(row['to_state']) ?? '',
    actorId: text(row['actor_id']),
    reason: text(row['reason']),
    approvalId: text(row['approval_id']),
    at: iso(row['created_at']),
  }
}
