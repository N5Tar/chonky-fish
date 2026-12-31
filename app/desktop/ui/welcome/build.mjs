import { buildSync } from 'esbuild'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { surfMotion } from './algorithms/surf.ts'

const source = path => fileURLToPath(new URL(path, import.meta.url))

export function buildWelcome(resources, bridge = '') {
  const spec = DESKTOP.welcome
  const dir = join(resources, spec.resources)
  mkdirSync(dir, { recursive: true })
  const bundle = buildSync({
    entryPoints: [source('./client.ts')],
    banner: bridge ? { js: bridge } : undefined,
    bundle: true,
    write: false,
    format: 'iife',
    target: 'safari17',
    charset: 'utf8',
    minify: true,
    loader: { '.css': 'text' },
    define: { __WELCOME__: JSON.stringify({ ...spec, maxElapsedMs: DESKTOP.plugins.startupTimeoutMs }) },
  })
  writeFileSync(join(dir, spec.script), bundle.outputFiles[0].text)
  copyFileSync(source('./art/' + spec.preview), join(dir, spec.preview))
  copyFileSync(source('./art/' + spec.stride), join(dir, spec.stride))
  writeFileSync(
    join(dir, spec.motion),
    JSON.stringify(surfMotion(DESKTOP.plugins.startupTimeoutMs, spec)),
  )
}
