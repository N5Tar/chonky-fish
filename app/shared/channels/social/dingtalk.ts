import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import type { DingTalkConnectionConfig } from '../../../../core/modules/social/config.ts'
import {
  fail,
  getErrorCode,
  isArray,
  plain,
  text,
  type DirectOrGroupConversation,
} from '../../../../core/modules/social/core.ts'
import {
  mergeDingTalkRoutes,
  retainDingTalkRoute,
  validateDingTalkRoute,
  validateDingTalkWebhook,
  type DingTalkRoute,
  type DingTalkRouteStore,
} from '../../../../core/modules/social/dingtalk-routes.ts'
import type { IdentityRecord } from '../../../../core/modules/social/identity-store.ts'
import type { SendResult, SocialDriver, SocialDriverCallbacks } from '../../../../core/modules/social/service.ts'

// Protocol references (SDKs are references, not dependencies):
// https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/blob/main/src/client.ts
// https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/blob/main/src/constants.ts
// https://open.dingtalk.com/document/robots/receive-message.md
export const DINGTALK_ROBOT_TOPIC = '/v1.0/im/bot/messages/get'
const GATEWAY = 'https://api.dingtalk.com/v1.0/gateway/connections/open'
const TOKEN_ENDPOINT = 'https://api.dingtalk.com/v1.0/oauth2/accessToken'
const BATCH_SEND_ENDPOINT = 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend'
const REJECT_ERROR_FIELDS = ['code', 'errcode', 'errorCode'] as const
const OWNER_LIST_FIELDS = ['invalidStaffIdList', 'flowControlledStaffIdList'] as const

const require = createRequire(import.meta.url)

export interface DingTalkDriverConfig {
  readonly id: DingTalkConnectionConfig['id']
  readonly platform: DingTalkConnectionConfig['platform']
  readonly provider: DingTalkConnectionConfig['provider']
  readonly clientId: DingTalkConnectionConfig['clientId']
  readonly robotCode: DingTalkConnectionConfig['robotCode']
}

export interface DingTalkInboundStats {
  callback: number
  accepted: number
  duplicate: number
  rejected: number
  ignored: number
  reasons: Record<string, number>
  lastAt: number | null
}

export interface DingTalkConnectionStats {
  connects: number
  lastConnectedAt: number | null
  lastDisconnectAt: number | null
  lastReason: string | null
  lastFrameAt: number | null
  systemFrames: number
  acks: number
  health: string
  pingIntervalMs: number
  pongTimeoutMs: number
  pings: number
  pongs: number
  pongTimeouts: number
  lastPingAt: number | null
  lastPongAt: number | null
  lastPongRttMs: number | null
}

export interface DingTalkNormalizedMessage extends Record<string, unknown> {
  connectionId: string
  platform: string
  provider: string
  self: IdentityRecord
  messageId: string
  conversation: DirectOrGroupConversation
  sender: {
    id: string
    name?: string
    staffId?: string
    corpId?: string
  }
  text: string
  sentAt: number
  mentionsSelf: boolean
  replyToSelf: false
}

export interface DingTalkSocketEvent {
  readonly data?: unknown
}

export interface DingTalkSocketLike {
  readonly readyState: number
  addEventListener(type: string, listener: (event: DingTalkSocketEvent) => void): void
  send(data: string): void
  close(): void
  terminate?(): void
  ping?(data: Buffer, mask: boolean, callback?: (error?: unknown) => void): void
  on?(event: string, listener: (data: unknown) => void): void
}

export interface DingTalkWsOptions {
  readonly maxPayload: number
  readonly perMessageDeflate: false
  readonly followRedirects: false
  readonly handshakeTimeout: number
}

export interface DingTalkFetchResponseLike {
  readonly ok: boolean
  readonly status: number
  readonly body?: { getReader(): ReadableStreamDefaultReader<Uint8Array> } | null
}

export type DingTalkFetchImpl = (url: string, init: RequestInit) => Promise<DingTalkFetchResponseLike>

export type DingTalkTimerHandle = ReturnType<typeof setTimeout> | number

export interface DingTalkDriverOptions {
  readonly clientSecret?: string
  readonly routeStore?: DingTalkRouteStore
  readonly fetchImpl?: DingTalkFetchImpl
  readonly socketFactory?: (url: string) => DingTalkSocketLike
  readonly now?: () => number
  readonly actionTimeoutMs?: number
  readonly reconnectMs?: number
  readonly maxReconnectMs?: number
  readonly heartbeatTimeoutMs?: number
  readonly pingIntervalMs?: number
  readonly pongTimeoutMs?: number
  readonly setLivenessTimer?: (callback: () => void, delay: number) => DingTalkTimerHandle
  readonly clearLivenessTimer?: (handle: DingTalkTimerHandle) => void
  readonly maxFrameBytes?: number
  readonly maxWebhooks?: number
  readonly maxPendingMessages?: number
  readonly sendIntervalMs?: number
  readonly ownerSendIntervalMs?: number
}

export interface DingTalkDriver extends SocialDriver {
  readonly connectionId: string
  inspect(): { inbound: DingTalkInboundStats; connection: DingTalkConnectionStats }
  sendOwner(input?: { text?: unknown; conversation?: unknown; staffId?: unknown }): Promise<SendResult>
  sendText(input: { conversation: Readonly<DirectOrGroupConversation> & { readonly guildId?: unknown }; text: string; replyToMessageId?: string }): Promise<SendResult>
}

interface HttpJsonResponse {
  readonly ok: boolean
  readonly status: number
  readonly data: unknown
}

let cachedWsConstructor: Function | null = null

function isOptionalFunction(value: unknown): boolean {
  return value === undefined || typeof value === 'function'
}

function isDingTalkSocketLike(value: unknown): value is DingTalkSocketLike {
  return typeof value === 'object'
    && value !== null
    && 'readyState' in value && typeof value.readyState === 'number'
    && 'addEventListener' in value && typeof value.addEventListener === 'function'
    && 'send' in value && typeof value.send === 'function'
    && 'close' in value && typeof value.close === 'function'
    && isOptionalFunction('terminate' in value ? value.terminate : undefined)
    && isOptionalFunction('ping' in value ? value.ping : undefined)
    && isOptionalFunction('on' in value ? value.on : undefined)
}

function loadWebSocketConstructor(): Function {
  if (cachedWsConstructor) return cachedWsConstructor
  // Load ws only when the default socketFactory actually opens a DingTalk connection.
  const mod: unknown = require('ws')
  const ctor = typeof mod === 'function'
    ? mod
    : plain(mod) && typeof mod.default === 'function'
      ? mod.default
      : null
  if (!ctor) fail('SOCIAL_CONNECT_FAILED')
  return ctor
}

function createDefaultSocket(url: string, options: DingTalkWsOptions): DingTalkSocketLike {
  const ctor = loadWebSocketConstructor()
  const raw: unknown = Reflect.construct(ctor, [url, options])
  if (!isDingTalkSocketLike(raw)) fail('SOCIAL_CONNECT_FAILED')
  cachedWsConstructor = ctor
  return raw
}

function unrefTimer(handle: DingTalkTimerHandle | null | undefined): void {
  if (typeof handle === 'object' && handle !== null && typeof handle.unref === 'function') {
    handle.unref()
  }
}

function id(value: unknown): string {
  if (!text(value)) fail('SOCIAL_PROTOCOL_ID_INVALID')
  return value
}

function key(target: DirectOrGroupConversation): string {
  return JSON.stringify([target.type, target.id])
}

function fitsUtf8Bytes(value: unknown, maxBytes: number): value is string {
  if (typeof value !== 'string' || value.length > maxBytes) return false
  return value.length * 3 <= maxBytes || Buffer.byteLength(value) <= maxBytes
}

function endpoint(value: unknown, ticket: unknown): string {
  if (typeof value !== 'string') fail('SOCIAL_ENDPOINT_INVALID')
  const url = new URL(value)
  if (
    url.protocol !== 'wss:'
    || !(url.hostname === 'dingtalk.com' || url.hostname.endsWith('.dingtalk.com'))
    || url.port
    || url.username
    || url.password
    || url.hash
    || url.search
    || !text(ticket, 8192)
  ) {
    fail('SOCIAL_ENDPOINT_INVALID')
  }
  url.searchParams.set('ticket', ticket)
  return url.href
}

export function normalizeDingTalkEvent(
  event: unknown,
  config: Pick<DingTalkDriverConfig, 'id' | 'platform' | 'provider' | 'robotCode'>,
  self: IdentityRecord,
  now = Date.now(),
  stats: Partial<DingTalkInboundStats> | null = null,
): DingTalkNormalizedMessage | null {
  const skip = (reason: string): null => {
    if (stats) {
      stats.ignored = (stats.ignored ?? 0) + 1
      const prev = stats.reasons ?? {}
      stats.reasons = { ...prev, [reason]: (prev[reason] ?? 0) + 1 }
    }
    return null
  }
  if (!plain(event) || event.robotCode !== config.robotCode) {
    if (stats) {
      const prev = stats.reasons ?? {}
      stats.reasons = { ...prev, 'identity-mismatch': (prev['identity-mismatch'] ?? 0) + 1 }
    }
    fail('SOCIAL_EVENT_IDENTITY_MISMATCH')
  }
  const textBody = plain(event.text) ? event.text : null
  if (event.msgtype !== 'text' || !text(textBody?.content, 32000)) return skip('non-text')
  if (event.conversationType !== '1' && event.conversationType !== '2') return skip('unsupported-conversation')
  if (event.conversationType === '2' && event.isInAtList !== true) return skip('group-not-at')
  if (event.senderId === event.chatbotUserId || event.senderId === config.robotCode || event.isBot === true) {
    return skip('self-message')
  }
  const sentAt = Number(event.createAt)
  return {
    connectionId: config.id,
    platform: config.platform,
    provider: config.provider,
    self: structuredClone(self),
    messageId: id(event.msgId),
    conversation: { type: event.conversationType === '1' ? 'direct' : 'group', id: id(event.conversationId) },
    sender: {
      id: id(event.senderId),
      ...(text(event.senderNick) ? { name: event.senderNick } : {}),
      ...(text(event.senderStaffId) ? { staffId: event.senderStaffId } : {}),
      ...(text(event.senderCorpId) ? { corpId: event.senderCorpId } : {}),
    },
    text: textBody.content,
    sentAt: Number.isFinite(sentAt) && sentAt > 0 ? sentAt : now,
    mentionsSelf: event.isInAtList === true,
    replyToSelf: false,
  }
}

export function createDingTalkDriver(
  config: DingTalkDriverConfig,
  {
    clientSecret,
    routeStore,
    fetchImpl = globalThis.fetch,
    socketFactory = url => createDefaultSocket(url, {
      maxPayload: maxFrameBytes,
      perMessageDeflate: false,
      followRedirects: false,
      handshakeTimeout: actionTimeoutMs,
    }),
    now = Date.now,
    actionTimeoutMs = 10000,
    reconnectMs = 1000,
    maxReconnectMs = 30000,
    heartbeatTimeoutMs = 0,
    pingIntervalMs = 8000,
    pongTimeoutMs = 8000,
    setLivenessTimer = setTimeout,
    clearLivenessTimer = clearTimeout,
    maxFrameBytes = 1024 * 1024,
    maxWebhooks = 256,
    maxPendingMessages = 128,
    sendIntervalMs = 1000,
    ownerSendIntervalMs = 10000,
  }: DingTalkDriverOptions = {},
): DingTalkDriver {
  if (!text(config.clientId) || !text(config.robotCode) || !text(clientSecret, 8192)) {
    fail('SOCIAL_CREDENTIAL_MISSING')
  }
  const secret = clientSecret
  let stopped = true
  let epoch = 0
  let socket: DingTalkSocketLike | null = null
  let callbacks: SocialDriverCallbacks | null = null
  let identity: IdentityRecord | null = null
  let retry = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined
  let processing = 0
  let sending = false
  let lastSend = -Infinity
  const hooks = new Map<string, DingTalkRoute>()
  const requests = new Set<AbortController>()
  let pingTimer: DingTalkTimerHandle | null = null
  let pongTimer: DingTalkTimerHandle | null = null
  let pendingPing: Buffer | null = null
  let ownerSending = false
  let lastOwnerSend = -Infinity
  let accessToken: string | null = null
  let tokenExpires = 0

  function ownerRoute(conversation: unknown, staffId: unknown): DingTalkRoute | null {
    // Recipient authorization belongs to the pairing service, never latest inbound.
    if (!plain(conversation) || conversation.type !== 'direct' || !text(conversation.id)) return null
    const target: DirectOrGroupConversation = { type: 'direct', id: conversation.id }
    const saved = hooks.get(key(target))
    const validStaffId = text(staffId, 256) ? staffId : undefined
    if (!saved && validStaffId === undefined) return null
    return {
      ...(saved ?? { conversation: target, url: '', expires: 0 }),
      staffId: validStaffId,
    }
  }
  function apiRejected(response: HttpJsonResponse): boolean {
    const data = plain(response.data) ? response.data : null
    return (response.status >= 400 && response.status < 500)
      || (data !== null && REJECT_ERROR_FIELDS.some(name => {
        const value = data[name]
        return value !== undefined && value !== 0 && value !== '0' && value !== null && value !== ''
      }))
  }
  async function sendWebhook(route: DingTalkRoute, content: string, generation: number): Promise<SendResult> {
    try {
      const response = await post(route.url, { msgtype: 'text', text: { content } })
      if (!active(generation)) return { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' }
      const data = plain(response.data) ? response.data : null
      if (response.ok && data?.errcode === 0) return { status: 'accepted' }
      if (
        (response.status >= 400 && response.status < 500)
        || (response.ok && typeof data?.errcode === 'number' && data.errcode !== 0)
      ) {
        return { status: 'failed', errorCode: 'SOCIAL_SEND_FAILED' }
      }
      return { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' }
    } catch {
      return { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' }
    }
  }
  // Bounded diagnostics: distinguish "platform never delivered" from "ignored on arrival".
  const inbound: DingTalkInboundStats = {
    callback: 0,
    accepted: 0,
    duplicate: 0,
    rejected: 0,
    ignored: 0,
    reasons: {},
    lastAt: null,
  }
  const connection: DingTalkConnectionStats = {
    connects: 0,
    lastConnectedAt: null,
    lastDisconnectAt: null,
    lastReason: null,
    lastFrameAt: null,
    systemFrames: 0,
    acks: 0,
    health: 'disconnected',
    pingIntervalMs,
    pongTimeoutMs,
    pings: 0,
    pongs: 0,
    pongTimeouts: 0,
    lastPingAt: null,
    lastPongAt: null,
    lastPongRttMs: null,
  }
  function active(generation: number): boolean {
    return !stopped && generation === epoch
  }
  function status(value: string, reason?: string): void {
    try {
      callbacks?.onStatus(value, reason)
    } catch {
      /* ignore callback errors */
    }
  }
  function clearTimers(): void {
    clearTimeout(handshakeTimer)
    clearTimeout(heartbeatTimer)
    if (pingTimer !== null) clearLivenessTimer(pingTimer)
    if (pongTimer !== null) clearLivenessTimer(pongTimer)
    pingTimer = null
    pongTimer = null
    pendingPing = null
  }
  function closeSocket(ws: DingTalkSocketLike | null): void {
    // A dead peer may never complete the close handshake; stop its transport now.
    try {
      if (typeof ws?.terminate === 'function') ws.terminate()
      else ws?.close()
    } catch {
      /* ignore close errors */
    }
  }
  function schedulePing(ws: DingTalkSocketLike, generation: number): void {
    if (!(pingIntervalMs > 0) || !active(generation) || socket !== ws) return
    pingTimer = setLivenessTimer(() => {
      pingTimer = null
      if (!active(generation) || socket !== ws) return
      if (ws.readyState !== 1) {
        disconnect(generation, 'SOCIAL_CONNECTION_LOST')
        return
      }
      const nonce = randomBytes(12)
      pendingPing = nonce
      connection.health = 'awaiting-pong'
      connection.lastPingAt = now()
      connection.pings++
      pongTimer = setLivenessTimer(() => {
        pongTimer = null
        if (!active(generation) || socket !== ws || !pendingPing) return
        connection.pongTimeouts++
        disconnect(generation, 'SOCIAL_PONG_TIMEOUT')
      }, pongTimeoutMs)
      unrefTimer(pongTimer)
      try {
        ws.ping?.(nonce, true, error => {
          if (error) disconnect(generation, 'SOCIAL_PING_FAILED')
        })
      } catch {
        disconnect(generation, 'SOCIAL_PING_FAILED')
      }
    }, pingIntervalMs)
    unrefTimer(pingTimer)
  }
  function watchLiveness(ws: DingTalkSocketLike, generation: number): void {
    if (!(pingIntervalMs > 0)) {
      connection.health = 'unmonitored'
      return
    }
    if (typeof ws.ping !== 'function' || typeof ws.on !== 'function') fail('SOCIAL_HEARTBEAT_UNSUPPORTED')
    connection.health = 'unverified'
    connection.lastPingAt = null
    connection.lastPongAt = null
    connection.lastPongRttMs = null
    ws.on('pong', data => {
      if (!active(generation) || socket !== ws || !pendingPing || !Buffer.isBuffer(data) || !data.equals(pendingPing)) {
        return
      }
      if (pongTimer !== null) clearLivenessTimer(pongTimer)
      pongTimer = null
      pendingPing = null
      connection.pongs++
      const pongAt = now()
      connection.lastPongAt = pongAt
      connection.lastPongRttMs = Math.max(0, pongAt - (connection.lastPingAt ?? pongAt))
      connection.health = 'healthy'
      schedulePing(ws, generation)
    })
    schedulePing(ws, generation)
  }
  function reconnect(): void {
    if (stopped || reconnectTimer) return
    const delay = Math.min(maxReconnectMs, reconnectMs * 2 ** Math.min(retry++, 10))
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      void connect()
    }, delay)
    unrefTimer(reconnectTimer)
  }
  function disconnect(generation: number, reason: string): void {
    if (!active(generation)) return
    connection.lastDisconnectAt = now()
    connection.lastReason = reason
    connection.health = 'disconnected'
    epoch++
    identity = null
    hooks.clear()
    accessToken = null
    tokenExpires = 0
    clearTimers()
    for (const request of requests) request.abort()
    const ws = socket
    socket = null
    closeSocket(ws)
    status('disconnected', reason)
    reconnect()
  }
  function heartbeat(generation: number): void {
    clearTimeout(heartbeatTimer)
    // The gateway does not promise an application-frame cadence during idle.
    if (!(heartbeatTimeoutMs > 0)) return
    heartbeatTimer = setTimeout(() => disconnect(generation, 'SOCIAL_HEARTBEAT_TIMEOUT'), heartbeatTimeoutMs)
    unrefTimer(heartbeatTimer)
  }
  async function post(
    url: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
    tolerateInvalidJson = false,
  ): Promise<HttpJsonResponse> {
    const controller = new AbortController()
    requests.add(controller)
    // Race as well as abort: injected transports may ignore AbortSignal.
    let timer: ReturnType<typeof setTimeout> | undefined
    let abortListener: (() => void) | undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      abortListener = () => reject(new Error('request cancelled'))
      controller.signal.addEventListener('abort', abortListener, { once: true })
      timer = setTimeout(() => controller.abort(), actionTimeoutMs)
    })
    try {
      return await Promise.race([
        aborted,
        (async (): Promise<HttpJsonResponse> => {
          const response = await fetchImpl(url, {
            method: 'POST',
            redirect: 'error',
            signal: controller.signal,
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
            body: JSON.stringify(body),
          })
          const reader = response.body?.getReader()
          if (!reader) throw new Error('missing response body')
          let size = 0
          const chunks: Buffer[] = []
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              size += value.byteLength
              if (size > maxFrameBytes) throw new Error('response too large')
              chunks.push(Buffer.from(value))
            }
          } finally {
            await reader.cancel().catch(() => {})
          }
          const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size)
          let data: unknown
          try {
            data = JSON.parse(combined.toString('utf8'))
          } catch (error) {
            if (!tolerateInvalidJson) throw error
            data = null
          }
          return { ok: response.ok, status: response.status, data }
        })(),
      ])
    } finally {
      clearTimeout(timer)
      if (abortListener) controller.signal.removeEventListener('abort', abortListener)
      requests.delete(controller)
    }
  }
  function ack(ws: DingTalkSocketLike, generation: number, frame: Record<string, unknown>, system = false): void {
    if (!active(generation) || socket !== ws || ws.readyState !== 1) return
    const headers = plain(frame.headers) ? frame.headers : {}
    ws.send(JSON.stringify({
      code: 200,
      headers: system ? headers : { contentType: 'application/json', messageId: headers.messageId },
      message: 'OK',
      data: system ? frame.data : '{}',
    }))
    connection.acks++
  }
  async function receive(ws: DingTalkSocketLike, generation: number, payload: DingTalkSocketEvent): Promise<void> {
    if (!active(generation)) return
    try {
      if (!fitsUtf8Bytes(payload.data, maxFrameBytes)) fail('SOCIAL_FRAME_INVALID')
      const rawFrame: unknown = JSON.parse(payload.data)
      if (!plain(rawFrame)) fail('SOCIAL_FRAME_INVALID')
      const headers = plain(rawFrame.headers) ? rawFrame.headers : null
      connection.lastFrameAt = now()
      if (rawFrame.type === 'SYSTEM') {
        connection.systemFrames++
        // Official disconnect frames may omit messageId and require no ACK:
        // https://open-dingtalk.github.io/developerpedia/docs/learn/stream/protocol/
        if (headers?.topic === 'disconnect') {
          disconnect(generation, 'SOCIAL_CONNECTION_LOST')
          return
        }
        if (headers?.topic === 'ping') {
          id(headers.messageId)
          ack(ws, generation, rawFrame, true)
        }
        heartbeat(generation)
        return
      }
      id(headers?.messageId)
      if (rawFrame.type !== 'CALLBACK' || headers?.topic !== DINGTALK_ROBOT_TOPIC) return
      inbound.callback++
      inbound.lastAt = now()
      if (!identity || processing >= maxPendingMessages) return // No success ACK on backpressure.
      if (typeof rawFrame.data !== 'string') fail('SOCIAL_FRAME_INVALID')
      const event: unknown = JSON.parse(rawFrame.data)
      const message = normalizeDingTalkEvent(event, config, identity, now(), inbound)
      if (!message) {
        ack(ws, generation, rawFrame)
        return
      }
      processing++
      let result: { accepted?: boolean; duplicate?: boolean } | undefined
      try {
        result = await callbacks?.onMessage(message)
      } finally {
        processing--
      }
      if (!active(generation)) return
      if (result?.accepted !== true && result?.duplicate !== true) {
        inbound.rejected++
        return
      }
      if (result.accepted === true) inbound.accepted++
      else inbound.duplicate++
      // Only accepted/known duplicate inbox records may update private reply routes.
      let route: DingTalkRoute | undefined
      if (plain(event)) {
        try {
          const expires = Number(event.sessionWebhookExpiredTime)
          if (Number.isSafeInteger(expires) && expires > 0) {
            route = validateDingTalkRoute({
              conversation: message.conversation,
              url: validateDingTalkWebhook(event.sessionWebhook),
              expires,
              ...(message.conversation.type === 'direct'
                ? { updatedAt: now(), ...(text(event.senderStaffId, 256) ? { staffId: event.senderStaffId } : {}) }
                : {}),
            })
          }
        } catch {
          /* Invalid reply route must not discard a successfully persisted message. */
        }
      }
      if (route) {
        // Inbox acceptance already wakes the model. Make the validated route usable
        // immediately; a slow disk must not turn a fast reply into WEBHOOK_EXPIRED.
        const routeKey = key(route.conversation)
        const at = now()
        for (const [k, saved] of hooks) {
          if (!retainDingTalkRoute(saved, at)) hooks.delete(k)
        }
        if (retainDingTalkRoute(route, at)) {
          const merged = mergeDingTalkRoutes(hooks.get(routeKey), route)
          hooks.delete(routeKey)
          hooks.set(routeKey, merged)
        }
        while (hooks.size > maxWebhooks) {
          const oldest = hooks.keys().next().value
          if (oldest === undefined) break
          hooks.delete(oldest)
        }
        if (routeStore) {
          try {
            await routeStore.remember(config, route)
          } catch {
            fail('SOCIAL_DINGTALK_ROUTES_WRITE_FAILED')
          }
          if (!active(generation)) return
        }
      }
      ack(ws, generation, rawFrame)
    } catch (error) {
      if (active(generation)) {
        const code = getErrorCode(error)
        const reason = code === 'SOCIAL_EVENT_IDENTITY_MISMATCH' || code === 'SOCIAL_DINGTALK_ROUTES_WRITE_FAILED'
          ? code
          : 'SOCIAL_EVENT_REJECTED'
        status('error', reason)
        disconnect(generation, reason)
      }
    }
  }
  async function connect(): Promise<void> {
    if (stopped) return
    const generation = ++epoch
    status('starting')
    try {
      if (routeStore) {
        let restored: DingTalkRoute[]
        try {
          const routes: unknown = await routeStore.load(config)
          if (!active(generation)) return
          if (!isArray(routes) || routes.length > 256) fail('SOCIAL_DINGTALK_ROUTES_LOAD_FAILED')
          restored = routes.map(validateDingTalkRoute)
        } catch {
          fail('SOCIAL_DINGTALK_ROUTES_LOAD_FAILED')
        }
        if (!active(generation)) return
        hooks.clear()
        const at = now()
        for (const route of restored) {
          if (retainDingTalkRoute(route, at)) hooks.set(key(route.conversation), route)
        }
        while (hooks.size > maxWebhooks) {
          const oldest = hooks.keys().next().value
          if (oldest === undefined) break
          hooks.delete(oldest)
        }
      }
      const response = await post(GATEWAY, {
        clientId: config.clientId,
        clientSecret: secret,
        ua: 'chonkyFish/1.0',
        subscriptions: [{ type: 'CALLBACK', topic: DINGTALK_ROBOT_TOPIC }],
      })
      if (!active(generation)) return
      if (!response.ok || !plain(response.data)) fail('SOCIAL_CONNECT_FAILED')
      const ws = socketFactory(endpoint(response.data.endpoint, response.data.ticket))
      socket = ws
      handshakeTimer = setTimeout(() => disconnect(generation, 'SOCIAL_HANDSHAKE_TIMEOUT'), actionTimeoutMs)
      unrefTimer(handshakeTimer)
      ws.addEventListener('open', () => {
        if (!active(generation)) return
        clearTimeout(handshakeTimer)
        retry = 0
        connection.connects++
        connection.lastConnectedAt = now()
        // Gateway-authenticated application binding, NOT a queried DingTalk user identity.
        identity = {
          connectionId: config.id,
          platform: config.platform,
          provider: config.provider,
          protocolUserId: config.robotCode,
          verifiedAt: new Date(now()).toISOString(),
        }
        try {
          watchLiveness(ws, generation)
        } catch {
          disconnect(generation, 'SOCIAL_HEARTBEAT_UNSUPPORTED')
          return
        }
        heartbeat(generation)
        status('connected')
      })
      ws.addEventListener('message', payload => {
        void receive(ws, generation, payload)
      })
      ws.addEventListener('error', () => disconnect(generation, 'SOCIAL_SOCKET_ERROR'))
      ws.addEventListener('close', () => disconnect(generation, 'SOCIAL_CONNECTION_LOST'))
    } catch (error) {
      if (active(generation)) {
        const reason = getErrorCode(error) === 'SOCIAL_DINGTALK_ROUTES_LOAD_FAILED'
          ? 'SOCIAL_DINGTALK_ROUTES_LOAD_FAILED'
          : 'SOCIAL_CONNECT_FAILED'
        status('error', reason)
        disconnect(generation, reason)
      }
    }
  }
  return {
    connectionId: config.id,
    async start(value) {
      if (!stopped) return
      callbacks = value
      stopped = false
      void connect()
    },
    async stop() {
      stopped = true
      epoch++
      if (reconnectTimer) clearTimeout(reconnectTimer)
      reconnectTimer = null
      clearTimers()
      identity = null
      hooks.clear()
      accessToken = null
      tokenExpires = 0
      for (const request of requests) request.abort()
      connection.health = 'disconnected'
      const ws = socket
      socket = null
      closeSocket(ws)
    },
    async getSelfIdentity() {
      if (!identity || stopped) fail('SOCIAL_NOT_CONNECTED')
      return structuredClone(identity)
    },
    inspect() {
      return { inbound: structuredClone(inbound), connection: structuredClone(connection) }
    },
    async sendOwner(input = {}) {
      const content = input?.text
      if (!identity || stopped) return { status: 'failed', errorCode: 'SOCIAL_NOT_CONNECTED' }
      if (!text(content, 8000)) return { status: 'failed', errorCode: 'SOCIAL_INVALID_TEXT' }
      const route = ownerRoute(input.conversation, input.staffId)
      if (!route) return { status: 'failed', errorCode: 'SOCIAL_NO_OWNER_CHAT' }
      if (route.expires <= now() && !route.staffId) return { status: 'failed', errorCode: 'SOCIAL_OWNER_WEBHOOK_EXPIRED' }
      if (ownerSending || now() - lastOwnerSend < ownerSendIntervalMs) {
        return { status: 'failed', errorCode: 'SOCIAL_RATE_LIMITED' }
      }
      ownerSending = true
      lastOwnerSend = now()
      const generation = epoch
      try {
        if (route.expires > now()) return await sendWebhook(route, content, generation)
        // Official org-app token and BatchSendOTO APIs; never retry external writes.
        // https://open.dingtalk.com/document/orgapp/obtain-the-access_token-of-an-internal-app.md
        // https://open.dingtalk.com/document/robots/chatbots-send-one-on-one-chat-messages-in-batches.md
        if (!accessToken || tokenExpires <= now()) {
          const token = await post(TOKEN_ENDPOINT, { appKey: config.clientId, appSecret: secret }, {}, true)
          if (!active(generation)) return { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' }
          if (apiRejected(token)) return { status: 'failed', errorCode: 'SOCIAL_OWNER_TOKEN_FAILED' }
          const tokenData = plain(token.data) ? token.data : null
          const ttl = tokenData?.expireIn
          if (
            !token.ok
            || !text(tokenData?.accessToken, 8192)
            || typeof ttl !== 'number'
            || !Number.isSafeInteger(ttl)
            || ttl <= 0
            || !Number.isSafeInteger(now() + ttl * 1000)
          ) {
            return { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' }
          }
          accessToken = tokenData.accessToken
          tokenExpires = now() + Math.max(0, ttl * 1000 - 60000)
        }
        if (!active(generation)) return { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' }
        const response = await post(
          BATCH_SEND_ENDPOINT,
          {
            robotCode: config.robotCode,
            userIds: [route.staffId],
            msgKey: 'sampleText',
            msgParam: JSON.stringify({ content }),
          },
          { 'x-acs-dingtalk-access-token': accessToken },
          true,
        )
        if (!active(generation)) return { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' }
        const data = plain(response.data) ? response.data : null
        if (
          apiRejected(response)
          || OWNER_LIST_FIELDS.some(name => {
            const list = data?.[name]
            return isArray(list) && list.length > 0
          })
        ) {
          return { status: 'failed', errorCode: 'SOCIAL_OWNER_SEND_FAILED' }
        }
        if (
          !response.ok
          || data === null
          || OWNER_LIST_FIELDS.some(name => data[name] !== undefined && !isArray(data[name]))
        ) {
          return { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' }
        }
        return { status: 'accepted' }
      } catch {
        return { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' }
      } finally {
        ownerSending = false
      }
    },
    async sendText({ conversation, text: content, replyToMessageId }) {
      if (!identity || stopped) return { status: 'failed', errorCode: 'SOCIAL_NOT_CONNECTED' }
      if (!text(content, 8000)) return { status: 'failed', errorCode: 'SOCIAL_INVALID_TEXT' }
      if (
        !conversation
        || (conversation.type !== 'direct' && conversation.type !== 'group')
        || !text(conversation.id)
        || ('guildId' in conversation && conversation.guildId !== undefined)
      ) {
        return { status: 'failed', errorCode: 'SOCIAL_UNSUPPORTED_TARGET' }
      }
      // Session webhook supports text, not quoting a specific message. Never silently fake a reply.
      if (replyToMessageId !== undefined) return { status: 'failed', errorCode: 'SOCIAL_REPLY_UNSUPPORTED' }
      const routeKey = key(conversation)
      const route = hooks.get(routeKey)
      const at = now()
      if (!route || route.expires <= at) {
        if (route && !retainDingTalkRoute(route, at)) hooks.delete(routeKey)
        return { status: 'failed', errorCode: 'SOCIAL_WEBHOOK_EXPIRED' }
      }
      if (sending || at - lastSend < sendIntervalMs) return { status: 'failed', errorCode: 'SOCIAL_RATE_LIMITED' }
      sending = true
      lastSend = at
      const generation = epoch
      try {
        return await sendWebhook(route, content, generation)
      } finally {
        sending = false
      }
    },
  }
}
