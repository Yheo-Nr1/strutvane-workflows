/**
 * Who may do what: the app's policies decide, through the framework's `PolicyRegistry`, and every
 * doubt denies (ADR-0008's spirit: only a literal `true` allows; a missing policy, a missing
 * method or a throw denies).
 *
 * - **Records of a state machine:** `view` and `transition<Name>` on the policy the model catalog
 *   names (framework 0.6+), else the model's policy by class name.
 * - **Runs:** `viewAny`, `view`, `viewResults` and `cancel` on `WorkflowRun`.
 * - **Approvals:** not a policy: the assignment decides (see `approvals.ts`).
 *
 * @module
 */
import { type AuthUser, allows, type Policy, type PolicyRegistry } from '@strutvane/framework'
import { RUN_TARGET } from './names.ts'
import type { ModelClassLike } from './orm.ts'

/**
 * May `user` do `ability` to `record` of `model` (its policy is the class name's)? Errors deny.
 *
 * @example
 * await mayRecord(registry, Invoice, 'transitionSubmit', ctx.user, invoice)
 */
export async function mayRecord(
  registry: PolicyRegistry,
  model: ModelClassLike,
  ability: string,
  user: AuthUser | null,
  record: object,
): Promise<boolean> {
  try {
    return (await registry.allows({ name: model.name }, ability, user, record)) === true
  } catch {
    return false
  }
}

/**
 * May `user` do `ability` to `record` under `policy` (the one the model catalog names)? Only a
 * literal `true` allows; a missing method or a throw denies.
 *
 * @example
 * await mayUnder(entry.policy, 'view', ctx.user, invoice)
 */
export async function mayUnder(
  policy: Policy<unknown>,
  ability: string,
  user: AuthUser | null,
  record: object,
): Promise<boolean> {
  try {
    return (await allows(policy, ability, user, record)) === true
  } catch {
    return false
  }
}

/** The abilities on runs. */
export type RunAbility = 'viewAny' | 'view' | 'viewResults' | 'cancel'

/**
 * May `user` do `ability` (to `run`, when given)? Errors deny.
 *
 * @example
 * await mayRun(registry, 'cancel', ctx.user, view)
 */
export async function mayRun(
  registry: PolicyRegistry,
  ability: RunAbility,
  user: AuthUser | null,
  run?: object,
): Promise<boolean> {
  try {
    const answer =
      run === undefined
        ? await registry.allows(RUN_TARGET, ability, user)
        : await registry.allows(RUN_TARGET, ability, user, run)
    return answer === true
  } catch {
    return false
  }
}

/**
 * The id, roles and kind of an actor, as stored and compared (ids as text). `null` for no actor
 * or an id that can't be stored exactly (empty, blank or longer than 64 characters: never
 * truncated, so two ids can never become one). `person` is false for service and system actors.
 *
 * @example
 * actorOf(ctx.user) // { id: '7', roles: ['manager'], person: true }
 */
export function actorOf(
  user: AuthUser | null,
): { readonly id: string; readonly roles: readonly string[]; readonly person: boolean } | null {
  if (user === null) return null
  const raw = user as { readonly id?: unknown; readonly roles?: unknown; readonly type?: unknown }
  if (typeof raw.id !== 'string' && typeof raw.id !== 'number') return null
  const id = String(raw.id)
  if (id.trim() === '' || id.length > 64) return null
  const roles = Array.isArray(raw.roles)
    ? raw.roles.filter((role): role is string => typeof role === 'string')
    : []
  return { id, roles, person: raw.type === undefined || raw.type === 'user' }
}
