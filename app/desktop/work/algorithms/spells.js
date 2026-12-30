export const SPELL_CATEGORIES = Object.freeze(['debug', 'refactor', 'guard', 'ship', 'spark'])
export const RESERVED_SPELL_COMMANDS = Object.freeze([
  'spell', 'compact', 'new', 'model', 'attach', 'voice', 'help', 'review', 'poteto', 'bloodlust',
])

const CATEGORY_SET = new Set(SPELL_CATEGORIES)
const RESERVED_SET = new Set(RESERVED_SPELL_COMMANDS)
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/
// Match exact leading lowercase commands, consuming separator whitespace and at most one line break.
const SPELL_PREFIX = /^\s*\/([a-z][a-z0-9-]{1,19})(?=\s|$)[^\S\r\n\u2028\u2029]*(?:\r\n|[\r\n\u2028\u2029])?/

export function codePointLength(value) {
  let count = 0
  for (let i = 0; i < value.length; i++, count++) if (value.codePointAt(i) > 0xffff) i++
  return count
}
const isPositiveInt = value => Number.isSafeInteger(value) && value > 0

export const countSpellChars = value => typeof value === 'string' ? codePointLength(value.trim()) : 0
export const isReservedSpellCommand = cmd => typeof cmd === 'string' && RESERVED_SET.has(cmd)

function readLimits(limits) {
  if (!limits || typeof limits !== 'object' ||
      !isPositiveInt(limits.maxChars) || !isPositiveInt(limits.maxHintChars) ||
      !Number.isSafeInteger(limits.maxNameChars) || limits.maxNameChars < 2) {
    throw new TypeError('敕令限额配置无效。')
  }
  return limits
}

/** Validate { cmd, hint, body, category } against DESKTOP.work.composer.spells; returns '' when valid. */
export function validateSpell(spell, limits) {
  const { maxChars, maxHintChars, maxNameChars } = readLimits(limits)
  if (!spell || typeof spell !== 'object' || Array.isArray(spell)) return '敕令内容无效。'
  const { cmd, hint, body, category } = spell
  if (typeof cmd !== 'string' || !cmd.isWellFormed() || !cmd) return '请填写命令名。'
  if (cmd.includes('/')) return '命令名不要包含斜杠 /。'
  if (cmd.length > maxNameChars || !/^[a-z][a-z0-9-]+$/.test(cmd)) {
    return `命令名须以小写字母开头，仅含小写字母、数字或短横线（2–${maxNameChars} 位）。`
  }
  if (RESERVED_SET.has(cmd)) return `/${cmd} 是内置或保留命令，请换个名字。`

  if (typeof hint !== 'string' || !hint.isWellFormed() || CONTROL_CHARS.test(hint)) {
    return '菜单文案包含无效字符或换行。'
  }
  const trimmedHint = hint.trim()
  if (!trimmedHint) return '请填写菜单文案。'
  const hintLen = codePointLength(trimmedHint)
  if (hintLen > maxHintChars) return `菜单文案最多 ${maxHintChars} 字，当前 ${hintLen} 字。`

  if (typeof body !== 'string' || !body.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\uFFFC]/.test(body)) {
    return '敕令正文包含无效字符。'
  }
  const trimmedBody = body.trim()
  if (!trimmedBody) return '敕令正文不能为空。'
  const bodyLen = codePointLength(trimmedBody)
  if (bodyLen > maxChars) {
    return `当前 ${bodyLen} 字，超出 ${maxChars} 字上限；请精炼 ${bodyLen - maxChars} 字。`
  }

  if (typeof category !== 'string' || !CATEGORY_SET.has(category)) return '请选择有效的敕令分类。'
  return ''
}

/** Parse a leading lowercase /command; keep indentation after at most one separator line break and trimEnd. */
export function parseSpellCommand(text) {
  if (typeof text !== 'string' || !text) return null
  const match = SPELL_PREFIX.exec(text)
  if (!match) return null
  return { cmd: match[1], appendix: text.slice(match[0].length).trimEnd() }
}

/** Expand a spell body once with an optional non-empty appendix. */
export function expandSpell(spell, appendix = '') {
  const body = typeof spell?.body === 'string' ? spell.body.trim() : ''
  const note = typeof appendix === 'string' ? appendix.trimEnd() : ''
  return note.trim() ? `${body}\n\n附文：${note}` : body
}
