/**
 * `@strutvane/workflows`: typed state machines over models, durable workflows on the queue, and
 * approvals with deadlines and escalation (RFC-0041).
 *
 * @example
 * import { defineStateMachine, defineWorkflow, step, waitForApproval, workflows } from '@strutvane/workflows'
 *
 * @module
 */
export {
  type ApprovalSpec,
  type Assignees,
  MAX_ASSIGNEES,
  MAX_TITLE,
  type ResolvedApproval,
  type ResolvedAssignees,
  resolveApproval,
} from './approval-spec.ts'
export {
  type ApprovalService,
  type ApprovalStatus,
  type ApprovalSubject,
  type ApprovalView,
  type Decision,
  MAX_COMMENT,
} from './approvals.ts'
export { TICK_COMMAND, tickCommand } from './commands.ts'
export type { WorkflowsEvent } from './deps.ts'
export { type Duration, MAX_DURATION_SECONDS, parseDuration } from './duration.ts'
export {
  ISSUE_MESSAGES,
  isWorkflowsError,
  PROBLEMS,
  type RunErrorCode,
  WorkflowsError,
  type WorkflowsErrorCode,
  type WorkflowsProblem,
} from './errors.ts'
export { ADVANCE_JOB, type AdvanceData } from './jobs.ts'
export type { JsonObject, JsonValue } from './json.ts'
export {
  defineStateMachine,
  MAX_STATES,
  MAX_TRANSITIONS,
  type MachineModel,
  type StateMachine,
  type StateMachineConfig,
  type TransitionContext,
  type TransitionGuard,
  type TransitionHook,
  type TransitionSpec,
} from './machine.ts'
export {
  type AvailableTransition,
  type HistoryEntry,
  MAX_REASON,
  type MachineService,
  type TransitionOptions,
  type TransitionResult,
} from './machines.ts'
export { abilityFor, RUN_TARGET, TABLES } from './names.ts'
export type { RunAbility } from './policy.ts'
export type { Definition, DefinitionRegistry } from './registry.ts'
export {
  type AdvanceOutcome,
  advanceLimit,
  backoffSeconds,
  type RunEventView,
  type RunService,
  type RunStatus,
  type RunView,
  type StartOptions,
} from './runs.ts'
export { WorkflowsService } from './service.ts'
export {
  CONFIG_KEY,
  DEFAULT_LIMITS,
  DEFAULT_PATH,
  resolveSettings,
  type WorkflowLimits,
  type WorkflowsSettings,
} from './settings.ts'
export type { TickResult } from './tick.ts'
export { WorkflowsServiceToken } from './tokens.ts'
export {
  type AnyWorkflow,
  defineWorkflow,
  fingerprintOf,
  MAX_STEP_TIMEOUT,
  MAX_STEPS,
  MAX_TRIES,
  type RunContext,
  type StepContext,
  type StepFunction,
  type StepOptions,
  sleep,
  step,
  type WorkflowConfig,
  type WorkflowDefinition,
  type WorkflowStep,
  waitForApproval,
  waitForEvent,
} from './workflow.ts'
export { workflows } from './workflows.ts'
