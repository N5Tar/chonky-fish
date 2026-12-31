import type { Components } from 'hast-util-to-jsx-runtime'
import { createMarkdownRenderer as createSharedMarkdownRenderer, preserveBreaks, wrapAnonymousText } from '../../../conversation/algorithms/markdown-blocks.ts'
import { linkProseFiles } from './destination.ts'

declare const __MARKDOWN_CACHE_CHARS__: number
declare const __MARKDOWN_ENTRY_OVERHEAD__: number

export { preserveBreaks, wrapAnonymousText }

export function createMarkdownRenderer(components: Partial<Components>) {
  return createSharedMarkdownRenderer(components, {
    cacheChars: __MARKDOWN_CACHE_CHARS__,
    entryOverhead: __MARKDOWN_ENTRY_OVERHEAD__,
    transformTree: linkProseFiles,
  })
}
