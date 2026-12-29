/**
 * Free text other people read: approval titles, comments and transition reasons.
 *
 * Text is stored as typed (NFC, trimmed) and **refused** when it carries control, format (bidi
 * overrides, zero-width spaces), private-use, unassigned or lone-surrogate code points: bidi
 * controls reorder what an approver reads (Trojan Source), so "approve €100" could display as
 * something else. ZWNJ/ZWJ stay allowed (Indic, Persian and emoji text needs them); comments may
 * hold line breaks and tabs.
 *
 * @module
 */

/** Why a text was refused. */
export type TextProblem = 'invalid_type' | 'empty' | 'too_long' | 'invalid_characters'

/** The result of {@link cleanText}: the stored text, or why it was refused. */
export type TextResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly problem: TextProblem }

const FORBIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0]/u
const ALLOWED_FORMAT = new Set(['\u200C', '\u200D'])

/**
 * Text from data, made safe to show instead of refused: forbidden characters removed, runs of
 * whitespace collapsed to one space, cut to `max` code points with an ellipsis. Used for approval
 * titles built from a record or a run's input, so a user who controls one of those fields can't
 * make the transition or the run fail by putting a bidi character or a long text in it.
 * `undefined` when nothing is left (or the value isn't a string).
 *
 * @example
 * sanitizeText('Pay \u202Einvoice 42', 200) // 'Pay invoice 42'
 */
export function sanitizeText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  let out = ''
  for (const char of value.normalize('NFC'))
    out += FORBIDDEN.test(char) && !ALLOWED_FORMAT.has(char) ? ' ' : char
  const chars = [...out.replace(/\s+/gu, ' ').trim()]
  if (chars.length === 0) return undefined
  return chars.length <= max
    ? chars.join('')
    : `${chars
        .slice(0, max - 1)
        .join('')
        .trimEnd()}…`
}

/**
 * Normalise and check a text: NFC, trimmed, 1..`max` code points (0 allowed when `optional`).
 *
 * @example
 * cleanText('  Looks good ', 2000, { multiline: true }) // { ok: true, text: 'Looks good' }
 * cleanText('pay \u202Eoot', 200) // { ok: false, problem: 'invalid_characters' }
 */
export function cleanText(
  value: unknown,
  max: number,
  options: { readonly multiline?: boolean; readonly optional?: boolean } = {},
): TextResult {
  if (typeof value !== 'string') return { ok: false, problem: 'invalid_type' }
  const text = value.normalize('NFC').trim()
  if (text.length === 0)
    return options.optional === true ? { ok: true, text } : { ok: false, problem: 'empty' }
  let count = 0
  for (const char of text) {
    count += 1
    if (count > max) return { ok: false, problem: 'too_long' }
    if (options.multiline === true && (char === '\n' || char === '\t')) continue
    if (char === '\r' && options.multiline === true) continue
    if (FORBIDDEN.test(char) && !ALLOWED_FORMAT.has(char))
      return { ok: false, problem: 'invalid_characters' }
  }
  return { ok: true, text }
}
