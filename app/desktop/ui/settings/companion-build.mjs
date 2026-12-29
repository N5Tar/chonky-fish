/**
 * Build the self-contained Companion unified settings script served from DESKTOP.routes.uiSettingsJs.
 * Loaded on all companion pages regardless of whether desktop.appearance or work.workspace is enabled.
 */
import { fileURLToPath } from 'node:url'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { buildSync } from 'esbuild'

let cachedBundle = null

export function buildCompanionSettingsBundle({ refresh = false } = {}) {
  if (cachedBundle && !refresh) return cachedBundle
  const result = buildSync({
    entryPoints: [fileURLToPath(new URL('./companion-client.js', import.meta.url))],
    bundle: true,
    write: false,
    minify: true,
    platform: 'browser',
    format: 'iife',
    target: 'safari16',
    charset: 'utf8',
    loader: { '.css': 'text', '.svg': 'dataurl' },
    define: {
      __PROVIDER_ID_LENGTH__: String(DESKTOP.work.providerSettings.name),
      __PROVIDER_COLOR__: JSON.stringify(DESKTOP.work.providerSettings.accent),
      __PROVIDER_REFRESH_MS__: String(DESKTOP.work.providerSettings.refreshMs),
    },
  })
  cachedBundle = result.outputFiles[0].text
  return cachedBundle
}
