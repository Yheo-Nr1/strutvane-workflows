# NEXT: `feat/workflows-0.1`

Branch: `feat/workflows-0.1` (from `origin/main`, which held only README and LICENSE). Design: hub RFC-0041 (draft hub#99, branch `rfc/workflows`).

## Done
- RFC-0041 written in the hub (draft PR hub#99).
- Scaffold: synced library files copied verbatim from strutvane-tooling `origin/main` `canonical/`, package.json, changeset, CLAUDE.md, RELEASE-READINESS.md.
- Source: definitions (state machines, workflows, approval specs), registry, transitions with history, run engine (claim → execute → record with a lease; exactly-once results; retries, timeouts, cancel, stalled runs, change limit), approvals (assignees, decide once, deadline → one escalation → expiry), global timer index + `workflows:tick`, JSON API, two screens, provider, installer.
- Tests (SQLite and PGlite, in process): units with fuzzed parsers, state machines, durable runs, approvals, HTTP attack-style suites, tenancy and RLS as a non-owner role, provider, installer through the framework's kit, type-level tests.
- README (usage, HTTP API, events), changeset text, `installs.routes`.
- Security review (security-reviewer agent): every finding addressed in a828de6 with regression tests in 6158fd6 (`test/hardening.test.ts` and the updated suites): model checks at register (state column not fillable, table keyed by `id`, same connection), deadlines applied when deciding, tenant-scoped timer writes, approval requests per transition through the event log, unknown transitions denied like forbidden ones, people-only decisions, exact actor ids, sanitized titles from data, the installer asking instead of guessing tenancy, peer `^0.5.8`. Two items are documented rather than coded: record visibility is the model policy's `view` (gap 11) and scan cursors aren't opaque (RFC-0041 residual risks).
- RFC-0041 brought in line with the code (hub 606ee2b).

## Results (agent-reported until the coordinator re-runs them)
- Before the review fixes: 137 passed (10 files).
- Gate on 6158fd6, lane b, `npm ci` then `npm run ci` 3x in a row: all green, each run 152 passed (10 test files plus type tests); statements 95.74, branches 91.67, functions 99.28, lines 97.29.

## Next
- **RFC-0041 accepted (hub#99, decision #170): the 14 package follow-ups of §17.** Done in code with tests (test/followups.test.ts, test/catalog.test.ts, installer and units additions): 1 CAS seq-before-load + 40001/40P01/1213 → 409; 2 boot fails without QueueManagerToken, tenancy + database queue warning; 3 ModelCatalogToken seam (src/model-catalog.ts); 4 global tables under tenancy and invalid state defaults refused; 5 events `version: 1` + `idempotencyKey` (run events' definition version is now `workflowVersion`); 6 `@experimental` on the durable runner; 7 `workflows:prune` (src/prune.ts, input/results now nullable); 8 tenancy decided in boot(), disagreement fails closed, timers with a non-UUID tenant key dropped; 10 RUN_ERRORS catalog, IssueCode type, 503 only for database/driver failures; 11 screen permissions `*.view`; 12 installer table-clash refusal (src/install/clash.ts, same rules as form-builder); 13 compat ^0.5.8, local helper renamed `workflowModel`.
- Done: README (item 9 narrowed: SQLite and PostgreSQL tested, MySQL/MariaDB untested in 0.1; signals, outbox, recovery path, NTP, residual risks, prune, screens), CLAUDE.md, changeset. Coverage run: 176 passed; 95.25 / 90.87 / 98.75 / 96.77.
- Security review of the delta done (0 critical, 0 high, 2 medium, 6 low). Fixed with regression tests: field-level read rules, an unbound catalog, deadlock handling outside transitions, approval key canonicalization, definition-detail leaks, prune rescans, link loops in the installer scan, repeated catalog warnings. Not changed by design: the 0.5.8 floor (coordinator: compat ^0.5.8, residual risk in README). Suite 182 passed; coverage 95.36 / 90.69 / 99.07 / 97.01.
- Still to do: gate 3x lane b (g3), PR body update ("RFC-0041 accepted in hub#99").

## Framework gaps found while building (RFC-0041 §11 lists 1–8)
- **9. Queue tables in a tenancy app:** `queueTablesMigration()` (0.5.8) creates the queue tables `{ internal: true }` but not `{ global: true }`, so in a tenancy app the completed-job ledger (`DatabaseCompletedJobStore.find`), read inside a tenant job's tenant, fails with `TenantScopeMissingError`. The tests create them global; apps would hit this with any tenant-dispatched job on the database/memory queue. Proposed: create the queue tables `{ global: true }` (they're framework bookkeeping keyed by job id), or have the queue stores run outside tenant scope.
- **10. ORM timestamps ignore `ClockToken`:** `created_at`/`updated_at` use the wall clock while the package's own times use the app clock, so a test clock shows two clocks in one view. Harmless in production.
- **11. Served-policy resolution isn't exported:** the framework's "never looser than the model's own API" check (`ServedPoliciesToken`) isn't public, so a record's workflow state here is gated by the model policy's `view` alone; route middleware on the model's API doesn't apply. Documented in the README.

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).

## Not done / follow-ups
- Transition / approve buttons in the admin: blocked on the manifest's resource actions (RFC-0041 §11 gap 1).
- Add a `strutvane-workflows` target to strutvane-tooling `manifest.json`.
- Release order (HANDOFF 2026-12-09): merge the feature, then set `RELEASE_ENABLED`, then the version PR (never stage 0.0.0).
