/**
 * 桌面版的对话驱动。拉起 Pi 的 RPC 进程，交一轮输入，收回助手文字。
 * 不读取、不摘要上下文；压缩由 Pi 自己完成。
 */
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP, EPISODES } from '../../core/contracts/spec.js'
import { memoryUpdateBlock } from './chat-memory.js'
import { episodeInstructions } from '../../core/modules/memory/episode-tools.js'
import { createModulePrompt, DEFAULT_PROMPT_MODULES } from '../../core/modules/persona/modules.js'
import { createPanelSupplement } from '../shared/storage/persona.js'
import { readProfileOverview } from '../shared/resources/profile-overview.js'

export function defaultSessionDir() {
  return join(homedir(), ...DESKTOP.sharedDataDir, DESKTOP.files.piSessions)
}

/** 与 DSH 鱼鱼会话的 danger-full-access 对齐：工具按启动用户的权限直接执行。 */
export const FULL_ACCESS_NOTICE = '全权限：读文件、改文件和执行命令按启动这个程序的用户权限直接执行，没有沙箱，也不会先弹出确认。'

// 只选当前插件实际提供的能力。
const promptOwners = {
  'personal-profile': ['companion.persona', 'companion.tools'],
  'profile-overview': ['companion.persona'],
  'voice-expression': ['companion.voice'],
  memory: ['companion.memory'],
}

function activePromptModules(isActive) {
  if (!isActive) return DEFAULT_PROMPT_MODULES
  return DEFAULT_PROMPT_MODULES.filter(({ id }) => {
    const owners = promptOwners[id] || [`companion.${id}`]
    return owners.every(owner => isActive(owner))
  }).map(module => {
    if (module.id !== 'diary' || isActive('companion.schedule')) return module
    // 日记原文包含一段可选日程用法，停用日程后仍保留日记工具说明。
    return { ...module, render: context => module.render(context).split('\n\n').filter(text => !text.includes('fish_schedule')).join('\n\n') }
  })
}

export function personaPrompt(context = {}, tools = []) {
  const personaActive = !context.isActive || context.isActive('companion.persona')
  const supplement = personaActive && context.statePath
    ? createPanelSupplement({ statePath: context.statePath, defaultProfileDirectory: context.profileDirectory })
    : null
  const panel = supplement ? supplement.readState() : { prompt: '', profileDirectory: context.profileDirectory || '' }
  const episodeSearch = tools?.some?.(tool => tool.function?.name === EPISODES.searchTool)
  const modules = createModulePrompt({
    modules: activePromptModules(context.isActive).map(module => {
      if (module.id !== 'memory') return module
      return { ...module, render: () => episodeSearch ? [
        '记忆查询工具为 ' + EPISODES.searchTool + '。',
        episodeInstructions,
        tools.some(tool => tool.function.name === EPISODES.workTool)
          ? '可以自主查询工作台记忆，只读参考，不复制到其他记忆或文件。' : '',
      ].filter(Boolean).join('\n') : '' }
    }),
    readContext: () => ({
      ...panel,
      profileOverview: personaActive && panel.profileDirectory ? readProfileOverview(panel.profileDirectory, () => {}) : '',
      dingtalk: context.dingtalk,
    }),
  })
  return modules.read({}) + (supplement ? supplement.read() : '')
}

export function createPiHost({
  command = 'pi',
  argsPrefix = [],
  sessionDir = defaultSessionDir(),
  personaContext = {},
  spawnImpl = spawn,
} = {}) {
  const baselines = new Map()
  const launchArgs = (sessionId, extractionPrompt, tools, residentText) => [
    ...argsPrefix,
    '--mode', 'rpc',
    '--session-dir', sessionDir,
    ...(extractionPrompt
      ? ['--no-session', '--no-tools', '--no-extensions', '--no-skills', '--no-context-files',
        '--no-prompt-templates', '--system-prompt', extractionPrompt]
      : [...(sessionId ? ['--session-id', sessionId] : []),
        ...(tools?.length ? ['--extension', fileURLToPath(new URL('./pi-memory-extension.js', import.meta.url))] : []),
        '--append-system-prompt', [personaPrompt(personaContext, tools), residentText].filter(Boolean).join('\n\n')]),
  ]
  return {
    command,
    get args() { return launchArgs() },
    sessionDir,
    notice: FULL_ACCESS_NOTICE,
    send(text, { signal, sessionId, onCompaction, memory, extractionPrompt } = {}) {
      if (sessionId !== undefined && (typeof sessionId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(sessionId))) {
        throw new TypeError('Invalid Pi session id')
      }
      if (typeof text !== 'string' || text.trim() === '') throw new TypeError('send requires text')
      if (personaContext.isActive && (!personaContext.isActive('companion.pi') || !personaContext.isActive('connections.models'))) {
        throw new Error('桌面 Pi 驱动或模型连接已停用。')
      }
      signal?.throwIfAborted()
      mkdirSync(sessionDir, { recursive: true })
      const tools = !extractionPrompt && memory?.definitions
      const summary = !extractionPrompt && memory?.residentSummary
      const previous = summary && sessionId && baselines.get(sessionId)
      const residentText = previous?.text ?? summary?.text
      if (previous && previous.fingerprint !== summary.fingerprint) {
        text = memoryUpdateBlock(summary.text) + '\n\n' + text
      }
      const child = spawnImpl(command, launchArgs(sessionId, extractionPrompt, tools, residentText), {
        cwd: sessionDir,
        ...(tools?.length && { env: { ...process.env, CHONKYFISH_MEMORY_TOOLS: JSON.stringify(tools) } }),
        stdio: ['pipe', 'pipe', 'pipe'],
        signal,
      })
      const closed = new Promise(resolve => child.once('close', resolve))
      let stderr = ''
      let finished = false
      child.stderr?.on('data', chunk => { stderr += chunk.toString('utf8') })
      const snapshot = { text: residentText, fingerprint: summary?.fingerprint }
      if (summary && sessionId) baselines.set(sessionId, snapshot)
      const settled = readAssistantText(child.stdout, reason => {
        if (!extractionPrompt) baselines.delete(sessionId)
        onCompaction?.(reason)
      }, async record => {
        const reply = { id: record.id, type: 'extension_ui_response', cancelled: true }
        if (record.method === 'input' && record.title === 'chonkyfish.memory' && tools?.length) {
          try {
            const { name, args } = JSON.parse(record.placeholder)
            reply.value = JSON.stringify(await memory.execute(name, args))
            delete reply.cancelled
          } catch { /* malformed query or disabled memory */ }
        }
        if (!finished && child.stdin.writable) child.stdin.write(JSON.stringify(reply) + '\n')
      })
      const failed = new Promise((resolve, reject) => {
        child.once('error', reject)
        child.stdin.once('error', reject)
        child.once('exit', code => {
          if (!finished && code && code !== 0) reject(new Error(stderr.trim() || `pi exited ${code}`))
        })
      })
      child.stdin.write(JSON.stringify({ id: '1', type: 'prompt', message: text }) + '\n')
      return Promise.race([settled, failed]).catch(error => {
        if (baselines.get(sessionId) === snapshot) baselines.delete(sessionId)
        throw error
      }).finally(() => {
        finished = true
        child.stdin.end()
        child.kill()
        return closed
      })
    },
  }
}

function assistantText(message) {
  if (!message || message.role !== 'assistant') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
}

function readAssistantText(stdout, onCompaction, onDialog) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let text = ''
    const take = line => {
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (!line) return false
      const record = JSON.parse(line)
      if (record.type === 'extension_ui_request' && ['input', 'confirm', 'select', 'editor'].includes(record.method)) {
        onDialog(record).catch(reject)
      }
      if (record.type === 'response' && record.command === 'prompt' && record.data?.disposition === 'handled') {
        resolve({ text: '' })
        return true
      }
      if (record.type === 'response' && record.command === 'prompt' && record.success === false) {
        reject(new Error(record.error || 'prompt rejected'))
        return true
      }
      if (record.type === 'compaction_start' || record.type === 'auto_compaction_start') {
        onCompaction?.(record.reason)
      }
      if (record.type === 'message_end') text += assistantText(record.message)
      if (record.type === 'agent_settled') {
        if (record.aborted) reject(new Error('pi aborted'))
        else resolve({ text })
        return true
      }
      return false
    }
    stdout.setEncoding('utf8')
    stdout.on('data', chunk => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index !== -1) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        try {
          if (take(line)) return
        } catch (error) {
          reject(error)
          return
        }
        index = buffer.indexOf('\n')
      }
    })
    stdout.on('error', reject)
    stdout.on('end', () => reject(new Error('pi closed before the reply settled')))
  })
}
