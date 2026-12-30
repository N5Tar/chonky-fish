import { DESKTOP } from '../../../core/contracts/spec.js'
import { reject, WorkError } from './database.js'
import {
  buildForgeContext,
  buildForgePrompt,
  parseForgeCandidate,
  validateForgeInput,
} from './algorithms/spell-forge.js'

const stmtCache = new WeakMap()

function statements(db) {
  let cached = stmtCache.get(db)
  if (!cached) {
    cached = {
      context: db.prepare(`SELECT t.id,t.projectId,coalesce(t.instanceId,t.provider) AS provider,t.model,
        p.id AS pId,p.name AS pName,p.path AS pPath,p.device AS pDevice,p.inode AS pInode,p.scratch AS pScratch,
        EXISTS(SELECT 1 FROM modelReconfirm WHERE scope='thread' AND target=t.id) AS threadReconfirm,
        EXISTS(SELECT 1 FROM modelReconfirm WHERE scope='account' AND target=coalesce(t.instanceId,t.provider)) AS accountReconfirm,
        EXISTS(SELECT 1 FROM forkHistory WHERE threadId=t.id) AS hasFork
        FROM thread t LEFT JOIN project p ON p.id=t.projectId WHERE t.id=?`),
      owned: db.prepare(`SELECT m.turnId,m.role,m.text,m.status,m.phase
        FROM message m JOIN turn t ON t.id=m.turnId
        WHERE m.threadId=? AND m.role IN ('user','assistant') AND t.status IN ('completed','background')
        ORDER BY m.seq DESC LIMIT ?`),
      forked: db.prepare(`SELECT m.turnId,m.role,m.text,m.status,m.phase
        FROM visibleMessage m CROSS JOIN turn t ON t.id=m.turnId
        WHERE m.viewId=? AND m.role IN ('user','assistant') AND t.status IN ('completed','background')
        ORDER BY m.seq DESC LIMIT ?`),
      activeCmds: db.prepare('SELECT cmd FROM spell WHERE deleted=0'),
    }
    stmtCache.set(db, cached)
  }
  return cached
}

function checkProject(available, project) {
  if (!project || typeof available !== 'function') return false
  try { return Boolean(available(project)) } catch { return false }
}

/**
 * Distill one reusable custom spell candidate from the current thread's
 * visible user/assistant conversation. Never writes to the database and never
 * silently reroutes conversation content to another provider.
 */
export async function forgeSpell({ db, generators, inspect, available, signal } = {}, input) {
  const limits = DESKTOP.work.composer.spells
  const validated = validateForgeInput(input, limits)
  if (validated.error) reject(validated.error)
  const { threadId, focus, previous } = validated
  const sql = statements(db)

  const row = sql.context.get(threadId)
  if (!row) reject('未找到当前会话，请刷新后重试。')
  const project = row.pId ? { id: row.pId, name: row.pName, path: row.pPath, device: row.pDevice, inode: row.pInode, scratch: row.pScratch } : null
  if (!checkProject(available, project)) reject('当前项目目录不可用，无法炼制咒语。')
  if (row.threadReconfirm) reject('连接账号已更改，请重新选择模型。')
  if (row.accountReconfirm) reject('账号操作尚未完成，请稍后重试。')
  if (typeof generators?.forge !== 'function') reject('当前工作台未启用文本生成，无法炼制咒语。')

  const info = typeof inspect === 'function' ? inspect(row.provider, row.projectId) : undefined
  const query = row.hasFork ? sql.forked : sql.owned
  const context = buildForgeContext(query.iterate(row.id, limits.contextRows), limits.contextChars, { desc: true })
  if (!context.messages.length) reject('当前会话还没有可提炼的对话内容。先完成一轮对话，再告诉我你想留下哪一招吧。')
  if (context.totalChars < limits.minContextChars) reject('当前对话内容还太短，不足以提炼可复用的短咒。再多聊几句，或告诉我你想留下哪一招。')

  const prompt = buildForgePrompt({
    messages: context.messages,
    focus,
    previous,
    existingCmds: sql.activeCmds.all().map(row => row.cmd),
    limits,
    redact: false,
  })
  let raw
  try {
    raw = await generators.forge(prompt, {
      provider: row.provider, model: row.model || '', generation: info?.generation, projectId: row.projectId, signal,
    })
  } catch (error) {
    if (error instanceof WorkError) throw error
    reject('提炼请求失败，请稍后重试。')
  }
  const parsed = parseForgeCandidate(raw, { limits, previous })
  if (parsed.error) reject(parsed.error)
  return { candidate: parsed.candidate }
}
