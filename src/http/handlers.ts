/**
 * The JSON API (RFC-0041 §7), mounted under `path` (default `/api/_workflows`) in the app's `api`
 * group (CSRF on unsafe methods, session, rate limiting):
 *
 * | Route | Needs |
 * |---|---|
 * | `GET /machines/{machine}/{id}` | record `view` (else 404) |
 * | `GET /machines/{machine}/{id}/history` | record `view` (else 404) |
 * | `POST /machines/{machine}/{id}/transitions/{transition}` | `view` (404), `transition<Name>` (403), state, guard |
 * | `GET /approvals` | signed in: the actor's approvals (assignee) |
 * | `GET /approvals/{approval}` | assignee or requester (else 404) |
 * | `POST /approvals/{approval}/approve`, `…/reject` | assignee, not the requester |
 * | `GET /runs` | `viewAny` on `WorkflowRun`; each run also passes `view` |
 * | `GET /runs/{run}` | `view` (else 404); results only with `viewResults` |
 * | `POST /runs/{run}/cancel` | `view` (404) and `cancel` (403) |
 *
 * **Same 404, no enumeration:** an unknown machine, a malformed id, a missing, foreign or
 * invisible record, approval or run all answer `404 workflows_not_found`. **Tenancy:** without a
 * current tenant in a tenancy app every route answers `403 workflows_tenant_required` first.
 *
 * Errors the framework raises about the request itself (415, 413, malformed JSON) are left to its
 * own rendering. Missing workflow tables, and database or driver failures, are logged by name only
 * and answered `503 workflows_unavailable`; any other error goes to the framework's `500`, so a bug
 * is never reported as "try again later".
 *
 * @module
 */
import type { AuthUser, HttpContext, PolicyRegistry } from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import { currentTenant } from '@strutvane/framework/database'
import { type ApprovalView, viewOf as approvalView, MAX_SCAN } from '../approvals.ts'
import {
  describe,
  isConcurrencyFailure,
  isDatabaseFailure,
  isTenantRequired,
  isWorkflowsError,
  WorkflowsError,
} from '../errors.ts'
import type { StateMachine } from '../machine.ts'
import { DEFINITION_NAME, TRANSITION_NAME } from '../names.ts'
import { type Row, tablesKnown } from '../orm.ts'
import { mayRun } from '../policy.ts'
import type { WorkflowsService } from '../service.ts'
import { idOf } from '../store.ts'
import {
  parseBody,
  parseHistoryQuery,
  parseInboxQuery,
  parseNoQuery,
  parseRunsQuery,
} from './query.ts'
import { json, list, problem, problemFrom } from './respond.ts'

/**
 * What the handlers need.
 *
 * @example
 * createHandlers({ service, policies: () => app.make(PolicyRegistryToken), logger, tenancy: () => false })
 */
export interface HandlerOptions {
  readonly service: WorkflowsService
  readonly policies: () => PolicyRegistry
  readonly logger: Logger
  readonly tenancy: () => boolean
}

/** The route handlers. */
export interface WorkflowsHandlers {
  machine(ctx: HttpContext): Promise<Response>
  history(ctx: HttpContext): Promise<Response>
  transition(ctx: HttpContext): Promise<Response>
  approvals(ctx: HttpContext): Promise<Response>
  approval(ctx: HttpContext): Promise<Response>
  approve(ctx: HttpContext): Promise<Response>
  reject(ctx: HttpContext): Promise<Response>
  runs(ctx: HttpContext): Promise<Response>
  run(ctx: HttpContext): Promise<Response>
  cancel(ctx: HttpContext): Promise<Response>
}

/**
 * Build the handlers (see the module docs).
 *
 * @example
 * const handlers = createHandlers(options)
 */
export function createHandlers(options: HandlerOptions): WorkflowsHandlers {
  const { service } = options

  const serve = async (
    ctx: HttpContext,
    work: (user: AuthUser, registry: PolicyRegistry) => Promise<Response>,
  ): Promise<Response> => {
    try {
      if (ctx.user === null) return problem('workflows_unauthenticated')
      if (options.tenancy() && currentTenant() === undefined)
        return problem('workflows_tenant_required')
      if (!tablesKnown()) return problem('workflows_unavailable')
      return await work(ctx.user, options.policies())
    } catch (error) {
      if (isWorkflowsError(error)) {
        if (error.code !== 'workflows_invalid_definition') return problemFrom(error)
        // A misconfigured definition names its model, table and columns: for the app's log, not
        // for whoever sent the request.
        options.logger.error('workflows: a definition is invalid', { detail: error.message })
        return problem('workflows_invalid_definition')
      }
      // A deadlock or serialization failure outside a transition (cancel, signal): a lost race.
      if (isConcurrencyFailure(error)) return problem('workflows_state_conflict')
      if (isTenantRequired(error)) return problem('workflows_tenant_required')
      if (!isDatabaseFailure(error)) throw error
      options.logger.warn('workflows: a request failed', describe(error))
      return problem('workflows_unavailable')
    }
  }

  const machineOf = (ctx: HttpContext): StateMachine<string, string, unknown> => {
    const name = ctx.param('machine')
    const machine = DEFINITION_NAME.test(name) ? service.registry.machine(name) : undefined
    if (machine === undefined) throw new WorkflowsError('workflows_not_found')
    return machine
  }

  /** The run in the URL, if the caller may view it; otherwise the same 404 for every reason. */
  const visibleRun = async (
    ctx: HttpContext,
    registry: PolicyRegistry,
    user: AuthUser,
  ): Promise<Row> => {
    const row = await service.runs.find(ctx.param('run'))
    if (row === undefined || !(await mayRun(registry, 'view', user, service.runs.view(row, false))))
      throw new WorkflowsError('workflows_not_found')
    return row
  }

  const decide = (decision: 'approve' | 'reject') => (ctx: HttpContext) =>
    serve(ctx, async (user) => {
      parseNoQuery(ctx.query)
      const body = parseBody(await bodyOf(ctx), ['comment'])
      const view: ApprovalView = await service.decide(
        ctx.param('approval'),
        user,
        decision,
        body['comment'],
      )
      return json(200, { data: view })
    })

  return {
    machine: (ctx) =>
      serve(ctx, async (user) => {
        parseNoQuery(ctx.query)
        const info = await service.machines.available(machineOf(ctx), ctx.param('id'), user)
        if (info === undefined) return problem('workflows_not_found')
        return json(200, { data: info })
      }),
    history: (ctx) =>
      serve(ctx, async (user) => {
        const query = parseHistoryQuery(ctx.query)
        const page = await service.machines.history(
          machineOf(ctx),
          ctx.param('id'),
          user,
          query.before,
          query.limit,
        )
        if (page === undefined) return problem('workflows_not_found')
        return list(page.data, query.limit, page.nextCursor)
      }),
    transition: (ctx) =>
      serve(ctx, async (user) => {
        parseNoQuery(ctx.query)
        const machine = machineOf(ctx)
        const name = ctx.param('transition')
        const body = parseBody(await bodyOf(ctx), ['reason'])
        const result = await service.machines.transition(
          machine,
          ctx.param('id'),
          TRANSITION_NAME.test(name) ? name : '',
          {
            actor: user,
            ...(body['reason'] === undefined ? {} : { reason: body['reason'] as string }),
          },
        )
        if (result.kind === 'approval') return json(202, { data: { approval: result.approval } })
        return json(200, { data: { state: result.state, entry: result.entry } })
      }),
    approvals: (ctx) =>
      serve(ctx, async (user) => {
        const query = parseInboxQuery(ctx.query)
        const page = await service.approvals.inbox(user, query.status, query.cursor, query.limit)
        return list(page.data, query.limit, page.nextCursor)
      }),
    approval: (ctx) =>
      serve(ctx, async (user) => {
        parseNoQuery(ctx.query)
        const row = await service.approvals.find(ctx.param('approval'))
        if (row === undefined || !service.approvals.mayView(row, user))
          return problem('workflows_not_found')
        return json(200, { data: approvalView(row) })
      }),
    approve: decide('approve'),
    reject: decide('reject'),
    runs: (ctx) =>
      serve(ctx, async (user, registry) => {
        if (!(await mayRun(registry, 'viewAny', user))) return problem('workflows_forbidden')
        const query = parseRunsQuery(ctx.query)
        // Filter before paging (bounded): a page and its cursor only reflect runs the reader may view.
        const data: unknown[] = []
        let after = query.cursor
        let scanned = 0
        let exhausted = false
        while (data.length < query.limit && scanned < MAX_SCAN) {
          const rows = await service.runs.page(
            {
              ...(query.workflow === undefined ? {} : { workflow: query.workflow }),
              ...(query.status === undefined ? {} : { status: query.status }),
            },
            after,
            Math.min(200, MAX_SCAN - scanned),
          )
          if (rows.length === 0) {
            exhausted = true
            break
          }
          for (const row of rows) {
            scanned += 1
            after = idOf(row)
            const view = service.runs.view(row, false)
            if (await mayRun(registry, 'view', user, view)) data.push(view)
            if (data.length === query.limit) break
          }
        }
        const last =
          data.length === query.limit
            ? (data.at(-1) as { readonly id: string } | undefined)
            : undefined
        const next =
          last !== undefined ? last.id : !exhausted && scanned >= MAX_SCAN ? (after ?? null) : null
        return list(data, query.limit, next)
      }),
    run: (ctx) =>
      serve(ctx, async (user, registry) => {
        parseNoQuery(ctx.query)
        const row = await visibleRun(ctx, registry, user)
        const withData = await mayRun(registry, 'viewResults', user, service.runs.view(row, false))
        return json(200, {
          data: {
            ...service.runs.view(row, withData),
            events: await service.runs.events(idOf(row), withData),
          },
        })
      }),
    cancel: (ctx) =>
      serve(ctx, async (user, registry) => {
        parseNoQuery(ctx.query)
        parseBody(await bodyOf(ctx), [])
        const row = await visibleRun(ctx, registry, user)
        if (!(await mayRun(registry, 'cancel', user, service.runs.view(row, false))))
          return problem('workflows_forbidden')
        return json(200, { data: await service.runs.cancel(idOf(row), user) })
      }),
  }
}

/** A 4xx the framework raised about the request itself (415, 413, malformed JSON). */
/**
 * The request's JSON body, or `undefined` when it has none: a bodiless `POST …/approve` or
 * `…/cancel` is a complete request and must not be refused for its missing content type.
 */
async function bodyOf(ctx: HttpContext): Promise<unknown> {
  return ctx.request.body === null ? undefined : ctx.body()
}
