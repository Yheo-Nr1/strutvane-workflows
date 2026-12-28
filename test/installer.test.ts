/**
 * The installer through the framework's real installer kit (staged, transactional writes), on a
 * skeleton-shaped app: what it writes, tenancy detection, idempotence, a clean uninstall, and a
 * migration that replays in the framework sandbox.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { replayInSandbox } from '@strutvane/framework/database'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import { describe, expect, it } from 'vitest'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_PATH,
  migrationSource,
  POLICY_PATH,
  POLICY_SOURCE,
} from '../src/install/stubs.ts'
import installerDefault, { installer } from '../src/installer.ts'
import { resolveSettings } from '../src/settings.ts'
import { tempDir } from './helpers/app.ts'

const PROVIDERS = `// The service providers that run at boot.
import type { AnyProvider } from '@strutvane/framework'
import { AppServiceProvider } from '../app/providers/app.provider.ts'

const providers: readonly AnyProvider[] = [AppServiceProvider]

export default providers
`

const CONFIG_INDEX = `import type { ConfigFiles } from '@strutvane/framework'
import app from './app.ts'

export default { app } satisfies ConfigFiles
`

const TENANCY = (
  enabled: boolean,
  column = 'tenant_id',
): string => `// Teams are off. The installer writes \`enabled: true\` when you answer yes to teams.
/* enabled: true in a block comment too */
export default {
  enabled: ${enabled},
  column: '${column}',
}
`

function skeleton(tenancy?: boolean, column?: string): string {
  const root = tempDir('workflows-install-')
  for (const dir of [
    'bootstrap',
    'config',
    join('database', 'migrations'),
    join('app', 'policies'),
  ])
    mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'bootstrap', 'providers.ts'), PROVIDERS)
  writeFileSync(join(root, 'config', 'index.ts'), CONFIG_INDEX)
  if (tenancy !== undefined)
    writeFileSync(join(root, 'config', 'tenancy.ts'), TENANCY(tenancy, column))
  writeFileSync(join(root, '.env'), 'APP_NAME=Blog\n')
  writeFileSync(join(root, '.env.example'), 'APP_NAME=\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "blog", "private": true }\n')
  return root
}

const read = (root: string, path: string): string => readFileSync(join(root, path), 'utf8')
const TABLES = [
  'workflow_runs',
  'workflow_events',
  'workflow_approvals',
  'workflow_transitions',
  'workflow_timers',
]

describe('installer', () => {
  it('writes config, policy and migration and lists the provider and config, without env keys', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)
    expect(read(root, CONFIG_PATH)).toBe(CONFIG_SOURCE)
    expect(read(root, POLICY_PATH)).toBe(POLICY_SOURCE)
    expect(read(root, MIGRATION_PATH)).not.toContain('t.tenant(')
    expect(read(root, '.env')).toBe('APP_NAME=Blog\n')
    expect(read(root, 'bootstrap/providers.ts')).toContain(
      "import { WorkflowsServiceProvider } from '@strutvane/workflows/provider'",
    )
    expect(read(root, 'config/index.ts')).toContain("import workflows from './workflows.ts'")
    expect(installerDefault).toBe(installer)
  })

  it('writes a config that the provider accepts as it is, equal to the defaults', async () => {
    const dir = tempDir('workflows-config-')
    const file = join(dir, 'workflows.ts')
    writeFileSync(file, CONFIG_SOURCE)
    const loaded = (await import(pathToFileURL(file).href)) as {
      default: { build: (env: never) => unknown }
    }
    expect(resolveSettings(loaded.default.build({} as never))).toEqual(resolveSettings(undefined))
  })

  it('detects tenancy from config/tenancy.ts, ignoring comments; an answer wins', async () => {
    const on = skeleton(true)
    await runInstaller(installer, { projectRoot: on })
    expect(read(on, MIGRATION_PATH)).toContain("t.tenant('tenant_id')")
    const off = skeleton(false)
    await runInstaller(installer, { projectRoot: off })
    expect(read(off, MIGRATION_PATH)).not.toContain('t.tenant(')
    const forced = skeleton(false)
    await runInstaller(installer, { projectRoot: forced, answers: { tenancy: true } })
    expect(read(forced, MIGRATION_PATH)).toContain("t.tenant('tenant_id')")
    const none = skeleton()
    await runInstaller(installer, { projectRoot: none, answers: { tenancy: false } })
    expect(read(none, MIGRATION_PATH)).not.toContain('t.tenant(')
  })

  it('uses the app’s tenant column and refuses unsafe ones', async () => {
    const root = skeleton(true, 'team_id')
    await runInstaller(installer, { projectRoot: root })
    const replay = await replayInSandbox(join(root, 'database', 'migrations'))
    const runs = replay.state.tables.find((t) => t.name === 'workflow_runs')
    expect(runs?.columns.find((c) => c.tenant === true)?.name).toBe('team_id')
    expect(() => migrationSource(true, "x'); drop")).toThrow(/lowercase column name/)
  })

  it('is idempotent and keeps the app’s own files', async () => {
    const root = skeleton()
    writeFileSync(join(root, CONFIG_PATH), '// mine\nexport default {}\n')
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, CONFIG_PATH)).toBe('// mine\nexport default {}\n')
    expect(await checkIdempotent(installer, { projectRoot: root })).toEqual([])
  })

  it('uninstalls the provider and config entry, and keeps files and data', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
    expect(read(root, 'config/index.ts')).toBe(CONFIG_INDEX)
    expect(read(root, MIGRATION_PATH)).toContain('workflow_runs')
  })

  it.each([false, true])(
    'the migration replays in the framework sandbox, internal, timers global (tenancy %s)',
    async (tenancy) => {
      const root = skeleton(tenancy)
      await runInstaller(installer, { projectRoot: root })
      const replay = await replayInSandbox(join(root, 'database', 'migrations'))
      for (const name of TABLES) {
        const table = replay.state.tables.find((t) => t.name === name)
        expect([name, table?.internal]).toEqual([name, true])
        expect([name, table?.columns.some((c) => c.tenant === true)]).toEqual([
          name,
          tenancy && name !== 'workflow_timers',
        ])
      }
      const timers = replay.state.tables.find((t) => t.name === 'workflow_timers')
      expect(timers?.global === true).toBe(tenancy)
      const events = replay.state.tables.find((t) => t.name === 'workflow_events')
      expect(events?.indexes.find((i) => i.unique)?.columns).toEqual(
        tenancy ? ['tenant_id', 'subject', 'subject_id', 'seq'] : ['subject', 'subject_id', 'seq'],
      )
    },
  )

  it('refuses, before writing anything, when the app already declares one of the tables', async () => {
    const root = skeleton(false)
    writeFileSync(
      join(root, 'database', 'migrations', '2026_01_01_000000_create_runs.ts'),
      "export default migration({ up(schema) { schema.create('workflow_runs', (t) => { t.id() }) } })\n",
    )
    mkdirSync(join(root, 'app', 'models'), { recursive: true })
    writeFileSync(
      join(root, 'app', 'models', 'timer.ts'),
      "export class Timer extends Model('workflow_timers') {}\n",
    )
    await expect(runInstaller(installer, { projectRoot: root })).rejects.toThrow(
      /already has a table "workflow_runs".*Also: "workflow_timers"/s,
    )
    for (const path of [CONFIG_PATH, POLICY_PATH, MIGRATION_PATH])
      expect(() => read(root, path)).toThrow()
    // Its own migration never counts as a clash: a second install still passes.
    const clean = skeleton(false)
    await runInstaller(installer, { projectRoot: clean })
    await runInstaller(installer, { projectRoot: clean })
    expect(read(clean, MIGRATION_PATH)).toContain('workflow_runs')
  })

  it('scans each real folder once, so links back to an ancestor never fan the scan out', async () => {
    const { symlinkSync } = await import('node:fs')
    const root = skeleton(false)
    const migrations = join(root, 'database', 'migrations')
    for (const name of ['loop-a', 'loop-b', 'loop-c'])
      symlinkSync(migrations, join(migrations, name), 'junction')
    symlinkSync(root, join(migrations, 'to-root'), 'junction')
    const started = Date.now()
    await runInstaller(installer, { projectRoot: root })
    expect(Date.now() - started).toBeLessThan(20_000)
    expect(read(root, MIGRATION_PATH)).toContain('workflow_runs')
  })

  it('finds every way an app declares a table, and nothing else', async () => {
    const { workflowTablesIn } = await import('../src/install/clash.ts')
    expect(workflowTablesIn("schema.create('workflow_runs', (t) => {})")).toEqual(['workflow_runs'])
    expect(workflowTablesIn('schema.rename("old", "workflow_events")')).toEqual(['workflow_events'])
    expect(
      workflowTablesIn('CREATE TABLE IF NOT EXISTS public."Workflow_Approvals" (id int)'),
    ).toEqual(['workflow_approvals'])
    expect(workflowTablesIn("t.json('workflow_runs'); const x = 'workflow_timers'")).toEqual([])
  })
})
