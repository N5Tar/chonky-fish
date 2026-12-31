// Adapted from T3 Code's chat/markdownRenderer.ts. Cache immutable output only,
// never a progressively growing series of partial replies.
import type { Element, ElementContent, Root, RootContent } from 'hast'
import { toJsxRuntime, type Components } from 'hast-util-to-jsx-runtime'
import type { ReactNode } from 'react'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'
import { wordsHast } from '../../work/markdown/algorithms/t3/wordsHast.ts'
import { shouldPreserveAssistantLineBreaks } from '../../work/markdown/algorithms/t3/prose.ts'

export { splitMarkdownBlocks } from '../../work/markdown/algorithms/t3/markdownStreamBlocks.ts'

export const DEFAULT_MARKDOWN_CACHE_CHARS = 500_000
export const DEFAULT_MARKDOWN_ENTRY_OVERHEAD = 200

const blockTags = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'ul',
])
const skipWrap = new Set(['pre', 'code', 'script', 'style', 'svg'])
const NON_WHITESPACE = /\S/
const LINE_BREAK = /[\r\n]/
const USER_EXTENSIONS = Object.freeze({ userMessage: true, leadingWhitespace: true })
const EMPTY_EXTENSIONS = Object.freeze({})

const isBlock = (child: RootContent | ElementContent | undefined): boolean =>
  child?.type === 'element' && blockTags.has(child.tagName)

export interface MarkdownRendererOptions {
  readonly cacheChars?: number
  readonly entryOverhead?: number
  readonly transformTree?: (tree: Root) => void
}

export type MarkdownRenderer = (source: string, user: boolean, breaks: boolean, complete: boolean) => ReactNode

// WebKit places bare text siblings of a block child (such as a tight <li> with
// a nested <ul>) into an anonymous RenderBlockFlow that cannot match any
// ::highlight() selector. Wrap those text nodes in a real <span> so selection
// and citation highlights paint continuously across the entire line.
export function wrapAnonymousText(node: Root | Element | null | undefined): void {
  if (!node?.children?.length) return
  if (node.type === 'element' && skipWrap.has(node.tagName)) return
  const children = node.children
  const len = children.length
  let hasBlock = false
  for (let i = 0; i < len; i++) {
    if (isBlock(children[i])) {
      hasBlock = true
      break
    }
  }
  for (let i = 0; i < len; i++) {
    const child = children[i]
    if (child.type === 'element') {
      wrapAnonymousText(child)
    } else if (hasBlock && child.type === 'text') {
      const value = child.value
      const wrap = NON_WHITESPACE.test(value) ||
        (Boolean(value) && !LINE_BREAK.test(value) &&
          i > 0 && i + 1 < len && !isBlock(children[i - 1]) && !isBlock(children[i + 1]))
      if (wrap) children[i] = { type: 'element', tagName: 'span', properties: {}, children: [child] }
    }
  }
}

export function createMarkdownRenderer(
  components: Partial<Components>,
  {
    cacheChars = DEFAULT_MARKDOWN_CACHE_CHARS,
    entryOverhead = DEFAULT_MARKDOWN_ENTRY_OVERHEAD,
    transformTree,
  }: MarkdownRendererOptions = {},
): MarkdownRenderer {
  const cache = new Map<string, ReactNode>()
  const cost = (key: string): number => key.length + entryOverhead
  let used = 0
  return (source: string, user: boolean, breaks: boolean, complete: boolean): ReactNode => {
    const key = (user ? 'u' : breaks ? 'b' : 'a') + source
    if (cache.has(key)) {
      const cached = cache.get(key)
      cache.delete(key)
      cache.set(key, cached)
      return cached
    }
    const tree = wordsHast(source, {
      math: !user,
      breaks,
      escapeHtml: user,
      insights: !user && source.includes('★ Insight'),
      extensions: user ? USER_EXTENSIONS : EMPTY_EXTENSIONS,
    })
    transformTree?.(tree)
    wrapAnonymousText(tree)
    const result = toJsxRuntime(tree, {
      Fragment,
      jsx,
      jsxs,
      components,
      passKeys: true,
      passNode: true,
      ignoreInvalidStyle: true,
    })
    const entryCost = cost(key)
    if (complete && entryCost <= cacheChars / 4) {
      cache.set(key, result)
      used += entryCost
      for (const oldest of cache.keys()) {
        if (used <= cacheChars) break
        cache.delete(oldest)
        used -= cost(oldest)
      }
    }
    return result
  }
}

export function preserveBreaks(text: string, user: boolean): boolean {
  return user || shouldPreserveAssistantLineBreaks(text)
}
