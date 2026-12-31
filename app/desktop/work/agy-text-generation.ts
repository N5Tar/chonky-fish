import { lstat, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { hasRpcStdio, launchAgyText } from './cli.ts'
import type { CliRuntime } from './executor-types.ts'
import { Connection, isRecord, ProtocolError } from './protocol/rpc.ts'
import type { OpenSessionHost, RpcId, RpcMessage } from './protocol/rpc-types.ts'
import { openSession } from './protocol/agy.ts'

const { work, files } = DESKTOP
const ISOLATED_ENV_RE = /^(GEMINI_CLI_HOME|AGY_.*(HOME|DIR|PATH|CONFIG))$/i
const ALLOWED_DIRS: readonly string[] = files.agyTextDirectories

export interface AgyTextRpc extends OpenSessionHost {
  readonly options: OpenSessionHost['options'] & {
    readonly cwd: string
    readonly prompt?: string
    readonly maxTokens?: number
    readonly maxOutputChars?: number
  }
  readonly identity: { readonly sessionId?: string }
  start(method: string, params: Record<string, unknown>): RpcId
  notify(method: string, params: Record<string, unknown>): void
  next(): Promise<RpcMessage>
  unsupported(message: RpcMessage): void
  interrupt?: (() => void) | null
}

export interface GenerateAgyTextOptions {
  readonly runtime: CliRuntime
  readonly model?: string
  readonly prompt: string
  readonly signal?: AbortSignal
  readonly maxOutputChars?: number
  readonly maxTokens?: number
  readonly memory?: boolean
}

// An ACP tool denial cannot prevent hooks or servers from running at startup.
async function checkProfile(runtime: CliRuntime): Promise<void> {
  if (Object.keys(runtime.env || {}).some(key => ISOLATED_ENV_RE.test(key))) {
    throw new Error('agy 实例覆盖了隔离配置目录，无法用于文本生成。')
  }
  for (const [name, key] of Object.entries(files.agyTextChecks)) {
    const path = join(homedir(), files.agyTextConfig, name)
    try {
      const stat = await lstat(path)
      if (!stat.isFile() || stat.size > work.details.maxConfigBytes) {
        throw new Error('agy 本机配置 ' + name + ' 无法校验，无法用于隔离文本生成。')
      }
      const source = (await readFile(path, 'utf8')).trim()
      if (!source) continue
      const config: unknown = JSON.parse(source)
      if (!isRecord(config)) {
        throw new Error('agy 本机已配置 ' + name + '（hooks/MCP），无法用于隔离文本生成，请改用 Codex 或 API 生成器。')
      }
      const target = config[key] ?? config
      if (!isRecord(target) || Object.keys(target).length) {
        throw new Error('agy 本机已配置 ' + name + '（hooks/MCP），无法用于隔离文本生成，请改用 Codex 或 API 生成器。')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

export async function textReply(rpc: AgyTextRpc): Promise<{ status: 'completed'; text: string }> {
  await openSession(rpc)
  const { sessionId } = rpc.identity
  for (const entry of await readdir(rpc.options.cwd, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    const name = relative(rpc.options.cwd, path).split(sep).join('/')
    if (!entry.isDirectory() || !ALLOWED_DIRS.includes(name)) throw new Error()
  }
  const id = rpc.start('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: rpc.options.prompt }],
    ...(Number.isSafeInteger(rpc.options.maxTokens) && { maxTokens: rpc.options.maxTokens }),
  })
  rpc.interrupt = () => rpc.notify('session/cancel', { sessionId })
  const maxOutputChars = rpc.options.maxOutputChars || work.textGeneration.outputChars
  let text = ''
  for (;;) {
    const message = await rpc.next()
    if (!message.method && message.id === id) {
      const reason = isRecord(message.result) ? message.result.stopReason : undefined
      if (reason !== 'end_turn') {
        throw new ProtocolError('agy 文本生成未正常结束（' + (typeof reason === 'string' && reason ? reason : 'unknown') + '）。')
      }
      return { status: 'completed', text }
    }
    if (message.id != null) {
      rpc.unsupported(message)
      throw new ProtocolError('agy 在纯文本生成中发起了不支持的交互请求。')
    }
    const params = message.params
    if (message.method !== 'session/update' || !params || params.sessionId !== sessionId) continue
    const update = isRecord(params.update) ? params.update : undefined
    const kind = update?.sessionUpdate
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      throw new ProtocolError('agy 在纯文本生成中尝试调用工具，已中止。')
    }
    if (kind === 'agent_message_chunk' && isRecord(update?.content) && update.content.type === 'text' && typeof update.content.text === 'string') {
      text += update.content.text
      if (text.length > maxOutputChars) throw new ProtocolError('agy 文本生成输出超过长度上限。')
    }
  }
}

export async function generateAgyText({
  runtime, model, prompt, signal, maxOutputChars, maxTokens, memory,
}: GenerateAgyTextOptions): Promise<string | undefined> {
  if (memory && runtime.args?.length) throw new Error('agy 启动参数无法安全用于记忆整理。')
  await checkProfile(runtime)
  const cwd = await realpath(await mkdtemp(join(tmpdir(), files.textTempPrefix)))
  let cli: ReturnType<typeof launchAgyText> | undefined
  try {
    cli = launchAgyText(cwd, signal, runtime)
    if (!hasRpcStdio(cli.child)) throw new ProtocolError('无法打开本机执行器管道。')
    const result = await new Connection({
      provider: 'agy', cwd, child: cli.child, textOnly: true, signal,
      prompt, model, maxOutputChars, maxTokens, onEvent() {},
    }).run(rpc => textReply(rpc as AgyTextRpc))
    if (result.status === 'completed' && 'text' in result) return typeof result.text === 'string' ? result.text : undefined
    if (result.status !== 'cancelled') {
      const error = 'error' in result && typeof result.error === 'string' ? result.error : undefined
      throw new ProtocolError(error || 'agy 文本生成失败。')
    }
  } finally {
    await cli?.close()
    await rm(cwd, { recursive: true, force: true })
  }
}
