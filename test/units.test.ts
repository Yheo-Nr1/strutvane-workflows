/**
 * Pure units: names, durations, JSON checks, text, settings, approval specs, definitions, the
 * registry, retry maths, error helpers and the strict query parsers.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { resolveApproval } from '../src/approval-spec.ts'
import { MAX_DURATION_SECONDS, parseDuration } from '../src/duration.ts'
import {
  definitionError,
  describe as describeError,
  ISSUE_MESSAGES,
  type IssueCode,
  invalid,
  isConcurrencyFailure,
  isDatabaseFailure,
  issue,
  isTenantRequired,
  isUniqueViolation,
  isWorkflowsError,
  PROBLEMS,
  RUN_ERRORS,
  WorkflowsError,
} from '../src/errors.ts'
import {
  parseBody,
  parseHistoryQuery,
  parseInboxQuery,
  parseNoQuery,
  parseRunsQuery,
} from '../src/http/query.ts'
import { checkJson, isPlainObject, jsonIssues, MAX_DEPTH } from '../src/json.ts'
import { defineStateMachine } from '../src/machine.ts'
import { recordKey } from '../src/machines.ts'
import { abilityFor, EVENT_NAME, RECORD_ID } from '../src/names.ts'
import { actorOf } from '../src/policy.ts'
import { DefinitionRegistry } from '../src/registry.ts'
import { advanceLimit, backoffSeconds } from '../src/runs.ts'
import { DEFAULT_LIMITS, DEFAULT_PATH, resolveSettings } from '../src/settings.ts'
import { int, iso, json, millis, text } from '../src/store.ts'
import { cleanText } from '../src/text.ts'
import {
  defineWorkflow,
  fingerprintOf,
  sleep,
  step,
  waitForApproval,
  waitForEvent,
} from '../src/workflow.ts'

/** A stand-in model class (only its table and name are read). */
const Model = Object.assign(class Invoice {}, { table: 'invoices' }) as never

const code = (fn: () => unknown): string | undefined => {
  try {
    fn()
    return undefined
  } catch (error) {
    return isWorkflowsError(error) ? `${error.code}: ${error.message}` : String(error)
  }
}

describe('names', () => {
  it('turns transition names into policy abilities', () => {
    expect(abilityFor('submit')).toBe('transitionSubmit')
    expect(abilityFor('markPaid')).toBe('transitionMarkPaid')
  })

  it('accepts dotted event names and refuses others', () => {
    expect(EVENT_NAME.test('receipt.uploaded')).toBe(true)
    expect(EVENT_NAME.test('a')).toBe(true)
    for (const bad of ['', 'Receipt', 'a..b', '.a', 'a.', 'a b', 'a/b'])
      expect(EVENT_NAME.test(bad)).toBe(false)
  })

  it('accepts integer and UUID record ids only', () => {
    expect(RECORD_ID.test('42')).toBe(true)
    expect(RECORD_ID.test('0194d2a0-0000-7000-8000-000000000001')).toBe(true)
    for (const bad of ['0', '-1', '1.5', '../1', '1;drop', 'abc', '', '9'.repeat(19)])
      expect(RECORD_ID.test(bad)).toBe(false)
  })

  it('reads record keys from ids and records', () => {
    expect(recordKey('42')).toBe(42)
    expect(recordKey(42)).toBe(42)
    expect(recordKey({ id: 7 })).toBe(7)
    expect(recordKey('0194D2A0-0000-7000-8000-000000000001')).toBe(
      '0194d2a0-0000-7000-8000-000000000001',
    )
    expect(recordKey({ id: { id: 1 } })).toBeUndefined()
    expect(recordKey(0)).toBeUndefined()
    expect(recordKey(1.5)).toBeUndefined()
    expect(recordKey('x')).toBeUndefined()
    expect(recordKey(null)).toBeUndefined()
    expect(recordKey('99999999999999999')).toBeUndefined()
  })
})

describe('durations', () => {
  it('parses seconds and short texts', () => {
    expect(parseDuration(0)).toBe(0)
    expect(parseDuration(90)).toBe(90)
    expect(parseDuration('30s')).toBe(30)
    expect(parseDuration('15m')).toBe(900)
    expect(parseDuration('2h')).toBe(7200)
    expect(parseDuration('3d')).toBe(259_200)
  })

  it('refuses everything else and caps the length', () => {
    for (const bad of [
      -1,
      1.5,
      Number.NaN,
      '1w',
      '1',
      'm',
      ' 1m',
      '1m ',
      '1.5h',
      null,
      {},
      Number.POSITIVE_INFINITY,
    ])
      expect(parseDuration(bad)).toBeUndefined()
    expect(parseDuration('11d', 10 * 86_400)).toBeUndefined()
    expect(parseDuration(MAX_DURATION_SECONDS + 1, Number.MAX_SAFE_INTEGER)).toBeUndefined()
  })

  it('never returns more than the cap (property)', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.integer(), fc.string()),
        fc.integer({ min: 0, max: MAX_DURATION_SECONDS }),
        (value, cap) => {
          const seconds = parseDuration(value, cap)
          return (
            seconds === undefined ||
            (Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= cap)
          )
        },
      ),
    )
  })
})

describe('run data checks', () => {
  it('accepts plain JSON and returns a copy', () => {
    const input = { a: [1, 'x', null, true, { b: 2 }] }
    const copy = checkJson(input, ['input'], 1000)
    expect(copy).toEqual(input)
    expect(copy).not.toBe(input)
  })

  it('refuses non-JSON values with every issue', () => {
    const issues = jsonIssues(
      { d: new Date(0), f: Number.NaN, u: [undefined], c: new (class X {})(), g: () => 1 },
      ['input'],
      10_000,
    )
    expect(issues.map((i) => i.code)).toEqual([
      'not_json',
      'not_json',
      'not_json',
      'not_json',
      'not_json',
    ])
    expect(code(() => checkJson({ n: 1n }, ['input'], 100))).toMatch(/^workflows_validation_failed/)
  })

  it('refuses secret-looking and reserved keys anywhere', () => {
    expect(code(() => checkJson({ nested: [{ apiKey: 'x' }] }, ['input'], 1000))).toMatch(
      /^workflows_payload_secret/,
    )
    expect(code(() => checkJson({ password: 'x' }, ['input'], 1000))).toMatch(
      /^workflows_payload_secret/,
    )
    const proto = JSON.parse('{"__proto__": {"x": 1}}') as unknown
    expect(code(() => checkJson(proto, ['input'], 1000))).toMatch(/^workflows_validation_failed/)
    expect(jsonIssues({ constructor: 1 }, [], 100)[0]?.code).toBe('reserved_key')
  })

  it('limits depth and size', () => {
    let deep: unknown = 1
    for (let i = 0; i <= MAX_DEPTH + 1; i++) deep = [deep]
    expect(jsonIssues(deep, ['input'], 10_000).at(-1)?.code).toBe('too_deep')
    expect(code(() => checkJson({ s: 'x'.repeat(200) }, ['input'], 100))).toMatch(
      /^workflows_payload_too_large/,
    )
    expect(jsonIssues('€'.repeat(40), ['input'], 100)[0]?.code).toBe('too_large')
  })

  it('stops after 20 issues', () => {
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, Number.NaN]))
    expect(jsonIssues(many, [], 10_000).length).toBe(20)
  })

  it('only plain objects are objects', () => {
    expect(isPlainObject({})).toBe(true)
    expect(isPlainObject(Object.create(null))).toBe(true)
    expect(isPlainObject([])).toBe(false)
    expect(isPlainObject(new Map())).toBe(false)
    expect(isPlainObject(null)).toBe(false)
  })

  it('never accepts a value whose JSON differs from it (property)', () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        if (jsonIssues(value, ['x'], 1_000_000).length > 0) return true
        return JSON.stringify(JSON.parse(JSON.stringify(value))) === JSON.stringify(value)
      }),
    )
  })
})

describe('text', () => {
  it('normalises and trims', () => {
    expect(cleanText('  Cafe\u0301 ', 10)).toEqual({ ok: true, text: 'Café' })
  })

  it('refuses bidi, zero-width and control characters but keeps ZWJ/ZWNJ', () => {
    for (const bad of ['pay \u202Eoot', 'a\u200Bb', 'a\u0000b', 'a\u0007', 'a\uE000', 'a\uD800b'])
      expect(cleanText(bad, 100)).toEqual({ ok: false, problem: 'invalid_characters' })
    expect(cleanText('क्\u200Dष', 10).ok).toBe(true)
    expect(cleanText('a\nb', 10)).toEqual({ ok: false, problem: 'invalid_characters' })
    expect(cleanText('a\nb\tc\r\n', 10, { multiline: true }).ok).toBe(true)
  })

  it('counts code points and handles empties', () => {
    expect(cleanText('😀😀', 2).ok).toBe(true)
    expect(cleanText('😀😀😀', 2)).toEqual({ ok: false, problem: 'too_long' })
    expect(cleanText('  ', 5)).toEqual({ ok: false, problem: 'empty' })
    expect(cleanText('  ', 5, { optional: true })).toEqual({ ok: true, text: '' })
    expect(cleanText(5, 5)).toEqual({ ok: false, problem: 'invalid_type' })
  })
})

describe('settings', () => {
  it('has safe defaults', () => {
    const settings = resolveSettings(undefined)
    expect(settings.path).toBe(DEFAULT_PATH)
    expect(settings.limits).toEqual(DEFAULT_LIMITS)
    expect(settings.requireRejectComment).toBe(true)
    expect(settings.connection).toBeNull()
    expect(settings.queue).toBe('default')
    expect(settings.tickBatch).toBe(100)
  })

  it('reads every setting', () => {
    const settings = resolveSettings({
      path: '/api/v2/_flows',
      routes: false,
      screens: false,
      queue: { connection: 'redis', queue: 'workflows' },
      tick: { schedule: false, batch: 10 },
      approvals: { requireRejectComment: false },
      limits: {
        maxSteps: 5,
        maxInputBytes: 100,
        maxResultBytes: 200,
        maxContextBytes: 300,
        maxDuration: '30d',
      },
    })
    expect(settings).toMatchObject({
      path: '/api/v2/_flows',
      routes: false,
      screens: false,
      connection: 'redis',
      queue: 'workflows',
      tickSchedule: false,
      tickBatch: 10,
      requireRejectComment: false,
      limits: {
        maxSteps: 5,
        maxInputBytes: 100,
        maxResultBytes: 200,
        maxContextBytes: 300,
        maxDurationSeconds: 30 * 86_400,
      },
    })
  })

  it('refuses unknown keys and bad values, naming the setting', () => {
    const cases: [unknown, string][] = [
      [{ limit: {} }, 'limit'],
      [{ limits: { maxStep: 1 } }, 'limits.maxStep'],
      [{ path: '/api/workflows' }, 'path'],
      [{ path: 'api/_w' }, 'path'],
      [{ path: '/api/../_w' }, 'path'],
      [{ routes: 'yes' }, 'routes'],
      [{ queue: { connection: 'bad name' } }, 'queue.connection'],
      [{ queue: { queue: '' } }, 'queue.queue'],
      [{ tick: { batch: 0 } }, 'tick.batch'],
      [{ limits: { maxSteps: 201 } }, 'limits.maxSteps'],
      [{ limits: { maxDuration: '1s' } }, 'limits.maxDuration'],
      [{ limits: { maxDuration: '9999d' } }, 'limits.maxDuration'],
      ['nope', '(root)'],
      [{ queue: [] }, 'queue'],
    ]
    for (const [input, name] of cases)
      expect(code(() => resolveSettings(input))).toContain(`${name} must be`)
  })
})

describe('approval specs', () => {
  const max = 365 * 86_400

  it('resolves users, roles, deadlines and the escalation', () => {
    const spec = resolveApproval(
      {
        title: ' Pay ',
        assignees: { users: [7, 'u-8', 7], roles: ['manager'] },
        deadline: '2d',
        escalate: { to: { roles: ['cfo'] }, deadline: '1d' },
      },
      max,
    )
    expect(spec).toEqual({
      title: 'Pay',
      assignees: { users: ['7', 'u-8'], roles: ['manager'] },
      deadlineSeconds: 172_800,
      escalation: { assignees: { users: [], roles: ['cfo'] }, deadlineSeconds: 86_400 },
      allowSelf: false,
    })
  })

  it('refuses incomplete or unsafe specs', () => {
    const bad: unknown[] = [
      null,
      { title: 'x' },
      { title: '', assignees: { roles: ['a'] } },
      { title: 'a\u202E', assignees: { roles: ['a'] } },
      { title: 'x', assignees: {} },
      { title: 'x', assignees: { roles: [] } },
      { title: 'x', assignees: { roles: ['bad role'] } },
      { title: 'x', assignees: { users: [-1] } },
      { title: 'x', assignees: { users: Array.from({ length: 51 }, (_, i) => i) } },
      { title: 'x', assignees: { groups: ['a'] } },
      { title: 'x', assignees: { roles: ['a'] }, deadline: '0s' },
      { title: 'x', assignees: { roles: ['a'] }, deadline: '400d' },
      { title: 'x', assignees: { roles: ['a'] }, escalate: { to: { roles: ['b'] } } },
      { title: 'x', assignees: { roles: ['a'] }, deadline: '1d', escalate: 'b' },
      {
        title: 'x',
        assignees: { roles: ['a'] },
        deadline: '1d',
        escalate: { to: { roles: ['b'] }, after: 1 },
      },
      { title: 'x', assignees: { roles: ['a'] }, allowSelfApproval: 'yes' },
      { title: 'x', assignees: { roles: ['a'] }, extra: 1 },
    ]
    for (const spec of bad)
      expect(code(() => resolveApproval(spec, max))).toMatch(/^workflows_invalid_definition/)
  })
})

describe('state machine definitions', () => {
  const base = {
    name: 'invoice-status',
    model: Model,
    column: 'status',
    states: ['draft', 'sent'],
    transitions: { send: { from: 'draft', to: 'sent' } },
  } as const

  it('builds a checked definition', () => {
    const machine = defineStateMachine({
      ...base,
      initial: 'draft',
      transitions: { send: { from: ['draft'], to: 'sent', label: 'Send', reason: 'required' } },
    })
    const send = machine.transitions.get('send')
    expect(send?.ability).toBe('transitionSend')
    expect(send?.reasonRequired).toBe(true)
    expect([...(send?.from ?? [])]).toEqual(['draft'])
    expect(machine.table).toBe('invoices')
  })

  it('refuses every malformed definition', () => {
    const bad: Record<string, unknown>[] = [
      { name: 'Bad' },
      { model: {} },
      { column: 'Status' },
      { states: [] },
      { states: ['a', 'a'] },
      { states: ['Bad'] },
      { initial: 'nope' },
      { transitions: {} },
      { transitions: 'x' },
      { transitions: { 'bad-name': { from: 'draft', to: 'sent' } } },
      { transitions: { send: { from: 'nope', to: 'sent' } } },
      { transitions: { send: { from: 'draft', to: 'nope' } } },
      { transitions: { send: { from: [], to: 'sent' } } },
      { transitions: { send: { from: 'draft', to: 'sent', guard: 1 } } },
      { transitions: { send: { from: 'draft', to: 'sent', reason: 'maybe' } } },
      { transitions: { send: { from: 'draft', to: 'sent', approval: 5 } } },
      { transitions: { send: { from: 'draft', to: 'sent', label: '' } } },
      { transitions: { send: { from: 'draft', to: 'sent', other: 1 } } },
      { transitions: { send: null } },
      { before: { nope: () => undefined } },
      { after: { send: 1 } },
      { after: 'x' },
      { states: Array.from({ length: 51 }, (_, i) => `s${i}`) },
    ]
    for (const override of bad)
      expect(code(() => defineStateMachine({ ...base, ...override } as never))).toMatch(
        /^workflows_invalid_definition/,
      )
  })
})

describe('workflow definitions', () => {
  it('builds steps with defaults', () => {
    const s = step('a', () => 1)
    expect(s).toMatchObject({ kind: 'step', tries: 3, timeoutSeconds: 30, backoff: [10, 60, 300] })
    expect(sleep('b', '1h')).toMatchObject({ kind: 'sleep', seconds: 3600 })
    expect(waitForEvent('c', 'x.y', { timeout: '1d', onTimeout: 'continue' })).toMatchObject({
      timeoutSeconds: 86_400,
      onTimeout: 'continue',
    })
    expect(waitForApproval('d', { title: 't', assignees: { roles: ['r'] } })).toMatchObject({
      onReject: 'fail',
    })
    expect(step('e', () => 1, { backoff: 'exponential' }).kind).toBe('step')
  })

  it('refuses bad steps', () => {
    const bad: (() => unknown)[] = [
      () => step('Bad', () => 1),
      () => step('a', 1 as never),
      () => step('a', () => 1, { tries: 0 }),
      () => step('a', () => 1, { tries: 11 }),
      () => step('a', () => 1, { backoff: [] }),
      () => step('a', () => 1, { backoff: [-1] }),
      () => step('a', () => 1, { backoff: 'linear' as never }),
      () => step('a', () => 1, { timeout: 76 }),
      () => step('a', () => 1, { timeout: 0 }),
      () => sleep('a', '1w' as never),
      () => waitForEvent('a', 'Bad'),
      () => waitForEvent('a', `${'a'.repeat(101)}`),
      () => waitForEvent('a', 'x', { timeout: '0s' }),
      () => waitForEvent('a', 'x', { onTimeout: 'skip' as never }),
      () => waitForApproval('a', 5 as never),
      () =>
        waitForApproval(
          'a',
          { title: 't', assignees: { roles: ['r'] } },
          { onReject: 'skip' as never },
        ),
      () => defineWorkflow({ name: 'Bad', version: 1, steps: [sleep('a', 1)] }),
      () => defineWorkflow({ name: 'a', version: 0, steps: [sleep('a', 1)] }),
      () => defineWorkflow({ name: 'a', version: 1.5, steps: [sleep('a', 1)] }),
      () => defineWorkflow({ name: 'a', version: 1, steps: [] }),
      () => defineWorkflow({ name: 'a', version: 1, steps: [sleep('a', 1), sleep('a', 2)] }),
      () =>
        defineWorkflow({ name: 'a', version: 1, steps: [{ kind: 'loop', name: 'x' } as never] }),
      () => defineWorkflow({ name: 'a', version: 1, input: {} as never, steps: [sleep('a', 1)] }),
    ]
    for (const fn of bad) expect(code(fn)).toMatch(/^workflows_invalid_definition/)
  })

  it('fingerprints the step list', () => {
    const a = defineWorkflow({
      name: 'a',
      version: 1,
      steps: [sleep('x', 1), waitForEvent('y', 'e.one')],
    })
    const b = defineWorkflow({
      name: 'a',
      version: 1,
      steps: [sleep('x', 99), waitForEvent('y', 'e.one')],
    })
    const c = defineWorkflow({
      name: 'a',
      version: 1,
      steps: [sleep('x', 1), waitForEvent('y', 'e.two')],
    })
    expect(a.fingerprint).toBe(b.fingerprint)
    expect(a.fingerprint).not.toBe(c.fingerprint)
    expect(fingerprintOf([sleep('x', 1)])).toMatch(/^[0-9a-f]{32}$/)
  })
})

describe('registry', () => {
  const machine = defineStateMachine({
    name: 'm',
    model: Model,
    column: 'status',
    states: ['a', 'b'],
    transitions: { go: { from: 'a', to: 'b' } },
  })

  it('registers machines and versions and finds the newest', () => {
    const registry = new DefinitionRegistry(DEFAULT_LIMITS, () => false)
    const v1 = defineWorkflow({ name: 'w', version: 1, steps: [sleep('s', 1)] })
    const v2 = defineWorkflow({ name: 'w', version: 2, steps: [sleep('s', 1)] })
    registry.register(machine, v1, v2, v1)
    expect(registry.latest('w')).toBe(v2)
    expect(registry.workflow('w', 1)).toBe(v1)
    expect(registry.latest('none')).toBeUndefined()
    expect(registry.machine('m')).toBe(machine)
    expect(registry.machines()).toEqual([machine])
    expect(registry.workflowNames()).toEqual(['w'])
    expect(registry.requireMachine(machine)).toBe(machine)
  })

  it('refuses duplicates, clashes and limits', () => {
    const registry = new DefinitionRegistry(
      { ...DEFAULT_LIMITS, maxSteps: 1, maxDurationSeconds: 60 },
      () => false,
    )
    registry.register(machine)
    const twin = defineStateMachine({
      name: 'm',
      model: Model,
      column: 'status',
      states: ['a'],
      transitions: { go: { from: 'a', to: 'a' } },
    })
    const sameColumn = defineStateMachine({
      name: 'n',
      model: Model,
      column: 'status',
      states: ['a'],
      transitions: { go: { from: 'a', to: 'a' } },
    })
    expect(code(() => registry.register(twin))).toMatch(/registered twice/)
    expect(code(() => registry.register(sameColumn))).toMatch(/both drive invoices.status/)
    expect(code(() => registry.requireMachine(twin))).toMatch(/^workflows_unknown_definition/)
    expect(
      code(() =>
        registry.register(
          defineWorkflow({ name: 'w', version: 1, steps: [sleep('a', 1), sleep('b', 1)] }),
        ),
      ),
    ).toMatch(/limits.maxSteps/)
    expect(
      code(() =>
        registry.register(defineWorkflow({ name: 'w', version: 1, steps: [sleep('a', 61)] })),
      ),
    ).toMatch(/limits.maxDuration/)
    expect(
      code(() =>
        registry.register(
          defineWorkflow({
            name: 'w',
            version: 1,
            steps: [waitForEvent('a', 'e', { timeout: 120 })],
          }),
        ),
      ),
    ).toMatch(/limits.maxDuration/)
    expect(
      code(() =>
        registry.register(
          defineWorkflow({
            name: 'w',
            version: 1,
            steps: [
              waitForApproval('a', { title: 't', assignees: { roles: ['r'] }, deadline: 120 }),
            ],
          }),
        ),
      ),
    ).toMatch(/^workflows_invalid_definition/)
    const gated = defineStateMachine({
      name: 'g',
      model: Object.assign(class X {}, { table: 'x' }) as never,
      column: 'status',
      states: ['a', 'b'],
      transitions: { go: { from: 'a', to: 'b', approval: { title: 't', assignees: {} } as never } },
    })
    expect(code(() => registry.register(gated))).toMatch(/^workflows_invalid_definition/)
    const ok = defineWorkflow({ name: 'w', version: 1, steps: [sleep('a', 1)] })
    registry.register(ok)
    expect(
      code(() =>
        registry.register(defineWorkflow({ name: 'w', version: 1, steps: [sleep('b', 1)] })),
      ),
    ).toMatch(/registered twice/)
    expect(code(() => registry.register({ kind: 'other' } as never))).toMatch(
      /^workflows_invalid_definition/,
    )
  })
})

describe('retry maths and limits', () => {
  it('computes backoff delays', () => {
    expect(backoffSeconds([10, 60], 1)).toBe(10)
    expect(backoffSeconds([10, 60], 2)).toBe(60)
    expect(backoffSeconds([10, 60], 5)).toBe(60)
    expect(backoffSeconds('exponential', 1)).toBe(2)
    expect(backoffSeconds('exponential', 3)).toBe(8)
    expect(backoffSeconds('exponential', 30)).toBe(3600)
  })

  it('bounds the changes a run may make', () => {
    expect(
      advanceLimit(defineWorkflow({ name: 'a', version: 1, steps: [sleep('s', 1)] }) as never),
    ).toBe(24)
    expect(
      advanceLimit(
        defineWorkflow({
          name: 'a',
          version: 1,
          steps: [step('s', () => 1, { tries: 3 })],
        }) as never,
      ),
    ).toBe(28)
  })
})

describe('errors and stored values', () => {
  it('builds problems from the catalog', () => {
    const error = new WorkflowsError('workflows_not_found')
    expect(error.status).toBe(404)
    expect(error.message).toBe(PROBLEMS.workflows_not_found.title)
    expect(invalid(Array.from({ length: 30 }, () => issue(['a'], 'required'))).issues).toHaveLength(
      20,
    )
    expect(issue(['comment'], 'too_long', { max: 5 }, 'comment').message).toBe(
      'The comment may have at most 5 characters.',
    )
    // An issue code without a catalog message doesn't compile (never called).
    // @ts-expect-error: 'nope' is not an IssueCode
    const uncatalogued = () => issue([], 'nope')
    expect(typeof uncatalogued).toBe('function')
    for (const code of Object.keys(ISSUE_MESSAGES) as IssueCode[])
      expect(issue([], code).message).not.toContain(':attribute')
    for (const [name, entry] of Object.entries(RUN_ERRORS)) {
      expect(name).toMatch(/^workflows_[a-z_]+$/)
      expect(entry.hint.length).toBeGreaterThan(10)
    }
    expect(definitionError('x').code).toBe('workflows_invalid_definition')
    for (const [name, problem] of Object.entries(PROBLEMS)) {
      expect(name).toMatch(/^workflows_[a-z_]+$/)
      expect(problem.hint.length).toBeGreaterThan(10)
    }
  })

  it('classifies driver errors without reading messages', () => {
    const err = (name: string, c?: string) =>
      Object.assign(new Error('secret value 42'), { name }, c === undefined ? {} : { code: c })
    expect(isUniqueViolation(err('UniqueViolationError'))).toBe(true)
    expect(isUniqueViolation(err('Error', '23505'))).toBe(true)
    expect(isUniqueViolation(err('Error', 'SQLITE_CONSTRAINT_UNIQUE'))).toBe(true)
    expect(isUniqueViolation('x')).toBe(false)
    expect(isTenantRequired(err('TenantRequiredError'))).toBe(true)
    expect(isTenantRequired(err('Error', 'tenant_required'))).toBe(true)
    expect(isTenantRequired(null)).toBe(false)
    expect(describeError(err('QueueError', 'queue_x'))).toEqual({
      error: 'QueueError',
      code: 'queue_x',
    })
    expect(describeError(err('E', 'has space'))).toEqual({ error: 'E' })
    // Only database and driver failures are "unavailable"; a bug is a 500.
    const wrapped = (inner: Error) =>
      Object.assign(new Error('x'), { name: 'OrmError', cause: inner })
    for (const unavailable of [
      err('Error', '08006'),
      err('Error', '57P01'),
      err('Error', '42P01'),
      err('Error', 'ECONNREFUSED'),
      err('Error', 'SQLITE_BUSY'),
      err('Error', 'SQLITE_IOERR_WRITE'),
      err('Error', 'ER_NO_SUCH_TABLE'),
      err('ServiceUnavailableError'),
      err('QueueError', 'queue_x'),
      wrapped(err('Error', '53300')),
      Object.assign(new Error('no such table: workflow_runs'), {
        code: 'ERR_SQLITE_ERROR',
        errcode: 1,
      }),
      Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }),
      Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 266 }),
    ])
      expect(isDatabaseFailure(unavailable)).toBe(true)
    for (const bug of [
      err('TypeError'),
      err('Error', '23505'),
      err('Error', '42601'),
      Object.assign(new Error('near "x": syntax error'), { code: 'ERR_SQLITE_ERROR', errcode: 1 }),
      Object.assign(new Error('x'), { code: 'ERR_SQLITE_ERROR' }),
      'x',
      null,
    ])
      expect(isDatabaseFailure(bug)).toBe(false)
    for (const race of [
      err('Error', '40001'),
      err('Error', '40P01'),
      err('Error', 'ER_LOCK_DEADLOCK'),
      Object.assign(new Error('x'), { errno: 1213 }),
      wrapped(err('Error', '40001')),
    ])
      expect(isConcurrencyFailure(race)).toBe(true)
    expect(isConcurrencyFailure(err('Error', '23505'))).toBe(false)
    expect(isConcurrencyFailure('x')).toBe(false)
    expect(describeError('str')).toEqual({ error: 'string' })
  })

  it('reads stored values of every engine', () => {
    expect(millis(new Date(5))).toBe(5)
    expect(millis('1970-01-01T00:00:00.010Z')).toBe(10)
    expect(millis(7)).toBe(7)
    expect(millis('nope')).toBeNull()
    expect(millis(null)).toBeNull()
    expect(millis({})).toBeNull()
    expect(iso(null)).toBeNull()
    expect(int('3')).toBe(3)
    expect(int(null)).toBe(0)
    expect(json('{"a":1}')).toEqual({ a: 1 })
    expect(json('{bad')).toBeNull()
    expect(json(undefined)).toBeNull()
    expect(text(5)).toBe('5')
    expect(text(undefined)).toBeNull()
  })

  it('reads actors', () => {
    expect(actorOf(null)).toBeNull()
    expect(actorOf({ id: 7, roles: ['a', 1] } as never)).toEqual({
      id: '7',
      roles: ['a'],
      person: true,
    })
    expect(actorOf({ id: {} } as never)).toBeNull()
    expect(actorOf({ id: 'u' } as never)).toEqual({ id: 'u', roles: [], person: true })
    expect(actorOf({ id: 'svc', type: 'service' } as never)).toMatchObject({ person: false })
    // Never truncated or blank: two ids can't become one.
    expect(actorOf({ id: 'x'.repeat(65) } as never)).toBeNull()
    expect(actorOf({ id: '  ' } as never)).toBeNull()
  })
})

describe('query parsers', () => {
  const q = (s: string) => new URLSearchParams(s)

  it('parses every list query', () => {
    expect(parseHistoryQuery(q('cursor=5&limit=10'))).toEqual({ before: 5, limit: 10 })
    expect(parseInboxQuery(q(''))).toEqual({ status: 'pending', cursor: undefined, limit: 25 })
    expect(
      parseRunsQuery(
        q('workflow=expense&status=failed&cursor=0194d2a0-0000-7000-8000-000000000001'),
      ),
    ).toMatchObject({
      workflow: 'expense',
      status: 'failed',
    })
  })

  it('refuses unknown, repeated and malformed parameters', () => {
    const bad: (() => unknown)[] = [
      () => parseNoQuery(q('a=1')),
      () => parseHistoryQuery(q('cursor=0')),
      () => parseHistoryQuery(q('limit=101')),
      () => parseHistoryQuery(q('limit=0')),
      () => parseHistoryQuery(q('limit=1&limit=2')),
      () => parseInboxQuery(q('status=open')),
      () => parseInboxQuery(q('cursor=1')),
      () => parseRunsQuery(q('workflow=Bad')),
      () => parseRunsQuery(q('status=paused')),
      () => parseRunsQuery(q('sort=id')),
    ]
    for (const fn of bad) expect(code(fn)).toMatch(/^workflows_invalid_query/)
  })

  it('checks bodies against exact keys', () => {
    expect(parseBody(undefined, ['a'])).toEqual({})
    expect(parseBody({ a: 1 }, ['a'])).toEqual({ a: 1 })
    expect(code(() => parseBody([], ['a']))).toMatch(/^workflows_validation_failed/)
    expect(code(() => parseBody(JSON.parse('{"__proto__":1}'), ['a']))).toMatch(
      /^workflows_validation_failed/,
    )
  })
})
