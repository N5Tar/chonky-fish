/** Shared pinned llama.cpp b13531 download, integrity check, and notice copy helpers for desktop builds. */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const JEV_CACHE_DIR = 'jev-b13531'
export const JEV_RELEASE_BASE = 'https://github.com/ggml-org/llama.cpp/releases/download/b13531/'
export const JEV_RAW_BASE = 'https://raw.githubusercontent.com/ggml-org/llama.cpp/b13531/'
const modelBase = 'https://huggingface.co/turion-ai/turion-jev-0.8b-GGUF/raw/1b4588254a215d6c2edc8fe33784615ed38cfcf9/'

export const JEV_NOTICES = [
  ['llama.cpp-LICENSE.txt', JEV_RAW_BASE + 'LICENSE',
    '94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d'],
  ['Turion-Jev-LICENSE.txt', modelBase + 'LICENSE',
    'bbedc3fda3305820b977265f01b8619d87570a6739de3a5582c3464840f1e57a'],
  ['Turion-Jev-NOTICE.txt', modelBase + 'NOTICE',
    '5c68cab3c0fcaebce53b031db6f3b29fb58703a7bcfcd08648727c5209051ae2'],
]

export function jevDigest(path) {
  if (!lstatSync(path).isFile()) throw new Error('JEV 运行库只允许普通文件: ' + path)
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  const fd = openSync(path, 'r')
  try {
    let n
    while ((n = readSync(fd, buffer))) hash.update(buffer.subarray(0, n))
    return hash.digest()
  } finally { closeSync(fd) }
}

export function checkJevFile(path, expected, name) {
  if (jevDigest(path).toString('hex') !== expected) throw new Error('JEV 文件 SHA-256 校验失败: ' + name)
}

export function copyCheckedJevFile(source, dest, expected, name) {
  copyFileSync(source, dest)
  checkJevFile(dest, expected, name)
}

export function cachedJevFile(cache, name, url, expected, getCurl) {
  const path = join(cache, name)
  if (existsSync(path)) {
    checkJevFile(path, expected, name)
    return path
  }
  mkdirSync(dirname(path), { recursive: true })
  const partial = path + '.' + randomUUID() + '.part'
  try {
    const { command, args = [], options } = getCurl()
    execFileSync(command, [
      ...args,
      '--fail', '--location', '--proto', '=https', '--proto-redir', '=https',
      '--retry', '2', '--connect-timeout', '25', '--max-time', '900',
      '--silent', '--show-error', '--output', partial, url,
    ], { stdio: 'inherit', ...options })
    checkJevFile(partial, expected, name)
    renameSync(partial, path)
    return path
  } finally { rmSync(partial, { force: true }) }
}

export function copyJevNotices(cache, licenses, notices, getCurl) {
  mkdirSync(licenses, { recursive: true })
  const noticeDir = process.env.CHONKYFISH_JEV_NOTICE_DIR
  for (const [name, url, expected] of notices) {
    const source = noticeDir ? resolve(noticeDir, name) : cachedJevFile(cache, name, url, expected, getCurl)
    copyCheckedJevFile(source, join(licenses, name), expected, name)
  }
}
