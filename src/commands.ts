/**
 * `node strut workflows:tick`: handle the due timers once (RFC-0041 §5.6). The provider schedules
 * it every minute (`onOneServer`, `withoutOverlapping`); it is safe to run by hand at any time.
 *
 * @module
 */
import type { AnyCommand } from '@strutvane/framework/console'
import { defineCommand } from '@strutvane/framework/console'
import type { TickResult } from './tick.ts'

/** The command's name. */
export const TICK_COMMAND = 'workflows:tick'

/**
 * The `workflows:tick` command.
 *
 * @example
 * app.addCommand(tickCommand(() => app.run(() => service.tick())))
 */
export function tickCommand(run: () => Promise<TickResult>): AnyCommand {
  return defineCommand({
    name: TICK_COMMAND,
    description: 'Wake due workflow runs and handle approval deadlines',
    details:
      'Handles the oldest due timers (tick.batch in config/workflows.ts): dispatches the advance job of each due run and escalates or expires due approvals, each inside its own tenant. Scheduled every minute by the provider.',
    examples: ['node strut workflows:tick'],
    async run(ctx) {
      const result = await run()
      ctx.out.info(
        `Due ${String(result.due)}: woke ${String(result.woken)} run(s), handled ${String(result.deadlines)} deadline(s), ${String(result.failed)} failed (retried next minute).`,
      )
      return { data: result }
    },
  })
}
