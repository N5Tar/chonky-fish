import type { DatabaseSync } from 'node:sqlite'
import { reject, WorkError } from '../database.ts'
import { checkWorktree } from '../git-worktrees.ts'
import { panelCommand } from './panel-command.ts'
import { projectScripts, type DetailsContext, type ScriptInput } from './scripts.ts'
import { createGit, type GitActInput, type GitPatchInput, type GitSuggestInput, type GitWriteText } from './git.ts'
import { listeners, stopListener, type ServerJob } from './servers.ts'

const READ_PANEL_COMMANDS: ReadonlySet<string> = new Set(['scripts.list', 'jobs.list', 'jobs.logs'])
const AUTO_COMMIT_OPS: ReadonlySet<string> = new Set(['commit', 'commitPush', 'commitPushPR'])

export interface DetailsBinding {
  projectId: string
  threadId: string
  workspaceId: string
}

export interface DetailsRequest extends DetailsBinding {
  input: ScriptInput & GitPatchInput & GitSuggestInput & GitActInput & {
    repository?: unknown
    pinned?: unknown
    logOnly?: unknown
    pid?: unknown
    port?: unknown
  }
}

export interface DetailsGenerators {
  hasWriter(): boolean
  generate(name: 'commit' | 'pr', text: string, thread: { provider: string; projectId: string }): unknown
}

export interface DetailsWorkspaces {
  generators?: DetailsGenerators
  detailsContext(request: DetailsBinding, write?: boolean, exclusive?: boolean): DetailsContext
  withProject<T>(
    projectId: string,
    run: () => Promise<T>,
    options?: { threadId?: string; path?: string; exclusive?: boolean },
  ): Promise<T>
}

export interface DetailsTurn {
  threadId: string
  projectId: string
  cwd: string
  signal: AbortSignal
}

export interface DetailsTask {
  threadId: string
  controller: AbortController
}

export interface CreateDetailsOptions {
  db: DatabaseSync
  workspaces: DetailsWorkspaces
  enabled: () => boolean
  changed?: () => void
}

export function createDetails({ db, workspaces, enabled, changed }: CreateDetailsOptions) {
  const git = createGit()
  const scripts = projectScripts(db)
  const usage = new Map<string, Record<string, unknown>>()
  db.exec(`CREATE TABLE IF NOT EXISTS threadRepository(
    threadId TEXT NOT NULL REFERENCES thread(id) ON DELETE CASCADE, name TEXT NOT NULL, PRIMARY KEY(threadId,name)) STRICT`)
  const pins = db.prepare('SELECT name FROM threadRepository WHERE threadId=?')
  const pinInsert = db.prepare('INSERT OR IGNORE INTO threadRepository VALUES(?,?)')
  const pinDelete = db.prepare('DELETE FROM threadRepository WHERE threadId=? AND name=?')
  const active = db.prepare("SELECT pid FROM turn WHERE threadId=? AND status IN ('running','starting','waiting','cancelling')")
  const bound = db.prepare("SELECT t.id threadId,t.projectId,coalesce(c.id,'') workspaceId FROM thread t LEFT JOIN checkout c ON c.threadId=t.id WHERE t.id=?")
  const threadInfo = db.prepare('SELECT coalesce(instanceId,provider) provider,projectId FROM thread WHERE id=?')
  let closed = false

  function check(): void {
    if (closed || !enabled()) reject('会话详情插件未启用。')
  }

  async function handle(request: DetailsRequest) {
    check()
    const { input, threadId, projectId } = request
    const exclusive = input.op === 'pull' || Boolean(input.branch)
    const ctx = workspaces.detailsContext(request, input.action === 'git', exclusive)
    const { cwd } = ctx
    const generators = workspaces.generators
    const writeText: GitWriteText = (name, text) => {
      const thread = threadInfo.get(threadId) as { provider: string; projectId: string } | undefined
      return thread && generators?.generate(name, text, thread)
    }
    const jobs = () => scripts.scoped(threadId)
    const scan = () => {
      const activePid = active.get(threadId)?.pid
      const running = new Map<number, ServerJob>()
      for (const job of jobs()) {
        if (!job.finished && job.child.pid !== undefined) running.set(job.child.pid, job)
      }
      return listeners(threadId, typeof activePid === 'number' ? activePid : -1, running)
    }
    switch (input.action) {
      case 'shortcuts': return { scripts: scripts.list(projectId) }
      case 'info': {
        const path = await git.resolve(cwd, input.repository)
        const scriptsForProject = scripts.list(projectId)
        const pinned = pins.all(threadId).map(row => String(row.name))
        const result = { cwd: path, tree: ctx.tree, scripts: scriptsForProject, usage: usage.get(threadId) }
        if (input.repository || input.ref) return { ...result, git: await git.status(path, input.ref) }
        // Git status and script management are independent. A broken Git
        // checkout must not hide running jobs or disable the script editor.
        const [state, repositories] = await Promise.allSettled([git.status(path), git.sections(cwd, pinned)])
        return {
          ...result,
          git: state.status === 'fulfilled' ? state.value : undefined,
          repositories: repositories.status === 'fulfilled' ? repositories.value : undefined,
          gitError: state.status === 'rejected' ? (state.reason instanceof WorkError ? state.reason.message : '无法读取 Git 状态。') : '',
        }
      }
      case 'pin': {
        if (!ctx.item || !input.repository) reject('请先保存会话。')
        await git.resolve(cwd, input.repository)
        const repoName = String(input.repository)
        if (input.pinned === true) pinInsert.run(threadId, repoName)
        else pinDelete.run(threadId, repoName)
        return {}
      }
      case 'patch': return git.patch(await git.resolve(cwd, input.repository), input)
      case 'suggestCommit':
        return git.suggest(await git.resolve(cwd, input.repository), input, writeText)
      case 'git':
        return workspaces.withProject(projectId, async () => {
          if (ctx.tree) await checkWorktree(ctx.base, cwd)
          check()
          const path = await git.resolve(cwd, input.repository)
          const writer = generators?.hasWriter() ? writeText : undefined
          if (
            writer && typeof input.op === 'string' && AUTO_COMMIT_OPS.has(input.op) &&
            typeof input.message === 'string' && !input.message.trim()
          ) {
            const suggestion = await git.suggest(path, input, writer).catch(() => null)
            check()
            if (suggestion) return git.act(path, { ...input, message: suggestion.text }, writer)
          }
          return git.act(path, input, writer)
        }, { threadId, path: cwd, exclusive })
      case 'runtime': return {
        jobs: jobs().map(({ id, name, spec, finished, code, log }) => ({
          id, name, finished, code,
          preview: spec.autoOpenPreview ? spec.previewUrl : '',
          log: id === input.id ? log : undefined,
        })),
        ...(input.logOnly !== true && { servers: await scan() }),
      }
      case 'stopServer': return stopListener(scan, input, id => scripts.stop(jobs().find(j => j.id === id)))
      default: return scripts.handle(ctx, input)
    }
  }

  return {
    handle,
    async command(turn: DetailsTurn, command: string, args: Record<string, unknown>) {
      check()
      const binding = bound.get(turn.threadId) as DetailsBinding | undefined
      if (!binding || binding.projectId !== turn.projectId || turn.signal.aborted) reject('会话已失效。')
      const ctx = workspaces.detailsContext(binding)
      if (ctx.cwd !== turn.cwd) reject('会话工作目录已变更。')
      const result = panelCommand(scripts, ctx, command, args)
      if (!READ_PANEL_COMMANDS.has(command)) changed?.()
      return result
    },
    record(threadId: string, value: { readonly used?: number; readonly size?: number | null } | Readonly<Record<string, unknown>>): void {
      if (!closed && enabled()) usage.set(threadId, { ...usage.get(threadId), ...value })
    },
    async created(task: DetailsTask): Promise<void> {
      if (closed || !enabled()) return
      const binding = bound.get(task.threadId) as DetailsBinding | undefined
      if (!binding) reject('会话已失效。')
      const ctx = workspaces.detailsContext(binding)
      await scripts.hooks(ctx, 'runOnWorktreeCreate', task.controller.signal)
    },
    settled(threadId: string): void {
      if (closed || !enabled()) return
      const request = bound.get(threadId) as DetailsBinding | undefined
      if (!request) return
      try { scripts.hooks(workspaces.detailsContext(request), 'runOnSettle').catch(() => {}) } catch {}
    },
    hasRunningJobs(threadId: string): boolean {
      return scripts.scoped(threadId).some(job => !job.finished)
    },
    removed(ids: readonly string[]): void {
      for (const id of ids) usage.delete(id)
      scripts.removed(ids)
    },
    close() {
      closed = true
      return scripts.removed()
    },
  }
}
