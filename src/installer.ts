/**
 * `@strutvane/workflows/installer`: what `node strut install:workflows` (and `node strut add
 * workflows`) does to an app. Declared in package.json `strutvane.installer`.
 *
 * Install:
 * 0. refuses, before anything is staged, when the app already declares a table under one of the
 *    package's fixed names (`install/clash.ts`), or when `config/tenancy.ts` sets `enabled` from
 *    an expression and no `--tenancy` / `--no-tenancy` answer was given;
 * 1. writes `config/workflows.ts` and `app/policies/workflow-run.policy.ts` (deny-all; never
 *    overwriting yours);
 * 2. writes the `create_workflow_tables` migration (fixed name: installing twice never makes a
 *    second copy), with the tenant column when the app has tenancy (`--tenancy` / `--no-tenancy`,
 *    else `config/tenancy.ts` saying `enabled: true`);
 * 3. lists `WorkflowsServiceProvider` in `bootstrap/providers.ts` and `workflows` in
 *    `config/index.ts` (the devkit's `AppPatcher`: a file it doesn't recognise is left alone and
 *    the lines to add are printed).
 *
 * No `.env` keys: queue connections are the framework's own settings. Every step is idempotent
 * and independent of other packages, so the install order never changes the result.
 *
 * Uninstall removes the provider and the config-index entry, and keeps the config file, the
 * policy, the migration and the tables (dropping data is a migration's decision).
 *
 * @module
 */
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import { assertNoTableClash } from './install/clash.ts'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_PATH,
  migrationSource,
  POLICY_PATH,
  POLICY_SOURCE,
} from './install/stubs.ts'

const PROVIDER = { specifier: '@strutvane/workflows/provider', name: 'WorkflowsServiceProvider' }
const CONFIG = { specifier: './workflows.ts', name: 'workflows' }

/**
 * The installer (see the module docs).
 *
 * @example
 * await runInstaller(installer, { projectRoot: '/srv/shop', answers: { tenancy: true } })
 */
export const installer: DevkitInstaller = {
  name: '@strutvane/workflows',
  description: 'Workflows: config, run policy, workflow tables migration and provider',
  async install(ctx: DevkitInstallContext): Promise<void> {
    // First, before anything is staged: a clash or an unreadable tenancy refuses the whole install.
    await assertNoTableClash(ctx.projectRoot, [MIGRATION_PATH])
    const fresh = !(await ctx.fs.exists(MIGRATION_PATH))
    const { tenancy, column } = fresh ? await tenancyOf(ctx) : { tenancy: false, column: '' }
    await writeOnce(ctx, CONFIG_PATH, CONFIG_SOURCE)
    await writeOnce(ctx, POLICY_PATH, POLICY_SOURCE)
    if (fresh) {
      await ctx.fs.write(MIGRATION_PATH, migrationSource(tenancy, column))
      ctx.log.info(
        tenancy
          ? `Tenancy is on: runs, approvals and history get the tenant column ${column} (and row-level security on PostgreSQL).`
          : 'Tenancy is off: runs and approvals are shared by the whole app. If the app has teams, run install:workflows --tenancy before migrating.',
      )
    }
    await ctx.app.addProvider(PROVIDER)
    await ctx.app.addConfig(CONFIG)
    ctx.log.info(
      'Run `node strut migrate` to create the workflow tables (and `node strut queue:table` first if the app queues on the database).',
    )
    ctx.log.info(
      'Run the scheduler every minute (`node strut schedule:run` from cron) and a queue worker (`node strut queue:work`).',
    )
    ctx.log.info(
      'Register your state machines and workflows in a provider boot(): workflows().register(...). Keep every state column out of fillable (and readOnly in its resource) with a valid .default(), and say who may see and cancel runs in app/policies/workflow-run.policy.ts.',
    )
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await ctx.app.removeProvider(PROVIDER)
    await ctx.app.removeConfig(CONFIG)
    ctx.log.info(
      `Kept ${CONFIG_PATH}, ${POLICY_PATH}, the migrations and the tables. Remove them yourself if you no longer need them.`,
    )
  },
}

export default installer

async function writeOnce(ctx: DevkitInstallContext, path: string, source: string): Promise<void> {
  if (await ctx.fs.exists(path)) ctx.log.info(`${path} exists; kept as it is.`)
  else await ctx.fs.write(path, source)
}

/**
 * Does the app use tenancy, and with which column? An explicit answer (`--tenancy` /
 * `--no-tenancy`) wins; otherwise `config/tenancy.ts` (plain data in the skeleton) saying
 * `enabled: true`, and its `column` (default `tenant_id`). Comments are ignored: the skeleton's
 * own comment mentions `enabled: true` in prose.
 */
async function tenancyOf(
  ctx: DevkitInstallContext,
): Promise<{ readonly tenancy: boolean; readonly column: string }> {
  const exists = await ctx.fs.exists('config/tenancy.ts')
  const code = exists
    ? (await ctx.fs.read('config/tenancy.ts'))
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:'"])\/\/.*$/gm, '$1')
    : ''
  const column = /\bcolumn\s*:\s*['"]([a-z][a-z0-9_]{0,62})['"]/.exec(code)?.[1] ?? 'tenant_id'
  const answer = ctx.answers['tenancy']
  if (typeof answer === 'boolean') return { tenancy: answer, column }
  const literal = /\benabled\s*:\s*(true|false)\b/.exec(code)
  // `enabled: env(...)` or any other expression: guessing could write a migration without tenant
  // columns in a team app, so ask instead.
  if (literal === null && /\benabled\b/.test(code))
    throw new Error(
      'config/tenancy.ts sets enabled from an expression. Run install:workflows --tenancy or --no-tenancy.',
    )
  return { tenancy: literal?.[1] === 'true', column }
}
