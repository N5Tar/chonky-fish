/**
 * 桌面版的对话驱动。拉起 Pi 的 RPC 进程，交一轮输入，收回助手文字。
 * 不读取、不摘要上下文；压缩由 Pi 自己完成。
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { DESKTOP } from '../../core/contracts/spec.ts'
import { desktopDataDirectory, type DesktopHomeOptions } from './host-lock.ts'
import { memoryUpdateBlock, type ResidentSummaryLike } from './chat-memory.ts'
import {
  buildCompanionBasePrompt,
  buildCompanionPrompt,
  formatHostContext,
  type PersonaContextLike,
  type PromptToolLike,
} from './companion/prompt.ts'

export interface PiHostMemoryLike {
  readonly definitions?: readonly PromptToolLike[]
  readonly residentSummary?: ResidentSummaryLike | null
  execute(name: string, args: unknown): Promise<unknown>
}

export interface PiHostWorkHandoffLike {
  readonly definitions?: readonly PromptToolLike[]
  readonly instructions?: string
  execute(name: string, args: unknown): Promise<unknown>
}

export interface PiHostSendOptions {
  readonly signal?: AbortSignal
  readonly sessionId?: string
  readonly onCompaction?: (reason: unknown) => void
  readonly memory?: PiHostMemoryLike | null
  readonly workHandoff?: PiHostWorkHandoffLike | null
  readonly desktopName?: string
  readonly extractionPrompt?: string
  readonly reportPrompt?: string
}

export type PiHostChild = ChildProcessByStdio<Writable, Readable, Readable>

export type PiSpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string
    env?: NodeJS.ProcessEnv
    stdio: ['pipe', 'pipe', 'pipe']
    signal?: AbortSignal
  },
) => PiHostChild

export interface PiHostOptions {
  readonly command?: string
  readonly argsPrefix?: readonly string[]
  readonly sessionDir?: string
  readonly personaContext?: PersonaContextLike
  readonly spawnImpl?: PiSpawnFn
}

export interface PiHost {
  readonly command: string
  readonly args: string[]
  readonly sessionDir: string
  readonly notice: string
  send(text: string, options?: PiHostSendOptions): Promise<{ text: string }>
}

interface PiBaseline {
  readonly text: string | undefined
  readonly fingerprint: string | undefined
  readonly at: Date | undefined
}

interface PiRpcRecord {
  readonly id?: string
  readonly type?: string
  readonly method?: string
  readonly title?: string
  readonly placeholder?: string
  readonly command?: string
  readonly data?: { readonly disposition?: string }
  readonly success?: boolean
  readonly error?: string
  readonly reason?: unknown
  readonly message?: PiRpcMessage
  readonly aborted?: boolean
}

interface PiRpcMessage {
  readonly role?: string
  readonly content?: string | readonly { readonly type?: string; readonly text?: string }[]
}

const SESSION_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i
const DIALOG_METHODS = new Set(['input', 'confirm', 'select', 'editor'])
const TOOL_CALL_BLOCK_TYPES = new Set(['toolCall', 'tool_use', 'function_call'])

export function defaultSessionDir(options?: DesktopHomeOptions): string {
  return join(desktopDataDirectory(options), DESKTOP.files.piSessions)
}

/** danger-full-access 下，工具按启动用户的权限直接执行。 */
export const FULL_ACCESS_NOTICE = '全权限：读文件、改文件和执行命令按启动这个程序的用户权限直接执行，没有沙箱，也不会先弹出确认。'

export function personaPrompt(context: PersonaContextLike = {}, tools: readonly PromptToolLike[] = []): string {
  return buildCompanionBasePrompt(context, tools)
}

export function createPiHost({
  command = 'pi',
  argsPrefix = [],
  sessionDir = defaultSessionDir(),
  personaContext = {},
  spawnImpl = spawn as PiSpawnFn,
}: PiHostOptions = {}): PiHost {
  const baselines = new Map<string, PiBaseline>()
  const memoryExtPath = fileURLToPath(new URL('./pi-memory-extension.ts', import.meta.url))
  const workExtPath = fileURLToPath(new URL('./pi-work-extension.ts', import.meta.url))
  const launchArgs = (
    sessionId: string | undefined,
    isolatedPrompt: string | undefined,
    tools: readonly PromptToolLike[] | null | undefined,
    residentText: string | undefined,
    workTools: readonly PromptToolLike[] | null | undefined,
    workInstructions: string,
    hostContext: string,
  ): string[] => [
    ...argsPrefix,
    '--mode', 'rpc',
    '--session-dir', sessionDir,
    ...(isolatedPrompt
      ? ['--no-session', '--no-tools', '--no-extensions', '--no-skills', '--no-context-files',
        '--no-prompt-templates', '--system-prompt', isolatedPrompt]
      : [...(sessionId ? ['--session-id', sessionId] : []),
        ...(tools?.length ? ['--extension', memoryExtPath] : []),
        ...(workTools?.length ? ['--extension', workExtPath] : []),
        '--append-system-prompt', buildCompanionPrompt({
          personaContext,
          tools: tools || [],
          residentText,
          hostContext,
          workInstructions,
        })]),
  ]
  return {
    command,
    get args() {
      return launchArgs(
        undefined, undefined, undefined, undefined, undefined, '',
        formatHostContext({ desktopName: personaContext.desktopName || 'macOS', toolNames: [], implicitTools: true }),
      )
    },
    sessionDir,
    notice: FULL_ACCESS_NOTICE,
    send(text, { signal, sessionId, onCompaction, memory, workHandoff, desktopName, extractionPrompt, reportPrompt } = {}) {
      if (sessionId !== undefined && (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId))) {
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
      const tools = !isolatedPrompt ? (memory?.definitions || null) : null
      const workTools = !isolatedPrompt && workHandoff?.definitions?.length ? workHandoff.definitions : null
      const workInstructions = workTools ? (workHandoff?.instructions || '') : ''
      const summary = !isolatedPrompt ? (memory?.residentSummary || null) : null
      const previous = summary && sessionId ? baselines.get(sessionId) : undefined
      const residentText = previous?.text ?? summary?.text
      const startedAt = summary ? (previous?.at ?? new Date()) : undefined
      const hostContext = !isolatedPrompt
        ? formatHostContext({
            desktopName: desktopName || personaContext.desktopName || 'macOS',
            startedAt,
            toolNames: [...(tools || []), ...(workTools || [])]
              .map(t => t.function?.name || '')
              .filter(Boolean),
            implicitTools: true,
          })
        : ''
      if (previous && summary && previous.fingerprint !== summary.fingerprint) {
        text = memoryUpdateBlock(summary.text) + '\n\n' + text
      }
      const child = spawnImpl(
        command,
        launchArgs(sessionId, isolatedPrompt, tools, residentText, workTools, workInstructions, hostContext),
        {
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
        },
      )
      const closed = new Promise<number | null>(resolve => child.once('close', code => resolve(code)))
      let stderr = ''
      let finished = false
      child.stderr?.on('data', chunk => { stderr += String(chunk) })
      const snapshot: PiBaseline = { text: residentText, fingerprint: summary?.fingerprint, at: startedAt }
      if (summary && sessionId) baselines.set(sessionId, snapshot)
      const settled = readAssistantText(
        child.stdout,
        reason => {
          if (!isolatedPrompt && sessionId) baselines.delete(sessionId)
          onCompaction?.(reason)
        },
        async record => {
          const reply: { id?: string; type: 'extension_ui_response'; cancelled?: true; value?: string } = {
            id: record.id,
            type: 'extension_ui_response',
            cancelled: true,
          }
          if (!isolatedPrompt && record.method === 'input' && record.title === 'chonkyfish.memory' && tools?.length && memory) {
            try {
              const parsed = JSON.parse(record.placeholder || '') as { name: string; args: unknown }
              reply.value = JSON.stringify(await memory.execute(parsed.name, parsed.args))
              delete reply.cancelled
            } catch { /* malformed query or disabled memory */ }
          } else if (!isolatedPrompt && record.method === 'input' && record.title === 'chonkyfish.work' && workTools?.length && workHandoff) {
            try {
              const parsed = JSON.parse(record.placeholder || '') as { name: string; args: unknown }
              reply.value = JSON.stringify(await workHandoff.execute(parsed.name, parsed.args))
              delete reply.cancelled
            } catch {
              reply.value = JSON.stringify({ ok: false, error: { code: 'INVALID_ARGUMENTS', message: '工作台工具参数无效。' } })
              delete reply.cancelled
            }
          }
          if (!finished && child.stdin.writable) child.stdin.write(JSON.stringify(reply) + '\n')
        },
        { forbidTools: isReport },
      )
      const failed = new Promise<never>((_resolve, reject) => {
        child.once('error', reject)
        child.stdin.once('error', reject)
        child.once('exit', code => {
          if (!finished && code && code !== 0) reject(new Error(stderr.trim() || `pi exited ${code}`))
        })
      })
      child.stdin.write(JSON.stringify({ id: '1', type: 'prompt', message: text }) + '\n')
      return Promise.race([settled, failed]).catch(error => {
        if (sessionId && baselines.get(sessionId) === snapshot) baselines.delete(sessionId)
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

function assistantText(message: PiRpcMessage | undefined): string {
  if (!message || message.role !== 'assistant') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i]
    if (block && block.type === 'text' && typeof block.text === 'string') out += block.text
  }
  return out
}

function hasToolCallBlock(message: PiRpcMessage | undefined): boolean {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return false
  for (let i = 0; i < message.content.length; i += 1) {
    const type = message.content[i]?.type
    if (typeof type === 'string' && TOOL_CALL_BLOCK_TYPES.has(type)) return true
  }
  return false
}

function readAssistantText(
  stdout: Readable,
  onCompaction: (reason: unknown) => void,
  onDialog: (record: PiRpcRecord) => Promise<void>,
  { forbidTools = false }: { forbidTools?: boolean } = {},
): Promise<{ text: string }> {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let text = ''
    const take = (line: string): boolean => {
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (!line) return false
      const record = JSON.parse(line) as PiRpcRecord
      if (record.type === 'extension_ui_request' && typeof record.method === 'string' && DIALOG_METHODS.has(record.method)) {
        if (forbidTools) {
          void onDialog(record).catch(() => {})
          reject(new Error('REPORT_TOOLS_DISABLED'))
          return true
        }
        void onDialog(record).catch(reject)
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
        onCompaction(record.reason)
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
    stdout.on('data', (chunk: string) => {
      buffer += chunk
      let start = 0
      let index = buffer.indexOf('\n', start)
      while (index !== -1) {
        const line = buffer.slice(start, index)
        start = index + 1
        try {
          if (take(line)) {
            buffer = ''
            return
          }
        } catch (error) {
          buffer = ''
          reject(error)
          return
        }
        index = buffer.indexOf('\n', start)
      }
      if (start > 0) buffer = buffer.slice(start)
    })
    stdout.on('error', reject)
    stdout.on('end', () => reject(new Error('pi closed before the reply settled')))
  })
}
