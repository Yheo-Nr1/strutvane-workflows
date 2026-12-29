/**
 * The provider in a real booted Application: settings at boot, the service and `workflows()`,
 * warnings (no tables, no queue), screens, routes off or moved, the tick command and schedule,
 * domain events after commit, and listener failures that never undo the work.
 */
import { EventBusToken } from '@strutvane/framework/core'
import { describe, expect, it } from 'vitest'
import { screens } from '../src/screens.ts'
import { WorkflowsService } from '../src/service.ts'
import { WorkflowsServiceToken } from '../src/tokens.ts'
import { workflows } from '../src/workflows.ts'
import { actor, workflowsApp } from './helpers/app.ts'
import { Single } from './helpers/definitions.ts'
import { flowApp } from './helpers/flow.ts'

type Command = { name: string; run(ctx: unknown): Promise<{ data: unknown }> }

describe('provider', () => {
  it('fails the boot on an invalid config, naming the setting', async () => {
    await expect(workflowsApp({ settings: { limits: { maxStep: 1 } } })).rejects.toThrow(
      /limits\.maxStep must be/,
    )
  })

  it('binds the service, and workflows() finds it inside the app only', async () => {
    const t = await workflowsApp()
    expect(t.app.make(WorkflowsServiceToken)).toBeInstanceOf(WorkflowsService)
    expect(await t.as(undefined, async (service) => service === workflows())).toBe(true)
    expect(() => workflows()).toThrow()
    const { Application } = await import('@strutvane/framework')
    const bare = Application.configure({
      basePath: t.basePath,
      env: { APP_ENV: 'testing' },
    }).create()
    await expect(bare.run(async () => workflows())).rejects.toMatchObject({
      code: 'workflows_not_installed',
    })
  })

  it('warns when the tables or the queue are missing, and is quiet otherwise', async () => {
    const fine = await workflowsApp()
    expect(fine.logger.messages('warn')).toEqual([])
    const bare = await workflowsApp({ tables: false })
    expect(bare.logger.messages('warn')).toContain(
      'workflows: the workflow tables are not in the schema',
    )
    // Without config/queue.ts the framework's default (sync) connection advances runs inline.
    const noQueue = await workflowsApp({ queue: false })
    await noQueue.as(undefined, async (s) => {
      s.register(Single)
    })
    const run = await noQueue.as(undefined, (s) => s.start(Single, {}))
    expect(await noQueue.as(undefined, (s) => s.run(run.id))).toMatchObject({ status: 'completed' })
    expect(noQueue.logger.messages('warn')).toEqual([])
  })

  it('describes the approvals and runs screens on the configured path, and boots with screens off', async () => {
    const list = screens('/api/_flows')
    expect(list.map((r) => [r.screen.id, r.permission])).toEqual([
      ['workflows.approvals', 'workflows.approvals.view'],
      ['workflows.runs', 'workflows.runs.view'],
    ])
    expect(JSON.stringify(list)).toContain('/api/_flows/approvals')
    expect(JSON.stringify(list)).not.toContain('/api/_workflows')
    const off = await workflowsApp({ settings: { screens: false } })
    expect(off.logger.messages('warn')).toEqual([])
  })

  it('moves the routes with path', async () => {
    const moved = await workflowsApp({ settings: { path: '/api/_flows' } })
    expect((await moved.call('GET', '/api/_flows/approvals', { actor: actor('1') })).status).toBe(
      200,
    )
    expect(
      (await moved.call('GET', '/api/_workflows/approvals', { actor: actor('1') })).status,
    ).toBe(404)
  })

  it('registers the tick command and schedules it every minute unless turned off', async () => {
    const t = await flowApp()
    const command = t.app.commands.find((c) => c.name === 'workflows:tick') as Command | undefined
    expect(command).toBeDefined()
    await t.run((s) => s.start(Single, {}))
    const lines: string[] = []
    const result = await command?.run({
      args: {},
      flags: {},
      out: { info: (line: string) => lines.push(line) },
    })
    expect(result?.data).toMatchObject({ due: 1, woken: 1 })
    expect(lines.join('\n')).toContain('woke 1 run(s)')
    expect(t.app.schedules.length).toBeGreaterThan(0)
    const off = await workflowsApp({ settings: { tick: { schedule: false } } })
    expect(off.app.schedules.length).toBe(0)
  })

  it('emits domain events after commit, and a failing listener never undoes the work', async () => {
    const t = await flowApp()
    t.app.make(EventBusToken).on('workflows.run.started', () => {
      throw new Error('listener down with secret 42')
    })
    const run = await t.run((s) => s.start(Single, {}))
    await t.drain()
    expect(await t.run((s) => s.run(run.id))).toMatchObject({ status: 'completed' })
    expect(t.events.map((e) => e.type)).toEqual([
      'workflows.run.started',
      'workflows.run.completed',
    ])
    expect(JSON.stringify(t.logger.entries)).not.toContain('secret 42')
  })
})
