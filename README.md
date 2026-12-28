# strutvane-workflows

> **Status: 0.1 in development** (branch `feat/workflows-0.1`, not on npm yet). Design: hub [RFC-0041](https://github.com/vishwajit-vm/strutvane/blob/main/docs/rfcs/0041-workflows.md) (draft until accepted).

**State machines, durable workflows and approvals** for [Strutvane](https://github.com/vishwajit-vm/strutvane) apps, in the spirit of spatie/laravel-model-states, Laravel Workflow and Temporal-style durable execution: typed transitions on a model column authorized by your policies with a history table; step-based runs that survive crashes and record each step's result once; approvals with deadlines and one escalation.

| | |
|---|---|
| Package | `@strutvane/workflows` |
| Needs | `@strutvane/framework` `^0.5.0` (peer); a queue worker and the scheduler |
| License | MIT |

## What you get

- **State machines** (`defineStateMachine`): the states and transitions of a model column, checked at compile time. A transition is allowed only when the model's own policy says so (`transitionSubmit(user, record)`, deny by default), the record is in a `from` state and the guard passes. Every applied transition is a row in `workflow_transitions` (who, when, from, to, reason, approval).
- **Durable workflows** (`defineWorkflow`): `step`, `sleep`, `waitForApproval`, `waitForEvent`. A run is persisted, advanced by one framework queue job, and resumes where it stopped after a crash or deploy. Steps retry with backoff, time out, and get an idempotency key for the outside systems they call. A step's result is recorded once, even when a stuck worker comes back after another took over.
- **Approvals** assigned to users and/or roles, decided with a comment over HTTP (never by the requester), with a deadline and one escalation; an expired approval counts as a rejection. A deadline takes effect when it passes: deciding after it escalates or expires the request first, even if the scheduler is late. Approvals are decided by people (user actors) only. A transition can require one (`approval:`); a workflow waits for one (`waitForApproval`).
- A JSON API under `/api/_workflows`, two admin screens (approvals inbox, runs), domain events (`workflows.*`) for your notifications and audit, a `workflows:tick` command scheduled every minute.
- Per team (tenant) in a tenancy app, with row-level security on PostgreSQL.

## Install

```text
node strut install:workflows     # config/workflows.ts, app/policies/workflow-run.policy.ts, the tables migration, the provider
node strut queue:table           # only if the app queues on the database and has no queue tables yet
node strut migrate
```

Run a queue worker (`node strut queue:work`) and the scheduler every minute (`node strut schedule:run` from cron). `install:workflows` detects tenancy from `config/tenancy.ts` (or `--tenancy` / `--no-tenancy`) and adds no `.env` keys. Installing twice changes nothing; uninstalling removes the provider and config entry and keeps your files and data.

**Keep every state column out of `fillable`** (and `readOnly` in its resource), so the generated CRUD API can't write it: only transitions change it. `register()` refuses a machine whose state column is fillable, and a model on another database connection than the workflow tables.

## State machines

```ts
import { defineStateMachine } from '@strutvane/workflows'

export const InvoiceStatus = defineStateMachine({
  name: 'invoice-status',
  model: Invoice,                       // class Invoice extends Model('invoices')
  column: 'status',
  states: ['draft', 'submitted', 'approved', 'paid', 'void'],
  transitions: {
    submit: { from: 'draft', to: 'submitted' },
    approve: {
      from: 'submitted',
      to: 'approved',
      approval: ({ record }) => ({
        title: `Approve invoice ${record.number}`,
        assignees: { roles: ['finance-manager'] },
        deadline: '2d',
        escalate: { to: { roles: ['cfo'] }, deadline: '1d' },
      }),
    },
    pay: { from: 'approved', to: 'paid', guard: ({ record }) => record.total > 0 },
    void: { from: ['draft', 'submitted'], to: 'void', reason: 'required' },
  },
  after: { pay: async ({ record }) => { /* runs after commit; a failure is logged, never undone */ } },
})
```

Register definitions in a provider's `boot()` with `workflows().register(InvoiceStatus, ExpenseApproval)`, and authorize on the model's policy (`InvoicePolicy`): a transition named `submit` needs `transitionSubmit(user, invoice)` to return `true`. A missing method denies.

```ts
const result = await workflows().transition(InvoiceStatus, invoice, 'submit', { actor: user })
// { kind: 'applied', state: 'submitted', entry } or, for approve, { kind: 'approval', approval }
await workflows().transition(InvoiceStatus, invoice, 'pay', { actor: null, trusted: true }) // system: no policy, guard still runs
await workflows().available(InvoiceStatus, invoice, user) // { state, transitions this user may take now }
await workflows().history(InvoiceStatus, invoice, user)   // newest first
```

Checks run in a fixed order, so a caller learns nothing they shouldn't: can't see the record → 404; may not take the transition, or no transition has that name → 403; wrong state → 409 `workflows_invalid_transition`; guard or a `before` hook refuses → 409 `workflows_transition_blocked`; another transition won the race → 409 `workflows_state_conflict`. An approved transition is re-checked (state and guard, as the approver) when it is decided; if the record moved meanwhile, the decision stays and the move doesn't happen.

## Durable workflows

```ts
import { defineWorkflow, sleep, step, waitForApproval, waitForEvent } from '@strutvane/workflows'

export const ExpenseApproval = defineWorkflow<{ readonly expenseId: number; readonly amount: number }>({
  name: 'expense-approval',
  version: 1,
  input: ExpenseInput,                    // optional Standard Schema (Zod 4, Valibot, …)
  steps: [
    step('check', ({ input }) => ({ within: input.amount <= 500 })),
    waitForApproval('manager', ({ input }) => ({ title: `Expense ${input.expenseId}`, assignees: { roles: ['manager'] }, deadline: '3d' })),
    waitForEvent('receipt', 'receipt.uploaded', { timeout: '7d' }),
    sleep('cool-off', '1h'),
    step('pay', async ({ input, idempotencyKey, signal }) => {
      await payments.pay(input.expenseId, { idempotencyKey, signal }) // the provider deduplicates retries
      return { paid: true }
    }, { tries: 3, backoff: [10, 60], timeout: 30 }),
  ],
})

const run = await workflows().start(ExpenseApproval, { expenseId: 42, amount: 120 }, { actor: user })
await workflows().signal(run.id, 'receipt.uploaded', { fileId: 9 })
await workflows().cancel(run.id, user)
```

- A step's result must be plain JSON (it is stored); secret-looking keys (`password`, `token`, `apiKey`, …) are refused in inputs, results and event payloads. Inputs, results and the whole run have byte limits (`limits` in the config).
- **Steps run at least once, results are recorded exactly once.** A step can run again after a crash or a timeout, so anything it does outside the database must use `idempotencyKey` (stable per run and step).
- Timeouts are 1–75 seconds per step, enforced with `signal` and a lease; retries 1–10 with a list of delays or `'exponential'`. Sleeps, wait timeouts and approval deadlines may not exceed `limits.maxDuration` (365 days by default); a wait without a timeout (or an approval without a deadline) waits until it is signalled, decided or cancelled, and holds no timer.
- **Versions:** a run keeps the version it started with. Bump `version` when you change steps and keep the old definition registered until its runs finish. A run whose definition is missing or whose steps changed under the same version is held as `stalled` (never guessed) and resumes once the definition is back.
- Every run has a bound on how many changes it may make, so a definition can't loop forever.

## HTTP API

Under `/api/_workflows` (`path` moves it), with the app's API middleware. Lists answer `{ data, meta: { page: { size, hasMore, nextCursor } } }`; errors are RFC 9457 problems with stable codes.

| Route | Needs |
|---|---|
| `GET /machines/{machine}/{id}` | record `view`; the state and the transitions you may take now |
| `GET /machines/{machine}/{id}/history?cursor=&limit=` | record `view` |
| `POST /machines/{machine}/{id}/transitions/{transition}` `{ reason? }` | the policy ability; `200`, or `202 { approval }` |
| `GET /approvals?status=pending\|decided\|all&cursor=&limit=` | signed in; your approvals as an assignee |
| `GET /approvals/{id}` | assignee or requester |
| `POST /approvals/{id}/approve` `{ comment? }`, `POST /approvals/{id}/reject` `{ comment }` | assignee, not the requester |
| `GET /runs?workflow=&status=&cursor=&limit=` | `viewAny` and `view` on `WorkflowRun` |
| `GET /runs/{id}` | `view`; input and results only with `viewResults` |
| `POST /runs/{id}/cancel` | `view` and `cancel` |

Anything hidden, missing, malformed or in another team is the same `404 workflows_not_found`. **Who sees a record's state and history here is decided by the model policy's `view` alone:** route middleware on the model's own API (`role:`, `can:`) does not apply to these routes, so keep `view` as strict as that API. Unknown query parameters or body keys are refused. Without a team (tenancy on), every route answers `403 workflows_tenant_required`. Who may see and cancel runs is `app/policies/workflow-run.policy.ts` (denies everyone until you edit it).

## Events

Emitted after the transaction commits, through the framework event bus, never with inputs or results: `workflows.transitioned`, `workflows.approval.requested` / `.escalated` / `.decided`, `workflows.run.started` / `.completed` / `.failed` / `.cancelled` / `.rejected` / `.stalled`. Use them to notify assignees or write an audit trail; a failing listener is logged and never undoes the work.

## Not in 0.1

Transition and approve buttons in the admin (the framework's manifest has no resource actions yet), parallel branches and child workflows, more than one escalation, and delegation. Framework seams 0.1 is missing are listed in RFC-0041 §11.

## Development

```text
npm ci
npm run ci      # Biome, tsc, Vitest with coverage (SQLite and PGlite in process, no Docker), tsdown
```

## License

MIT. See [LICENSE](LICENSE) and [TRADEMARKS.md](TRADEMARKS.md).
