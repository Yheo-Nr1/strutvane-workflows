# CLAUDE.md: Strutvane Workflows (`@strutvane/workflows`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

State machines, durable workflows and approvals for Strutvane apps: typed transitions on a model column authorized by the app's policies with a history table; step-based runs (`step`, `sleep`, `waitForApproval`, `waitForEvent`) advanced by one framework queue job, resumable after crashes, each step's result recorded once; approvals assigned to users or roles with deadlines and one escalation. An **add-on**: depends only on `@strutvane/framework` (peer + dev, `^0.5.0`; dev pinned to 0.5.8) through its public subpaths, never on another add-on. Design: hub RFC-0041 (`docs/rfcs/0041-workflows.md`, draft hub#99).

## Status

- 0.1 in development on `feat/workflows-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from tooling `origin/main` `canonical/` (library profile).

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker: SQLite (`node:sqlite`) and PGlite run in process; migrations replay through the framework's real sandbox; the queue is the framework's `memory` connection driven with `processNext`.

## Boundaries (non-negotiable)

- Connections used: container tokens (`PolicyRegistryToken`, `LoggerToken`, `ClockToken`, `EventBusToken`, `QueueManagerToken`, `ScreenRegistryToken`; its own `WorkflowsToken`), HTTP routes (`app.addRoutes`), domain events (`workflows.*`), console commands and a scheduled task, the installer.
