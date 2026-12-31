import { randomUUID } from 'node:crypto'
import { spawn, execFile, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { join } from 'node:path'
import { open } from 'node:fs/promises'
import { constants } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { stripVTControlCharacters } from 'node:util'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { reject } from '../database.ts'

const limits = DESKTOP.work.details
const icons = ['play', 'test', 'lint', 'configure', 'build', 'debug'] as const
export type ScriptIcon = (typeof icons)[number]
const ICON_SET: ReadonlySet<string> = new Set(icons)
const SHORTCUT_RE = /^(?:(?:cmd|shift|alt|ctrl)\+)+[a-z0-9]$/
const HTTP_URL_RE = /^https?:\/\//i
const SOCKET_ENV_RE = /^CHONKYFISH_.*_SOCKET$/i

export interface ScriptSpec {
  name: string
  command: string
  icon: ScriptIcon
  previewUrl: string
  shortcut: string
  autoOpenPreview: boolean
  runOnWorktreeCreate: boolean
  async: boolean
  runOnSettle: boolean
  stopOnSettle: boolean
}

export interface StoredScript extends ScriptSpec {
  id: string
}

export interface ScriptJob {
  id: string
  threadId: string
  spec: StoredScript
  child: ChildProcessByStdio<Writable, Readable, Readable>
  name: string
  log: string
  finished: boolean
  code: number | null
  timeout?: ReturnType<typeof setTimeout>
  done: Promise<number>
}

export interface DetailsContext {
  projectId: string
  threadId: string
  base: string
  cwd: string
  tree: boolean
  item?: unknown
}

export interface ScriptInput {
  action?: unknown
  id?: unknown
  script?: unknown
  text?: unknown
  [key: string]: unknown
}

export type ScriptHandleResult =
  | { scripts: ScriptSpec[] }
  | Promise<{ scripts: ScriptSpec[] }>
  | { id: string }
  | { id: string; preview: string }
  | Record<string, never>

export interface ProjectScripts {
  list(projectId: string): StoredScript[]
  handle(ctx: DetailsContext, input: ScriptInput): ScriptHandleResult
  hooks(ctx: DetailsContext, event: 'runOnWorktreeCreate' | 'runOnSettle', signal?: AbortSignal): Promise<void>
  removed(ids?: readonly string[]): Promise<PromiseSettledResult<number>[]> | undefined
  scoped(threadId: string): ScriptJob[]
  stop(job: ScriptJob | undefined): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function str(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.includes('\0') || value.length > max) reject('脚本格式无效。')
  return value.trim()
}

function normalize(raw: unknown): ScriptSpec {
  if (!isRecord(raw)) reject('脚本格式无效。')
  const name = str(raw.name, limits.maxLabelChars)
  const command = str(raw.command, limits.maxCommandChars)
  if (!name || !command) reject('请输入脚本名称和命令。')
  const icon: ScriptIcon = typeof raw.icon === 'string' && ICON_SET.has(raw.icon) ? (raw.icon as ScriptIcon) : 'play'
  const previewUrl = str(raw.previewUrl || '', DESKTOP.work.maxPathChars)
  if (previewUrl && (!URL.canParse(previewUrl) || !HTTP_URL_RE.test(previewUrl))) reject('请使用 HTTP 或 HTTPS 预览地址。')
  const shortcut = str(raw.shortcut || '', limits.maxLabelChars).toLowerCase()
  if (shortcut && !SHORTCUT_RE.test(shortcut)) reject('快捷键格式示例 cmd+shift+r')
  return {
    name, command, icon, previewUrl, shortcut,
    autoOpenPreview: Boolean(previewUrl) && raw.autoOpenPreview === true,
    runOnWorktreeCreate: raw.runOnWorktreeCreate === true,
    async: raw.async !== false,
    runOnSettle: raw.runOnSettle === true,
    stopOnSettle: raw.stopOnSettle === true,
  }
}

export function projectScripts(db: DatabaseSync): ProjectScripts {
  db.exec(`CREATE TABLE IF NOT EXISTS projectAction(
    id TEXT PRIMARY KEY,projectId TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    spec TEXT NOT NULL, lastUsed INTEGER NOT NULL DEFAULT 0) STRICT`)
  const selectByProject = db.prepare('SELECT id, spec FROM projectAction WHERE projectId=? ORDER BY lastUsed DESC,rowid')
  const upsertScript = db.prepare('INSERT INTO projectAction(id,projectId,spec) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET spec=excluded.spec')
  const touchUsed = db.prepare('UPDATE projectAction SET lastUsed=? WHERE id=?')
  const deleteByProject = db.prepare('DELETE FROM projectAction WHERE id=? AND projectId=?')
  const jobs = new Map<string, ScriptJob>()

  const list = (projectId: string): StoredScript[] =>
    selectByProject.all(projectId).map(row => {
      const id = String(row.id)
      const parsed = JSON.parse(String(row.spec)) as ScriptSpec
      return { id, ...parsed }
    })

  function save(projectId: string, raw: unknown): { id: string } {
    if (!isRecord(raw)) reject('脚本格式无效。')
    const spec = normalize(raw)
    const existing = list(projectId)
    const rawId = typeof raw.id === 'string' && raw.id ? raw.id : ''
    if (!rawId && existing.length >= limits.maxScripts) reject('项目脚本数量已达上限。')
    if (existing.some(s => s.id !== raw.id && (spec.name === s.name || (spec.shortcut && s.shortcut === spec.shortcut)))) {
      reject('脚本名称或快捷键重复。')
    }
    const id = rawId || randomUUID()
    if (rawId && !existing.some(s => s.id === id)) reject('脚本已删除。')
    upsertScript.run(id, projectId, JSON.stringify(spec))
    return { id }
  }

  async function imports(base: string): Promise<{ scripts: ScriptSpec[] }> {
    const handle = await open(join(base, DESKTOP.files.t3Project), constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK)
      .catch(() => reject('未找到项目根目录的 ' + DESKTOP.files.t3Project + '。'))
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > limits.maxConfigBytes) reject('项目配置格式或大小无效。')
      const config: unknown = JSON.parse(await handle.readFile('utf8'))
      if (!isRecord(config) || !Array.isArray(config.scripts) || !config.scripts.length) reject('项目配置中没有脚本。')
      return { scripts: config.scripts.slice(0, limits.maxScripts).map(normalize) }
    } finally { await handle.close() }
  }

  function start(ctx: DetailsContext, spec: StoredScript | undefined, manual: boolean): ScriptJob {
    if (!spec) reject('找不到这个项目脚本。')
    if (jobs.size >= limits.maxJobs) {
      const done = [...jobs.values()].find(j => j.finished)
      if (!done) reject('运行中的脚本过多。')
      jobs.delete(done.id)
    }
    if (manual) touchUsed.run(Date.now(), spec.id)
    const { cwd, threadId, base } = ctx
    const windows = process.platform === 'win32'
    const shell = windows ? join(process.env.SystemRoot ?? '', 'System32', DESKTOP.windows.workTools.shell) : '/bin/zsh'
    const args = windows ? ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', spec.command] : ['-lc', spec.command]
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CHONKYFISH_WORK_THREAD: threadId,
      T3_ORIGINAL_PROJECT_ROOT: base,
      T3_WORKTREE_PATH: cwd,
      T3_PROJECT_ROOT: base,
      T3_THREAD_ID: threadId,
      TERM: 'dumb',
    }
    delete env.GITHUB_TOKEN
    for (const key of Object.keys(env)) if (SOCKET_ENV_RE.test(key)) delete env[key]
    const child = spawn(shell, args, { cwd, detached: !windows, windowsHide: true, stdio: 'pipe', env })
    let resolveDone: (code: number) => void = () => {}
    const done = new Promise<number>(resolve => { resolveDone = resolve })
    const job: ScriptJob = { id: randomUUID(), threadId, spec, child, name: spec.name, log: '', finished: false, code: null, done }
    jobs.set(job.id, job)
    const append = (chunk: string) => {
      job.log = (job.log + stripVTControlCharacters(chunk)).slice(-limits.maxLogChars)
    }
    child.stdout.setEncoding('utf8').on('data', append)
    child.stderr.setEncoding('utf8').on('data', append)
    child.stdin.on('error', () => {})
    child.on('error', error => append(error.message))
    child.once('close', code => {
      job.finished = true
      job.code = code ?? -1
      clearTimeout(job.timeout)
      resolveDone(job.code)
    })
    return job
  }

  function stop(job: ScriptJob | undefined): void {
    const pid = job?.child.pid
    if (!job || job.finished || !pid || job.timeout) return
    if (process.platform === 'win32') {
      execFile(join(process.env.SystemRoot ?? '', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: limits.stopTimeoutMs }, error => { if (error && !job.finished) job.child.kill() })
      return
    }
    const kill = (signal: NodeJS.Signals) => { try { process.kill(-pid, signal) } catch {} }
    kill('SIGTERM')
    job.timeout = setTimeout(() => kill('SIGKILL'), limits.stopTimeoutMs)
    job.timeout.unref()
  }

  const scoped = (threadId: string): ScriptJob[] => [...jobs.values()].filter(j => j.threadId === threadId)

  async function hooks(ctx: DetailsContext, event: 'runOnWorktreeCreate' | 'runOnSettle', signal?: AbortSignal): Promise<void> {
    if (event === 'runOnSettle') for (const job of scoped(ctx.threadId)) if (job.spec.stopOnSettle) stop(job)
    if (!ctx.tree) return
    for (const spec of list(ctx.projectId).filter(s => s[event])) {
      signal?.throwIfAborted()
      const job = start(ctx, spec, false)
      if (event === 'runOnWorktreeCreate' && !spec.async) {
        const cancel = () => stop(job)
        signal?.addEventListener('abort', cancel, { once: true })
        const code = await job.done
        signal?.removeEventListener('abort', cancel)
        if (code !== 0) reject('工作树初始化脚本失败，请查看「' + spec.name + '」输出。')
      }
    }
  }

  function handle(ctx: DetailsContext, input: ScriptInput): ScriptHandleResult {
    const { projectId, threadId } = ctx
    switch (input.action) {
      case 'imports': return imports(ctx.base)
      case 'saveScript': return save(projectId, input.script)
      case 'deleteScript':
        deleteByProject.run(typeof input.id === 'string' ? input.id : '', projectId)
        return {}
      case 'run': {
        const script = list(projectId).find(s => s.id === input.id)
        if (!script) reject('找不到这个项目脚本。')
        const job = start(ctx, script, true)
        return { id: job.id, preview: script.autoOpenPreview ? script.previewUrl : '' }
      }
      case 'stdin':
      case 'stopJob': {
        const job = scoped(threadId).find(j => j.id === input.id)
        if (!job || job.finished) reject('该脚本已结束。')
        if (input.action === 'stopJob') stop(job)
        else if (typeof input.text === 'string' && input.text.length <= limits.maxCommandChars) job.child.stdin.write(input.text + '\n')
        return {}
      }
      default: reject('未知项目操作。')
    }
  }

  function removed(ids?: readonly string[]): Promise<PromiseSettledResult<number>[]> | undefined {
    const stopped: Promise<number>[] = []
    for (const job of jobs.values()) if (!ids || ids.includes(job.threadId)) {
      stop(job)
      stopped.push(job.done)
      jobs.delete(job.id)
    }
    if (!ids && process.platform === 'win32') return Promise.allSettled(stopped)
  }

  return { list, handle, hooks, removed, scoped, stop }
}
