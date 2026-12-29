/**
 * 桌面版语音宿主模块（/chonkyfish/voice/* 与 /desktop/voice-bundle.js）：
 * 复用 app/shared/adapters/voice/http.js 的 registerVoiceRoutes 与 app/shared/voice/providers，
 * 将 sessionQuery / sourcePolicy / foreground 桥接到 desktop fish-runtime。
 */
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { messageText } from '../../../core/modules/voice/speech-text.js'
import { registerVoiceRoutes } from '../../shared/adapters/voice/http.js'
import { voiceTtsTarget } from '../../shared/platform/index.js'
import { visibleAssistantText } from '../fish-runtime.js'
import { DESKTOP } from '../../../core/contracts/spec.js'

const digest = value => createHash('sha256').update(String(value || '')).digest('hex')

function replyJson(res, status, body, head = false) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(head ? undefined : JSON.stringify(body))
}

/** 桌面版语音输入来源策略：跟踪 lease 内登记的语音输入并校验当前会话回复。 */
function createDesktopSourcePolicy({ runtime, maxEntries = 512, now = Date.now } = {}) {
  const registrations = new Map()
  let closed = false
  const key = (sessionId, submissionId) => `${sessionId}\0${submissionId}`
  const offReset = runtime.on?.('reset', () => {
    registrations.clear()
  })

  return {
    register({ conversationRef, inputId, submissionId, text, callRef } = {}) {
      if (closed) throw Object.assign(new Error('Voice source policy is closed'), { code: 'VOICE_SOURCE_CLOSED', outcome: 'not_applied' })
      const sessionId = conversationRef?.conversationId
      if (sessionId !== runtime.sessionId || typeof inputId !== 'string' || !inputId || typeof submissionId !== 'string' || !submissionId || typeof text !== 'string' || !text.trim()) {
        throw Object.assign(new Error('Invalid voice source registration'), { code: 'INVALID_ARGUMENT', outcome: 'not_applied' })
      }
      const id = key(sessionId, submissionId)
      const textDigest = digest(text)
      const old = registrations.get(id)
      if (old) {
        if (old.textDigest !== textDigest || old.inputId !== inputId || old.callId !== (callRef?.callId || null)) {
          throw Object.assign(new Error('Voice source registration conflicts'), { code: 'VOICE_SOURCE_CONFLICT', outcome: 'not_applied' })
        }
        return { registered: true, duplicate: true }
      }
      if (registrations.size >= maxEntries) {
        throw Object.assign(new Error('Voice source registration capacity is full'), { code: 'VOICE_SOURCE_CAPACITY', outcome: 'not_applied' })
      }
      registrations.set(id, { sessionId, inputId, submissionId, textDigest, callId: callRef?.callId || null, createdAt: now() })
      return { registered: true }
    },
    release({ conversationRef, submissionId, callRef } = {}) {
      if (!conversationRef?.conversationId || typeof submissionId !== 'string') return false
      const id = key(conversationRef.conversationId, submissionId)
      const row = registrations.get(id)
      if (!row || (row.callId && row.callId !== callRef?.callId)) return false
      return registrations.delete(id)
    },
    assertReply({ conversationRef, source, event } = {}) {
      if (conversationRef?.conversationId !== runtime.sessionId || source?.sessionId !== runtime.sessionId) return false
      if (event?.type !== 'assistant/message' || event.seq !== source.seq) return false
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return false
      const entry = runtime.getEntries()[source.seq]
      const clean = visibleAssistantText(entry)
      if (!clean) return false
      return digest(clean) === digest(messageText(event.data?.message?.content))
    },
    authorizeSession({ sessionId } = {}) {
      return sessionId === runtime.sessionId
    },
    render() {
      return ''
    },
    close() {
      closed = true
      try { offReset?.() } catch {}
      registrations.clear()
    },
  }
}

/** 桌面版前台打断控制：把 inspect / interrupt / query 映射到 runtime.isRunning / runtime.stop。 */
function createDesktopForeground({ runtime } = {}) {
  let turnCounter = 0
  let activeTurn = null
  const receipts = new Map()

  const offStart = runtime.on('turn/start', () => {
    turnCounter += 1
    const turnId = `desktop:${runtime.sessionId}:turn:${turnCounter}`
    activeTurn = {
      turn: turnCounter,
      expected: {
        conversationTurnId: turnId,
        responseId: `${turnId}:resp`,
        stepId: `${turnCounter}:1`,
      },
    }
  })
  const offEnd = runtime.on('turn/end', () => {
    activeTurn = null
  })
  const offReset = runtime.on('reset', () => {
    activeTurn = null
  })

  const expectedEquals = (left, right) => Boolean(
    left && right
    && left.conversationTurnId === right.conversationTurnId
    && left.responseId === right.responseId
    && left.stepId === right.stepId
  )

  return {
    async inspect(ref) {
      if (!ref || ref.conversationId !== runtime.sessionId) {
        return { available: false, valid: false, reason: 'stale' }
      }
      if (!runtime.isRunning() || !activeTurn) {
        return { available: false, valid: true, reason: 'unavailable', running: false }
      }
      return { available: true, valid: true, running: true, expected: { ...activeTurn.expected } }
    },
    async interrupt(request) {
      const { conversationRef: ref, interruptionId, expected, acceptedInputId, acceptedSubmissionId } = request || {}
      if (!ref || ref.conversationId !== runtime.sessionId) return { status: 'stale' }
      if (typeof interruptionId !== 'string' || !interruptionId || typeof acceptedInputId !== 'string' || !acceptedInputId || typeof acceptedSubmissionId !== 'string' || !acceptedSubmissionId) {
        return { status: 'unavailable', reason: 'invalid' }
      }
      const key = `${ref.conversationId}\0${interruptionId}`
      const fingerprint = JSON.stringify([expected?.conversationTurnId, expected?.responseId, expected?.stepId, acceptedInputId, acceptedSubmissionId])
      const existing = receipts.get(key)
      if (existing) {
        return existing.fingerprint === fingerprint ? existing.result : { status: 'unavailable', reason: 'conflict' }
      }
      if (!runtime.isRunning() || !activeTurn || !expectedEquals(activeTurn.expected, expected)) {
        return { status: 'stale' }
      }
      runtime.stop()
      const result = { status: 'applied', interruptionId }
      receipts.set(key, { fingerprint, result })
      if (receipts.size > 512) receipts.delete(receipts.keys().next().value)
      return result
    },
    async query({ conversationRef, interruptionId } = {}) {
      if (!conversationRef || typeof interruptionId !== 'string') return { status: 'unavailable', reason: 'not-found' }
      return receipts.get(`${conversationRef.conversationId}\0${interruptionId}`)?.result || { status: 'unavailable', reason: 'not-found' }
    },
    dispose() {
      try { offStart?.() } catch {}
      try { offEnd?.() } catch {}
      try { offReset?.() } catch {}
      receipts.clear()
      activeTurn = null
    },
  }
}

/** 桌面版会话事件查询适配：将 runtime.getEntries() 投影为 registerVoiceRoutes 期望的事件结构。 */
function createDesktopSessionQuery({ runtime } = {}) {
  return {
    async listEvents(sessionId) {
      if (sessionId !== runtime.sessionId) return []
      const entries = runtime.getEntries()
      const out = []
      for (let seq = 0; seq < entries.length; seq += 1) {
        const entry = entries[seq]
        if (!visibleAssistantText(entry)) continue
        out.push({ seq, type: 'assistant/message', surface: 'current' })
      }
      return out
    },
    async readEvent({ sessionId, seq } = {}) {
      if (sessionId !== runtime.sessionId || !Number.isSafeInteger(seq) || seq < 0) return { target: null }
      const entry = runtime.getEntries()[seq]
      const text = visibleAssistantText(entry)
      if (!text) return { target: null }
      return {
        target: {
          seq,
          type: 'assistant/message',
          surface: 'current',
          surfaceOp: 'append',
          data: {
            turn: seq,
            step: 1,
            message: { role: 'assistant', content: [{ type: 'text', text }] },
          },
        },
      }
    },
  }
}

/** 注册 /desktop/voice-bundle.js，返回浏览器端 ChonkyFishVoiceBundle IIFE。 */
function registerVoiceBundleRoute(runtime, hostContext) {
  return runtime.routes.register({
    kind: 'exact',
    path: DESKTOP.routes.voiceBundle,
    handler: async (request, response) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        replyJson(response, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } })
        return
      }
      const code = hostContext?.shell?.voiceBundle
        ? await hostContext.shell.voiceBundle()
        : (await import('../voice-bundle.js')).buildVoiceBundle()
      response.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      })
      response.end(request.method === 'HEAD' ? undefined : code)
    },
  })
}

export function install(runtime, context) {
  const { resources, hostContext, ready = Promise.resolve(), ctx, logger, tts: suppliedTts } = context
  const tts = suppliedTts || voiceTtsTarget()
  const assetRoot = fileURLToPath(new URL('../../shared/audio/web/assets/', import.meta.url))

  let closed = false
  const sourcePolicy = createDesktopSourcePolicy({ runtime })
  const foreground = createDesktopForeground({ runtime })
  const sessionQuery = createDesktopSessionQuery({ runtime })

  const voice = registerVoiceRoutes(ctx, {
    isVisibleOwnedSession: id => !!id && id === runtime.sessionId,
    resources,
    ready,
    assetRoot,
    tts,
    sourcePolicy,
    sessionQuery,
    foreground,
    isClosed: () => closed,
    logger,
  })
  const disposeBundle = registerVoiceBundleRoute(runtime, hostContext)

  return {
    repository: voice.repository,
    isConversationActive: sessionId => voice.isConversationActive(sessionId),
    inspect: () => voice.inspect(),
    /** 语音识别文字后走主会话提交的等价入口。 */
    submitText: text => runtime.send(text),
    close() {
      if (closed) return
      closed = true
      try { disposeBundle() } catch {}
      try { sourcePolicy.close() } catch {}
      try { foreground.dispose() } catch {}
      try { voice.close() } catch {}
    },
  }
}
