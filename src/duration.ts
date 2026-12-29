/**
 * Durations for sleeps, deadlines, escalations and event timeouts: a whole number of seconds, or
 * a short text (`'30s'`, `'15m'`, `'2h'`, `'3d'`). One parser, so a definition and the config
 * read the same way, and every duration has an upper bound (no timer can wait forever).
 *
 * @module
 */

/** A duration as written in a definition or the config. */
export type Duration = number | `${number}${'s' | 'm' | 'h' | 'd'}`

const UNITS: Readonly<Record<string, number>> = Object.freeze({ s: 1, m: 60, h: 3600, d: 86_400 })

/** The largest duration anything may name: 10 years, whatever the config says. */
export const MAX_DURATION_SECONDS: number = 10 * 365 * 86_400

/**
 * Parse a duration into seconds, or `undefined` when it is not one (negative, fractional, too
 * long, an unknown unit). Zero is allowed (a sleep of 0 continues at once).
 *
 * @example
 * parseDuration('2h') // 7200
 * parseDuration(90) // 90
 * parseDuration('1w') // undefined
 */
export function parseDuration(
  value: unknown,
  maxSeconds: number = MAX_DURATION_SECONDS,
): number | undefined {
  let seconds: number | undefined
  if (typeof value === 'number')
    seconds = Number.isSafeInteger(value) && value >= 0 ? value : undefined
  else if (typeof value === 'string') {
    const match = /^(\d{1,9})([smhd])$/.exec(value)
    const unit = match === null ? undefined : UNITS[match[2] ?? '']
    seconds = match === null || unit === undefined ? undefined : Number(match[1]) * unit
  }
  return seconds !== undefined && seconds <= Math.min(maxSeconds, MAX_DURATION_SECONDS)
    ? seconds
    : undefined
}
