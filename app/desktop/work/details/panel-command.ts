import { reject } from '../database.ts'
import { redactSecrets } from '../../../shared/adapters/memory/algorithms/redact.ts'
import type { DetailsContext, ProjectScripts, ScriptJob } from './scripts.ts'

const EDIT_FIELDS: ReadonlySet<string> = new Set(['name', 'command', 'icon', 'shortcut'])
const EDIT_ALLOWED: ReadonlySet<string> = new Set([...EDIT_FIELDS])
const EDIT_ID_ALLOWED: ReadonlySet<string> = new Set([...EDIT_FIELDS, 'id'])
const ID_ONLY_ALLOWED: ReadonlySet<string> = new Set(['id'])
const EMPTY_ALLOWED: ReadonlySet<string> = new Set()
const NO_ID_COMMANDS: ReadonlySet<string> = new Set(['scripts.list', 'jobs.list', 'scripts.create'])

const summary = ({ id, name, finished, code }: ScriptJob) => ({ id, name, finished, code })

export function panelCommand(
  scripts: ProjectScripts,
  ctx: DetailsContext,
  command: string,
  args: Record<string, unknown>,
): unknown {
  const keys = Object.keys(args)
  const editing = command === 'scripts.create' || command === 'scripts.update'
  const needsId = !NO_ID_COMMANDS.has(command)
  const allowed = editing ? (needsId ? EDIT_ID_ALLOWED : EDIT_ALLOWED) : (needsId ? ID_ONLY_ALLOWED : EMPTY_ALLOWED)
  if (
    keys.some(key => !allowed.has(key) || typeof args[key] !== 'string') ||
    (needsId && !args.id) ||
    (editing && !keys.some(key => EDIT_FIELDS.has(key)))
  ) reject('面板参数无效，请查看 guide。')
  if (command === 'jobs.list') return scripts.scoped(ctx.threadId).map(summary)
  if (command === 'jobs.logs') {
    const job = scripts.scoped(ctx.threadId).find(item => item.id === args.id)
    if (!job) reject('本会话没有该任务。')
    return { ...summary(job), log: redactSecrets(job.log) }
  }
  if (command === 'jobs.stop') return scripts.handle(ctx, { action: 'stopJob', id: args.id })
  const items = scripts.list(ctx.projectId)
  if (command === 'scripts.list') {
    return items.map(({ id, name, command: cmd, icon, shortcut, runOnWorktreeCreate, runOnSettle }) =>
      ({ id, name, command: redactSecrets(cmd), icon, shortcut, runOnWorktreeCreate, runOnSettle }))
  }
  const existing = needsId ? items.find(script => script.id === args.id) : null
  if (needsId && !existing) reject('当前项目没有该脚本。')
  if (command === 'scripts.run') return scripts.handle(ctx, { action: 'run', id: args.id })
  if (command === 'scripts.delete') return scripts.handle(ctx, { action: 'deleteScript', id: args.id })
  if (!editing) reject('未知面板操作。')
  if (existing && (existing.runOnWorktreeCreate || existing.runOnSettle)) reject('请在面板中编辑自动执行脚本。')
  return scripts.handle(ctx, { action: 'saveScript', script: existing ? { ...existing, ...args } : { ...args } })
}
