/**
 * 悄悄话的 HTTP 接口。页面只认服务端这一份会话：
 *   GET  chat        快照（消息、是否在跑、可用工具、可用执行器）
 *   POST chatSend    主人发言，立即返回 accepted + messageId，结果经 chatStream 推送
 *   GET  chatStream  SSE：会话每次变化推一份快照
 *   POST chatReset   归档当前会话，开新对话
 *   POST chatStop    打断当前这一轮
 *   POST turn        同步一轮（兼容旧接口和测试）
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DESKTOP } from '../../core/contracts/spec.ts'
import { readJsonBody } from '../shared/http/json-body.ts'
import {
  validateSessionTarget,
  type ChatAcceptResult,
  type ChatRouteTable,
  type ChatSendOptions,
  type ChatSnapshot,
  type ChatTargetError,
  type ChatTargetOptions,
  type ChatTurnResult,
  type ChatVisibleMessage,
} from './fish-runtime.ts'

export interface ChatHttpRuntime {
  readonly sessionId: string
  readonly epoch: string
  readonly routes: ChatRouteTable
  snapshot(): ChatSnapshot
  isRunning(): boolean
  subscribe(listener: () => void): () => void
  getMessages(): ChatVisibleMessage[]
  prepareSend?(options: ChatSendOptions): Promise<ChatSendOptions> | ChatSendOptions
  ensureExecutor?(name: string): Promise<boolean>
  acceptSend?(text: string, options?: ChatSendOptions): ChatAcceptResult
  send(text: string, options?: ChatSendOptions): Promise<ChatTurnResult | ChatTargetError>
  reset(options?: ChatTargetOptions): { ok: boolean; status?: number; code?: string; error?: string; message?: string }
  stop(options?: ChatTargetOptions): { ok: boolean; status?: number; code?: string; error?: string; message?: string }
}

export interface RegisterChatRoutesOptions {
  readonly onOwnerText?: (text: string) => void
  readonly routes?: ChatRouteTable
}

type OptionalJsonResult =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly status: number; readonly error: string }

interface RejectedResult {
  readonly status?: number
  readonly code?: string
  readonly error?: string
  readonly message?: string
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

function requireMethod(request: IncomingMessage, response: ServerResponse, allowed: readonly string[]): boolean {
  if (typeof request.method === 'string' && allowed.includes(request.method)) return true
  sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
  return false
}

async function readOptionalJson(request: IncomingMessage, limit: number): Promise<OptionalJsonResult> {
  try {
    const body: unknown = await readJsonBody(request, limit, { invalidMessage: '请求不是 JSON' })
    return { ok: true, body: body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {} }
  } catch (error) {
    const record = error && typeof error === 'object' ? error as { status?: unknown; message?: unknown } : null
    return {
      ok: false,
      status: typeof record?.status === 'number' ? record.status : 400,
      error: typeof record?.message === 'string' && record.message ? record.message : '请求格式无效',
    }
  }
}

function targetOptions(body: Record<string, unknown>): ChatSendOptions {
  const options: {
    sessionId?: unknown
    epoch?: unknown
    selection?: unknown
    executor?: unknown
    clientMessageId?: string
  } = {}
  if (Object.hasOwn(body, 'sessionId')) options.sessionId = body.sessionId
  if (Object.hasOwn(body, 'epoch')) options.epoch = body.epoch
  if (Object.hasOwn(body, 'selection')) options.selection = body.selection
  if (Object.hasOwn(body, 'executor')) options.executor = body.executor
  return options
}

function sendRejected(response: ServerResponse, result: RejectedResult): void {
  const status = typeof result.status === 'number' && Number.isInteger(result.status) ? result.status : 400
  const code = result.code || result.error || 'REQUEST_REJECTED'
  const message = result.message || result.error || code
  sendJson(response, status, { ok: false, error: code, code, message })
}

function lastFishMessage(messages: readonly ChatVisibleMessage[]): ChatVisibleMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === 'fish') return messages[i]
  }
  return undefined
}

/**
 * 注册悄悄话 HTTP 路由。
 * 注意：不要用 `{ ...chat }` 展开传入，以免冻结 sessionId / epoch getter；
 * 如需注入受限路由表，请使用第二个参数 `{ routes: runtime.routes }`。
 */
export function registerChatRoutes(
  runtime: ChatHttpRuntime,
  { onOwnerText, routes: routeTable }: RegisterChatRoutesOptions = {},
): () => void {
  const routes = DESKTOP.routes
  const limit = DESKTOP.chat.maxBodyBytes
  const targetRoutes = routeTable || runtime.routes
  const stops: (() => void)[] = []
  const register = (
    path: string,
    handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void,
  ): (() => void) => targetRoutes.register({
    kind: 'exact',
    path,
    handler(request, response) {
      return handler(request, response)
    },
  })

  async function acceptOwnerSend(body: Record<string, unknown>): Promise<
    | { ok: true; text: string; messageId?: string; sessionId: string; epoch: string; executor: string; done: Promise<ChatTurnResult | ChatTargetError> }
    | RejectedResult & { ok: false }
  > {
    let options = targetOptions(body)
    const mismatch = validateSessionTarget(runtime.sessionId, runtime.epoch, options)
    if (mismatch) return mismatch
    const text = String(body.text || '').trim()
    if (!text) return { ok: false, status: 400, code: 'EMPTY_TEXT', message: '消息不能为空。' }
    if (typeof body.clientMessageId === 'string' && UUID_RE.test(body.clientMessageId)) {
      options = { ...options, clientMessageId: body.clientMessageId.toLowerCase() }
    }
    if (runtime.prepareSend) options = await runtime.prepareSend(options)
    else if (options.executor === 'codex' && typeof runtime.ensureExecutor === 'function') {
      await runtime.ensureExecutor('codex')
    }
    if (typeof runtime.acceptSend === 'function') {
      const accepted = runtime.acceptSend(text, options)
      if (!accepted.ok) return accepted
      return {
        ok: true,
        text,
        ...(accepted.messageId ? { messageId: accepted.messageId } : {}),
        sessionId: accepted.sessionId ?? runtime.sessionId,
        epoch: accepted.epoch ?? runtime.epoch,
        executor: accepted.executor || 'pi',
        done: accepted.done,
      }
    }
    const done = runtime.send(text, options)
    void done.catch(() => {})
    return {
      ok: true,
      text,
      sessionId: runtime.sessionId,
      epoch: runtime.epoch,
      executor: typeof options.executor === 'string' && options.executor ? options.executor : 'pi',
      done,
    }
  }

  stops.push(register(routes.chat, (request, response) => {
    if (!requireMethod(request, response, ['GET', 'HEAD'])) return
    sendJson(response, 200, runtime.snapshot())
  }))

  stops.push(register(routes.chatSend, async (request, response) => {
    if (!requireMethod(request, response, ['POST'])) return
    const parsed = await readOptionalJson(request, limit)
    if (!parsed.ok) {
      sendJson(response, parsed.status, { ok: false, error: parsed.error, code: 'INVALID_REQUEST', message: parsed.error })
      return
    }
    const accepted = await acceptOwnerSend(parsed.body)
    if (!accepted.ok) { sendRejected(response, accepted); return }
    onOwnerText?.(accepted.text)
    void accepted.done?.catch?.(() => {})
    sendJson(response, 202, {
      ok: true,
      accepted: true,
      ...(accepted.messageId ? { messageId: accepted.messageId } : {}),
      sessionId: accepted.sessionId,
      epoch: accepted.epoch,
      executor: accepted.executor,
    })
  }))

  stops.push(register(routes.chatStream, (request, response) => {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    })
    let pending: ReturnType<typeof setTimeout> | null = null
    let lastRunning: boolean | null = null
    let closed = false
    const write = (): void => {
      const snapshot = runtime.snapshot()
      lastRunning = snapshot.running
      try { response.write(`data: ${JSON.stringify(snapshot)}\n\n`) } catch { /* client gone */ }
    }
    const push = (): void => {
      if (closed) return
      // 开始 / 结束一轮立即推；流式草稿很密，合并到下一拍再推。
      if (runtime.isRunning() !== lastRunning) {
        if (pending) { clearTimeout(pending); pending = null }
        write()
        return
      }
      if (pending) return
      pending = setTimeout(() => {
        pending = null
        if (!closed) write()
      }, 60)
    }
    write()
    const unsubscribe = runtime.subscribe(push)
    const heartbeat = setInterval(() => {
      try { response.write(': ping\n\n') } catch { /* client gone */ }
    }, 25000)
    request.on('close', () => {
      if (closed) return
      closed = true
      unsubscribe()
      clearInterval(heartbeat)
      if (pending) { clearTimeout(pending); pending = null }
    })
  }))

  stops.push(register(routes.chatReset, async (request, response) => {
    if (!requireMethod(request, response, ['POST'])) return
    const parsed = await readOptionalJson(request, limit)
    if (!parsed.ok) {
      sendJson(response, parsed.status, { ok: false, error: parsed.error, code: 'INVALID_REQUEST', message: parsed.error })
      return
    }
    const options = targetOptions(parsed.body)
    const mismatch = validateSessionTarget(runtime.sessionId, runtime.epoch, options)
    if (mismatch) { sendRejected(response, mismatch); return }
    const resetResult = runtime.reset(options)
    if (resetResult?.ok === false) { sendRejected(response, resetResult); return }
    sendJson(response, 200, runtime.snapshot())
  }))

  stops.push(register(routes.chatStop, async (request, response) => {
    if (!requireMethod(request, response, ['POST'])) return
    const parsed = await readOptionalJson(request, limit)
    if (!parsed.ok) {
      sendJson(response, parsed.status, { ok: false, error: parsed.error, code: 'INVALID_REQUEST', message: parsed.error })
      return
    }
    const options = targetOptions(parsed.body)
    const mismatch = validateSessionTarget(runtime.sessionId, runtime.epoch, options)
    if (mismatch) { sendRejected(response, mismatch); return }
    const stopResult = runtime.stop(options)
    if (stopResult?.ok === false) { sendRejected(response, stopResult); return }
    sendJson(response, 200, { ok: true })
  }))

  stops.push(register(routes.turn, async (request, response) => {
    if (!requireMethod(request, response, ['POST'])) return
    const parsed = await readOptionalJson(request, limit)
    if (!parsed.ok) {
      sendJson(response, parsed.status, { ok: false, error: parsed.error, code: 'INVALID_REQUEST', message: parsed.error })
      return
    }
    const accepted = await acceptOwnerSend(parsed.body)
    if (!accepted.ok) { sendRejected(response, accepted); return }
    onOwnerText?.(accepted.text)
    const result = await accepted.done
    const last = lastFishMessage(runtime.getMessages())
    if (!result?.ok) {
      sendJson(response, 200, { ok: false, error: ('error' in result ? result.error : undefined) || last?.text || '对话失败' })
      return
    }
    sendJson(response, 200, { ok: true, text: last?.text || '' })
  }))

  return () => {
    for (const stop of stops.splice(0)) {
      try { stop() } catch { /* gone */ }
    }
  }
}
