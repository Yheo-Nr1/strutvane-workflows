/**
 * The files the workflows package writes into an app: `config/workflows.ts`, the run policy and
 * the `create_workflow_tables` migration. The app owns them afterwards (the Laravel way).
 *
 * The migration's file name carries a fixed timestamp, so installing twice (or in any order with
 * other packages) never creates a second copy: the installer only writes it when it is missing.
 *
 * @module
 */

/** Where the installer writes the config file, relative to the app root. */
export const CONFIG_PATH = 'config/workflows.ts'

/** Where the installer writes the run policy. */
export const POLICY_PATH = 'app/policies/workflow-run.policy.ts'

/** The migration's file name (without folder). */
export const MIGRATION_FILE_NAME = '2026_12_28_000000_create_workflow_tables.ts'

/** Where the installer writes the migration, relative to the app root. */
export const MIGRATION_PATH: string = `database/migrations/${MIGRATION_FILE_NAME}`

/**
 * The config file's source: plain data, so it can be cached with `node strut config:cache`.
 *
 * @example
 * await fs.write(CONFIG_PATH, CONFIG_SOURCE)
 */
export const CONFIG_SOURCE: string = `// Workflows (@strutvane/workflows): state machines, durable runs and approvals.
// Every value has a safe default; delete what you don't change.
//
// Definitions are code: register them in a provider's boot(), for example
//   workflows().register(InvoiceStatus, ExpenseApproval)
// Who may take a transition: transition<Name> on the model's own policy (deny by default).
// Who may see and cancel runs: app/policies/workflow-run.policy.ts.
import { defineConfig } from '@strutvane/framework'

export default defineConfig(() => ({
  /** Where the JSON API is served (its last segment starts with _ so it never meets a resource). */
  path: '/api/_workflows',
  /** Serve the JSON API. */
  routes: true,
  /** Register the admin screens (approvals inbox, runs). */
  screens: true,
  /** The queue the advance job uses; connection null means the app's default connection. */
  queue: { connection: null, queue: 'default' },
  /** The sweep that fires due timers (node strut workflows:tick), scheduled every minute. */
  tick: { schedule: true, batch: 100 },
  /** Rejecting an approval needs a comment. */
  approvals: { requireRejectComment: true },
  /** Hard limits for every run (sizes in bytes, durations like '365d'). */
  limits: {
    maxSteps: 50,
    maxInputBytes: 16384,
    maxResultBytes: 16384,
    maxContextBytes: 131072,
    maxDuration: '365d',
  },
}))
`

/**
 * The run policy's source: denies everyone until the app says who may do what.
 *
 * @example
 * await fs.write(POLICY_PATH, POLICY_SOURCE)
 */
export const POLICY_SOURCE: string = `// Who may see and cancel workflow runs (@strutvane/workflows). Deny by default.
// Runs are per team (tenant): every check below already runs inside the caller's team.
//
//   viewAny      GET /api/_workflows/runs (the team's runs)
//   view         one run and its event log (step names, kinds, times)
//   viewResults  the run's input and recorded step results (they can hold personal data)
//   cancel       POST /api/_workflows/runs/<id>/cancel
//
// Transitions are authorized on the model's own policy: a transition named submit needs
// transitionSubmit(user, record) to return true there. Approvals are decided by their assignees.
// Keep every state column readOnly in your resources: the generated CRUD API must not write it.
import type { AuthUser } from '@strutvane/framework'

interface RunRow {
  readonly id: string
  readonly workflow: string
  readonly version: number
  readonly status: string
  readonly startedBy: string | null
}

export default class WorkflowRunPolicy {
  viewAny(user: AuthUser | null): boolean {
    // For example: return user !== null && user.roles.includes('admin')
    void user
    return false
  }

  view(user: AuthUser | null, run: RunRow): boolean {
    // For example: return user !== null && (user.roles.includes('admin') || run.startedBy === String(user.id))
    void user
    void run
    return false
  }

  viewResults(user: AuthUser | null, run: RunRow): boolean {
    void user
    void run
    return false
  }

  cancel(user: AuthUser | null, run: RunRow): boolean {
    void user
    void run
    return false
  }
}
`

const TENANT_COLUMN = /^[a-z][a-z0-9_]{0,62}$/

function tenantLine(tenancy: boolean, column: string): string {
  if (!TENANT_COLUMN.test(column))
    throw new TypeError('The tenant column must be a lowercase column name, such as tenant_id.')
  return tenancy ? `        t.tenant('${column}')\n` : ''
}

/**
 * The migration's source. With tenancy on, every table but `workflow_timers` gets the tenant
 * column, so the ORM scopes it, its unique indexes become per tenant and PostgreSQL enables
 * row-level security for it (ADR-0007). `workflow_timers` is global on purpose: it holds ids,
 * kinds, times and tenant ids only, so the cross-tenant sweep can find due work (RFC-0041 §5.6).
 *
 * @example
 * await fs.write(MIGRATION_PATH, migrationSource(true))
 */
export function migrationSource(tenancy: boolean, column = 'tenant_id'): string {
  const tenant = tenantLine(tenancy, column)
  return `import { migration } from '@strutvane/framework/schema'

// The tables of @strutvane/workflows. { internal: true }: no generated API or screen; they are
// written only through @strutvane/workflows, which checks every rule (RFC-0041 §6).
// The unique (subject, subject_id, seq) and (machine, record_id, seq) indexes are the
// compare-and-set that keeps two workers or two approvers from both winning.
export default migration({
  up(schema) {
    schema.create(
      'workflow_runs',
      (t) => {
        t.uuid('id').primary()
${tenant}        t.string('workflow', 64)
        t.integer('version')
        t.string('fingerprint', 64)
        t.string('status', 16)
        t.integer('cursor').default(0)
        t.integer('seq').default(0)
        t.integer('attempt').default(0)
        t.integer('advances').default(0)
        t.json('input').nullable()
        t.json('results').nullable()
        t.timestamp('wake_at').nullable()
        t.timestamp('lease_until').nullable()
        t.string('waiting_for', 100).nullable()
        t.string('error_code', 64).nullable()
        t.string('started_by', 64).nullable()
        t.timestamps()
        t.timestamp('finished_at').nullable()
        t.index(['status'])
        t.index(['workflow', 'status'])
      },
      { internal: true },
    )
    schema.create(
      'workflow_events',
      (t) => {
        t.id()
${tenant}        t.string('subject', 16)
        t.uuid('subject_id')
        t.integer('seq')
        t.string('kind', 32)
        t.string('step', 64).nullable()
        t.integer('attempt').nullable()
        t.json('data').nullable()
        t.string('actor_id', 64).nullable()
        t.timestamps()
        t.unique(['subject', 'subject_id', 'seq'])
      },
      { internal: true },
    )
    schema.create(
      'workflow_approvals',
      (t) => {
        t.uuid('id').primary()
${tenant}        t.string('subject', 16)
        t.uuid('run_id').nullable()
        t.string('step', 64).nullable()
        t.string('machine', 64).nullable()
        t.string('record_id', 64).nullable()
        t.string('transition', 64).nullable()
        t.string('title', 200)
        t.json('assignee_users')
        t.json('assignee_roles')
        t.string('requested_by', 64).nullable()
        t.boolean('allow_self').default(false)
        t.string('status', 16)
        t.integer('seq').default(0)
        t.timestamp('deadline_at').nullable()
        t.json('escalation').nullable()
        t.timestamp('escalated_at').nullable()
        t.string('decided_by', 64).nullable()
        t.timestamp('decided_at').nullable()
        t.text('comment').nullable()
        t.timestamps()
        t.index(['status'])
        t.index(['machine', 'record_id', 'transition', 'status'])
      },
      { internal: true },
    )
    schema.create(
      'workflow_transitions',
      (t) => {
        t.id()
${tenant}        t.string('machine', 64)
        t.string('record_id', 64)
        t.integer('seq')
        t.string('transition', 64)
        t.string('from_state', 64)
        t.string('to_state', 64)
        t.string('actor_id', 64).nullable()
        t.string('reason', 500).nullable()
        t.uuid('approval_id').nullable()
        t.timestamps()
        t.unique(['machine', 'record_id', 'seq'])
        t.index(['machine', 'record_id', 'created_at'])
      },
      { internal: true },
    )
    schema.create(
      'workflow_timers',
      (t) => {
        t.id()
        t.string('tenant_key', 64).nullable()
        t.string('kind', 16)
        t.uuid('subject_id')
        t.timestamp('due_at')
        t.unique(['kind', 'subject_id'])
        t.index(['due_at'])
      },
      { internal: true${tenancy ? ', global: true' : ''} },
    )
  },
  down(schema) {
    schema.dropIfExists('workflow_timers')
    schema.dropIfExists('workflow_transitions')
    schema.dropIfExists('workflow_approvals')
    schema.dropIfExists('workflow_events')
    schema.dropIfExists('workflow_runs')
  },
})
`
}
