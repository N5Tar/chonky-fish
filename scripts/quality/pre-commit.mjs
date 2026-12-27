import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sensitivePath } from './changes.mjs'
import { lintSources, reportLint } from './lint.mjs'

// Preserve GIT_INDEX_FILE: git commit --only supplies a temporary index.
const git = (args, input) => execFileSync('git', args, {
  input, windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
})

function stagedSources() {
  const records = git(['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff',
    '--diff-filter=ACMT', '-z', '--']).toString().split('\0')
  const blobs = new Map()
  for (let i = 0; i < records.length - 1; i += 2) {
    const [, mode, , oid] = records[i].split(' ')
    const path = records[i + 1]
    if (sensitivePath(path)) throw new Error(path + '  请移除本机数据或凭证文件')
    // Never follow staged symlinks or descend into submodules.
    if (mode.startsWith('100')) blobs.set(path, oid)
  }
  try { git(['diff', '--cached', '--check', '--no-ext-diff', '--no-textconv', '--']) }
  catch (error) { throw new Error(error.stdout?.toString().trim() || error.message) }
  const files = lintSources([...blobs.keys()])
  return { files, blobs }
}

// Read the exact staged bytes in one Git process without stashing or rewriting files.
function materialize(cwd, files, blobs) {
  const data = git(['cat-file', '--batch'], files.map(file => blobs.get(file)).join('\n') + '\n')
  let offset = 0
  for (const file of files) {
    const end = data.indexOf(10, offset)
    const [oid, type, size] = data.toString('ascii', offset, end).split(' ')
    const next = end + 1 + Number(size)
    if (oid !== blobs.get(file) || type !== 'blob' || data[next] !== 10) throw new Error('无法读取暂存内容 ' + file)
    const target = join(cwd, file)
    if (!target.startsWith(cwd + sep)) throw new Error('无效暂存路径 ' + file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, data.subarray(end + 1, next), { flag: 'wx' })
    offset = next + 1
  }
}

function check() {
  const { files, blobs } = stagedSources()
  if (!files.length) return
  const cwd = mkdtempSync(join(tmpdir(), 'chonkyfish-staged-'))
  try {
    materialize(cwd, files, blobs)
    // Oxlint resolves file overrides relative to the config. Mirror its root
    // inside the staged snapshot while keeping plugins in the original tree.
    const source = new URL('../../.oxlintrc.json', import.meta.url)
    const config = JSON.parse(readFileSync(source, 'utf8'))
    config.jsPlugins = config.jsPlugins.map(path => fileURLToPath(new URL(path, source)).replaceAll('\\', '/'))
    const configPath = join(cwd, '.oxlintrc.json')
    writeFileSync(configPath, JSON.stringify(config), { flag: 'wx' })
    const errors = reportLint(files, { cwd, configPath, verbose: true })
    if (errors.length) throw new Error(errors.join('\n'))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

const started = Date.now()
try {
  check()
  console.log('pre-commit · 暂存检查通过 · ' + (Date.now() - started) + ' ms')
} catch (error) {
  const message = error.code === 'ERR_MODULE_NOT_FOUND' ? '请先安装开发依赖（含 oxlint）。' :
    error.stderr?.toString().trim() || error.message
  console.error('pre-commit · 暂存检查失败\n' + message)
  process.exitCode = 1
}
