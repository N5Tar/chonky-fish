/** Metal and CPU share one pinned llama.cpp b13531 arm64 runtime. Model weights install separately. */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP } from '../../core/contracts/spec.ts'
import {
  JEV_CACHE_DIR,
  JEV_NOTICES,
  JEV_RAW_BASE,
  JEV_RELEASE_BASE,
  cachedJevFile,
  copyCheckedJevFile,
  copyJevNotices,
} from '../../scripts/build-jev-runtime.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const defaultCache = join(here, '.build-cache', JEV_CACHE_DIR)
const curl = () => ({ command: '/usr/bin/curl' })

const archive = 'llama-b13531-bin-macos-arm64.tar.gz'
const archiveUrl = JEV_RELEASE_BASE + archive
const archiveHash = '6b06182a4fe5e6008ec3739094bf34eac384a5552e4ca0b570734063b204cd66'

// Copy versioned upstream dylibs directly to their @rpath soname so Contents/Frameworks
// contains only regular verified files (no symlinks) ready for codesign --deep.
const dylibs = [
  ['llama-b13531/libggml-base.1.3.0.dylib', 'libggml-base.1.dylib', '52c1546c22eb2a3178412e5d9c28b274bdbb723181b626a1cae9d7b40fe6f49a'],
  ['llama-b13531/libggml-blas.1.3.0.dylib', 'libggml-blas.1.dylib', '9efcc513016dfb65996c12e273a3b1b601b1de63d9bfe42f882c24a605efbeca'],
  ['llama-b13531/libggml-cpu.1.3.0.dylib', 'libggml-cpu.1.dylib', 'aba4ffd66c8e370d6560f9ecc7848d511457028f873ac734dad5e5176b3f9021'],
  ['llama-b13531/libggml-metal.1.3.0.dylib', 'libggml-metal.1.dylib', '3c10e4d06b9288f4f4fbca4acda9bf9d2977700b53893a2fc7b9fb105ea9b803'],
  ['llama-b13531/libggml-rpc.1.3.0.dylib', 'libggml-rpc.1.dylib', '36e2ea47816ee35d75dd6c0b0833f9cfac814a4570c9876ff4bef3140a744a0e'],
  ['llama-b13531/libggml.1.3.0.dylib', 'libggml.1.dylib', 'ebac3289a44b9b2cb882515a84145490b7b6457c1a668bdaaae4a5d7621faf3a'],
  ['llama-b13531/libllama.1.2.0.dylib', 'libllama.1.dylib', '1e83be2209eff2773822b0ea21636d0344e1e453f4f538c84035d128a74293ed'],
]

const headers = [
  ['llama.h', JEV_RAW_BASE + 'include/llama.h', '0ff784ce6ad1d80eea7b65142923c446ed440708e15766f255585deb7557eb86'],
  ['ggml.h', JEV_RAW_BASE + 'ggml/include/ggml.h', '08e576b8622d7b44f1c790ff0b64caa986c557e977c350a9e9df999ecd1ac159'],
  ['ggml-backend.h', JEV_RAW_BASE + 'ggml/include/ggml-backend.h', '9c6ae50c00c698b4433166dc2e938863c84245a57ab2db4c99601466d8b80482'],
  ['ggml-alloc.h', JEV_RAW_BASE + 'ggml/include/ggml-alloc.h', 'd759012aa9a7ec0bc9b23a690d17bb42d56d839b2131d7ac3e65d45f764eac84'],
  ['ggml-cpu.h', JEV_RAW_BASE + 'ggml/include/ggml-cpu.h', '316279e004cdeb8e6ef78599acb602bf79a8abdf897fed9fd1914808c1518c6e'],
  ['ggml-opt.h', JEV_RAW_BASE + 'ggml/include/ggml-opt.h', '3586de1bc8a934b5c72339e2b6937b0641e8f149b512231e666f67de0736eea2'],
  ['gguf.h', JEV_RAW_BASE + 'ggml/include/gguf.h', '108cb431b4e2c04e1ff1f1f21a8588a019da7d1f24ceca610d0d1ff0e24769fa'],
]

export function buildWorkJev(macos, resources, contents, cache = defaultCache) {
  const frameworks = join(contents, 'Frameworks')
  const licenses = join(resources, 'notices')
  const headerDir = join(cache, 'headers')
  const localDir = process.env.CHONKYFISH_JEV_MACOS_DIR

  mkdirSync(frameworks, { recursive: true })
  mkdirSync(headerDir, { recursive: true })

  if (localDir) {
    for (const [entry, target, expected] of dylibs) {
      const base = entry.split('/').pop()
      const src = existsSync(resolve(localDir, target)) ? resolve(localDir, target) : resolve(localDir, base)
      copyCheckedJevFile(src, join(frameworks, target), expected, target)
    }
  } else {
    const tarball = cachedJevFile(cache, archive, archiveUrl, archiveHash, curl)
    const extractDir = join(cache, 'extracted-' + randomUUID())
    mkdirSync(extractDir, { recursive: true })
    try {
      execFileSync('/usr/bin/tar', ['-xzf', tarball, '-C', extractDir, ...dylibs.map(([entry]) => entry)], { stdio: 'inherit' })
      for (const [entry, target, expected] of dylibs) {
        copyCheckedJevFile(join(extractDir, entry), join(frameworks, target), expected, target)
      }
    } finally { rmSync(extractDir, { recursive: true, force: true }) }
  }

  for (const [name, url, expected] of headers) {
    const localHeader = localDir && resolve(localDir, 'headers', name)
    if (localHeader && existsSync(localHeader)) {
      copyCheckedJevFile(localHeader, join(headerDir, name), expected, name)
    } else {
      cachedJevFile(headerDir, name, url, expected, curl)
    }
  }

  copyJevNotices(cache, licenses, JEV_NOTICES, curl)

  const output = join(macos, DESKTOP.files.workJev)
  const compiled = spawnSync('clang++', [
    '-std=c++20',
    '-fobjc-arc',
    '-O2',
    '-Wall',
    '-Werror',
    '-mmacosx-version-min=14.0',
    '-arch', 'arm64',
    '-I', headerDir,
    '-I', join(here, 'Sources/WorkJev'),
    '-L', frameworks,
    '-lllama.1',
    '-lggml.1',
    '-lggml-base.1',
    '-Wl,-rpath,@executable_path/../Frameworks',
    '-framework', 'Foundation',
    '-framework', 'Metal',
    '-o', output,
    join(here, 'Sources/WorkJev/main.mm'),
  ], { encoding: 'utf8' })
  if (compiled.status !== 0) throw new Error(compiled.stderr || compiled.stdout || 'FishJev build failed')
  return output
}
