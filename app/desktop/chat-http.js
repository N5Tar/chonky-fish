/**
 * 悄悄话的 HTTP 接口。页面只认服务端这一份会话：
 *   GET  chat        快照（消息、是否在跑、可用工具、可用执行器）
 *   POST chatSend    主人发言，立即返回 accepted + messageId，结果经 chatStream 推送
 *   GET  chatStream  SSE：会话每次变化推一份快照
 *   POST chatReset   归档当前会话，开新对话
 *   POST chatStop    打断当前这一轮
 *   POST turn        同步一轮（兼容旧接口和测试）
 */
import { DESKTOP } from '../../core/contracts/spec.js'

function sendJson(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

function readJson(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('too large'), { status: 413 }))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) { resolve({}); return }
      try { resolve(JSON.parse(text)) }
      catch { reject(Object.assign(new Error('请求不是 JSON'), { status: 400 })) }
    })
    request.on('error', reject)
  })
}

async function readOptionalJson(request, limit) {
  try {
    const body = await readJson(request, limit)
    return { ok: true, body: body && typeof body === 'object' && !Array.isArray(body) ? body : {} }
  } catch (error) {
    return { ok: false, status: error?.status || 400, error: error?.message || '请求格式无效' }
  }
}

function targetOptions(body) {
  const options = {}
  if (Object.hasOwn(body, 'sessionId')) options.sessionId = body.sessionId
  if (Object.hasOwn(body, 'epoch')) options.epoch = body.epoch
  if (Object.hasOwn(body, 'selection')) options.selection = body.selection
  if (Object.hasOwn(body, 'executor')) options.executor = body.executor
  return options
}

function sendRejected(response, result) {
  const status = Number.isInteger(result?.status) ? result.status : 400
  const code = result?.code || result?.error || 'REQUEST_REJECTED'
  const message = result?.message || result?.error || code
  sendJson(response, status, { ok: false, error: code, code, message })
}

function checkIdentity(runtime, options) {
  if (options.sessionId !== undefined && options.sessionId !== runtime.sessionId) {
    return { ok: false, status: 409, code: 'STALE_SESSION', message: '会话已变更，请刷新后重试。' }
  }
  if (options.epoch !== undefined && String(options.epoch) !== String(runtime.epoch)) {
    return { ok: false, status: 409, code: 'STALE_EPOCH', message: '对话已重置，请刷新后重试。' }
  }
  return null
}

/**
 * 注册悄悄话 HTTP 路由。
 * 注意：不要用 `{ ...chat }` 展开传入，以免冻结 sessionId / epoch getter；
 * 如需注入受限路由表，请使用第二个参数 `{ routes: runtime.routes }`。
 */
export function registerChatRoutes(runtime, { onOwnerText, routes: routeTable } = {}) {
  const routes = DESKTOP.routes
  const limit = DESKTOP.chat.maxBodyBytes
  const targetRoutes = routeTable || runtime.routes
  const stops = []
  const register = ({ handler, ...spec }) => targetRoutes.register({
    ...spec,
    handler(request, response) {
      if (runtime.readOnly && request.method === 'POST') {
        return sendJson(response, 409, { ok: false, error: 'CHAT_HOSTED_BY_DSH', code: 'CHAT_HOSTED_BY_DSH', message: '当前为只读模式，对话由 DSH 托管。' })
      }
      return handler(request, response)
    },
  })

  async function acceptOwnerSend(body) {
    let options = targetOptions(body)
    const mismatch = checkIdentity(runtime, options)
    if (mismatch) return mismatch
    const text = String(body.text || '').trim()
    if (!text) return { ok: false, status: 400, code: 'EMPTY_TEXT', message: '消息不能为空。' }
    if (runtime.prepareSend) options = await runtime.prepareSend(options)
    else if (options.executor === 'codex' && typeof runtime.ensureExecutor === 'function') {
      await runtime.ensureExecutor('codex')
    }
    if (typeof runtime.acceptSend === 'function') {
      return runtime.acceptSend(text, options)
    }
    const done = runtime.send(text, options)
    void done.catch(() => {})
    return { ok: true, sessionId: runtime.sessionId, epoch: runtime.epoch, executor: options.executor || 'pi', done }
  }

  stops.push(register({ kind: 'exact', path: routes.chat, handler: (request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
    sendJson(response, 200, runtime.snapshot())
  } }))

  stops.push(register({ kind: 'exact', path: routes.chatSend, handler: async (request, response) => {
    if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
    const parsed = await readOptionalJson(request, limit)
    if (!parsed.ok) { sendJson(response, parsed.status, { ok: false, error: parsed.error, code: 'INVALID_REQUEST', message: parsed.error }); return }
    const accepted = await acceptOwnerSend(parsed.body)
    if (!accepted.ok) { sendRejected(response, accepted); return }
    const text = String(parsed.body.text || '').trim()
    onOwnerText?.(text)
    void accepted.done?.catch?.(() => {})
    sendJson(response, 202, {
      ok: true,
      accepted: true,
      ...(accepted.messageId ? { messageId: accepted.messageId } : {}),
      sessionId: accepted.sessionId ?? runtime.sessionId,
      epoch: accepted.epoch ?? runtime.epoch,
      executor: accepted.executor || 'pi',
    })
  } }))

  stops.push(register({ kind: 'exact', path: routes.chatStream, handler: (request, response) => {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    })
    let pending = null
    let lastRunning = null
    const write = () => {
      const snapshot = runtime.snapshot()
      lastRunning = snapshot.running
      try { response.write(`data: ${JSON.stringify(snapshot)}\n\n`) } catch { /* client gone */ }
    }
    const push = () => {
      // 开始 / 结束一轮立即推；流式草稿很密，合并到下一拍再推。
      if (runtime.isRunning() !== lastRunning) {
        if (pending) { clearTimeout(pending); pending = null }
        write()
        return
      }
      if (pending) return
      pending = setTimeout(() => {
        pending = null
        write()
      }, 60)
    }
    write()
    const unsubscribe = runtime.subscribe(push)
    const heartbeat = setInterval(() => {
      try { response.write(': ping\n\n') } catch { /* client gone */ }
    }, 25000)
    request.on('close', () => {
      unsubscribe()
      clearInterval(heartbeat)
      if (pending) clearTimeout(pending)
    })
  } }))

  stops.push(register({ kind: 'exact', path: routes.chatReset, handler: async (request, response) => {
    if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
    const parsed = await readOptionalJson(request, limit)
    if (!parsed.ok) { sendJson(response, parsed.status, { ok: false, error: parsed.error, code: 'INVALID_REQUEST', message: parsed.error }); return }
    const options = targetOptions(parsed.body)
    const mismatch = checkIdentity(runtime, options)
    if (mismatch) { sendRejected(response, mismatch); return }
    const resetResult = runtime.reset(options)
    if (resetResult?.ok === false) { sendRejected(response, resetResult); return }
    sendJson(response, 200, runtime.snapshot())
  } }))

  stops.push(register({ kind: 'exact', path: routes.chatStop, handler: async (request, response) => {
    if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
    const parsed = await readOptionalJson(request, limit)
    if (!parsed.ok) { sendJson(response, parsed.status, { ok: false, error: parsed.error, code: 'INVALID_REQUEST', message: parsed.error }); return }
    const options = targetOptions(parsed.body)
    const mismatch = checkIdentity(runtime, options)
    if (mismatch) { sendRejected(response, mismatch); return }
    const stopResult = runtime.stop(options)
    if (stopResult?.ok === false) { sendRejected(response, stopResult); return }
    sendJson(response, 200, { ok: true })
  } }))

  stops.push(register({ kind: 'exact', path: routes.turn, handler: async (request, response) => {
    if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
    const parsed = await readOptionalJson(request, limit)
    if (!parsed.ok) { sendJson(response, parsed.status, { ok: false, error: parsed.error, code: 'INVALID_REQUEST', message: parsed.error }); return }
    const accepted = await acceptOwnerSend(parsed.body)
    if (!accepted.ok) { sendRejected(response, accepted); return }
    const text = String(parsed.body.text || '').trim()
    onOwnerText?.(text)
    const result = await accepted.done
    const last = runtime.getMessages().filter(message => message.role === 'fish').at(-1)
    if (!result?.ok) { sendJson(response, 200, { ok: false, error: result?.error || last?.text || '对话失败' }); return }
    sendJson(response, 200, { ok: true, text: last?.text || '' })
  } }))

  return () => { for (const stop of stops.splice(0)) { try { stop() } catch { /* gone */ } } }
}
