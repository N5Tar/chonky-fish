import { DESKTOP } from '../../contracts/spec.ts'

const { maxTitleChars, issues, composer } = DESKTOP.work
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/
const WS_TEST_RE = /\s/

export interface IssuePublicationCheck {
  readonly linkedId?: number | string | null
  readonly issueId?: number | string | null
  readonly completed?: unknown
}

export interface IssueSelectionLike {
  readonly text: string
  readonly start: number
  readonly end: number
  readonly prefix: string
  readonly suffix: string
}

function isWhitespaceCode(code: number): boolean {
  if (code <= 32) return code === 32 || (code >= 9 && code <= 13)
  if (code < 0xa0) return false
  return code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f ||
    code === 0x3000 || code === 0xfeff
}

function exceedsCodePoints(text: string, max: number): boolean {
  if (text.length <= max) return false
  if (text.length > max * 2) return true
  let count = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
    }
    if (++count > max) return true
  }
  return false
}

function isValidFragment(value: unknown, maxChars: number): value is string {
  return typeof value === 'string' && value.length <= maxChars && value.isWellFormed() && !value.includes('\0')
}

export function issueTitle(value: unknown): string | null {
  if (typeof value !== 'string' || !value.isWellFormed() || CONTROL_CHARS_RE.test(value)) return null
  const title = value.trim()
  return title && !exceedsCodePoints(title, maxTitleChars) ? title : null
}

export function publicationError({ linkedId, issueId, completed }: IssuePublicationCheck): string | undefined {
  if (!linkedId || linkedId !== issueId) return '议题关联已变化，请重新选择发布内容。'
  if (!completed) return '只能发布当前会话中已完成的回答。'
}

export function canAppendNote(count: number): boolean {
  return count < issues.maxNotes
}

// The editor measures rendered text in UTF-16 units after folding whitespace.
// Context locates the selection. Only the selection itself can be published.
export function validIssueSelection(selection: unknown): selection is IssueSelectionLike {
  if (!selection || typeof selection !== 'object') return false
  if (!('text' in selection) || !('start' in selection) || !('end' in selection) ||
    !('prefix' in selection) || !('suffix' in selection)) return false
  const { text, start, end, prefix, suffix } = selection
  if (!isValidFragment(text, composer.citationTextChars) ||
    !isValidFragment(prefix, composer.citationContextChars) ||
    !isValidFragment(suffix, composer.citationContextChars)) return false
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0 ||
    typeof end !== 'number' || !Number.isSafeInteger(end)) return false
  if (!WS_TEST_RE.test(text)) return text.length > 0 && end - start === text.length
  let folded = 0
  let inWs = false
  let hasNonWs = false
  for (let i = 0; i < text.length; i++) {
    if (isWhitespaceCode(text.charCodeAt(i))) {
      if (!inWs) { folded++; inWs = true }
    } else {
      folded++
      inWs = false
      hasNonWs = true
    }
  }
  return hasNonWs && end - start === folded
}
