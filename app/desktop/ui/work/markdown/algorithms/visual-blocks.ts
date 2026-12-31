// Work on the CLI's original string. Passing a document through Markdown first
// would split CSS at blank lines and discard head, scripts and style elements.
import { decodeHTML } from 'entities'
import { extractFenceTitle } from './t3/codeFence.ts'

export type VisualBlockPart =
  | { readonly type: 'markdown'; readonly text: string }
  | { readonly type: 'visual'; readonly html: string; readonly title: string; readonly streaming: boolean }

interface ReadElementResult {
  readonly end: number
  readonly name?: string
  readonly title?: string
}

interface ScanPageResult {
  readonly title?: string
  readonly end?: number
  readonly mention?: boolean
}

const hasVisualCandidate = /<(?:!doctype|html)(?=[\s>]|$)|fish-html/i
const pageStart = /^<(?:!doctype\s+html|html)(?=[\s>]|$)/i
const opaque = /^(?:script|style|title|textarea|xmp|iframe|pre|code)$/i
const scanTags = /<!--|<(?:!doctype\s+html|\/?[a-z][\w:-]*)(?=[\s/>]|$)/gi
const inlineProse = /\s+[^\s<]/y
const fenceCloser = /^ {0,3}(`{3,}|~{3,})[ \t]*(?=\r|\n|$)/gm
const blockTokens = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)|^(?: {4}|[ \t]*\t| {0,3}>)[^\r\n]*|^[ \t]*(?:\r\n?|\n)|`+|~{3,}|<!--|<(?:!doctype\s+html|[a-z][\w:-]*)(?=[\s/>]|$)/gim
const attachedInfo = /[ \t]*(?:fish-html|html)(?=[ \t\r\n]|$)[^\r\n]*/iy
const fenceLanguage = /^(fish-html|html)(?:\s|$)/i
const incompleteTag = /<(?:html|head|title|style|body|script)\b/i
const opaqueClosers = new Map<string, RegExp>()

function opaqueCloser(name: string): RegExp {
  let pattern = opaqueClosers.get(name)
  if (!pattern) {
    pattern = new RegExp('</' + name + '\\s*>', 'ig')
    opaqueClosers.set(name, pattern)
  }
  return pattern
}

// Move past a whole tag, including any quoted '>' in attributes. Within a
// script, style, comment or example, a literal </html> is not a page boundary.
function readElement(source: string, token: RegExpExecArray): ReadElementResult | null {
  const name = token[0].slice(1).toLowerCase()
  let end = token.index + token[0].length
  if (name === '!--') {
    const close = source.indexOf('-->', end)
    return close < 0 ? null : { end: close + 3 }
  }
  while (end < source.length && source[end] !== '>') {
    const char = source[end++]
    if (char === '<') return opaque.test(name) ? null : { end: end - 1 }
    if (char === '"' || char === "'") {
      const close = source.indexOf(char, end)
      if (close < 0) return null
      end = close + 1
    }
  }
  if (end === source.length) return null
  end++
  if (!opaque.test(name)) return { end, name }
  const closing = opaqueCloser(name)
  closing.lastIndex = end
  const close = closing.exec(source)
  if (!close) return null
  const title = name === 'title' ? decodeHTML(source.slice(end, close.index)).replace(/\s+/g, ' ').trim() : ''
  return { end: closing.lastIndex, title }
}

function scanPage(source: string, start: number, fragment: boolean): ScanPageResult {
  scanTags.lastIndex = start
  let title: string | undefined
  let match: RegExpExecArray | null
  let root = false, doctype = false
  while ((match = scanTags.exec(source))) {
    const element = readElement(source, match)
    if (!element) return { title }
    title ||= element.title
    scanTags.lastIndex = element.end
    if (element.name === 'html' || element.name?.startsWith('!doctype')) {
      // Avoid treating a mention of <html> in prose as the beginning of a
      // document that happens to occur later, possibly inside a code example.
      if (root || (doctype && element.name !== 'html')) return { mention: true }
      if (!fragment && !doctype && start && /[ \t]/.test(source[start - 1])) {
        inlineProse.lastIndex = element.end
        if (inlineProse.test(source)) return { mention: true }
      }
      if (element.name === 'html') root = true
      else doctype = true
    }
    if (element.name === '/html' && (root || doctype)) return { title, end: element.end }
  }
  return { title, end: fragment && !root && !doctype ? source.length : undefined }
}

function fenceEnd(text: string, from: number, opening: string): RegExpExecArray | undefined {
  fenceCloser.lastIndex = from
  let match: RegExpExecArray | null
  while ((match = fenceCloser.exec(text))) {
    if (match[1][0] === opening[0] && match[1].length >= opening.length) return match
  }
  return undefined
}

function codeFallback(html: string): string {
  // Keep a cancelled document readable as source, including any fences inside it.
  let count = 3, run = 0
  for (let i = 0; i < html.length; i++) {
    if (html.charCodeAt(i) === 126) {
      if (++run >= count) count = run + 1
    } else run = 0
  }
  const fence = '~'.repeat(count)
  return '\n\n' + fence + 'html\n' + html + '\n' + fence
}

// Only called for assistant prose. A normal HTML snippet remains Markdown unless
// the CLI explicitly opted into visualization with a fish-html fence.
export function splitVisualBlocks(text: string, streaming = false): VisualBlockPart[] | null {
  if (!hasVisualCandidate.test(text)) return null
  const parts: VisualBlockPart[] = []
  let copied = 0, ticks = 0
  const append = (start: number, end: number, html: string, title: string | null | undefined, pending: boolean) => {
    if (start > copied) parts.push({ type: 'markdown', text: text.slice(copied, start) })
    parts.push({ type: 'visual', html, title: title || 'HTML 预览', streaming: pending })
    copied = end
  }

  blockTokens.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = blockTokens.exec(text))) {
    const token = match[0]
    let opening: string | undefined = match[1]
    let info: string | undefined = match[2]
    const start = match.index
    // Adjacent assistant items can arrive without a newline between the
    // explanation and the opening fence. Only take an explicit HTML marker.
    if (!opening && !ticks && token.length >= 3 && (token[0] === '`' || token[0] === '~') && text[start - 1] !== '\\') {
      attachedInfo.lastIndex = blockTokens.lastIndex
      info = attachedInfo.exec(text)?.[0]
      if (info) {
        opening = token
        blockTokens.lastIndex = attachedInfo.lastIndex
      }
    }
    if (opening) {
      const fenceInfo = info ?? ''
      if (opening[0] === '`' && fenceInfo.includes('`')) continue
      ticks = 0
      const from = blockTokens.lastIndex + (text.startsWith('\r\n', blockTokens.lastIndex) ? 2 : 1)
      const close = fenceEnd(text, from, opening)
      blockTokens.lastIndex = close ? close.index + close[0].length : text.length
      const language = fenceLanguage.exec(fenceInfo.trim())?.[1]?.toLowerCase()
      if (!language || (!close && !streaming)) continue
      const html = text.slice(from, close?.index)
      const document = pageStart.test(html.trimStart())
      if (!document && language !== 'fish-html') continue
      const page = scanPage(html, 0, !document)
      if (close && (!page.end || !html.trim() || html.slice(page.end).trim())) continue
      append(start, blockTokens.lastIndex, html, extractFenceTitle(fenceInfo) || page.title, !close)
      continue
    }
    if (token[0] === '~') continue
    if (token[0] !== '<' && token[0] !== '`') {
      ticks = 0
      continue
    }
    let before = start
    while (text[before - 1] === '\\') before--
    if ((start - before) % 2) continue
    if (token[0] === '`') {
      if (ticks === token.length) ticks = 0
      else if (!ticks) ticks = token.length
      continue
    }
    if (ticks || token[0] !== '<') continue
    if (!pageStart.test(token)) {
      const element = readElement(text, match)
      if (!element) break
      blockTokens.lastIndex = element.end
      continue
    }
    const page = scanPage(text, start, false)
    if (page.mention) continue
    if (!page.end && !streaming) {
      // A mention of the <html> tag alone is ordinary prose.
      if ((/^<!doctype/i.test(token) && (!start || /[\r\n]/.test(text[start - 1]))) ||
          incompleteTag.test(text.slice(start + token.length))) {
        if (start > copied) parts.push({ type: 'markdown', text: text.slice(copied, start) })
        parts.push({ type: 'markdown', text: codeFallback(text.slice(start)) })
        copied = text.length
      }
      break
    }
    blockTokens.lastIndex = page.end ?? text.length
    append(start, blockTokens.lastIndex, text.slice(start, blockTokens.lastIndex), page.title, !page.end)
  }
  if (!parts.length) return null
  if (copied < text.length) parts.push({ type: 'markdown', text: text.slice(copied) })
  return parts
}
