/**
 * What the services need from the app, in one shape, so they never reach for globals and tests
 * can pass their own clock, dispatcher and event sink.
 *
 * @module
 */
import type { PolicyRegistry } from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import type { DefinitionRegistry } from './registry.ts'
import type { WorkflowsSettings } from './settings.ts'

/** The domain events the package emits (RFC-0041 §9). */
export type WorkflowsEvent =
  | 'workflows.transitioned'
  | 'workflows.approval.requested'
  | 'workflows.approval.escalated'
  | 'workflows.approval.decided'
  | 'workflows.run.started'
  | 'workflows.run.completed'
  | 'workflows.run.failed'
  | 'workflows.run.cancelled'
  | 'workflows.run.rejected'
  | 'workflows.run.stalled'

/**
 * The services' dependencies.
 *
 * @example
 * const deps: Deps = { settings, registry, now: () => clock.now(), logger, policies, emit, dispatch, tenancy: false }
 */
export interface Deps {
  readonly settings: WorkflowsSettings
  readonly registry: DefinitionRegistry
  /** Epoch ms (the app's clock, so tests control time). */
  readonly now: () => number
  readonly logger: Logger
  /** The app's policy registry. */
  readonly policies: () => PolicyRegistry
  /** Emit a domain event once the current transaction commits (never for rolled-back work). */
  readonly emit: (type: WorkflowsEvent, payload: Readonly<Record<string, unknown>>) => Promise<void>
  /** Queue the advance job for a run once the current transaction commits. */
  readonly dispatch: (runId: string, delaySeconds: number) => Promise<void>
  /** The app uses tenancy. */
  readonly tenancy: boolean
}
