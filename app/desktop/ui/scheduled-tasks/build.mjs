/**
 * Build the self-contained Scheduled Tasks UI bundle served from DESKTOP.routes.uiScheduledTasksJs.
 * Exported synchronously as `buildScheduledTasksBundle()` for dynamic fallback and Windows packaging.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'

let cachedBundle = null

export function buildScheduledTasksBundle({ refresh = false } = {}) {
  if (cachedBundle && !refresh) return cachedBundle
  const css = readFileSync(new URL('./scheduled-tasks.css', import.meta.url), 'utf8').replace(/\r\n?/g, '\n')
  if (/<\/style/i.test(css)) throw new Error('Scheduled tasks stylesheet contains an invalid closing style tag')
  const result = buildSync({
    entryPoints: [fileURLToPath(new URL('./client.js', import.meta.url))],
    bundle: true,
    write: false,
    minify: true,
    platform: 'browser',
    format: 'iife',
    target: 'safari16',
    charset: 'utf8',
    define: {
      __SCHEDULED_TASKS_CSS__: JSON.stringify(css),
    },
  })
  cachedBundle = result.outputFiles[0].text
  return cachedBundle
}
