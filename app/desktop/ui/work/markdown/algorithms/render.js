import { createMarkdownRenderer as createSharedMarkdownRenderer, preserveBreaks, wrapAnonymousText } from '../../conversation/algorithms/markdown-blocks.js'
import { linkProseFiles } from './destination.js'

export { preserveBreaks, wrapAnonymousText }

export function createMarkdownRenderer(components) {
  return createSharedMarkdownRenderer(components, {
    cacheChars: __MARKDOWN_CACHE_CHARS__,
    entryOverhead: __MARKDOWN_ENTRY_OVERHEAD__,
    transformTree: linkProseFiles,
  })
}
