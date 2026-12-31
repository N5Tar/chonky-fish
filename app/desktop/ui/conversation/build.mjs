/** Shared esbuild & stylesheet assembly helpers for desktop conversation pages. */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { DESKTOP } from '../../../../core/contracts/spec.ts'

const require = createRequire(import.meta.url)
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n?/g, '\n')

/**
 * Reusable esbuild options (aliases, loaders, defines) for any page bundling
 * `app/desktop/ui/conversation/markdown.tsx` (and `@pierre/words`).
 */
export function conversationEsbuildOptions({ define = {}, alias = {} } = {}) {
  const words = dirname(require.resolve('@pierre/words'))
  return {
    loader: { '.wasm': 'base64', '.woff2': 'base64' },
    alias: {
      '@pierre/words/core': join(words, 'core.js'),
      '@pierre/words/wasm': join(words, 'words.wasm.mjs'),
      ...alias,
    },
    define: {
      'process.env.NODE_ENV': '"production"',
      __MARKDOWN_CACHE_CHARS__: String(DESKTOP.work.markdownCacheChars),
      __MARKDOWN_ENTRY_OVERHEAD__: String(DESKTOP.work.markdownEntryOverheadChars),
      __TABLE_IMAGE_LIMIT__: String(DESKTOP.work.tableImageLimit),
      __WORK_PATH_LIMIT__: String(DESKTOP.work.maxPathChars),
      __WORK_PREVIEW_LIMITS__: JSON.stringify(DESKTOP.work.previewLimits),
      ...define,
    },
  }
}

/**
 * Read shared conversation CSS. Consumers should load `../tokens.css` and
 * `../components.css` before these styles.
 */
export function readConversationStyles({ includeCodeBlock = true, includeTable = true, includeDiagram = false } = {}) {
  const parts = [
    read('message.css'),
    read('composer.css'),
  ]
  if (includeCodeBlock) parts.push(read('../work/markdown/code-block.css'))
  if (includeTable) parts.push(read('../work/markdown/table.css'))
  if (includeDiagram) parts.push(read('../work/markdown/diagram.css'))
  return parts.join('\n')
}

export function readConversationLicense() {
  return read('../work/T3-LICENSE.txt')
}
