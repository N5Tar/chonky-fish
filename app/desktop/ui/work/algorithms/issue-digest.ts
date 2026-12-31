export interface IssueDigestNote {
  readonly kind?: string
  readonly text?: string
}

export interface IssueNoteDigest {
  readonly isExcerpt: boolean
  readonly headline: string
  readonly summary: string
}

export interface IssueHeading {
  readonly index: number
  readonly level: number
  readonly title: string
}

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/
const HR_RE = /^(?:[-*_]\s*){3,}$/
const TABLE_SEP_RE = /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const EXTRACT_HEADING_RE = /^\s{0,3}(#{1,4})\s+(.+?)\s*#*\s*$/
const UNQUOTE_RE = /^(?:>\s*)+/
const LIST_RE = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/
const PIPE_EDGE_RE = /^\||\|$/g
const WS_RE = /\s+/g
const BR_RE = /<br\s*\/?>/gi
const IMG_RE = /!\[([^\]]*)\]\([^)]*\)/g
const LINK_RE = /\[([^\]]+)\]\([^)]*\)/g
const CODE_RE = /`([^`]+)`/g
const BOLD_RE = /(\*\*|__)(.*?)\1/g
const EM_RE = /(\*|_)(.*?)\1/g
const STRIKE_RE = /~~(.*?)~~/g
const MARK_RE = /[*_`~]/g
const INLINE_SYNTAX_RE = /[<[`*_~]/

function cleanLine(value: unknown): string {
  const s = value ? String(value) : ''
  if (!s) return ''
  const len = s.length
  const first = s.charCodeAt(0)
  const last = s.charCodeAt(len - 1)
  let needsClean = first <= 32 || first >= 160 || last <= 32 || last >= 160
  if (!needsClean) {
    let prevSpace = false
    for (let i = 1; i < len - 1; i++) {
      const code = s.charCodeAt(i)
      if (code === 32) {
        if (prevSpace) { needsClean = true; break }
        prevSpace = true
      } else if (code < 32 || code >= 160) {
        if (code < 32 || code === 160 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) ||
            code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f ||
            code === 0x3000 || code === 0xfeff) {
          needsClean = true
          break
        }
        prevSpace = false
      } else {
        prevSpace = false
      }
    }
  }
  return needsClean ? s.replace(WS_RE, ' ').trim() : s
}

function nextFence(line: string, fence: string): { readonly fence: string; readonly matched: boolean } {
  if (!line.includes('`') && !line.includes('~')) return { fence, matched: false }
  const tick = FENCE_RE.exec(line)
  if (!tick) return { fence, matched: false }
  const marker = tick[1].charAt(0)
  if (!fence) return { fence: marker, matched: true }
  return { fence: fence === marker ? '' : fence, matched: true }
}

function forEachLine(text: string, visit: (line: string) => boolean | void): void {
  let start = 0
  const len = text.length
  while (start <= len) {
    const nl = text.indexOf('\n', start)
    const rawEnd = nl < 0 ? len : nl
    const end = rawEnd > start && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd
    if (visit(text.slice(start, end)) === false || nl < 0) return
    start = nl + 1
  }
}

export function stripInlineMarkdown(raw: unknown): string {
  const s = raw ? String(raw) : ''
  if (!s) return ''
  if (!INLINE_SYNTAX_RE.test(s)) return cleanLine(s)
  return cleanLine(
    s
      .replace(BR_RE, ' ')
      .replace(IMG_RE, '$1')
      .replace(LINK_RE, '$1')
      .replace(CODE_RE, '$1')
      .replace(BOLD_RE, '$2')
      .replace(EM_RE, '$2')
      .replace(STRIKE_RE, '$1')
      .replace(MARK_RE, ''),
  )
}

export function summarizeIssueNote(note: IssueDigestNote | null | undefined, maxChars: number): IssueNoteDigest {
  const raw = note?.text ? String(note.text) : ''
  const slice = raw.length > maxChars ? raw.slice(0, maxChars) : raw
  if (note?.kind === 'selection') {
    return { isExcerpt: true, headline: '', summary: slice.trim() }
  }
  if (!slice) return { isExcerpt: false, headline: '空白内容', summary: '' }

  const texts: string[] = []
  let headingIndex = -1
  let fence = ''
  forEachLine(slice, rawLine => {
    const f = nextFence(rawLine, fence)
    fence = f.fence
    if (f.matched) return
    if (fence) {
      const code = cleanLine(rawLine)
      if (code) texts.push(code)
      return
    }
    const line = rawLine.trim()
    if (!line || HR_RE.test(line) || (line.includes('|') && TABLE_SEP_RE.test(line))) return

    if (line.charCodeAt(0) === 35) {
      const heading = HEADING_RE.exec(line)
      if (heading) {
        const text = stripInlineMarkdown(heading[2])
        if (text) {
          if (headingIndex < 0) headingIndex = texts.length
          texts.push(text)
        }
        return
      }
    }
    const unquoted = (line.charCodeAt(0) === 62 ? line.replace(UNQUOTE_RE, '') : line).replace(LIST_RE, '')
    let cellText = ''
    if (unquoted.includes('|')) {
      const parts = unquoted.replace(PIPE_EDGE_RE, '').split('|')
      for (let i = 0; i < parts.length; i++) {
        const piece = stripInlineMarkdown(parts[i])
        if (piece) cellText = cellText ? cellText + ' ' + piece : piece
      }
    } else {
      cellText = stripInlineMarkdown(unquoted)
    }
    if (cellText) texts.push(cellText)
  })
  if (!texts.length) return { isExcerpt: false, headline: '空白内容', summary: '' }

  const primaryIndex = headingIndex >= 0 ? headingIndex : 0
  const headline = texts[primaryIndex]
  let summary = ''
  for (let i = 0; i < texts.length; i++) {
    if (i === primaryIndex) continue
    summary = summary ? summary + ' · ' + texts[i] : texts[i]
  }
  return { isExcerpt: false, headline, summary }
}

export function extractIssueHeadings(text: unknown, maxItems: number): IssueHeading[] {
  if (!text) return []
  const source = String(text)
  const headings: IssueHeading[] = []
  let fence = ''
  let index = 0
  forEachLine(source, line => {
    const f = nextFence(line, fence)
    fence = f.fence
    if (f.matched || fence || !line.includes('#')) return
    const match = EXTRACT_HEADING_RE.exec(line)
    if (!match) return
    const title = stripInlineMarkdown(match[2])
    if (!title) return
    headings.push({ index, level: match[1].length, title })
    index++
    if (headings.length >= maxItems) return false
  })
  return headings
}
