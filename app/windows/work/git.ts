/** Read-only local preview. The caller binds the project and checks its grant. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, opendir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { promisify } from 'node:util'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { parseChanges, type ParsedChanges } from '../../desktop/work/algorithms/detail-git.ts'

export interface GitDetailsInput {
  readonly action?: string
  readonly path?: string
  readonly version?: string
  readonly base?: string
  readonly ref?: string
}

export interface GitDetailsInfo extends ParsedChanges {
  readonly repo: true
  readonly branch: string
  readonly version: string
  readonly base: string
  readonly quick: 'clean'
  readonly compare: 'HEAD'
  readonly refs: never[]
  readonly partial: boolean
}

export type GitDetailsResult =
  | { readonly gitError: string }
  | { readonly git: GitDetailsInfo }
  | { readonly text: string; readonly truncated: boolean }
  | Record<string, never>

const { windows, files, work } = DESKTOP
const exec = promisify(execFile)
const utf8 = new TextDecoder('utf-8', { fatal: true })
const EMPTY_TREE_SHA1 = createHash('sha1').update('tree 0\0').digest('hex')
const PROGRAM_FILES_RE = /^[A-Z]:\\Program Files$/i
const SYSTEM_ROOT_RE = /^[A-Z]:\\Windows$/i
const DRIVE_PREFIX_RE = /^[a-z]:\\/i
const SEG_BAD_CHAR_RE = /[. ]$|[<>:"\\|?*\x00-\x1f]/
const SEG_RESERVED_RE = /^(?:\.git|git~\d+|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i
const COMMIT_RE = /^[0-9a-f]{40}$/
const ALTERNATES_RE = /^(http-)?alternates$/i
const TRACKED_RECORD_RE = /^100(?:644|755) [a-f0-9]{40} 0\t(.+)$/
const CONTROL_REPLACE_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g
const PREVIEW_TAIL = '\n… 预览已截断'
const PREVIEW_TAIL_BYTES = Buffer.byteLength(PREVIEW_TAIL)
const unavailable = 'Git 预览不可用。请确认项目是本地独立仓库，且没有链接、共享对象库或超大文件。'
const untrusted = '未找到受信任的 Git for Windows 安装，已停用 Git 预览。'
function invalid(): never { throw new Error() }
const isEnoent = (error: unknown): boolean =>
  error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'

async function bounded(path: string, max: number = work.gitMaxBytes, missing = false): Promise<Buffer | null> {
  const entry = await lstat(path, { bigint: true }).catch((error: unknown) => {
    if (missing && isEnoent(error)) return null
    throw error
  })
  if (!entry) return null
  if (!entry.isFile() || entry.size > BigInt(max)) invalid()
  const file = await open(path, 'r')
  try {
    const stat = await file.stat({ bigint: true })
    if (stat.ino !== entry.ino || stat.dev !== entry.dev || stat.size !== entry.size) invalid()
    const data = Buffer.alloc(Number(stat.size))
    if (data.length && (await file.read(data, 0, data.length, 0)).bytesRead !== data.length) invalid()
    return data
  } finally { await file.close() }
}

function findPackedRef(text: string, ref: string): string | null {
  const suffix = ' ' + ref
  for (let start = 0; start < text.length;) {
    let end = text.indexOf('\n', start)
    if (end < 0) end = text.length
    const lineEnd = end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end
    const line = text.slice(start, lineEnd)
    if (line.endsWith(suffix)) {
      const space = line.indexOf(' ')
      return space >= 0 ? line.slice(0, space) : line
    }
    start = end + 1
  }
  return null
}

export async function windowsGitTool(tool = 'git'): Promise<string> {
  const { ProgramFiles, SystemRoot } = process.env
  if (tool !== 'git') {
    if ((tool !== 'gh' && tool !== 'glab') || !ProgramFiles) invalid()
    const cli = join(ProgramFiles, windows.workTools[tool])
    if ((await realpath(cli)).toLowerCase() !== cli.toLowerCase() || !(await lstat(cli)).isFile()) invalid()
    return cli
  }
  // Use the installed, signed Git binary directly, not a cmd shim from PATH.
  // Pin reviewed releases offline. No certificate retrieval during a preview.
  if (!ProgramFiles || !SystemRoot || !PROGRAM_FILES_RE.test(ProgramFiles) || !SYSTEM_ROOT_RE.test(SystemRoot) ||
      parse(ProgramFiles).root.toLowerCase() !== parse(SystemRoot).root.toLowerCase()) invalid()
  const binary = join(ProgramFiles, ...windows.gitBinary)
  if ((await realpath(binary)).toLowerCase() !== binary.toLowerCase()) invalid()
  const content = await bounded(binary)
  if (!content) invalid()
  const digest = createHash('sha256').update(content).digest('hex')
  if (!windows.gitSha256.includes(digest)) invalid()
  return binary
}

function segments(path: string): string[] {
  const parts = path.split('/')
  if (parts.some(name => !name || SEG_BAD_CHAR_RE.test(name) || SEG_RESERVED_RE.test(name))) invalid()
  return parts
}

async function directory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) invalid()
}

// Project-local configuration can enable filters, helpers, redirects and
// executable hooks. Never let Git discover it. Only project the resolved HEAD
// and a bounded index into a private, disposable Git directory.
async function projectMetadata(source: string, target: string): Promise<{ branch: string; commit: string | null }> {
  await directory(source)
  await directory(join(source, 'refs'))
  const headBytes = await bounded(join(source, 'HEAD'), work.maxPathChars)
  if (!headBytes) invalid()
  const head = utf8.decode(headBytes).trim()
  let branch = ''
  let commit: string | null = head
  if (head.startsWith('ref: refs/heads/')) {
    const ref = head.slice('ref: '.length)
    branch = ref.slice('refs/heads/'.length)
    let path = source
    for (const part of segments(ref)) {
      await directory(path)
      path = join(path, part)
    }
    const loose = await bounded(path, work.maxPathChars, true)
    const packed = !loose ? await bounded(join(source, 'packed-refs'), work.gitMaxBytes, true) : null
    commit = loose ? utf8.decode(loose).trim() : packed ? findPackedRef(utf8.decode(packed), ref) : null
  }
  if ((!commit && !branch) || (commit && !COMMIT_RE.test(commit))) invalid()
  await mkdir(join(target, 'refs'))
  await writeFile(join(target, 'HEAD'), (commit || 'ref: refs/heads/unborn') + '\n')
  const index = await bounded(join(source, 'index'), work.gitMaxBytes, true)
  if (index) await writeFile(join(target, 'index'), index)
  return { branch: branch || (commit ?? '').slice(0, 12), commit }
}

// Object bytes stay in place. Refuse alternates and reparse points before
// opening the object database. Bound the metadata walk even on loose stores.
async function checkObjects(objects: string, until: number): Promise<void> {
  await directory(objects)
  let budget = work.details.maxStatBytes
  const dirs = [objects]
  while (dirs.length) {
    const path = dirs.pop()
    if (path === undefined) break
    for await (const entry of await opendir(path)) {
      budget -= Buffer.byteLength(entry.name)
      if (budget < 0 || Date.now() > until || entry.isSymbolicLink() || ALTERNATES_RE.test(entry.name)) invalid()
      if (entry.isDirectory()) dirs.push(join(path, entry.name))
      else if (!entry.isFile()) invalid()
    }
  }
}

async function checkTracked(root: string, listing: string): Promise<void> {
  const checked = new Set<string>()
  let count = 0
  for (let start = 0; start < listing.length;) {
    let end = listing.indexOf('\0', start)
    if (end < 0) end = listing.length
    if (end > start) {
      if (++count > work.details.maxFiles) invalid()
      const record = listing.slice(start, end)
      // No gitlinks, sparse directories, symlink entries or merge stages.
      const match = TRACKED_RECORD_RE.exec(record)
      if (!match) invalid()
      let parent = root
      for (const part of segments(match[1])) {
        if (!checked.has(parent)) {
          const attrs = await lstat(join(parent, '.gitattributes')).catch((error: unknown) => {
            if (!isEnoent(error)) throw error
            return undefined
          })
          if (attrs && (!attrs.isFile() || attrs.nlink !== 1)) invalid()
          checked.add(parent)
        }
        parent = join(parent, part)
        if (checked.has(parent)) continue
        const entry = await lstat(parent).catch((error: unknown) => {
          if (!isEnoent(error)) throw error
          return undefined
        })
        if (!entry) break
        if (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1)) invalid()
      }
    }
    start = end + 1
  }
}

export function limitPreview(text: string): string {
  const bytes = Buffer.from(text.replace(CONTROL_REPLACE_RE, '\uFFFD'))
  return bytes.length <= work.details.maxPatchBytes ? bytes.toString()
    : bytes.subarray(0, work.details.maxPatchBytes - PREVIEW_TAIL_BYTES).toString().replace(/\uFFFD$/, '') + PREVIEW_TAIL
}

// Both Windows entry points use the same isolated Git directory and checks.
// The details panel never supplies a revision, pathspec or Git operation.
async function readGit(projectPath: string, input?: GitDetailsInput): Promise<string | Exclude<GitDetailsResult, { gitError: string }>> {
  if (process.platform !== 'win32') return untrusted
  let binary: string
  let temp: string | undefined
  try { binary = await windowsGitTool() } catch { return untrusted }
  try {
    if (!DRIVE_PREFIX_RE.test(projectPath) || dirname(projectPath) === projectPath ||
        await realpath(projectPath) !== projectPath) invalid()
    const source = join(projectPath, files.gitMetadata)
    const objects = join(source, 'objects')
    const until = Date.now() + work.gitTimeoutMs
    if (input?.action === 'info') {
      const repo = await lstat(source).catch((error: unknown) => {
        if (!isEnoent(error)) throw error
        return undefined
      })
      if (!repo) return {}
    }
    await directory(source)
    await checkObjects(objects, Date.now() + work.details.scanTimeoutMs)
    const scratch = tmpdir()
    if (!DRIVE_PREFIX_RE.test(scratch) || (await realpath(scratch)).toLowerCase() !== scratch.toLowerCase() ||
        (scratch + '\\').toLowerCase().startsWith((projectPath + '\\').toLowerCase())) invalid()
    temp = await mkdtemp(join(scratch, windows.gitTempPrefix))
    const { branch, commit } = await projectMetadata(source, temp)
    const env: NodeJS.ProcessEnv = {
      SystemRoot: process.env.SystemRoot, PATH: dirname(binary), HOME: temp, XDG_CONFIG_HOME: temp,
      GIT_DIR: temp, GIT_OBJECT_DIRECTORY: objects, GIT_EXEC_PATH: dirname(binary),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(temp, 'config'), GIT_ATTR_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C',
    }
    async function run(tree: string, ...args: string[]): Promise<Buffer> {
      const timeout = until - Date.now()
      if (timeout <= 0) invalid()
      const { stdout } = await exec(binary, [
        '--no-pager', '--no-optional-locks', '--literal-pathspecs',
        '-c', 'core.hooksPath=NUL', '-c', 'core.fsmonitor=false', '-c', 'core.fileMode=false',
        '-c', 'submodule.recurse=false', '-c', 'protocol.allow=never', '-c', 'core.quotePath=false',
        ...args,
      ], {
        env: { ...env, GIT_WORK_TREE: tree }, cwd: temp, timeout,
        maxBuffer: work.gitMaxBytes, encoding: 'buffer', windowsHide: true,
      })
      return stdout
    }
    const empty = join(temp, 'empty')
    await mkdir(empty)
    await checkTracked(projectPath, utf8.decode(await run(empty, 'ls-files', '--stage', '-z', '--')))
    const flags = ['--ignore-submodules=all', '--no-renames']
    const status = utf8.decode(await run(projectPath, 'status', '--short', '--untracked-files=no', ...flags,
      ...(input ? ['-z'] : []), '--')).trimEnd()
    const diff = (...args: string[]) => run(projectPath, 'diff', '--no-color', '--no-ext-diff', '--no-textconv', ...flags, ...args)
    if (input) {
      // A repository with an unborn HEAD compares against Git's empty tree.
      const base = commit || EMPTY_TREE_SHA1
      const stats = status ? utf8.decode(await diff('--numstat', '-z', base, '--')) : ''
      const changes = parseChanges(status, stats, work.details.maxFiles)
      for (const item of [...changes.files, ...changes.entries]) segments(item.path)
      const version = createHash('sha256').update(JSON.stringify([branch, base, status, stats])).digest('hex')
      if (input.action === 'info') {
        return {
          git: {
            ...changes, repo: true, branch, version, base,
            quick: 'clean', compare: 'HEAD', refs: [], partial: changes.files.length < changes.count,
          },
        }
      }
      const file = changes.files.find(item => item.path === input.path)
      if (input.action !== 'patch' || !file || version !== input.version || base !== input.base) invalid()
      const data = await diff(base, '--', file.path)
      return { text: limitPreview(data.toString()), truncated: data.length > work.details.maxPatchBytes }
    }
    const title = `Git · ${branch}（只读，仅已跟踪文件）`
    if (!status) return limitPreview(title + '\n\n没有已跟踪文件的改动。')
    const staged = (await diff('--cached', '--')).toString().trimEnd()
    const changed = (await diff('--')).toString().trimEnd()
    return limitPreview([title, status, staged && '已暂存\n' + staged, changed && '未暂存\n' + changed].filter(Boolean).join('\n\n'))
  } catch {
    return unavailable
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 3 })
  }
}

export function gitPreview(projectPath: string): Promise<string> {
  if (process.platform !== 'win32') return Promise.resolve(untrusted)
  return readGit(projectPath).then(result => typeof result === 'string' ? result : unavailable)
}

export async function gitDetails(projectPath: string, input?: GitDetailsInput): Promise<GitDetailsResult> {
  const result = await readGit(projectPath, input)
  return typeof result === 'string' ? { gitError: result } : result
}
