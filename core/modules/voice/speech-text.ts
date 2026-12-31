const CONTROL_TAG = /\[([a-z][a-z0-9_-]{0,31})\]/giu
const HIDDEN_BLOCK = /<think\b[^>]*>[\s\S]*?<\/think>|<\|(?:think|analysis|tool|hidden)[^|]*\|>[\s\S]*?<\|end[^|]*\|>/gi
const FENCE_RE = /^\s{0,3}(```+|~~~+)/u
const QUOTED_RE = /^\s*>/
const LINK_LABEL_RE = /!?\[([^\]\n]+)\]\([^)]*\)/gu
const FENCE_BACKTICK_RE = /```[^\n]*\n[\s\S]*?```/gu
const FENCE_TILDE_RE = /~~~[^\n]*\n[\s\S]*?~~~/gu
const INLINE_CODE_RE = /`([^`]+)`/gu
const HEADING_RE = /^\s{0,3}#{1,6}\s*/gmu
const BULLET_RE = /^\s*[-*+]\s+/gmu
const NUMBERED_RE = /^\s*\d+[.)]\s+/gmu
const LINK_MD_RE = /!?\[([^\]]+)\]\([^)]*\)/gu
const URL_RE = /https?:\/\/\S+/gu
const QUOTE_MD_RE = /^\s*>\s?/gmu
const BOLD_STAR_RE = /\*\*([^*]+)\*\*/gu
const BOLD_UNDER_RE = /__([^_]+)__/gu
const ITALIC_STAR_RE = /\*([^*]+)\*/gu
const ITALIC_UNDER_RE = /_([^_]+)_/gu
const PIPE_RE = /\|/gu
const MULTI_SPACE_RE = /\s{2,}/gu
const MULTI_NEWLINE_RE = /\n{2,}/gu
const NEWLINE_RE = /\n/gu
const EMPTY_TAG_SET: ReadonlySet<string> = new Set()
const PLAIN_SPACES_RE = /[ \t]{2,}/gu
const TRAILING_WS_RE = /\s+$/u

export interface SpeechControlRange {
  readonly tag: string
  readonly start: number
  readonly end: number
}

export interface ParseSpeechReplyOptions {
  readonly allowedTags?: readonly string[]
  readonly maxChars?: number
}

export interface ParsedSpeechReply {
  readonly plainText: string
  readonly synthesisText: string
  readonly controls: SpeechControlRange[]
  readonly overLimit: boolean
}

const isUnknownArray = (value: unknown): value is readonly unknown[] => Array.isArray(value)

/** 语音来源校验与朗读共用同一份原文，文本块之间保留换行。 */
export function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!isUnknownArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block && typeof block === 'object' && 'type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

interface LinkRange {
  readonly start: number
  readonly end: number
}

function collectLinkRanges(text: string): LinkRange[] {
  if (!text.includes('](')) return []
  const ranges: LinkRange[] = []
  LINK_LABEL_RE.lastIndex = 0
  for (let match: RegExpExecArray | null; (match = LINK_LABEL_RE.exec(text));) {
    const start = match.index + (match[0].startsWith('!') ? 1 : 0)
    ranges.push({ start, end: start + match[1].length + 2 })
  }
  return ranges
}

// Single-pass forward scanner keeps fence, quote, inline-code, and link-label checks O(L) across all tag matches.
function replaceTagLiterals(
  text: string,
  allowed: ReadonlySet<string>,
  controls: SpeechControlRange[],
): { display: string; synthesis: string } {
  if (!text.includes('[')) return { display: text, synthesis: text }
  CONTROL_TAG.lastIndex = 0
  let match = CONTROL_TAG.exec(text)
  if (!match) return { display: text, synthesis: text }

  const links = collectLinkRanges(text)
  const checkProtected = allowed.size > 0
  let linkIndex = 0
  let lineStart = 0
  let lineEnd = -1
  let fenced = false
  let quoted = false
  let codeCursor = 0
  let inlineCode = false

  function advanceLine(index: number): void {
    while (lineEnd < index) {
      const nl = text.indexOf('\n', lineStart)
      lineEnd = nl === -1 ? text.length : nl
      const body = text.slice(lineStart, lineEnd)
      if (FENCE_RE.test(body)) fenced = !fenced
      quoted = QUOTED_RE.test(body)
      lineStart = lineEnd + 1
    }
  }

  function advanceInlineCode(index: number): void {
    while (codeCursor < index) {
      if (text.charCodeAt(codeCursor) !== 96) { codeCursor++; continue }
      let count = 1
      while (codeCursor + count < text.length && text.charCodeAt(codeCursor + count) === 96) count++
      inlineCode = !inlineCode
      codeCursor += count
    }
  }

  let display = ''
  let synthesis = ''
  let cursor = 0
  for (; match; match = CONTROL_TAG.exec(text)) {
    const index = match.index
    if (index > cursor) {
      const prefix = text.slice(cursor, index)
      display += prefix
      synthesis += prefix
    }
    const tag = match[1]
    const literal = `[${tag}]`
    while (linkIndex < links.length && links[linkIndex].end <= index) linkIndex++
    const inLink = linkIndex < links.length && index >= links[linkIndex].start && index < links[linkIndex].end
    if (inLink) {
      display += literal
      synthesis += literal
    } else {
      let protectedTag = false
      const isAllowed = checkProtected && allowed.has(tag)
      if (isAllowed) {
        advanceLine(index)
        advanceInlineCode(index)
        protectedTag = fenced || quoted || inlineCode
      }
      if (isAllowed && !protectedTag) {
        const start = synthesis.length
        controls.push({ tag, start, end: start + literal.length })
        synthesis += literal
      } else {
        display += literal
        synthesis += `方括号 ${tag}`
      }
    }
    cursor = index + match[0].length
  }
  if (cursor < text.length) {
    const tail = text.slice(cursor)
    display += tail
    synthesis += tail
  }
  return { display, synthesis }
}

function markdownToSpeech(text: string): string {
  let out = text
  if (out.includes('```')) out = out.replace(FENCE_BACKTICK_RE, '代码内容请看文字。')
  if (out.includes('~~~')) out = out.replace(FENCE_TILDE_RE, '代码内容请看文字。')
  if (out.includes('`')) out = out.replace(INLINE_CODE_RE, '$1')
  if (out.includes('#')) out = out.replace(HEADING_RE, '')
  if (out.includes('-') || out.includes('*') || out.includes('+')) out = out.replace(BULLET_RE, '')
  if (out.includes('.') || out.includes(')')) out = out.replace(NUMBERED_RE, '')
  if (out.includes('](')) out = out.replace(LINK_MD_RE, '$1')
  if (out.includes('http')) out = out.replace(URL_RE, '链接请看文字')
  if (out.includes('>')) out = out.replace(QUOTE_MD_RE, '')
  if (out.includes('*')) out = out.replace(BOLD_STAR_RE, '$1')
  if (out.includes('_')) out = out.replace(BOLD_UNDER_RE, '$1')
  if (out.includes('*')) out = out.replace(ITALIC_STAR_RE, '$1')
  if (out.includes('_')) out = out.replace(ITALIC_UNDER_RE, '$1')
  if (out.includes('|')) out = out.replace(PIPE_RE, '，')
  out = out.replace(MULTI_SPACE_RE, ' ')
  if (out.includes('\n')) out = out.replace(MULTI_NEWLINE_RE, '。 ').replace(NEWLINE_RE, '， ')
  return out.trim()
}

/**
 * Separate user-visible reply text from one provider's allowed control tags.
 * `maxChars` is a whole-message budget: this function never truncates or splits.
 */
export function parseSpeechReply(
  input: unknown,
  { allowedTags = [], maxChars = Infinity }: ParseSpeechReplyOptions = {},
): ParsedSpeechReply {
  if (typeof input !== 'string' || !input.trim()) {
    return { plainText: '', synthesisText: '', controls: [], overLimit: false }
  }
  const hiddenFree = input.includes('<') ? input.replace(HIDDEN_BLOCK, ' ') : input
  const rawTags: unknown = allowedTags
  const allowed = isUnknownArray(rawTags) && rawTags.length > 0
    ? new Set<string>(rawTags.filter((tag): tag is string => typeof tag === 'string'))
    : EMPTY_TAG_SET
  const controls: SpeechControlRange[] = []
  const { display, synthesis } = replaceTagLiterals(hiddenFree, allowed, controls)
  const plainText = display.replace(PLAIN_SPACES_RE, ' ').replace(TRAILING_WS_RE, '')
  const synthesisText = markdownToSpeech(synthesis)
  const overLimit = Number.isFinite(maxChars) && synthesisText.length > maxChars
  return { plainText, synthesisText, controls, overLimit }
}
