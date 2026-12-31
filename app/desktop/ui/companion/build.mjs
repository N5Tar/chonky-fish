/**
 * Build the self-contained companion chat IIFE bundle (including shared conversation & companion CSS and file icons).
 * Exported synchronously as `buildCompanionBundle()` for `DESKTOP.routes.companionBundle` and Windows packaging.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { getBuiltInSpriteSheet } from '@pierre/trees'
import { conversationEsbuildOptions, readConversationStyles } from '../conversation/build.mjs'

let cachedBundle = null

export function buildCompanionBundle({ refresh = false } = {}) {
  if (cachedBundle && !refresh) return cachedBundle
  const companionCss = readFileSync(new URL('./companion.css', import.meta.url), 'utf8').replace(/\r\n?/g, '\n')
  const css = [
    readConversationStyles({ includeCodeBlock: true, includeTable: true, includeDiagram: true }),
    companionCss,
  ].join('\n')
  if (/<\/style/i.test(css)) throw new Error('Companion stylesheet contains an invalid closing style tag')
  const icons = getBuiltInSpriteSheet('complete') + readFileSync(new URL('../work/markdown/file-icons.svg', import.meta.url), 'utf8')
  const convOpts = conversationEsbuildOptions({
    define: {
      __COMPANION_CSS__: JSON.stringify(css),
      __COMPANION_ICONS__: JSON.stringify(icons),
    },
  })
  const result = buildSync({
    entryPoints: [fileURLToPath(new URL('./client.ts', import.meta.url))],
    ...convOpts,
    bundle: true,
    write: false,
    minify: true,
    platform: 'browser',
    format: 'iife',
    target: 'safari16',
    charset: 'utf8',
    legalComments: 'inline',
  })
  cachedBundle = result.outputFiles[0].text
  return cachedBundle
}
