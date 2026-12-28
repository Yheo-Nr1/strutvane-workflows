# NEXT: `feat/workflows-0.1`

Branch: `feat/workflows-0.1` (from `origin/main`, which held only README and LICENSE). Design: hub RFC-0041 (draft hub#99, branch `rfc/workflows`).

## Done
- RFC-0041 written in the hub (draft PR hub#99).
- Scaffold: synced library files copied verbatim from strutvane-tooling `origin/main` `canonical/`, package.json, changeset, CLAUDE.md, RELEASE-READINESS.md.
- Source: definitions (state machines, workflows, approval specs), registry, transitions with history, run engine (claim → execute → record with a lease; exactly-once results; retries, timeouts, cancel, stalled runs, change limit), approvals (assignees, decide once, deadline → one escalation → expiry), global timer index + `workflows:tick`, JSON API, two screens, provider, installer.
- Tests (SQLite and PGlite, in process): units with fuzzed parsers, state machines, durable runs, approvals, HTTP attack-style suites, tenancy and RLS as a non-owner role, provider, installer through the framework's kit, type-level tests.
- README (usage, HTTP API, events), changeset text, `installs.routes`.

## Results (agent-reported until the coordinator re-runs them)
- Before the gate: `vitest run --coverage` 137 passed (10 files); statements 95.83, branches 91.92, functions 99.25, lines 97.29.

## Next
- Gate 3x under lane b, security review, fixes, gate 3x again, PR (held until RFC-0041 is accepted).
- Bring RFC-0041 in line with the code (step timeout 1–75 s default 30; `timestamps()` on events and transitions; timer kinds `wake`/`deadline`; the change-limit formula; the approvals screen's status filter; framework gap 9 below).

## Framework gaps found while building (RFC-0041 §11 lists 1–8)
- **9. Queue tables in a tenancy app:** `queueTablesMigration()` (0.5.8) creates the queue tables `{ internal: true }` but not `{ global: true }`, so in a tenancy app the completed-job ledger (`DatabaseCompletedJobStore.find`), read inside a tenant job's tenant, fails with `TenantScopeMissingError`. The tests create them global; apps would hit this with any tenant-dispatched job on the database/memory queue. Proposed: create the queue tables `{ global: true }` (they're framework bookkeeping keyed by job id), or have the queue stores run outside tenant scope.
- **10. ORM timestamps ignore `ClockToken`:** `created_at`/`updated_at` use the wall clock while the package's own times use the app clock, so a test clock shows two clocks in one view. Harmless in production.

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).

## Not done / follow-ups
- Transition / approve buttons in the admin: blocked on the manifest's resource actions (RFC-0041 §11 gap 1).
- Add a `strutvane-workflows` target to strutvane-tooling `manifest.json`.
- Release order (HANDOFF 2026-12-09): merge the feature, then set `RELEASE_ENABLED`, then the version PR (never stage 0.0.0).
