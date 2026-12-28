/**
 * The seam to the framework's model catalog (`ModelCatalogToken`, RFC-0029 §6), which ships in
 * framework 0.6 (framework#76). RFC-0041 §4.2 uses it to decide **which class and which policy**
 * a state machine's records are authorized under: the class and policy the app's own API serves
 * the table with, so `/api/_workflows` is never looser than `/api/invoices`.
 *
 * **Why a seam:** the token is read from the framework's root entry by name instead of imported,
 * so this package builds and tests against the published framework 0.5.8. On a framework without
 * the token the answer is `undefined`, and machines fall back to the definition's class with its
 * policy looked up by class name (a documented residual risk). Once 0.6 is the floor this becomes
 * a plain `import { ModelCatalogToken } from '@strutvane/framework'` (NEXT.md).
 *
 * Only the members this package uses are typed here; they match framework 0.6's `ModelCatalog`.
 *
 * @module
 */
import type { Policy } from '@strutvane/framework'
import * as framework from '@strutvane/framework'
import type { Token } from '@strutvane/framework/core'

/** One table's answer: the app's class for it and the policy the API serves it under. */
export interface ModelCatalogEntryLike {
  readonly model: unknown
  readonly policy: Policy<unknown>
}

/**
 * What this package reads from the model catalog. `forTable` answers `undefined` when no class is
 * known, when two classes claim the table, or when the API serves it to admins only; it throws
 * before the app booted.
 */
export interface ModelCatalogLike {
  forTable(table: string): Promise<ModelCatalogEntryLike | undefined>
}

/**
 * What the app offers: `'absent'` on a framework without the token (0.5.x: the class-name
 * fallback applies), `'unbound'` when the framework has the token but nothing is bound (the v1
 * runtime: refuse, never fall back), or the catalog.
 */
export type CatalogState = 'absent' | 'unbound' | ModelCatalogLike

/** A container token: what `token(name)` returns (a frozen `{ id: symbol, name }`). */
function isToken(value: unknown): value is Token<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'id') === 'symbol' &&
    typeof Reflect.get(value, 'name') === 'string'
  )
}

/**
 * The framework's `ModelCatalogToken`, or `undefined` on a framework older than 0.6.
 *
 * @example
 * const catalogToken = modelCatalogToken()
 * const catalog = catalogToken && app.container.has(catalogToken) ? app.make(catalogToken) : undefined
 */
export function modelCatalogToken(): Token<ModelCatalogLike> | undefined {
  const candidate: unknown = Reflect.get(framework, 'ModelCatalogToken')
  return isToken(candidate) ? (candidate as Token<ModelCatalogLike>) : undefined
}
