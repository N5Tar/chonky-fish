/**
 * 共享 Pi SDK 打包脚本（Windows / macOS 共用）。
 * 将官方 @earendil-works/pi-agent-core + @earendil-works/pi-ai（completions + responses）
 * 打包为单个无外部运行时依赖的 ESM 文件（pi-sdk.mjs），放在目标目录的 companion/ 下供
 * app/desktop/pi-direct.ts 自动加载。
 *
 * 用法（供两端 build.mjs 调用）：
 *   import { buildPiSdk } from '../desktop/companion/build-pi.mjs'
 *   buildPiSdk(join(resources, 'app/desktop/companion'))
 *
 * 或命令行直接验证：
 *   node app/desktop/companion/build-pi.mjs <outDir>
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
export const PI_SDK_BUNDLE_FILE = 'pi-sdk.mjs'

/**
 * 打包 Pi SDK 到指定目录。
 * @param {string} outDir 目标目录（通常为 <app>/resources/app/desktop/companion）
 * @returns {{ outfile: string, bytes: number }}
 */
export function buildPiSdk(outDir) {
  if (!outDir || typeof outDir !== 'string') {
    throw new TypeError('buildPiSdk requires an output directory')
  }
  const targetDir = resolve(outDir)
  const outfile = join(targetDir, PI_SDK_BUNDLE_FILE)
  const built = buildSync({
    entryPoints: [join(here, 'pi-sdk-entry.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    minify: true,
    legalComments: 'none',
    write: false,
  })
  const contents = built.outputFiles[0]?.contents
  if (!contents || contents.byteLength === 0) {
    throw new Error('buildPiSdk produced empty bundle')
  }
  mkdirSync(targetDir, { recursive: true })
  // Use write: false + writeFileSync to match build-work-tools.mjs and avoid esbuild Windows write quirks.
  writeFileSync(outfile, contents)
  return { outfile, bytes: contents.byteLength }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = process.argv[2]
  if (!outDir) {
    console.error('Usage: node app/desktop/companion/build-pi.mjs <outDir>')
    process.exit(1)
  }
  const result = buildPiSdk(outDir)
  console.log(`Built ${result.outfile} (${(result.bytes / 1024).toFixed(1)} KB)`)
}
