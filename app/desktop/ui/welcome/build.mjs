import { buildSync } from 'esbuild'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP } from '../../../../core/contracts/spec.js'

const source = path => fileURLToPath(new URL(path, import.meta.url))

export function buildWelcome(resources, bridge = '') {
  const spec = DESKTOP.welcome
  const dir = join(resources, spec.resources)
  mkdirSync(dir, { recursive: true })
  const bundle = buildSync({
    entryPoints: [source('./client.js')],
    banner: bridge ? { js: bridge } : undefined,
    bundle: true,
    write: false,
    format: 'iife',
    target: 'safari17',
    charset: 'utf8',
    minify: true,
    loader: { '.css': 'text' },
    define: { __WELCOME__: JSON.stringify(spec) },
  })
  writeFileSync(join(dir, spec.script), bundle.outputFiles[0].text)
}
