/**
 * Approvals (RFC-0041 §5.3): a request assigned to users or roles, decided exactly once, with a
 * deadline and one escalation.
 *
 * - **Who decides:** an assignee (their id in `users`, or one of their roles in `roles`), never the
 *   requester unless the spec allows it (separation of duties). Checked on the fresh row inside the
 *   deciding transaction, so an escalation that changed the assignees a moment before counts.
 * - **Exactly once:** deciding appends an event with `seq + 1` (the compare-and-set, `store.ts`);
 *   of two approvers racing, one wins and the other gets `workflows_already_decided`.
 * - **Deadlines fail closed:** at the deadline an unused escalation moves the request to its
 *   assignees with a new deadline; otherwise the request expires, which counts as a rejection.
 *
 * What a decision does next (continue a run, apply a transition) is the caller's: this service
 * returns the decided row and `WorkflowsService` routes it.
 *
 * @module
 */
import type { AuthUser } from '@strutvane/framework'
import type { ResolvedApproval, ResolvedAssignees } from './approval-spec.ts'
import type { Deps } from './deps.ts'
import {
  invalid,
  isConcurrencyFailure,
  issue,
  isUniqueViolation,
  WorkflowsError,
} from './errors.ts'
import type { JsonObject, JsonValue } from './json.ts'
import { UUID } from './names.ts'
import { type Row, workflowModel } from './orm.ts'
import { actorOf } from './policy.ts'
import {
  appendEvent,
  clearTimers,
  idOf,
  int,
  iso,
  json,
  millis,
  setTimer,
  tenantNow,
  text,
} from './store.ts'
import { cleanText } from './text.ts'

/** What an approval belongs to. */
export type ApprovalSubject =
  | { readonly kind: 'run'; readonly runId: string; readonly step: string }
  | {
      readonly kind: 'transition'
      readonly machine: string
      readonly recordId: string
      readonly transition: string
    }

/** The statuses of an approval. */
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled'

/**
 * An approval as the API shows it (never the requester's reason; the comment is the decider's).
 *
 * @example
 * view.status // 'pending'
 */
export interface ApprovalView {
  readonly id: string
  readonly subject: 'run' | 'transition'
  readonly title: string
  readonly status: ApprovalStatus
  readonly assignees: ResolvedAssignees
  readonly requestedBy: string | null
  readonly deadlineAt: string | null
  readonly escalatedAt: string | null
  readonly decidedBy: string | null
  readonly decidedAt: string | null
  readonly comment: string | null
  readonly createdAt: string | null
  readonly runId: string | null
  readonly step: string | null
  readonly machine: string | null
  readonly recordId: string | null
  readonly transition: string | null
}

/** A decision. */
export type Decision = 'approve' | 'reject'

/** The longest comment. */
export const MAX_COMMENT = 2000

/** How many stored rows one inbox page may read at most (bounds the work per request). */
export const MAX_SCAN = 1000

/** The deadline passed between handling it and deciding: handle it, then try again. */
class DeadlinePassed extends Error {}

/**
 * The approvals service.
 *
 * @example
 * const row = await approvals.decide(id, user, 'approve', 'Looks good')
 */
export class ApprovalService {
  readonly #deps: Deps
  readonly #onDecided: (row: Row, decider: AuthUser | null) => Promise<void>

  /**
   * @param onDecided Runs inside the deciding transaction once a decision (or an expiry) is
   *   written: the caller continues the run or applies the transition there, so the decision and
   *   its effect commit together or not at all (a crash between them can't leave a run waiting
   *   on an approval that was already decided).
   */
  constructor(deps: Deps, onDecided: (row: Row, decider: AuthUser | null) => Promise<void>) {
    this.#deps = deps
    this.#onDecided = onDecided
  }

  /**
   * Create a pending approval. Call it inside the transaction of the change that asks for it.
   *
   * @example
   * await approvals.create(spec, { kind: 'run', runId, step: 'manager' }, null)
   */
  async create(
    spec: ResolvedApproval,
    subject: ApprovalSubject,
    requestedBy: string | null,
    data: JsonObject = {},
  ): Promise<Row> {
    const now = this.#deps.now()
    const deadline = spec.deadlineSeconds === null ? null : now + spec.deadlineSeconds * 1000
    const row = await workflowModel('approvals').forceCreate({
      subject: subject.kind,
      run_id: subject.kind === 'run' ? subject.runId : null,
      step: subject.kind === 'run' ? subject.step : null,
      machine: subject.kind === 'transition' ? subject.machine : null,
      record_id: subject.kind === 'transition' ? subject.recordId : null,
      transition: subject.kind === 'transition' ? subject.transition : null,
      title: spec.title,
      assignee_users: [...spec.assignees.users],
      assignee_roles: [...spec.assignees.roles],
      requested_by: requestedBy,
      allow_self: spec.allowSelf,
      status: 'pending',
      seq: 1,
      deadline_at: deadline === null ? null : new Date(deadline),
      escalation:
        spec.escalation === null
          ? null
          : {
              users: [...spec.escalation.assignees.users],
              roles: [...spec.escalation.assignees.roles],
              deadlineSeconds: spec.escalation.deadlineSeconds,
            },
    })
    const id = idOf(row)
    await appendEvent('approval', id, 1, 'requested', { actorId: requestedBy, data })
    if (deadline !== null) await setTimer('deadline', id, deadline)
    await this.#deps.emit('workflows.approval.requested', `approval:${id}:1`, {
      approvalId: id,
      subject: subject.kind,
      assignees: { users: [...spec.assignees.users], roles: [...spec.assignees.roles] },
      deadlineAt: deadline === null ? null : new Date(deadline).toISOString(),
      tenantId: tenantNow(),
    })
    return row
  }

  /**
   * An approval by id in the current tenant (`undefined` for a malformed id or a missing row).
   *
   * @example
   * const row = await approvals.find(id)
   */
  async find(id: string): Promise<Row | undefined> {
    if (!UUID.test(id)) return undefined
    return workflowModel('approvals').query().find(id)
  }

  /**
   * Append an event to an approval's log after its decision (such as a transition that could not
   * be applied), keeping its `seq` chain intact. Inside the caller's transaction.
   */
  async note(row: Row, kind: string, data: JsonObject): Promise<void> {
    const seq = int(row['seq']) + 1
    await appendEvent('approval', idOf(row), seq, kind, { data })
    row['seq'] = seq
    await row.save()
  }

  /** What was stored with the request (its first event's data). */
  async requestData(id: string): Promise<JsonObject> {
    const first = await workflowModel('events')
      .query()
      .where('subject', 'approval')
      .where('subject_id', id)
      .where('seq', 1)
      .first()
    const data = first === undefined ? null : json(first['data'])
    return data !== null && typeof data === 'object' && !Array.isArray(data)
      ? (data as JsonObject)
      : {}
  }

  /** The pending approval of a transition on a record, if any. */
  async pendingFor(
    machine: string,
    recordId: string,
    transition: string,
  ): Promise<Row | undefined> {
    return workflowModel('approvals')
      .query()
      .where('machine', machine)
      .where('record_id', recordId)
      .where('transition', transition)
      .where('status', 'pending')
      .first()
  }

  /**
   * Is `user` an assignee of `row` (by id, or by one of their roles)?
   *
   * @example
   * approvals.isAssignee(row, ctx.user)
   */
  isAssignee(row: Row, user: AuthUser | null): boolean {
    const actor = actorOf(user)
    // Approvals are decided by people: a service or system actor whose id happens to equal a
    // user's id is never that user.
    if (actor === null || !actor.person) return false
    const users = strings(json(row['assignee_users']))
    const roles = strings(json(row['assignee_roles']))
    return users.includes(actor.id) || actor.roles.some((role) => roles.includes(role))
  }

  /** May `user` see `row` (an assignee or the requester)? */
  mayView(row: Row, user: AuthUser | null): boolean {
    const actor = actorOf(user)
    if (actor === null || !actor.person) return false
    return this.isAssignee(row, user) || text(row['requested_by']) === actor.id
  }

  /**
   * Decide a pending approval as `user`.
   *
   * @throws WorkflowsError `workflows_not_found` (not visible to the user), `workflows_forbidden`
   *   (visible but not an assignee), `workflows_self_approval`, `workflows_already_decided`,
   *   `workflows_validation_failed` (comment)
   * @example
   * await approvals.decide(id, ctx.user, 'reject', 'Missing receipt')
   */
  async decide(
    id: string,
    user: AuthUser | null,
    decision: Decision,
    comment: unknown,
  ): Promise<Row> {
    const actor = actorOf(user)
    if (actor === null) throw new WorkflowsError('workflows_unauthenticated')
    const checked = this.#comment(comment, decision)
    let raced = false
    for (let attempt = 0; attempt < 3; attempt++) {
      // A deadline takes effect when it passes, not when the sweep gets to it: an overdue request
      // escalates or expires first (its own transaction), so the original assignees can't decide
      // after their time is up, even when the scheduler is late or down.
      await this.onDeadline(id)
      try {
        return await workflowModel('approvals').transaction(async () => {
          const row = await this.find(id)
          if (row === undefined || !this.mayView(row, user))
            throw new WorkflowsError('workflows_not_found')
          const due = millis(row['deadline_at'])
          if (row['status'] === 'pending' && due !== null && due <= this.#deps.now())
            throw new DeadlinePassed()
          if (!this.isAssignee(row, user)) throw new WorkflowsError('workflows_forbidden')
          if (row['status'] !== 'pending') throw new WorkflowsError('workflows_already_decided')
          if (
            text(row['requested_by']) === actor.id &&
            row['allow_self'] !== true &&
            row['allow_self'] !== 1
          )
            throw new WorkflowsError('workflows_self_approval')
          const status: ApprovalStatus = decision === 'approve' ? 'approved' : 'rejected'
          return this.#finish(row, status, actor.id, checked, user)
        })
      } catch (error) {
        // Someone else changed the row first (a decision, or an escalation), the deadline passed
        // meanwhile, or the database ended the transaction in a deadlock: read it again.
        raced = isConcurrencyFailure(error)
        if (!raced && !isUniqueViolation(error) && !(error instanceof DeadlinePassed)) throw error
      }
    }
    // Three deadlocks in a row say nothing about the approval; anything else means it moved on.
    throw new WorkflowsError(raced ? 'workflows_state_conflict' : 'workflows_already_decided')
  }

  /**
   * Handle a due deadline: escalate once, otherwise expire (a rejection). Returns the row when it
   * expired (so the caller routes it like a rejection), `undefined` otherwise.
   *
   * @example
   * const expired = await approvals.onDeadline(id)
   */
  async onDeadline(id: string): Promise<Row | undefined> {
    if (!UUID.test(id)) return undefined
    try {
      return await workflowModel('approvals').transaction(async () => {
        const row = await this.find(id)
        if (row === undefined || row['status'] !== 'pending') {
          await clearTimers(id, ['deadline'])
          return undefined
        }
        const now = this.#deps.now()
        const due = millis(row['deadline_at'])
        if (due === null || due > now) return undefined
        const escalation = json(row['escalation'])
        if (
          row['escalated_at'] === null &&
          escalation !== null &&
          typeof escalation === 'object' &&
          !Array.isArray(escalation)
        ) {
          const esc = escalation as {
            users?: JsonValue
            roles?: JsonValue
            deadlineSeconds?: JsonValue
          }
          const seconds = typeof esc.deadlineSeconds === 'number' ? esc.deadlineSeconds : null
          const seq = int(row['seq']) + 1
          await appendEvent('approval', id, seq, 'escalated')
          row['assignee_users'] = strings(esc.users ?? null)
          row['assignee_roles'] = strings(esc.roles ?? null)
          row['escalated_at'] = new Date(now)
          row['deadline_at'] = seconds === null ? null : new Date(now + seconds * 1000)
          row['seq'] = seq
          await row.save()
          if (seconds === null) await clearTimers(id, ['deadline'])
          else await setTimer('deadline', id, now + seconds * 1000)
          await this.#deps.emit('workflows.approval.escalated', `approval:${id}:${seq}`, {
            approvalId: id,
            subject: row['subject'],
            assignees: { users: strings(esc.users ?? null), roles: strings(esc.roles ?? null) },
            deadlineAt: seconds === null ? null : new Date(now + seconds * 1000).toISOString(),
            tenantId: tenantNow(),
          })
          return undefined
        }
        return this.#finish(row, 'expired', null, null, null)
      })
    } catch (error) {
      // A decision won the race: nothing to do.
      if (isUniqueViolation(error)) return undefined
      throw error
    }
  }

  /**
   * Cancel the pending approvals of a run (it was cancelled). Inside the caller's transaction.
   *
   * @example
   * await approvals.cancelForRun(runId)
   */
  async cancelForRun(runId: string): Promise<void> {
    const rows = await workflowModel('approvals')
      .query()
      .where('run_id', runId)
      .where('status', 'pending')
      .get()
    for (const row of rows) {
      const seq = int(row['seq']) + 1
      await appendEvent('approval', idOf(row), seq, 'cancelled')
      row['status'] = 'cancelled'
      row['seq'] = seq
      await row.save()
      await clearTimers(idOf(row), ['deadline'])
    }
  }

  /**
   * The approvals `user` is an assignee of, newest first (keyset paging over UUIDv7 ids, which
   * sort by creation time). Filters before paging and reads at most {@link MAX_SCAN} rows, so a
   * page and its cursor never depend on rows the user can't see.
   *
   * @example
   * const page = await approvals.inbox(ctx.user, 'pending', undefined, 25)
   */
  async inbox(
    user: AuthUser | null,
    status: 'pending' | 'decided' | 'all',
    cursor: string | undefined,
    limit: number,
  ): Promise<{ readonly data: ApprovalView[]; readonly nextCursor: string | null }> {
    const data: ApprovalView[] = []
    let after = cursor
    let scanned = 0
    let exhausted = false
    while (data.length < limit && scanned < MAX_SCAN) {
      let query = workflowModel('approvals').query()
      if (status === 'pending') query = query.where('status', 'pending')
      else if (status === 'decided') query = query.where('status', '!=', 'pending')
      if (after !== undefined) query = query.where('id', '<', after)
      const batch = await query
        .orderBy('id', 'desc')
        .limit(Math.min(200, MAX_SCAN - scanned))
        .get()
      if (batch.length === 0) {
        exhausted = true
        break
      }
      for (const row of batch) {
        scanned += 1
        after = idOf(row)
        if (this.isAssignee(row, user)) data.push(viewOf(row))
        if (data.length === limit) break
      }
    }
    // A full page continues after its last item; a page cut short by the scan bound continues
    // after the last row read, so the next request picks up where this one stopped.
    const last = data.at(-1)
    const nextCursor =
      data.length === limit && last !== undefined
        ? last.id
        : !exhausted && scanned >= MAX_SCAN
          ? (after ?? null)
          : null
    return { data, nextCursor }
  }

  #comment(comment: unknown, decision: Decision): string | null {
    const required = decision === 'reject' && this.#deps.settings.requireRejectComment
    if (comment === undefined || comment === null) {
      if (required) throw invalid([issue(['comment'], 'required', {}, 'comment')])
      return null
    }
    const result = cleanText(comment, MAX_COMMENT, { multiline: true, optional: !required })
    if (!result.ok)
      throw invalid([issue(['comment'], result.problem, { max: MAX_COMMENT }, 'comment')])
    return result.text === '' ? null : result.text
  }

  async #finish(
    row: Row,
    status: ApprovalStatus,
    by: string | null,
    comment: string | null,
    decider: AuthUser | null,
  ): Promise<Row> {
    const id = idOf(row)
    const seq = int(row['seq']) + 1
    const kind = status === 'approved' ? 'approved' : status === 'rejected' ? 'rejected' : 'expired'
    await appendEvent('approval', id, seq, kind, { actorId: by })
    const now = this.#deps.now()
    row['status'] = status
    row['decided_by'] = by
    row['decided_at'] = new Date(now)
    row['comment'] = comment
    row['seq'] = seq
    await row.save()
    await clearTimers(id, ['deadline'])
    await this.#deps.emit('workflows.approval.decided', `approval:${id}:${seq}`, {
      approvalId: id,
      decision: status,
      decidedBy: by,
      tenantId: tenantNow(),
    })
    await this.#onDecided(row, decider)
    return row
  }
}

/**
 * An approval row as the API shows it.
 *
 * @example
 * viewOf(row).assignees.roles // ['manager']
 */
export function viewOf(row: Row): ApprovalView {
  return {
    id: idOf(row),
    subject: row['subject'] === 'transition' ? 'transition' : 'run',
    title: text(row['title']) ?? '',
    status: (text(row['status']) ?? 'pending') as ApprovalStatus,
    assignees: {
      users: strings(json(row['assignee_users'])),
      roles: strings(json(row['assignee_roles'])),
    },
    requestedBy: text(row['requested_by']),
    deadlineAt: iso(row['deadline_at']),
    escalatedAt: iso(row['escalated_at']),
    decidedBy: text(row['decided_by']),
    decidedAt: iso(row['decided_at']),
    comment: text(row['comment']),
    createdAt: iso(row['created_at']),
    runId: text(row['run_id']),
    step: text(row['step']),
    machine: text(row['machine']),
    recordId: text(row['record_id']),
    transition: text(row['transition']),
  }
}

function strings(value: JsonValue): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}
