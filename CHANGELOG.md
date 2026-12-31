# @strutvane/workflows

## 0.1.1

### Patch Changes

- dc1ef73: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.5.8 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.0

### Minor Changes

- 8652680: First release of `@strutvane/workflows` for `@strutvane/framework` ^0.5.8 (RFC-0041, accepted). What it includes:
  
  - **State machines** on a model column (`defineStateMachine`), authorized by the model's policy (`transition<Name>`, deny by default). With the framework's model catalog (0.6 and later), the policy is the one the app's API serves the table under. Each transition has guards, hooks, reasons and a history row; a compare-and-set reads the history before the record, and a deadlock answers 409.
  - **Durable workflows** (`defineWorkflow` with `step`, `sleep`, `waitForApproval`, `waitForEvent`; experimental in 0.1). Runs are advanced by one queue job and are resumable, with retries, timeouts, idempotency keys, exactly-once results, cancellation and versioned definitions.
  - **Approvals** to users and roles, with comments, a deadline and one escalation.
  - **HTTP and admin:** a JSON API under `/api/_workflows`, and approvals and runs screens (`workflows.*.view` permissions).
  - **Domain events:** `workflows.*`, with `version: 1` and an idempotency key.
  - **Commands:** `workflows:tick` (scheduled every minute) and `workflows:prune` (retention for finished runs).
  - **Installer:** `install:workflows`, which refuses table-name clashes and computed tenancy.
