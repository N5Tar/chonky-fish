import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { lstat, open, realpath, readdir } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, dirname } from 'node:path'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { repository, gitProgram } from '../git-worktrees.ts'
import { reject } from '../database.ts'
import { parseChanges, quickAction, type GitFileStat, type ParsedChanges, type QuickAction } from '../algorithms/detail-git.ts'

const limits = DESKTOP.work.details
const exec = promisify(execFile)
const configuration = ['--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false']
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: process.platform === 'win32' ? process.env.PATH : process.env.PATH + ':/opt/homebrew/bin:/usr/local/bin',
  GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GIT_EDITOR: 'true', LC_ALL: 'C',
}
const stale = '分支或改动已更新，请刷新后重试。'
const COMMIT_OPS: ReadonlySet<string> = new Set(['commit', 'commitPush', 'commitPushPR'])
const PUSH_OPS: ReadonlySet<string> = new Set(['push', 'pushPR', 'commitPush', 'commitPushPR'])
const PR_OPS: ReadonlySet<string> = new Set(['pr', 'pushPR', 'commitPushPR'])
const REPO_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/
const REMOTE_URL_RE = /^(https:\/\/|git@)/
const CREDENTIAL_RE = /https?:\/\/[^\s@]+@/g
const hash = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')

export type GitWriteText = (name: 'commit' | 'pr', text: string) => unknown

export interface ProposalInfo {
  number: unknown
  title: unknown
  url: string
  base: unknown
}

export interface GitNonRepoStatus {
  repo: false
  quick: 'init'
  version: string
  entries: []
  files: []
}

export interface GitRepoStatus extends ParsedChanges {
  repo: true
  branch: string
  head: string
  upstream: string
  remote: string
  forge: 'gh' | 'glab' | ''
  primary: boolean
  main: string
  ahead: number
  behind: number
  pr: ProposalInfo | null
  outgoing: boolean
  version: string
  refs: string[]
  compare: string
  base: string
  partial: boolean
  quick: QuickAction
}

export type GitStatus = GitNonRepoStatus | GitRepoStatus

export interface GitRepositorySection {
  name: string
  branch: string
  dirty: number
  pinned: boolean
}

export interface GitPatchInput {
  ref?: string
  path?: unknown
  version?: unknown
  base?: unknown
}

export interface GitSuggestInput {
  version?: unknown
  files?: unknown
}

export interface GitActInput {
  version?: unknown
  op?: unknown
  branch?: unknown
  message?: unknown
  files?: unknown
  name?: unknown
  service?: unknown
  public?: unknown
  protocol?: unknown
}

interface RepositoryEntry {
  name: string
  path: string
}

interface CacheEntry {
  key: string
  until: number
  data: ProposalInfo | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function errorField(error: unknown, key: 'code' | 'stderr' | 'message'): string {
  return isRecord(error) && typeof error[key] === 'string' ? error[key] : ''
}

async function command(cwd: string, tool: string, args: readonly string[], optional = false, writing = false): Promise<string> {
  try {
    const { stdout } = await exec(await gitProgram(tool), args, {
      cwd, env, windowsHide: true,
      timeout: writing ? DESKTOP.work.gitTimeoutMs : limits.scanTimeoutMs,
      maxBuffer: limits.maxStatBytes, killSignal: 'SIGKILL',
    })
    return stdout.replace(/\n$/, '')
  } catch (error: unknown) {
    if (optional) return ''
    if (errorField(error, 'code') === 'ENOENT') reject('找不到 ' + tool + '，请检查本机安装。')
    const detail = errorField(error, 'stderr') || errorField(error, 'message') || '操作失败'
    reject(detail.replace(CREDENTIAL_RE, 'https://***@').slice(0, 900))
  }
}

const read = (cwd: string, ...args: string[]) => command(cwd, 'git', [...configuration, '-c', 'core.hooksPath=/dev/null', ...args])
const maybe = (cwd: string, ...args: string[]) => command(cwd, 'git', [...configuration, ...args], true)
const write = (cwd: string, ...args: string[]) => command(cwd, 'git', [...configuration, ...args], false, true)
const diffFlags = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color']

async function fileData(cwd: string, path: string, budget: number): Promise<{ text: string; binary: boolean; truncated?: boolean }> {
  const target = join(cwd, path)
  if (await realpath(dirname(target)) !== dirname(target)) reject(stale)
  const stat = await lstat(target)
  if (!stat.isFile()) return { text: '', binary: true }
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev ||
        (process.platform === 'win32' && opened.nlink !== 1)) reject(stale)
    const buffer = Buffer.alloc(Math.min(stat.size, budget))
    const { bytesRead } = await handle.read(buffer)
    return { text: buffer.toString('utf8', 0, bytesRead), binary: buffer.includes(0), truncated: stat.size > bytesRead }
  } finally { await handle.close() }
}

// Limit concurrent filesystem operations, including when opening a new, unignored repository.
async function batches<T, R>(rows: readonly T[], visit: (row: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (let i = 0; i < rows.length; i += 16) {
    out.push(...await Promise.all(rows.slice(i, i + 16).map((row, offset) => visit(row, i + offset))))
  }
  return out
}

function service(url: string): 'gh' | 'glab' | '' {
  if (/(?:@|\/\/)github\.com[:/]/i.test(url)) return 'gh'
  if (/(?:@|\/\/)gitlab\.com[:/]/i.test(url)) return 'glab'
  return ''
}

export function createGit() {
  const cache = new Map<string, CacheEntry>()

  async function proposal(cwd: string, forge: 'gh' | 'glab' | '', branch: string, key: string): Promise<ProposalInfo | null> {
    if (!forge) return null
    const prior = cache.get(cwd)
    if (prior?.key === key && Date.now() < prior.until) return prior.data
    const args = forge === 'gh'
      ? ['pr', 'view', branch, '--json', 'number,state,url,title,baseRefName']
      : ['mr', 'view', branch, '--output', 'json']
    let data: ProposalInfo | null = null
    try {
      const item: unknown = JSON.parse(await command(cwd, forge, args, true))
      if (isRecord(item)) {
        const url = typeof item.url === 'string' ? item.url : typeof item.web_url === 'string' ? item.web_url : ''
        if (/^https:\/\//.test(url) && (item.state === 'OPEN' || item.state === 'opened')) {
          data = { number: item.number || item.iid, title: item.title, url, base: item.baseRefName || item.target_branch }
        }
      }
    } catch {}
    cache.set(cwd, { key, until: Date.now() + limits.serviceCacheMs, data })
    return data
  }

  async function status(cwd: string, ref = ''): Promise<GitStatus> {
    if (!await repository(cwd)) {
      return { repo: false, quick: 'init', version: hash(cwd), entries: [], files: [] }
    }
    const [branch, head, remotes, listing, rawStatus, upstream, tracking, index] = await Promise.all([
      maybe(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
      maybe(cwd, 'rev-parse', '--verify', 'HEAD'),
      read(cwd, 'remote'),
      read(cwd, 'for-each-ref', '--format=%(refname:short)%09%(symref:short)%09%(objectname)', 'refs/heads', 'refs/remotes'),
      read(cwd, 'status', '--porcelain=v1', '-z', '--no-renames', '-uall'),
      maybe(cwd, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'),
      maybe(cwd, 'rev-parse', '--verify', '@{upstream}'),
      read(cwd, 'diff', '--cached', '--raw', '--no-abbrev', '-z', '--no-renames', '--'),
    ])
    const refs = new Map<string, string>()
    const defaults = new Map<string, string>()
    for (const line of listing.split('\n').filter(Boolean)) {
      const [name, symbolic, id] = line.split('\t')
      if (symbolic) defaults.set(name, symbolic)
      else refs.set(name, id)
    }
    const names = remotes.split('\n').filter(Boolean)
    const remote = names.filter(n => upstream.startsWith(n + '/')).sort((a, b) => b.length - a.length)[0] ||
      (names.includes('origin') ? 'origin' : names[0] || '')
    const url = remote ? await maybe(cwd, 'remote', 'get-url', '--push', remote) : ''
    const forge = service(url)
    const prefix = remote + '/'
    const main = defaults.get(prefix + 'HEAD')?.slice(prefix.length) ||
      ['main', 'master', 'trunk'].find(n => refs.has(prefix + n) || refs.has(n)) || branch
    const primary = branch === main
    const [dist, pr] = await Promise.all([
      tracking && head ? read(cwd, 'rev-list', '--left-right', '--count', head + '...' + tracking) : '',
      branch && !primary ? proposal(cwd, forge, branch, hash(url, branch, head)) : null,
    ])
    const [ahead = 0, behind = 0] = dist ? dist.split(/\s+/).map(Number) : []
    const target = typeof pr?.base === 'string' && pr.base ? pr.base : main
    const fallback = refs.has(prefix + target) ? prefix + target : refs.has(target) ? target : 'HEAD'
    if (ref && ref !== 'HEAD' && !refs.has(ref)) reject(stale)
    const compare = ref || fallback
    const mergeBase = async (name: string): Promise<string> => {
      const id = refs.get(name)
      return head && id ? (await maybe(cwd, 'merge-base', head, id)) || id : head
    }
    const base = compare === 'HEAD' ? head : await mergeBase(compare)
    const raw = await read(cwd, 'diff', ...diffFlags, '--numstat', '-z', ...(base ? [base] : []), '--')
    const changes = parseChanges(rawStatus, raw, limits.maxFiles)
    const tracked = new Set(changes.files.map(file => file.path))
    const signatures = await batches(changes.entries, async file => {
      try {
        const stat = await lstat(join(cwd, file.path))
        return [stat.ino, stat.mtimeMs, stat.size] as const
      } catch { return null }
    })
    // Bound bytes across the entire refresh, including a first visit to a
    // project with thousands of generated or untracked files.
    let budget = limits.maxStatBytes
    const untracked = changes.entries.flatMap((file, i) => {
      if (file.status !== '??' || tracked.has(file.path)) return []
      const bytes = Math.min(signatures[i]?.[2] || 0, budget)
      budget -= bytes
      return [{ path: file.path, bytes }]
    })
    const extras: GitFileStat[] = await batches(untracked, async f => {
      const { binary, text, truncated } = await fileData(cwd, f.path, f.bytes)
      let added = 0
      if (!binary) {
        for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) added++
        if (text && !text.endsWith('\n')) added++
      }
      return { path: f.path, added, deleted: 0, binary, truncated }
    })
    changes.count += extras.length
    changes.files.push(...extras.slice(0, limits.maxFiles - changes.files.length))
    changes.added += extras.reduce((sum, f) => sum + f.added, 0)
    const partial = changes.count > changes.files.length || changes.dirty > changes.entries.length || extras.some(f => f.truncated)
    const result = {
      repo: true as const, branch, head, upstream, remote, forge, primary, main, ahead, behind, pr,
      outgoing: head !== (compare === fallback ? base : await mergeBase(fallback)),
      version: hash(cwd, branch, head, url, upstream, tracking, rawStatus, index, signatures),
      refs: [...refs.keys()].slice(0, limits.maxFiles),
      compare, base, ...changes, partial,
    }
    return { ...result, quick: quickAction(result) }
  }

  async function patch(cwd: string, input: GitPatchInput): Promise<{ text: string; truncated?: boolean }> {
    const state = await status(cwd, input.ref)
    if (!state.repo) reject(stale)
    const file = state.files.find(f => f.path === input.path)
    if (!file || state.version !== input.version || state.base !== input.base) reject(stale)
    if (file.binary) return { text: '二进制文件或特殊文件' }
    if (state.entries.some(f => f.path === file.path && f.status === '??')) {
      const { text, truncated } = await fileData(cwd, file.path, limits.maxPatchBytes)
      return { text: '+++ ' + file.path + '\n+' + text.replace(/\n/g, '\n+'), truncated }
    }
    const text = await read(cwd, 'diff', ...diffFlags, ...(state.base ? [state.base] : []), '--', file.path)
    return { text: text.slice(0, limits.maxPatchBytes), truncated: text.length > limits.maxPatchBytes }
  }

  async function suggest(cwd: string, input: GitSuggestInput, writeText: GitWriteText): Promise<{ text: string }> {
    const state = await status(cwd)
    const { files } = input
    const allowed = new Set(state.entries.map(file => file.path))
    if (
      !state.repo || state.conflicts || state.version !== input.version || !Array.isArray(files) ||
      !files.length || files.length > allowed.size || !files.every((file): file is string => typeof file === 'string' && allowed.has(file))
    ) reject(stale)
    // Include only the tracked changes the user selected. New files may
    // contain credentials, so use their names only.
    const diff = await maybe(cwd, 'diff', ...diffFlags, ...(state.head ? [state.head] : []), '--', ...files)
    const text = await writeText('commit', files.join('\n') + '\n' + diff)
    if (typeof text !== 'string' || !text || text.length > limits.maxCommandChars) {
      reject('未生成提交信息，请检查「设置 → 模型 → 用途」或手动输入。')
    }
    if ((await status(cwd)).version !== input.version) reject(stale)
    return { text }
  }

  async function act(cwd: string, input: GitActInput, writeText?: GitWriteText): Promise<Record<string, never>> {
    const state = await status(cwd)
    if (state.version !== input.version) reject(stale)
    const { op, branch, message, files } = input
    if (typeof op !== 'string') reject('请选择 Git 操作。')
    if (!state.repo) {
      if (op !== 'init') reject(stale)
      await write(cwd, 'init')
      return {}
    }
    const commit = COMMIT_OPS.has(op)
    const push = PUSH_OPS.has(op)
    const pr = PR_OPS.has(op)
    if (op === 'pull' && state.upstream && !state.ahead) {
      await write(cwd, 'pull', '--ff-only')
      return {}
    }
    if (op === 'publish' && !state.remote && state.head && typeof input.name === 'string' && REPO_NAME_RE.test(input.name)) {
      const gitlab = input.service === 'glab'
      const args = gitlab
        ? ['api', 'projects', '-X', 'POST', '-f', 'name=' + input.name, '-f', 'visibility=' + (input.public === true ? 'public' : 'private')]
        : ['api', 'user/repos', '-X', 'POST', '-f', 'name=' + input.name, '-F', 'private=' + String(input.public !== true)]
      const created: unknown = JSON.parse(await command(cwd, gitlab ? 'glab' : 'gh', args, false, true))
      const ssh = input.protocol === 'ssh'
      const key = gitlab ? (ssh ? 'ssh_url_to_repo' : 'http_url_to_repo') : (ssh ? 'ssh_url' : 'clone_url')
      const url = isRecord(created) && typeof created[key] === 'string' ? created[key] : ''
      if (!url || !REMOTE_URL_RE.test(url)) reject('远程仓库已创建，但没有返回所选协议的地址。')
      await write(cwd, 'remote', 'add', 'origin', url)
      await write(cwd, 'push', '--set-upstream', 'origin', 'HEAD')
      return {}
    }
    if (!commit && !push && !pr) reject(stale)
    if (branch && (!commit || typeof branch !== 'string' || branch.startsWith('-') || branch.includes('\0'))) reject(stale)
    const branchName = typeof branch === 'string' ? branch : ''
    if (push && (!state.remote || (!branchName && (state.behind || !state.branch)) || state.remote.startsWith('-'))) reject(stale)
    if (pr && (!state.forge || (!branchName && (state.primary || state.pr)))) reject(stale)
    if (commit) {
      const allowed = new Set(state.entries.map(f => f.path))
      if (
        state.conflicts || !Array.isArray(files) || !files.length ||
        !files.every((f): f is string => typeof f === 'string' && allowed.has(f)) ||
        typeof message !== 'string' || message.length > limits.maxCommandChars || message.includes('\0')
      ) reject(stale)
      if (branchName) {
        await write(cwd, 'check-ref-format', '--branch', branchName)
        await write(cwd, 'switch', '-c', branchName)
      }
      const title = message.trim() || 'Update ' + files.slice(0, 3).join(', ') + (files.length > 3 ? ' and ' + (files.length - 3) + ' more' : '')
      await write(cwd, 'add', '-A', '--', ...files)
      await write(cwd, 'commit', '--only', '-m', title, '--', ...files)
    }
    if (push) {
      const dest = !branchName && state.upstream ? state.upstream.slice(state.remote.length + 1) : branchName || state.branch
      if (!dest || await maybe(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD') !== (branchName || state.branch)) reject(stale)
      await write(cwd, 'push', '--set-upstream', state.remote, 'HEAD:refs/heads/' + dest)
    }
    if (pr && state.forge) {
      const gh = state.forge === 'gh'
      let flags = ['--fill']
      if (writeText) {
        const range = state.base ? state.base + '..HEAD' : 'HEAD'
        const log = await maybe(cwd, 'log', '--format=%s', range, '--')
        const proposalText = log ? await writeText('pr', log) : ''
        if (typeof proposalText === 'string' && proposalText) {
          const [title, ...body] = proposalText.split('\n')
          flags = ['--title', title, gh ? '--body' : '--description', body.join('\n').trim() || title]
        }
      }
      await command(cwd, state.forge, gh ? ['pr', 'create', ...flags] : ['mr', 'create', ...flags, '--yes'], false, true)
      cache.delete(cwd)
    }
    return {}
  }

  // Only offer checkouts discovered below this thread's actual working directory.
  // A pinned submodule must be resolved again after switching trees or branches.
  async function repositories(cwd: string): Promise<RepositoryEntry[]> {
    const children = await readdir(cwd, { withFileTypes: true })
    const candidates = new Set<string>()
    if (children.some(f => f.isFile() && f.name === DESKTOP.files.gitModules)) {
      const modules = await maybe(cwd, 'config', '--no-includes', '-z', '-f', DESKTOP.files.gitModules, '--get-regexp', '^submodule\\..*\\.path$')
      for (const entry of modules.split('\0')) {
        const path = entry.split('\n')[1]
        if (path && !path.startsWith('/') && path.split('/').every(p => p && p !== '.' && p !== '..')) candidates.add(path)
      }
    }
    for (const dir of children) if (dir.isDirectory() && !dir.name.startsWith('.')) candidates.add(dir.name)
    const roots = await batches([...candidates].slice(0, limits.maxFiles), async (name): Promise<RepositoryEntry | undefined> => {
      try {
        const path = join(cwd, name)
        const marker = await lstat(join(path, DESKTOP.files.gitMetadata))
        if ((!marker.isFile() && !marker.isDirectory()) || await realpath(path) !== path) return
        return { name, path }
      } catch {}
    })
    return roots.filter((item): item is RepositoryEntry => item !== undefined).slice(0, limits.maxSubrepos)
  }

  async function resolve(cwd: string, name?: unknown): Promise<string> {
    if (name === undefined || name === '') return cwd
    const match = (await repositories(cwd)).find(r => r.name === name)
    if (!match || !await repository(match.path)) reject('子仓库路径已变化。')
    return match.path
  }

  async function sections(cwd: string, pinned: readonly string[]): Promise<GitRepositorySection[]> {
    const result: GitRepositorySection[] = []
    for (const { name, path } of await repositories(cwd)) {
      const overview = await maybe(path, 'status', '--porcelain=v1', '-z', '-b', '--no-renames')
      if (!overview.startsWith('## ')) continue
      const [header, ...changes] = overview.split('\0')
      const branch = header.slice(3).split('...')[0]
      result.push({ name, branch, dirty: changes.filter(Boolean).length, pinned: pinned.includes(name) })
    }
    return result
  }

  return { status, patch, suggest, act, sections, resolve }
}
