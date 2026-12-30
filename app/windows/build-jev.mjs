/** CPU and Vulkan share one pinned runtime. Model weights are installed separately. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  JEV_CACHE_DIR,
  JEV_NOTICES,
  JEV_RELEASE_BASE,
  cachedJevFile,
  checkJevFile,
  copyJevNotices,
  jevDigest,
} from '../../scripts/build-jev-runtime.mjs'

const archive = 'llama-b13531-bin-win-vulkan-x64.zip'
const archiveHash = '8ac87801c26d0da702e92618f57fa2907ee15dd194c3935743484632b045579d'
const gpu = 'ggml-vulkan.dll'
const gpuHash = 'b432655b7a003de4eb1960b8e3a9db69410252a651f39c318aff6fa6b1fb0cb7'
const cpus = ['alderlake', 'cannonlake', 'cascadelake', 'cooperlake', 'haswell', 'icelake', 'ivybridge',
  'piledriver', 'sandybridge', 'sapphirerapids', 'skylakex', 'sse42', 'x64', 'zen4']
const binaries = ['ggml.dll', 'ggml-base.dll', 'libomp.dll', 'llama.dll', ...cpus.map(cpu => 'ggml-cpu-' + cpu + '.dll')].sort()
// SHA256 of sorted (UTF-8 basename, raw 32-byte file digest) pairs. JevWorker also checks each hash at startup.
const bundleHash = 'a1414c154f886091f3e514bc91b446a1f37d3aca62f1e20e37f1cfa2d6415d76'
const notices = [
  ...JEV_NOTICES,
  ['LLVM-OpenMP-LICENSE.txt', 'https://raw.githubusercontent.com/llvm/llvm-project/llvmorg-18.1.8/openmp/LICENSE.TXT',
    'fdad1758a9e1f9d5a81e18879b3406772115edc92c24bfa36b70c654f325e8e4'],
]
const curl = () => ({
  command: join(process.env.SystemRoot, 'System32/curl.exe'),
  args: ['--disable'],
  options: { windowsHide: true },
})

export function copyJevRuntime(resources, buildCache) {
  const cache = join(buildCache, JEV_CACHE_DIR)
  const out = join(resources, 'jev-cpu')
  const licenses = join(resources, 'notices')
  const dir = process.env.CHONKYFISH_JEV_CPU_DIR
  mkdirSync(out, { recursive: true })
  const gpuDir = process.env.CHONKYFISH_JEV_GPU_DIR || (dir && existsSync(join(dir, gpu)) ? dir : undefined)
  if (dir) for (const name of binaries) copyFileSync(resolve(dir, name), join(out, name))
  if (gpuDir) copyFileSync(resolve(gpuDir, gpu), join(out, gpu))
  if (!dir || !gpuDir) {
    const needed = [...(dir ? [] : binaries), ...(gpuDir ? [] : [gpu])]
    const zip = cachedJevFile(cache, archive, JEV_RELEASE_BASE + archive, archiveHash, curl)
    execFileSync(join(process.env.SystemRoot, 'System32/tar.exe'), ['-xf', zip, '-C', out, ...needed],
      { windowsHide: true, stdio: 'inherit' })
  }
  checkJevFile(join(out, gpu), gpuHash, gpu)
  const hash = createHash('sha256')
  for (const name of binaries) hash.update(name).update(jevDigest(join(out, name)))
  if (hash.digest('hex') !== bundleHash) throw new Error('JEV CPU 运行库与 llama.cpp b13531 不一致')
  copyJevNotices(cache, licenses, notices, curl)
}
