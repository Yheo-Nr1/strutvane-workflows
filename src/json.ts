/**
 * Checks for the data a run stores: its input, each step's result and each event's payload.
 *
 * Runs live for days and are read by people with other permissions than whoever started them, so
 * what goes in is held to the queue's own rule (RFC-0006: plain data, no secrets) plus size and
 * depth limits:
 *
 * - **plain JSON only:** objects with a plain prototype, arrays, strings, finite numbers, booleans
 *   and `null`. A `Date`, a class instance, a function, `undefined`, `NaN` or a `bigint` is
 *   refused, so what is read back is exactly what was stored;
 * - **no secret-looking keys** (`password`, `token`, `apiKey`…, the framework's own
 *   `sensitiveKeyMatcher`), and no `__proto__`, `constructor` or `prototype` keys;
 * - **at most {@link MAX_DEPTH} levels** and `maxBytes` bytes as UTF-8 JSON.
 *
 * The checked value is returned as a fresh copy, so later changes to the caller's object never
 * reach the stored run.
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'
import { sensitiveKeyMatcher } from '@strutvane/framework/core'
import { issue, WorkflowsError } from './errors.ts'

/** JSON values a run stores. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject

/** A JSON object. */
export interface JsonObject {
  readonly [key: string]: JsonValue
}

/** The deepest nesting accepted. */
export const MAX_DEPTH = 16

const RESERVED = new Set(['__proto__', 'constructor', 'prototype'])
const isSecret = sensitiveKeyMatcher()

/**
 * Every problem with `value` as run data (empty when it is fine).
 *
 * @example
 * jsonIssues({ password: 'x' }, ['input'], 16384) // [{ code: 'secret_key', … }]
 */
export function jsonIssues(
  value: unknown,
  path: readonly (string | number)[],
  maxBytes: number,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  walk(value, path, 0, issues)
  if (issues.length === 0) {
    const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
    if (bytes > maxBytes) issues.push(issue(path, 'too_large', { max: maxBytes }, label(path)))
  }
  return issues
}

/**
 * Check `value` as run data and return a fresh copy. Too large → `workflows_payload_too_large`;
 * a secret-looking key → `workflows_payload_secret`; anything else →
 * `workflows_validation_failed` with every issue.
 *
 * @example
 * const input = checkJson({ expenseId: 42 }, ['input'], 16384)
 */
export function checkJson(
  value: unknown,
  path: readonly (string | number)[],
  maxBytes: number,
): JsonValue {
  const issues = jsonIssues(value, path, maxBytes)
  if (issues.some((item) => item.code === 'secret_key'))
    throw new WorkflowsError('workflows_payload_secret', { issues })
  if (issues.some((item) => item.code === 'too_large'))
    throw new WorkflowsError('workflows_payload_too_large', { issues })
  if (issues.length > 0) throw new WorkflowsError('workflows_validation_failed', { issues })
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

/**
 * Is `value` a plain object (a `{}` literal or `Object.create(null)`)?
 *
 * @example
 * isPlainObject({}) // true
 * isPlainObject(new Date()) // false
 */
export function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** The size of `value` as UTF-8 JSON, in bytes. */
export function jsonBytes(value: JsonValue): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function walk(
  value: unknown,
  path: readonly (string | number)[],
  depth: number,
  issues: ValidationIssue[],
): void {
  if (issues.length >= 20) return
  if (depth > MAX_DEPTH) {
    issues.push(issue(path, 'too_deep', { max: MAX_DEPTH }, label(path)))
    return
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) issues.push(issue(path, 'not_json', {}, label(path)))
    return
  }
  if (Array.isArray(value)) {
    for (const [index, item] of (value as unknown[]).entries())
      walk(item, [...path, index], depth + 1, issues)
    return
  }
  if (!isPlainObject(value)) {
    issues.push(issue(path, 'not_json', {}, label(path)))
    return
  }
  for (const key of Object.keys(value)) {
    const at = [...path, key.slice(0, 64)]
    if (RESERVED.has(key)) issues.push(issue(at, 'reserved_key'))
    else if (isSecret(key)) issues.push(issue(at, 'secret_key'))
    else walk(value[key], at, depth + 1, issues)
  }
}

function label(path: readonly (string | number)[]): string {
  return String(path[0] ?? 'value')
}
