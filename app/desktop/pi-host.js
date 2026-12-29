/**
 * 桌面版的对话驱动。拉起 Pi 的 RPC 进程，交一轮输入，收回助手文字。
 * 不读取、不摘要上下文；压缩由 Pi 自己完成。
 */
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP } from '../../core/contracts/spec.js'
import { desktopDataDirectory } from './host-lock.js'
import { memoryUpdateBlock } from './chat-memory.js'
import { buildCompanionBasePrompt, buildCompanionPrompt, formatHostContext } from './companion/prompt.js'

export function defaultSessionDir(options) {
  return join(desktopDataDirectory(options), DESKTOP.files.piSessions)
}

/** danger-full-access 下，工具按启动用户的权限直接执行。 */
export const FULL_ACCESS_NOTICE = '全权限：读文件、改文件和执行命令按启动这个程序的用户权限直接执行，没有沙箱，也不会先弹出确认。'

export function personaPrompt(context = {}, tools = []) {
  return buildCompanionBasePrompt(context, tools)
}

export function createPiHost({
  command = 'pi',
  argsPrefix = [],
  sessionDir = defaultSessionDir(),
  personaContext = {},
  spawnImpl = spawn,
} = {}) {
  const baselines = new Map()
  const launchArgs = (sessionId, isolatedPrompt, tools, residentText, workTools, workInstructions, hostContext) => [
    ...argsPrefix,
    '--mode', 'rpc',
    '--session-dir', sessionDir,
    ...(isolatedPrompt
      ? ['--no-session', '--no-tools', '--no-extensions', '--no-skills', '--no-context-files',
        '--no-prompt-templates', '--system-prompt', isolatedPrompt]
      : [...(sessionId ? ['--session-id', sessionId] : []),
        ...(tools?.length ? ['--extension', fileURLToPath(new URL('./pi-memory-extension.js', import.meta.url))] : []),
        ...(workTools?.length ? ['--extension', fileURLToPath(new URL('./pi-work-extension.js', import.meta.url))] : []),
        '--append-system-prompt', buildCompanionPrompt({
          personaContext,
          tools,
          residentText,
          hostContext,
          workInstructions,
        })]),
  ]
  return {
    command,
    get args() {
      return launchArgs(undefined, undefined, undefined, undefined, undefined, undefined,
        formatHostContext({ desktopName: personaContext.desktopName || 'macOS', toolNames: [], implicitTools: true }))
    },
    sessionDir,
    notice: FULL_ACCESS_NOTICE,
    send(text, { signal, sessionId, onCompaction, memory, workHandoff, desktopName, extractionPrompt, reportPrompt } = {}) {
      if (sessionId !== undefined && (typeof sessionId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(sessionId))) {
        throw new TypeError('Invalid Pi session id')
      }
      if (typeof text !== 'string' || text.trim() === '') throw new TypeError('send requires text')
      if (personaContext.isActive && (!personaContext.isActive('companion.pi') || !personaContext.isActive('connections.models'))) {
        throw new Error('桌面 Pi 驱动或模型连接已停用。')
      }
      signal?.throwIfAborted()
      mkdirSync(sessionDir, { recursive: true })
      const isolatedPrompt = extractionPrompt || reportPrompt
      const isReport = Boolean(reportPrompt && !extractionPrompt)
      const tools = !isolatedPrompt && memory?.definitions
      const workTools = !isolatedPrompt && workHandoff?.definitions?.length ? workHandoff.definitions : null
      const workInstructions = workTools ? workHandoff.instructions : ''
      const summary = !isolatedPrompt && memory?.residentSummary
      const previous = summary && sessionId && baselines.get(sessionId)
      const residentText = previous?.text ?? summary?.text
      const startedAt = summary ? (previous?.at ?? new Date()) : undefined
      const hostContext = !isolatedPrompt
        ? formatHostContext({
            desktopName: desktopName || personaContext.desktopName || 'macOS',
            startedAt,
            toolNames: [...(tools || []), ...(workTools || [])].map(t => t.function.name),
            implicitTools: true,
          })
        : ''
      if (previous && previous.fingerprint !== summary.fingerprint) {
        text = memoryUpdateBlock(summary.text) + '\n\n' + text
      }
      const child = spawnImpl(command, launchArgs(sessionId, isolatedPrompt, tools, residentText, workTools, workInstructions, hostContext), {
        cwd: sessionDir,
        ...((tools?.length || workTools?.length) && {
          env: {
            ...process.env,
            ...(tools?.length && { CHONKYFISH_MEMORY_TOOLS: JSON.stringify(tools) }),
            ...(workTools?.length && { CHONKYFISH_WORK_HANDOFF_TOOLS: JSON.stringify(workTools) }),
          },
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
        signal,
      })
      const closed = new Promise(resolve => child.once('close', resolve))
      let stderr = ''
      let finished = false
      child.stderr?.on('data', chunk => { stderr += chunk.toString('utf8') })
      const snapshot = { text: residentText, fingerprint: summary?.fingerprint, at: startedAt }
      if (summary && sessionId) baselines.set(sessionId, snapshot)
      const settled = readAssistantText(child.stdout, reason => {
        if (!isolatedPrompt) baselines.delete(sessionId)
        onCompaction?.(reason)
      }, async record => {
        const reply = { id: record.id, type: 'extension_ui_response', cancelled: true }
        if (!isolatedPrompt && record.method === 'input' && record.title === 'chonkyfish.memory' && tools?.length) {
          try {
            const { name, args } = JSON.parse(record.placeholder)
            reply.value = JSON.stringify(await memory.execute(name, args))
            delete reply.cancelled
          } catch { /* malformed query or disabled memory */ }
        } else if (!isolatedPrompt && record.method === 'input' && record.title === 'chonkyfish.work' && workTools?.length && workHandoff) {
          try {
            const { name, args } = JSON.parse(record.placeholder)
            reply.value = JSON.stringify(await workHandoff.execute(name, args))
            delete reply.cancelled
          } catch {
            reply.value = JSON.stringify({ ok: false, error: { code: 'INVALID_ARGUMENTS', message: '工作台工具参数无效。' } })
            delete reply.cancelled
          }
        }
        if (!finished && child.stdin.writable) child.stdin.write(JSON.stringify(reply) + '\n')
      }, { forbidTools: isReport })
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

function hasToolCallBlock(message) {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return false
  return message.content.some(block => block && (block.type === 'toolCall' || block.type === 'tool_use' || block.type === 'function_call'))
}

function readAssistantText(stdout, onCompaction, onDialog, { forbidTools = false } = {}) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let text = ''
    const take = line => {
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (!line) return false
      const record = JSON.parse(line)
      if (record.type === 'extension_ui_request' && ['input', 'confirm', 'select', 'editor'].includes(record.method)) {
        if (forbidTools) {
          onDialog(record).catch(() => {})
          reject(new Error('REPORT_TOOLS_DISABLED'))
          return true
        }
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
      if (record.type === 'message_end') {
        if (forbidTools && hasToolCallBlock(record.message)) {
          reject(new Error('REPORT_TOOLS_DISABLED'))
          return true
        }
        text += assistantText(record.message)
      }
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
