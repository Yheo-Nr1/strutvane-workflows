/**
 * The app's registered definitions: state machines by name, workflows by name and version.
 *
 * Definitions are code (they hold functions), so they can't live in the plain-data config: an app
 * registers them in a provider's `boot()` with `workflows().register(...)`. Registering is checked
 * against the app's limits (steps, durations), and refuses a second machine with the same name or
 * the same `(table, column)`, and a second workflow with the same name and version.
 *
 * @module
 */
import { resolveApproval } from './approval-spec.ts'
import { definitionError, WorkflowsError } from './errors.ts'
import type { JsonObject } from './json.ts'
import type { StateMachine } from './machine.ts'
import { checkMachineModel } from './model-check.ts'
import type { WorkflowLimits } from './settings.ts'
import type { AnyWorkflow, WorkflowDefinition } from './workflow.ts'

/** Anything `register()` accepts. */
export type Definition = StateMachine<string, string, never> | AnyWorkflow

/**
 * The registry (one per app).
 *
 * @example
 * registry.register(InvoiceStatus, ExpenseApproval)
 * registry.latest('expense-approval')?.version // 1
 */
export class DefinitionRegistry {
  readonly #limits: WorkflowLimits
  readonly #machines = new Map<string, StateMachine<string, string, unknown>>()
  readonly #workflows = new Map<string, Map<number, WorkflowDefinition<JsonObject>>>()

  readonly #tenancy: () => boolean

  /**
   * @param tenancy Whether the app uses tenancy, asked when a machine is registered (the
   *   provider decides it in `boot()`).
   */
  constructor(limits: WorkflowLimits, tenancy: () => boolean) {
    this.#limits = limits
    this.#tenancy = tenancy
  }

  /**
   * Register definitions (see the module docs).
   *
   * @throws WorkflowsError `workflows_invalid_definition`
   */
  register(...definitions: readonly Definition[]): void {
    for (const definition of definitions) {
      if (definition.kind === 'machine')
        this.#machine(definition as StateMachine<string, string, unknown>)
      else if (definition.kind === 'workflow')
        this.#workflow(definition as unknown as WorkflowDefinition<JsonObject>)
      else
        throw definitionError(
          'register() takes definitions from defineStateMachine() or defineWorkflow().',
        )
    }
  }

  /** A machine by name. */
  machine(name: string): StateMachine<string, string, unknown> | undefined {
    return this.#machines.get(name)
  }

  /** Every machine, in registration order. */
  machines(): readonly StateMachine<string, string, unknown>[] {
    return [...this.#machines.values()]
  }

  /** A workflow by name and version. */
  workflow(name: string, version: number): WorkflowDefinition<JsonObject> | undefined {
    return this.#workflows.get(name)?.get(version)
  }

  /** The highest registered version of a workflow. */
  latest(name: string): WorkflowDefinition<JsonObject> | undefined {
    const versions = this.#workflows.get(name)
    if (versions === undefined) return undefined
    return versions.get(Math.max(...versions.keys()))
  }

  /** Every registered workflow name. */
  workflowNames(): readonly string[] {
    return [...this.#workflows.keys()]
  }

  /**
   * The registered machine for `definition`, or `workflows_unknown_definition` (a machine object
   * that was never registered, or one registered under its name by someone else).
   */
  requireMachine(
    definition: StateMachine<string, string, never>,
  ): StateMachine<string, string, unknown> {
    const found = this.#machines.get(definition.name)
    if (found === undefined || found !== (definition as unknown))
      throw new WorkflowsError('workflows_unknown_definition', {
        message: `State machine ${definition.name} is not registered.`,
      })
    return found
  }

  #machine(machine: StateMachine<string, string, unknown>): void {
    const existing = this.#machines.get(machine.name)
    if (existing === machine) return
    if (existing !== undefined)
      throw definitionError(`State machine ${machine.name} is registered twice.`)
    for (const other of this.#machines.values())
      if (other.table === machine.table && other.column === machine.column)
        throw definitionError(
          `State machines ${other.name} and ${machine.name} both drive ${machine.table}.${machine.column}.`,
        )
    for (const transition of machine.transitions.values())
      if (transition.approval !== undefined && typeof transition.approval !== 'function')
        resolveApproval(transition.approval, this.#limits.maxDurationSeconds)
    checkMachineModel(machine, false, this.#tenancy())
    this.#machines.set(machine.name, machine)
  }

  #workflow(workflow: WorkflowDefinition<JsonObject>): void {
    const versions =
      this.#workflows.get(workflow.name) ?? new Map<number, WorkflowDefinition<JsonObject>>()
    const existing = versions.get(workflow.version)
    if (existing === workflow) return
    if (existing !== undefined)
      throw definitionError(
        `Workflow ${workflow.name} version ${String(workflow.version)} is registered twice.`,
      )
    const where = `Workflow ${workflow.name} v${String(workflow.version)}`
    if (workflow.steps.length > this.#limits.maxSteps)
      throw definitionError(
        `${where} has ${String(workflow.steps.length)} steps; config/workflows.ts allows ${String(this.#limits.maxSteps)} (limits.maxSteps).`,
      )
    const max = this.#limits.maxDurationSeconds
    for (const item of workflow.steps) {
      const seconds =
        item.kind === 'sleep'
          ? item.seconds
          : item.kind === 'event'
            ? (item.timeoutSeconds ?? 0)
            : 0
      if (seconds > max)
        throw definitionError(`${where}: step ${item.name} waits longer than limits.maxDuration.`)
      if (item.kind === 'approval' && typeof item.spec !== 'function')
        resolveApproval(item.spec, max)
    }
    versions.set(workflow.version, workflow)
    this.#workflows.set(workflow.name, versions)
  }
}
