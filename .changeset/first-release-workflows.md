---
"@strutvane/workflows": minor
---

First release of `@strutvane/workflows` for `@strutvane/framework` 0.5 (RFC-0041): state machines on a model column (`defineStateMachine`), authorized by the model's policy (`transition<Name>`, deny by default), with guards, hooks, reasons and a history table; durable workflows (`defineWorkflow` with `step`, `sleep`, `waitForApproval`, `waitForEvent`) advanced by one queue job, resumable, with retries, timeouts, idempotency keys, exactly-once results, cancellation and versioned definitions; approvals to users and roles with comments, a deadline and one escalation; a JSON API under `/api/_workflows`, approvals and runs screens, `workflows.*` domain events, the `workflows:tick` command (scheduled every minute) and `install:workflows`.
