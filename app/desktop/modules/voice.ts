/**
 * 桌面版语音宿主模块（/chonkyfish/voice/* 与 /desktop/voice-bundle.js）：
 * 复用 app/shared/adapters/voice/http.js 的 registerVoiceRoutes 与 app/shared/voice/providers，
 * 将 sessionQuery / sourcePolicy / foreground 桥接到 desktop fish-runtime。
 */
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { messageText } from '../../../core/modules/voice/speech-text.ts'
import { registerVoiceRoutes, type VoiceRoutesResources } from '../../shared/adapters/voice/http.ts'
import { voiceTtsTarget } from '../../shared/platform/index.ts'
import { visibleAssistantText, type SessionEntry } from '../fish-runtime.ts'
import { DESKTOP } from '../../../core/contracts/spec.ts'

const MAX_FOREGROUND_RECEIPTS = 512

export interface VoiceConversationRef {
  readonly runtimeId?: string
  readonly conversationId?: string
  readonly bindingRevision?: string
}

export interface VoiceCallRef {
  readonly callId?: string | null
  readonly ownerId?: string | null
}

export interface VoiceSourceRegistration {
  readonly sessionId: string
  readonly inputId: string
  readonly submissionId: string
  readonly textDigest: string
  readonly callId: string | null
  readonly createdAt: number
}

export interface VoiceExpectedTurn {
  readonly conversationTurnId: string
  readonly responseId: string
  readonly stepId: string
}

export interface VoiceRouteRegistration {
  readonly kind?: 'exact' | 'prefix'
  readonly path: string
  readonly handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>
}

export interface DesktopVoiceRuntime {
  readonly sessionId: string
  readonly routes: { register(registration: VoiceRouteRegistration): () => void }
  isRunning(): boolean
  stop(): void
  getEntries(): readonly SessionEntry[]
  send(text: string): unknown
  on(event: string, listener: () => void): (() => void) | void
}

export interface DesktopVoiceHostContext {
  readonly shell?: {
    readonly voiceBundle?: () => string | Promise<string>
  }
}

export interface DesktopVoiceInstallContext {
  readonly resources: VoiceRoutesResources
  readonly hostContext?: DesktopVoiceHostContext | null
  readonly ready?: Promise<unknown>
  readonly ctx: {
    readonly connection: { requestRejection(request: IncomingMessage): number | undefined }
    readonly webServer: DesktopVoiceRuntime['routes']
    readonly logger?: unknown
  }
  readonly logger?: { warn?(...args: unknown[]): void }
  readonly tts?: unknown
}

export interface DesktopVoiceModule {
  readonly repository: unknown
  isConversationActive(sessionId: string): boolean
  inspect(): unknown
  submitText(text: string): unknown
  close(): void
}

interface SourcePolicyEvent {
  readonly type?: string
  readonly seq?: number
  readonly surfaceOp?: string
  readonly data?: {
    readonly message?: {
      readonly content?: unknown
    }
  }
}

interface ForegroundReceipt {
  readonly fingerprint: string
  readonly result: { readonly status: 'applied'; readonly interruptionId: string }
}

const digest = (value: unknown): string => createHash('sha256').update(String(value || '')).digest('hex')
const codedError = (message: string, code: string): Error => Object.assign(new Error(message), { code, outcome: 'not_applied' })

function replyJson(res: ServerResponse, status: number, body: unknown, head = false): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(head ? undefined : JSON.stringify(body))
}

/** 桌面版语音输入来源策略：跟踪 lease 内登记的语音输入并校验当前会话回复。 */
function createDesktopSourcePolicy({ runtime, maxEntries = 512, now = Date.now }: {
  readonly runtime: DesktopVoiceRuntime
  readonly maxEntries?: number
  readonly now?: () => number
}) {
  const registrations = new Map<string, VoiceSourceRegistration>()
  let closed = false
  const key = (sessionId: string, submissionId: string): string => `${sessionId}\0${submissionId}`
  const offReset = runtime.on?.('reset', () => {
    registrations.clear()
  })

  return {
    register({ conversationRef, inputId, submissionId, text, callRef }: {
      readonly conversationRef?: VoiceConversationRef
      readonly inputId?: unknown
      readonly submissionId?: unknown
      readonly text?: unknown
      readonly callRef?: VoiceCallRef
    } = {}) {
      if (closed) throw codedError('Voice source policy is closed', 'VOICE_SOURCE_CLOSED')
      const sessionId = conversationRef?.conversationId
      if (
        sessionId !== runtime.sessionId
        || typeof inputId !== 'string' || !inputId
        || typeof submissionId !== 'string' || !submissionId
        || typeof text !== 'string' || !text.trim()
      ) {
        throw codedError('Invalid voice source registration', 'INVALID_ARGUMENT')
      }
      const id = key(sessionId, submissionId)
      const textDigest = digest(text)
      const old = registrations.get(id)
      const callId = callRef?.callId || null
      if (old) {
        if (old.textDigest !== textDigest || old.inputId !== inputId || old.callId !== callId) {
          throw codedError('Voice source registration conflicts', 'VOICE_SOURCE_CONFLICT')
        }
        return { registered: true, duplicate: true }
      }
      if (registrations.size >= maxEntries) {
        throw codedError('Voice source registration capacity is full', 'VOICE_SOURCE_CAPACITY')
      }
      registrations.set(id, { sessionId, inputId, submissionId, textDigest, callId, createdAt: now() })
      return { registered: true }
    },
    release({ conversationRef, submissionId, callRef }: {
      readonly conversationRef?: VoiceConversationRef
      readonly submissionId?: unknown
      readonly callRef?: VoiceCallRef
    } = {}): boolean {
      if (!conversationRef?.conversationId || typeof submissionId !== 'string') return false
      const id = key(conversationRef.conversationId, submissionId)
      const row = registrations.get(id)
      if (!row || (row.callId && row.callId !== callRef?.callId)) return false
      return registrations.delete(id)
    },
    assertReply({ conversationRef, source, event }: {
      readonly conversationRef?: VoiceConversationRef
      readonly source?: { readonly sessionId?: string; readonly seq?: number }
      readonly event?: SourcePolicyEvent
    } = {}): boolean {
      if (conversationRef?.conversationId !== runtime.sessionId || source?.sessionId !== runtime.sessionId) return false
      if (event?.type !== 'assistant/message' || typeof source.seq !== 'number' || event.seq !== source.seq) return false
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return false
      const entry = runtime.getEntries()[source.seq]
      const clean = visibleAssistantText(entry)
      if (!clean) return false
      return clean === messageText(event.data?.message?.content)
    },
    authorizeSession({ sessionId }: { readonly sessionId?: string } = {}): boolean {
      return sessionId === runtime.sessionId
    },
    render(): string {
      return ''
    },
    close(): void {
      closed = true
      try { offReset?.() } catch {}
      registrations.clear()
    },
  }
}

function expectedEquals(left: VoiceExpectedTurn | null | undefined, right: VoiceExpectedTurn | null | undefined): boolean {
  return Boolean(
    left && right
    && left.conversationTurnId === right.conversationTurnId
    && left.responseId === right.responseId
    && left.stepId === right.stepId,
  )
}

/** 桌面版前台打断控制：把 inspect / interrupt / query 映射到 runtime.isRunning / runtime.stop。 */
function createDesktopForeground({ runtime }: { readonly runtime: DesktopVoiceRuntime }) {
  let turnCounter = 0
  let activeTurn: { readonly turn: number; readonly expected: VoiceExpectedTurn } | null = null
  const receipts = new Map<string, ForegroundReceipt>()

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

  return {
    async inspect(ref: VoiceConversationRef | null | undefined) {
      if (!ref || ref.conversationId !== runtime.sessionId) {
        return { available: false, valid: false, reason: 'stale' }
      }
      if (!runtime.isRunning() || !activeTurn) {
        return { available: false, valid: true, reason: 'unavailable', running: false }
      }
      return { available: true, valid: true, running: true, expected: { ...activeTurn.expected } }
    },
    async interrupt(request?: {
      readonly conversationRef?: VoiceConversationRef
      readonly interruptionId?: unknown
      readonly expected?: VoiceExpectedTurn
      readonly acceptedInputId?: unknown
      readonly acceptedSubmissionId?: unknown
    }) {
      const { conversationRef: ref, interruptionId, expected, acceptedInputId, acceptedSubmissionId } = request || {}
      if (!ref || ref.conversationId !== runtime.sessionId) return { status: 'stale' }
      if (
        typeof interruptionId !== 'string' || !interruptionId
        || typeof acceptedInputId !== 'string' || !acceptedInputId
        || typeof acceptedSubmissionId !== 'string' || !acceptedSubmissionId
      ) {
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
      const result = { status: 'applied' as const, interruptionId }
      receipts.set(key, { fingerprint, result })
      if (receipts.size > MAX_FOREGROUND_RECEIPTS) {
        const oldest = receipts.keys().next().value
        if (oldest !== undefined) receipts.delete(oldest)
      }
      return result
    },
    async query({ conversationRef, interruptionId }: {
      readonly conversationRef?: VoiceConversationRef
      readonly interruptionId?: unknown
    } = {}) {
      if (!conversationRef || typeof interruptionId !== 'string') return { status: 'unavailable', reason: 'not-found' }
      return receipts.get(`${conversationRef.conversationId}\0${interruptionId}`)?.result || { status: 'unavailable', reason: 'not-found' }
    },
    dispose(): void {
      try { offStart?.() } catch {}
      try { offEnd?.() } catch {}
      try { offReset?.() } catch {}
      receipts.clear()
      activeTurn = null
    },
  }
}

/** 桌面版会话事件查询适配：将 runtime.getEntries() 投影为 registerVoiceRoutes 期望的事件结构。 */
function createDesktopSessionQuery({ runtime }: { readonly runtime: DesktopVoiceRuntime }) {
  return {
    async listEvents(sessionId: string) {
      if (sessionId !== runtime.sessionId) return []
      const entries = runtime.getEntries()
      const out: Array<{ seq: number; type: 'assistant/message'; surface: 'current' }> = []
      for (let seq = 0; seq < entries.length; seq += 1) {
        if (!visibleAssistantText(entries[seq])) continue
        out.push({ seq, type: 'assistant/message', surface: 'current' })
      }
      return out
    },
    async readEvent({ sessionId, seq }: { readonly sessionId?: string; readonly seq?: number } = {}) {
      if (sessionId !== runtime.sessionId || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
        return { target: null }
      }
      const text = visibleAssistantText(runtime.getEntries()[seq])
      if (!text) return { target: null }
      return {
        target: {
          seq,
          type: 'assistant/message' as const,
          surface: 'current' as const,
          surfaceOp: 'append' as const,
          data: {
            turn: seq,
            step: 1,
            message: { role: 'assistant' as const, content: [{ type: 'text' as const, text }] },
          },
        },
      }
    },
  }
}

/** 注册 /desktop/voice-bundle.js，返回浏览器端 ChonkyFishVoiceBundle IIFE。 */
function registerVoiceBundleRoute(runtime: DesktopVoiceRuntime, hostContext: DesktopVoiceHostContext | null | undefined): () => void {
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
        : (await import('../voice-bundle.ts')).buildVoiceBundle()
      response.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      })
      response.end(request.method === 'HEAD' ? undefined : code)
    },
  })
}

export function install(runtime: DesktopVoiceRuntime, context: DesktopVoiceInstallContext): DesktopVoiceModule {
  const { resources, hostContext, ready = Promise.resolve(), ctx, logger, tts: suppliedTts } = context
  const tts = suppliedTts || voiceTtsTarget()
  const assetRoot = fileURLToPath(new URL('../../shared/audio/web/assets/', import.meta.url))

  let closed = false
  const sourcePolicy = createDesktopSourcePolicy({ runtime })
  const foreground = createDesktopForeground({ runtime })
  const sessionQuery = createDesktopSessionQuery({ runtime })

  const voice = registerVoiceRoutes(ctx, {
    isVisibleOwnedSession: (id: unknown) => Boolean(id) && id === runtime.sessionId,
    resources,
    ready,
    assetRoot,
    tts,
    sourcePolicy,
    sessionQuery,
    foreground,
    repository: undefined,
    providers: undefined,
    credentials: undefined,
    isClosed: () => closed,
    logger,
  })
  const disposeBundle = registerVoiceBundleRoute(runtime, hostContext)

  return {
    repository: voice.repository,
    isConversationActive: (sessionId: string) => voice.isConversationActive(sessionId),
    inspect: () => voice.inspect(),
    /** 语音识别文字后走主会话提交的等价入口。 */
    submitText: (text: string) => runtime.send(text),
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
