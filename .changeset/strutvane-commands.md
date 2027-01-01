---
"@strutvane/workflows": patch
---

`node strut workflows:tick` and `node strut workflows:prune` now exist (#13). `node strut` finds a package's commands through package.json `strutvane.commands` before the app boots, and this package declared none, so both answered "Unknown command" while the tick was still scheduled every minute: deadlines, escalations, sleeps, wait timeouts and lost-job recovery never ran on a real cron. The new `dist/cli.mjs` module exposes the provider's commands, each booting the app and running the command the provider registered; a missing provider is a configuration error (exit 3) that says to add `WorkflowsServiceProvider`.

README: the status line no longer says "not on npm yet"; transition names must be lowerCamelCase (they become policy methods), which the README now says; and the prune schedule example passes `--days=90` in the arguments array (in the name it would run a command that doesn't exist).
