import { isWellFormedString } from './unicode.ts'
import type { ParsedSpellCommand } from '../composer-types.ts'

export const SPELL_CATEGORIES = Object.freeze(['debug', 'refactor', 'guard', 'ship', 'spark'] as const)
export const RESERVED_SPELL_COMMANDS = Object.freeze([
  'spell', 'compact', 'new', 'model', 'attach', 'voice', 'help', 'review', 'poteto', 'bloodlust',
] as const)

export type SpellCategory = (typeof SPELL_CATEGORIES)[number]
export type ReservedSpellCommand = (typeof RESERVED_SPELL_COMMANDS)[number]

export interface SpellLimits {
  readonly maxChars: number
  readonly maxHintChars: number
  readonly maxNameChars: number
}

export interface SpellFields {
  readonly cmd: string
  readonly hint: string
  readonly body: string
  readonly category: SpellCategory
}

const CATEGORY_SET: ReadonlySet<string> = new Set(SPELL_CATEGORIES)
const RESERVED_SET: ReadonlySet<string> = new Set(RESERVED_SPELL_COMMANDS)
const SLUG_RE = /^[a-z][a-z0-9-]+$/
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/
const BODY_CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\uFFFC]/
// Match exact leading lowercase commands, consuming separator whitespace and at most one line break.
const SPELL_PREFIX = /^\s*\/([a-z][a-z0-9-]{1,19})(?=\s|$)[^\S\r\n\u2028\u2029]*(?:\r\n|[\r\n\u2028\u2029])?/

export const isSurrogatePair = (text: string, index: number): boolean =>
  (text.charCodeAt(index) & 0xfc00) === 0xd800 && index + 1 < text.length && (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00

// Exact ES whitespace check using integer ranges so CJK/emoji text skips regex.
export const isWhitespaceCode = (code: number): boolean => code < 0xa0
  ? code === 32 || (code >= 9 && code <= 13)
  : code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff

export function codePointLength(value: string): number {
  let count = 0
  for (let i = 0, len = value.length; i < len; i++, count++) if (isSurrogatePair(value, i)) i++
  return count
}

const isPositiveInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

export const countSpellChars = (value: unknown): number => typeof value === 'string' ? codePointLength(value.trim()) : 0
export const isReservedSpellCommand = (cmd: unknown): cmd is ReservedSpellCommand => typeof cmd === 'string' && RESERVED_SET.has(cmd)
export const isSpellCategory = (category: unknown): category is SpellCategory => typeof category === 'string' && CATEGORY_SET.has(category)

function readLimits(limits: SpellLimits | null | undefined): SpellLimits {
  if (!limits || typeof limits !== 'object' ||
      !isPositiveInt(limits.maxChars) || !isPositiveInt(limits.maxHintChars) ||
      !Number.isSafeInteger(limits.maxNameChars) || limits.maxNameChars < 2) {
    throw new TypeError('敕令限额配置无效。')
  }
  return limits
}

/** Validate { cmd, hint, body, category } against DESKTOP.work.composer.spells; returns '' when valid. */
export function validateSpell(spell: unknown, limits: SpellLimits | null | undefined): string {
  const { maxChars, maxHintChars, maxNameChars } = readLimits(limits)
  if (!spell || typeof spell !== 'object' || Array.isArray(spell)) return '敕令内容无效。'
  const cmd = 'cmd' in spell ? spell.cmd : undefined
  const hint = 'hint' in spell ? spell.hint : undefined
  const body = 'body' in spell ? spell.body : undefined
  const category = 'category' in spell ? spell.category : undefined
  if (typeof cmd !== 'string' || !isWellFormedString(cmd) || !cmd) return '请填写命令名。'
  if (cmd.includes('/')) return '命令名不要包含斜杠 /。'
  if (cmd.length > maxNameChars || !SLUG_RE.test(cmd)) {
    return `命令名须以小写字母开头，仅含小写字母、数字或短横线（2–${maxNameChars} 位）。`
  }
  if (RESERVED_SET.has(cmd)) return `/${cmd} 是内置或保留命令，请换个名字。`

  if (typeof hint !== 'string' || !isWellFormedString(hint) || CONTROL_CHARS.test(hint)) {
    return '菜单文案包含无效字符或换行。'
  }
  const trimmedHint = hint.trim()
  if (!trimmedHint) return '请填写菜单文案。'
  const hintLen = codePointLength(trimmedHint)
  if (hintLen > maxHintChars) return `菜单文案最多 ${maxHintChars} 字，当前 ${hintLen} 字。`

  if (typeof body !== 'string' || !isWellFormedString(body) || BODY_CONTROL_CHARS.test(body)) {
    return '敕令正文包含无效字符。'
  }
  const trimmedBody = body.trim()
  if (!trimmedBody) return '敕令正文不能为空。'
  const bodyLen = codePointLength(trimmedBody)
  if (bodyLen > maxChars) {
    return `当前 ${bodyLen} 字，超出 ${maxChars} 字上限；请精炼 ${bodyLen - maxChars} 字。`
  }

  if (!isSpellCategory(category)) return '请选择有效的敕令分类。'
  return ''
}

/** Parse a leading lowercase /command; keep indentation after at most one separator line break and trimEnd. */
export function parseSpellCommand(text: unknown): ParsedSpellCommand | null {
  if (typeof text !== 'string' || !text) return null
  const match = SPELL_PREFIX.exec(text)
  if (!match) return null
  return { cmd: match[1]!, appendix: text.slice(match[0].length).trimEnd() }
}

/** Expand a spell body once with an optional non-empty appendix. */
export function expandSpell(spell: { readonly body?: unknown } | null | undefined, appendix: unknown = ''): string {
  const body = spell && typeof spell.body === 'string' ? spell.body.trim() : ''
  const note = typeof appendix === 'string' ? appendix.trimEnd() : ''
  return note.trim() ? `${body}\n\n附文：${note}` : body
}
