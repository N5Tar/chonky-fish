// WorkPreviewURL expands the account's home directory for explicit file links.
import type { Element, ElementContent, Root } from 'hast'

declare const __IMAGE_SCHEME__: string
declare const __WORK_PATH_LIMIT__: number

export interface WorkDestination {
  readonly href: string
  readonly path?: string
  readonly line?: number
}

const CONTROL_OR_BACKSLASH = /[\x00-\x1f\x7f\\]/
const HTTP_SCHEME = /^https?:\/\//i
const ANY_SCHEME = /^[a-z][a-z\d+.-]*:/i
const FILE_SCHEME = /^file:\/\//i
const ABS_OR_FILE = /^(?:file:\/\/|\/)/i
const ENCODED_SLASH = /%2f|%5c/i
const LINE_SUFFIX = /:(\d+)(?::\d+)?$/
const HASH_LINE = /^#L?(\d+)(?:C\d+)?(?:-L?\d+)?$/i
const REL_OR_ABS_FILE = /^(?:\.{0,2}\/|~\/|file:\/\/)[^\n]+$/
const DOTFILE = /^\.[\w.-]+$/
const SKIP_PROSE_TAGS = new Set(['a', 'pre', 'code', 'kbd', 'samp', 'svg', 'math'])
const PROSE_TOKEN = /(?:^|[\s(（【「“‘，。：、；？！])([^\s<>()"'，。：？！、；（）【】「」“”‘’]+)/gu
const TRAILING_PUNCT = /[,.!;:]+$/
const SCHEME_OR_PROTO_REL = /^(?:https?:|\/\/)/i

export function destination(raw: string | null | undefined, cwd?: string | null): WorkDestination | null {
  if (!raw || CONTROL_OR_BACKSLASH.test(raw) || raw.startsWith('//')) return null
  try {
    if (HTTP_SCHEME.test(raw)) {
      const url = new URL(raw)
      return url.hostname && !url.username && !url.password ? { href: url.href } : null
    }
    if (ANY_SCHEME.test(raw) && !FILE_SCHEME.test(raw)) return null
    if (!cwd && !ABS_OR_FILE.test(raw)) return null
    const base = new URL('file:///')
    base.pathname = (cwd || '').replaceAll('%', '%25') + '/'
    const url = new URL(raw.startsWith('~/') ? '/' + raw : raw, base)
    if (url.protocol !== 'file:' || url.host || url.search || ENCODED_SLASH.test(url.pathname)) return null
    const decoded = decodeURIComponent(url.pathname)
    const suffix = LINE_SUFFIX.exec(decoded)
    const line = Number(suffix?.[1] ?? HASH_LINE.exec(url.hash)?.[1])
    const path = suffix ? decoded.slice(0, suffix.index) : decoded
    if (!path.startsWith('/') || CONTROL_OR_BACKSLASH.test(path)) return null
    url.pathname = path.replaceAll('%', '%25')
    url.hash = ''
    return { path, href: url.href, ...(Number.isSafeInteger(line) && line > 0 && { line }) }
  } catch { return null }
}

// Only the native file plugin can resolve a viewed URL. It checks the
// selected thread and the host's completed image steps on each request.
export function imageSource(href: string, viewed = false): string {
  return href.replace(FILE_SCHEME, __IMAGE_SCHEME__ + '://' + (viewed ? 'viewed' : ''))
}

// Prose gets a narrower grammar than explicit links. In particular avoid
// turning method names, versions or domains into local file references.
const knownFile = /\.(?:[cm]?[jt]sx?|py|go|rs|sh|swift|java|kt|rb|php|c|cpp|h|m|css|scss|vue|svelte|sql|jsonl?|ya?ml|toml|ini|xml|html?|mdx?|markdown|mmd|mermaid|txt|csv|tsv|log|pdf|docx?|xlsx?|pptx?|png|jpe?g|webp|gif|svg|avif|heic|tiff?|mp[34]|m4v|mov|wav|m4a|webm|flac|zip)(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?$/i
const localServer = /^(?:localhost|127\.0\.0\.1|\[::1\]):\d+(?:[/?#]|$)/i

export function referenceHref(value: string): string | undefined {
  if (HTTP_SCHEME.test(value)) return value
  if (localServer.test(value)) return 'http://' + value
  if (REL_OR_ABS_FILE.test(value) || DOTFILE.test(value) || (!/\s/.test(value) && knownFile.test(value))) {
    return value
  }
  return undefined
}

function linkChildren(children: readonly (ElementContent | Root['children'][number])[]): ElementContent[] | null {
  let hasCandidate = false
  for (const child of children) {
    if (child.type === 'text' && (child.value.includes('.') || child.value.includes(':'))) {
      hasCandidate = true
      break
    }
  }
  if (!hasCandidate) return null
  let changed = false
  const out: ElementContent[] = []
  for (const child of children) {
    if (child.type !== 'text') {
      if (child.type !== 'doctype') out.push(child)
      continue
    }
    const text = child.value
    let start = 0
    PROSE_TOKEN.lastIndex = 0
    let token: RegExpExecArray | null
    while ((token = PROSE_TOKEN.exec(text))) {
      const raw = token[1]
      if (raw.length > __WORK_PATH_LIMIT__) continue
      const name = raw.replace(TRAILING_PUNCT, '')
      if (!name || SCHEME_OR_PROTO_REL.test(name) || (!knownFile.test(name) && !localServer.test(name))) continue
      const href = referenceHref(name)
      if (!href) continue
      const index = token.index + token[0].length - raw.length
      if (start < index) out.push({ type: 'text', value: text.slice(start, index) })
      out.push({ type: 'element', tagName: 'a', properties: { href }, children: [{ type: 'text', value: name }] })
      start = index + name.length
      changed = true
    }
    if (!start) out.push(child)
    else if (start < text.length) out.push({ type: 'text', value: text.slice(start) })
  }
  return changed ? out : null
}

export function linkProseFiles(node: Root | Element): void {
  if (!node.children?.length) return
  if (node.type === 'element' && (SKIP_PROSE_TAGS.has(node.tagName) || node.properties?.dataMarkdownMath !== undefined)) return
  for (const child of node.children) {
    if (child.type === 'element') linkProseFiles(child)
  }
  const next = linkChildren(node.children)
  if (next) node.children = next
}
