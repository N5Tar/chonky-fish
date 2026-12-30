import { mkdirSync, writeFileSync } from 'node:fs'
import { buildSync } from 'esbuild'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP, EPISODES } from '../../../../core/contracts/spec.js'

export function buildWorkMemory(directory) {
  return buildTurnTool(directory, EPISODES.cli, './episode-cli.js')
}

export function buildWorkPanel(directory) {
  return buildTurnTool(directory, DESKTOP.files.workPanel, './panel-cli.js')
}

export function buildWorkTool(directory, filename, entry, define, { ensureDir = false } = {}) {
  if (ensureDir) mkdirSync(directory, { recursive: true })
  const outfile = join(directory, filename)
  const built = buildSync({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    // The extensionless executable is also launched from .build inside this ES module package.
    platform: 'node', format: 'esm', bundle: true, write: false,
    banner: { js: process.platform === 'win32' ? '' : '#!' + process.execPath },
    define,
  })
  writeFileSync(outfile, built.outputFiles[0].contents, { mode: 0o755 })
  return outfile
}

function buildTurnTool(directory, filename, entry) {
  const { setupTimeoutMs, maxRequestBytes, maxResponseBytes } = DESKTOP.work
  return buildWorkTool(directory, filename, entry, {
    __TASK_TIMEOUT__: String(setupTimeoutMs),
    __TASK_REQUEST_BYTES__: String(maxRequestBytes),
    __TASK_RESPONSE_BYTES__: String(maxResponseBytes),
  })
}
