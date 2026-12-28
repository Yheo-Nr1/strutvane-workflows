/**
 * `@strutvane/workflows/provider`: wires workflows into an app. The installer lists
 * {@link WorkflowsServiceProvider} in `bootstrap/providers.ts`.
 *
 * It connects to the app only through the framework's public seams (integration map):
 *
 * - **Container tokens:** its own `WorkflowsServiceToken` (what `workflows()` returns);
 *   `PolicyRegistryToken`, `LoggerToken`, `ClockToken`, `EventBusToken`, `QueueManagerToken` and
 *   `ScreenRegistryToken` from the framework.
 * - **Queue:** the `workflows.advance` job (registered in `boot()`).
 * - **Scheduler and console:** `workflows:tick`, every minute on one server.
 * - **Domain events:** `workflows.*` on the app's event bus, after commit.
 * - **HTTP + screens:** the JSON API under `path` in the `api` group, and two admin screens.
 *
 * Failure scenarios:
 * - **Invalid `config/workflows.ts`:** the boot fails naming the setting.
 * - **Tables missing** (migration not run): one warning naming the command; requests answer
 *   `503 workflows_unavailable`; the rest of the app is unaffected.
 * - **No queue manager:** one warning; runs then advance only through `workflows:tick`.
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
import { afterCommit } from '@strutvane/framework/database'
import type { JobDefinition } from '@strutvane/framework/queue'
import { QueueManagerToken } from '@strutvane/framework/queue'
import { TICK_COMMAND, tickCommand } from './commands.ts'
import type { Deps } from './deps.ts'
import { describe } from './errors.ts'
import { createHandlers, type WorkflowsHandlers } from './http/handlers.ts'
import { type AdvanceData, advanceJob } from './jobs.ts'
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
    const tenancy = tenancyOn(app)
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
      emit: async (type, payload) => {
        if (!app.container.has(EventBusToken)) return
        const bus = app.make(EventBusToken)
        await afterCommit(async () => {
          try {
            await bus.emit(type, payload)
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
    if (settings.tickSchedule)
      app.addSchedule((schedule) => {
        schedule.command(TICK_COMMAND).everyMinute().onOneServer().withoutOverlapping(5)
      })
  }

  override boot(app: Application): void {
    const settings = this.#settings ?? resolveSettings(undefined)
    const logger = app.make(LoggerToken).child({ module: 'workflows' })
    const job = this.#job
    if (job !== undefined && app.container.has(QueueManagerToken))
      app.make(QueueManagerToken).jobs.register(job)
    else
      logger.warn('workflows: no queue is configured; runs advance only through workflows:tick', {
        hint: 'Configure config/queue.ts (node strut queue:table for the database driver) and run a worker.',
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

/** Does the app use tenancy (`config/tenancy.ts` saying `enabled: true`)? */
function tenancyOn(app: Application): boolean {
  const repository = app.configRepository
  const tenancy: unknown = repository.has('tenancy') ? repository.get('tenancy') : undefined
  return (
    typeof tenancy === 'object' &&
    tenancy !== null &&
    (tenancy as { readonly enabled?: unknown }).enabled === true
  )
}
