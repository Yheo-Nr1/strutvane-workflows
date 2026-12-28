/**
 * `WorkflowsService`: what `workflows()` returns. It owns the definition registry and the three
 * services (machines, runs, approvals), and routes an approval's decision to what it gates (a run
 * step or a transition) inside the deciding transaction.
 *
 * @module
 */
import type { AuthUser } from '@strutvane/framework'
import {
  ApprovalService,
  type ApprovalView,
  viewOf as approvalView,
  type Decision,
} from './approvals.ts'
import type { Deps } from './deps.ts'
import { WorkflowsError } from './errors.ts'
import type { JsonObject } from './json.ts'
import type { StateMachine } from './machine.ts'
import {
  type AvailableTransition,
  type HistoryEntry,
  MachineService,
  type TransitionOptions,
  type TransitionResult,
} from './machines.ts'
import type { Row } from './orm.ts'
import { type PruneResult, pruneRuns } from './prune.ts'
import { type Definition, DefinitionRegistry } from './registry.ts'
import { type AdvanceOutcome, RunService, type RunView, type StartOptions } from './runs.ts'
import { type TickResult, tick } from './tick.ts'
import type { AnyWorkflow, WorkflowDefinition } from './workflow.ts'

/**
 * The service (one per app).
 *
 * @example
 * workflows().register(InvoiceStatus, ExpenseApproval)
 * const run = await workflows().start(ExpenseApproval, { expenseId: 42 })
 */
export class WorkflowsService {
  /** The registered definitions. */
  readonly registry: DefinitionRegistry
  /** State-machine transitions. */
  readonly machines: MachineService
  /** Durable runs. */
  readonly runs: RunService
  /** Approvals. */
  readonly approvals: ApprovalService
  readonly #deps: Deps

  constructor(deps: Omit<Deps, 'registry'>) {
    this.registry = new DefinitionRegistry(deps.settings.limits, deps.tenancy)
    const full: Deps = { ...deps, registry: this.registry }
    this.#deps = full
    this.approvals = new ApprovalService(full, (row, decider) => this.#decided(row, decider))
    this.machines = new MachineService(full, () => this.approvals)
    this.runs = new RunService(full, () => this.approvals)
  }

  /**
   * Register state machines and workflows (in a provider's `boot()`).
   *
   * @example
   * workflows().register(InvoiceStatus, ExpenseApprovalV1, ExpenseApprovalV2)
   */
  register(...definitions: readonly Definition[]): this {
    this.registry.register(...definitions)
    return this
  }

  /**
   * Start a run of the newest registered version.
   *
   * @example
   * const run = await workflows().start(ExpenseApproval, { expenseId: 42 }, { actor: user })
   */
  start<TInput extends JsonObject>(
    workflow: WorkflowDefinition<TInput>,
    input: NoInfer<TInput>,
    options?: StartOptions,
  ): Promise<RunView>
  start(workflow: string, input: unknown, options?: StartOptions): Promise<RunView>
  async start(
    workflow: AnyWorkflow | string,
    input: unknown,
    options: StartOptions = {},
  ): Promise<RunView> {
    return this.runs.start(workflow, input, options)
  }

  /**
   * Deliver an event a run waits for.
   *
   * @example
   * await workflows().signal(run.id, 'receipt.uploaded', { fileId: 9 })
   */
  async signal(runId: string, event: string, payload?: unknown): Promise<RunView> {
    return this.runs.signal(runId, event, payload)
  }

  /**
   * Cancel a run (app code is trusted; the HTTP API checks the `cancel` policy first).
   *
   * @example
   * await workflows().cancel(run.id)
   */
  async cancel(runId: string, actor: AuthUser | null = null): Promise<RunView> {
    return this.runs.cancel(runId, actor)
  }

  /**
   * A run by id (input and results included: app code is trusted), or `undefined`.
   *
   * @example
   * const run = await workflows().run(id)
   */
  async run(runId: string): Promise<RunView | undefined> {
    const row = await this.runs.find(runId)
    return row === undefined ? undefined : this.runs.view(row, true)
  }

  /**
   * Move a run forward now (what the queue job does).
   *
   * @example
   * await workflows().advance(run.id)
   */
  async advance(runId: string, signal?: AbortSignal): Promise<AdvanceOutcome> {
    return this.runs.advance(runId, signal)
  }

  /**
   * Request a transition. Pass `{ actor }` to check the policy (recommended), or
   * `{ actor: null, trusted: true }` for a system transition.
   *
   * @example
   * await workflows().transition(InvoiceStatus, invoice, 'submit', { actor: user })
   */
  async transition<TName extends string>(
    machine: StateMachine<string, TName, never>,
    record: unknown,
    name: NoInfer<TName>,
    options: TransitionOptions,
  ): Promise<TransitionResult> {
    return this.machines.transition(this.registry.requireMachine(machine), record, name, options)
  }

  /**
   * The record's state and the transitions `actor` may take now (`undefined` when not visible).
   *
   * @example
   * const info = await workflows().available(InvoiceStatus, invoice, user)
   */
  async available(
    machine: StateMachine<string, string, never>,
    record: unknown,
    actor: AuthUser | null,
  ): Promise<
    { readonly state: string | null; readonly transitions: AvailableTransition[] } | undefined
  > {
    return this.machines.available(this.registry.requireMachine(machine), record, actor)
  }

  /**
   * A record's transition history, newest first (`undefined` when not visible).
   *
   * @example
   * const page = await workflows().history(InvoiceStatus, invoice, user)
   */
  async history(
    machine: StateMachine<string, string, never>,
    record: unknown,
    actor: AuthUser | null,
    options: { readonly before?: number; readonly limit?: number } = {},
  ): Promise<{ readonly data: HistoryEntry[]; readonly nextCursor: string | null } | undefined> {
    return this.machines.history(
      this.registry.requireMachine(machine),
      record,
      actor,
      options.before,
      Math.min(Math.max(options.limit ?? 25, 1), 100),
    )
  }

  /**
   * Decide an approval as `user` (an assignee; never the requester unless the spec allows it).
   *
   * @example
   * await workflows().decide(approvalId, user, 'approve', 'Looks good')
   */
  async decide(
    approvalId: string,
    user: AuthUser | null,
    decision: Decision,
    comment?: unknown,
  ): Promise<ApprovalView> {
    return approvalView(await this.approvals.decide(approvalId, user, decision, comment))
  }

  /**
   * Handle the due timers once (what `workflows:tick` runs every minute).
   *
   * @example
   * const result = await workflows().tick()
   */
  async tick(): Promise<TickResult> {
    return tick(this.#deps, {
      wake: (runId) => this.#deps.dispatch(runId, 0),
      deadline: async (approvalId) => {
        await this.approvals.onDeadline(approvalId)
      },
    })
  }

  /**
   * Clear the personal data of runs (of the current tenant) finished more than `days` ago; keep
   * the audit rows (what `workflows:prune` runs; RFC-0041 §6.1).
   *
   * @example
   * await workflows().prune(90)
   */
  async prune(days: number, options: { readonly dryRun?: boolean } = {}): Promise<PruneResult> {
    if (!Number.isSafeInteger(days) || days < 1)
      throw new WorkflowsError('workflows_invalid_config', {
        message: 'prune(days): days must be a whole number of days, at least 1.',
      })
    return pruneRuns(this.#deps.now() - days * 86_400_000, { dryRun: options.dryRun === true })
  }

  async #decided(row: Row, decider: AuthUser | null): Promise<void> {
    if (row['subject'] === 'run') await this.runs.onApproval(row)
    else if (row['subject'] === 'transition') await this.machines.onApproval(row, decider)
    else throw new WorkflowsError('workflows_unavailable')
  }
}
