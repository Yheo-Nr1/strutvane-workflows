/**
 * `@strutvane/workflows/provider`: wires workflows into an app. The installer lists
 * {@link WorkflowsServiceProvider} in `bootstrap/providers.ts`.
 *
 * It connects to the app only through the framework's public seams (integration map):
 *
 * - **Container tokens:** its own `WorkflowsServiceToken` (what `workflows()` returns);
 *   `PolicyRegistryToken`, `ModelCatalogToken` (when bound, framework 0.6+), `LoggerToken`,
 *   `ClockToken`, `EventBusToken`, `QueueManagerToken` and `ScreenRegistryToken` from the
 *   framework.
 * - **Queue:** the `workflows.advance` job (registered in `boot()`).
 * - **Scheduler and console:** `workflows:tick`, every minute on one server; `workflows:prune`.
 * - **Domain events:** `workflows.*` on the app's event bus, after commit, each with
 *   `version: 1` and an `idempotencyKey`.
 * - **HTTP + screens:** the JSON API under `path` in the `api` group, and two admin screens.
 *
 * **Tenancy is decided in `boot()`**, the runtime's way: the ORM's own setting where the framework
 * exposes it (`tenantColumn()`, 0.6+), else the `tenancy` config (`config/tenancy.ts`); and it
 * must agree with the workflow tables' shape (a tenant column or not). A disagreement stops the
 * boot (fail closed): serving runs unscoped in a teams app, or refusing every statement in a
 * single-tenant one, would both be wrong.
 *
 * Failure scenarios:
 * - **Invalid `config/workflows.ts`:** the boot fails naming the setting.
 * - **No queue manager:** the boot fails (`workflows_invalid_config`): the tick only dispatches,
 *   so runs would never move. Always bound in a v2 app.
 * - **Tenancy disagreement** (above): the boot fails naming the fix.
 * - **Tenancy with the database queue:** one warning until the framework's queue tables are
 *   global (RFC-0041 §11 gap 9, framework#101); use another driver for `queue.connection`.
 * - **Tables missing** (migration not run): one warning naming the command; requests answer
 *   `503 workflows_unavailable`; the rest of the app is unaffected.
 * - **A queue push fails:** logged by name; the run's timer makes the tick push it again.
 *
 * @module
 */
import { type Application, PolicyRegistryToken, ServiceProvider } from '@strutvane/framework'
import {
  ClockToken,
  EventBusToken,
  LoggerToken,
  ScreenRegistryToken,
} from '@strutvane/framework/core'
import * as database from '@strutvane/framework/database'
import { afterCommit, runWithTenant } from '@strutvane/framework/database'
import type { JobDefinition } from '@strutvane/framework/queue'
import { QueueManagerToken } from '@strutvane/framework/queue'
import { pruneCommand, TICK_COMMAND, tickCommand } from './commands.ts'
import type { Deps } from './deps.ts'
import { describe, WorkflowsError } from './errors.ts'
import { createHandlers, type WorkflowsHandlers } from './http/handlers.ts'
import { type AdvanceData, advanceJob } from './jobs.ts'
import { modelCatalogToken } from './model-catalog.ts'
import { TABLES } from './names.ts'
import { tableKnown } from './orm.ts'
import { PACKAGE_NAME, screens } from './screens.ts'
import { WorkflowsService } from './service.ts'
import { CONFIG_KEY, resolveSettings, type WorkflowsSettings } from './settings.ts'
import { WorkflowsServiceToken } from './tokens.ts'

export { RUN_TARGET } from './names.ts'
export { WorkflowsServiceToken } from './tokens.ts'

/**
 * The service provider (see the module docs).
 *
 * @example
 * // bootstrap/providers.ts
 * const providers: readonly AnyProvider[] = [AppServiceProvider, WorkflowsServiceProvider]
 */
export class WorkflowsServiceProvider extends ServiceProvider {
  #settings: WorkflowsSettings | undefined
  #job: JobDefinition<AdvanceData> | undefined
  #queueWarned = false
  #tenancy: boolean | undefined

  /** The resolved settings (after `register()`). */
  get settings(): WorkflowsSettings | undefined {
    return this.#settings
  }

  override register(app: Application): void {
    const repository = app.configRepository
    const settings = resolveSettings(
      repository.has(CONFIG_KEY) ? repository.get(CONFIG_KEY) : undefined,
    )
    this.#settings = settings
    // Decided in boot(); until then (an app provider registering machines before this boot) the
    // config answers, which boot() then confirms or refuses.
    const tenancy = (): boolean => this.#tenancy ?? tenancyFromConfig(app)
    const catalogToken = modelCatalogToken()
    // Resolved on first use: the logger, clock, bus and queue are bound by the time anything runs.
    const logger = () => app.make(LoggerToken).child({ module: 'workflows' })
    const deps: Omit<Deps, 'registry'> = {
      settings,
      tenancy,
      now: () => app.make(ClockToken).now(),
      get logger() {
        return logger()
      },
      policies: () => app.make(PolicyRegistryToken),
      catalog: () => {
        if (catalogToken === undefined) return 'absent'
        return app.container.has(catalogToken) ? app.make(catalogToken) : 'unbound'
      },
      emit: async (type, key, payload) => {
        if (!app.container.has(EventBusToken)) return
        const bus = app.make(EventBusToken)
        // `version` and `idempotencyKey` last: a payload can never override them.
        const event = { ...payload, version: 1, idempotencyKey: key }
        await afterCommit(async () => {
          try {
            await bus.emit(type, event)
          } catch (error) {
            logger().warn('workflows: an event listener failed (the work stays)', {
              event: type,
              ...describe(error),
            })
          }
        })
      },
      dispatch: (runId, delaySeconds) => this.#dispatch(app, runId, delaySeconds),
    }
    const service = new WorkflowsService(deps)
    this.#job = advanceJob((runId, signal) => service.advance(runId, signal))
    app.container.value(WorkflowsServiceToken, service)
    if (settings.routes) {
      let handlers: WorkflowsHandlers | undefined
      const ready = (): WorkflowsHandlers => {
        handlers ??= createHandlers({
          service,
          policies: () => app.make(PolicyRegistryToken),
          logger: logger(),
          tenancy,
        })
        return handlers
      }
      app.addRoutes(
        (router) => {
          router
            .get('/machines/{machine}/{id}', (ctx) => ready().machine(ctx))
            .name('workflows.machines.show')
          router
            .get('/machines/{machine}/{id}/history', (ctx) => ready().history(ctx))
            .name('workflows.machines.history')
          router
            .post('/machines/{machine}/{id}/transitions/{transition}', (ctx) =>
              ready().transition(ctx),
            )
            .name('workflows.machines.transition')
          router
            .get('/approvals', (ctx) => ready().approvals(ctx))
            .name('workflows.approvals.index')
          router
            .get('/approvals/{approval}', (ctx) => ready().approval(ctx))
            .name('workflows.approvals.show')
          router
            .post('/approvals/{approval}/approve', (ctx) => ready().approve(ctx))
            .name('workflows.approvals.approve')
          router
            .post('/approvals/{approval}/reject', (ctx) => ready().reject(ctx))
            .name('workflows.approvals.reject')
          router.get('/runs', (ctx) => ready().runs(ctx)).name('workflows.runs.index')
          router.get('/runs/{run}', (ctx) => ready().run(ctx)).name('workflows.runs.show')
          router
            .post('/runs/{run}/cancel', (ctx) => ready().cancel(ctx))
            .name('workflows.runs.cancel')
        },
        { prefix: settings.path, group: 'api' },
      )
    }
    app.addCommand(tickCommand(() => app.run(() => service.tick())))
    app.addCommand(
      pruneCommand({
        tenancy,
        run: (days, options) =>
          app.run(() =>
            options.tenant === undefined
              ? service.prune(days, options)
              : runWithTenant(options.tenant, () => service.prune(days, options)),
          ),
      }),
    )
    if (settings.tickSchedule)
      app.addSchedule((schedule) => {
        schedule.command(TICK_COMMAND).everyMinute().onOneServer().withoutOverlapping(5)
      })
  }

  override boot(app: Application): void {
    const settings = this.#settings ?? resolveSettings(undefined)
    // Without a queue manager the tick dispatches into nothing: runs would never move.
    if (!app.container.has(QueueManagerToken))
      throw new WorkflowsError('workflows_invalid_config', {
        message:
          'Workflows need the framework queue (QueueManagerToken is not bound): runs advance only through queue jobs.',
        hint: 'Boot the app through the v2 Application (it binds the queue), and configure config/queue.ts.',
      })
    const logger = app.make(LoggerToken).child({ module: 'workflows' })
    const tenancy = decideTenancy(app)
    this.#tenancy = tenancy
    const job = this.#job
    if (job !== undefined) app.make(QueueManagerToken).jobs.register(job)
    if (tenancy && queueDriver(app, settings.connection) === 'database')
      logger.warn('workflows: tenancy with the database queue can not advance runs yet', {
        hint: "The framework's queue tables are not global yet (framework#101): set queue.connection in config/workflows.ts to a redis or other non-database connection until then.",
      })
    if (settings.screens && app.container.has(ScreenRegistryToken)) {
      const registrar = app.make(ScreenRegistryToken).for(PACKAGE_NAME)
      for (const screen of screens(settings.path)) registrar.add(screen)
    }
    const missing = (['runs', 'events', 'approvals', 'transitions', 'timers'] as const).filter(
      (table) => !tableKnown(table),
    )
    if (missing.length > 0)
      logger.warn('workflows: the workflow tables are not in the schema', {
        tables: missing.length,
        hint: 'Run node strut migrate (node strut install:workflows writes the migration).',
      })
  }

  async #dispatch(app: Application, runId: string, delaySeconds: number): Promise<void> {
    const job = this.#job
    const settings = this.#settings
    if (job === undefined || settings === undefined || !app.container.has(QueueManagerToken)) return
    try {
      let call = job.with({ runId }).onQueue(settings.queue).afterCommit()
      if (settings.connection !== null) call = call.onConnection(settings.connection)
      if (delaySeconds > 0) call = call.delay(delaySeconds)
      await app.make(QueueManagerToken).dispatch(call)
    } catch (error) {
      // The run's timer row stays: workflows:tick pushes it again within a minute.
      if (!this.#queueWarned) {
        this.#queueWarned = true
        app
          .make(LoggerToken)
          .child({ module: 'workflows' })
          .warn('workflows: a queue push failed; workflows:tick retries it', describe(error))
      }
    }
  }
}

export default WorkflowsServiceProvider

/**
 * Decide tenancy (see the module docs): the ORM's setting where the framework exposes it, else the
 * config; then the workflow tables must agree. Throws on any disagreement.
 */
function decideTenancy(app: Application): boolean {
  const configured = tenancyFromConfig(app)
  const orm = ormTenancy()
  if (orm !== undefined && orm !== configured)
    throw new WorkflowsError('workflows_invalid_config', {
      message: `The ORM says tenancy is ${orm ? 'on' : 'off'} but the tenancy config says ${configured ? 'on' : 'off'}.`,
      hint: 'Keep tenancy in one place (config/tenancy.ts) and restart.',
    })
  const decided = orm ?? configured
  const tables = tablesTenancy()
  if (tables !== undefined && tables !== decided)
    throw new WorkflowsError('workflows_invalid_config', {
      message: decided
        ? 'The app has tenancy but the workflow tables have no tenant column.'
        : 'The workflow tables have a tenant column but the app has no tenancy.',
      hint: decided
        ? 'Roll back create_workflow_tables, run node strut install:workflows --tenancy (delete the old migration first), then node strut migrate.'
        : 'Turn tenancy on in config/tenancy.ts, or reinstall the tables with install:workflows --no-tenancy.',
    })
  return decided
}

/** The ORM's own tenancy (`tenantColumn()`, framework 0.6+), or `undefined` when not exposed. */
function ormTenancy(): boolean | undefined {
  const read: unknown = Reflect.get(database, 'tenantColumn')
  if (typeof read !== 'function') return undefined
  try {
    return (read as () => unknown)() !== undefined
  } catch {
    return undefined
  }
}

/** Do the workflow tables carry a tenant column (`undefined` before the migration ran)? */
function tablesTenancy(): boolean | undefined {
  if (!tableKnown('runs')) return undefined
  const Runs = database.Model as unknown as (table: string) => {
    info(): { readonly columns: ReadonlyMap<string, { readonly tenant?: unknown }> }
  }
  return [...Runs(TABLES.runs).info().columns.values()].some((column) => column.tenant === true)
}

/** The driver of the queue connection workflows dispatch on (`undefined` when it can't be told). */
function queueDriver(app: Application, connection: string | null): string | undefined {
  const repository = app.configRepository
  const queue: unknown = repository.has('queue') ? repository.get('queue') : undefined
  if (typeof queue !== 'object' || queue === null) return undefined
  const { default: fallback, connections } = queue as {
    readonly default?: unknown
    readonly connections?: unknown
  }
  const name = connection ?? (typeof fallback === 'string' ? fallback : undefined)
  if (name === undefined || typeof connections !== 'object' || connections === null)
    return undefined
  const entry: unknown = Reflect.get(connections, name)
  if (typeof entry !== 'object' || entry === null) return undefined
  const driver: unknown = Reflect.get(entry, 'driver')
  return typeof driver === 'string' ? driver : undefined
}

/** Does the `tenancy` config (`config/tenancy.ts`) say `enabled: true`? */
function tenancyFromConfig(app: Application): boolean {
  const repository = app.configRepository
  const tenancy: unknown = repository.has('tenancy') ? repository.get('tenancy') : undefined
  return (
    typeof tenancy === 'object' &&
    tenancy !== null &&
    (tenancy as { readonly enabled?: unknown }).enabled === true
  )
}
