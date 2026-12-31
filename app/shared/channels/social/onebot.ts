import { randomUUID } from 'node:crypto'
import type { OneBotConnectionConfig } from '../../../../core/modules/social/config.ts'
import { fail, getErrorCode, isArray, plain, text, type Conversation } from '../../../../core/modules/social/core.ts'
import type { IdentityRecord } from '../../../../core/modules/social/identity-store.ts'
import type { SendResult, SocialDriver, SocialDriverCallbacks } from '../../../../core/modules/social/service.ts'
import { codedError } from '../../http/json-body.ts'

export interface OneBotDriverConfig {
  readonly id: OneBotConnectionConfig['id']
  readonly platform: OneBotConnectionConfig['platform']
  readonly provider: OneBotConnectionConfig['provider']
  readonly endpoint: OneBotConnectionConfig['endpoint']
}

export interface OneBotNormalizedMessage extends Record<string, unknown> {
  connectionId: string
  platform: string
  provider: string
  self: IdentityRecord
  messageId: string
  conversation: Conversation
  sender: {
    id: string
    name?: string
    isBot?: boolean
  }
  text: string
  sentAt: number
  mentionsSelf: boolean
  replyToSelf: boolean
}

export interface OneBotSocketEvent {
  readonly data?: unknown
}

export interface OneBotSocketLike {
  readonly readyState: number
  addEventListener(type: string, listener: (event: OneBotSocketEvent) => void): void
  send(data: string): void
  close(): void
}

export interface OneBotDriverOptions {
  readonly token?: string
  readonly socketFactory?: (url: string) => OneBotSocketLike
  readonly actionTimeoutMs?: number
  readonly reconnectMs?: number
  readonly maxReconnectMs?: number
  readonly maxFrameBytes?: number
}

export interface OneBotDriver extends SocialDriver {
  readonly connectionId: string
  sendText(input: { conversation: Readonly<Conversation>; text: string; replyToMessageId?: string }): Promise<SendResult>
}

interface OneBotSegment {
  readonly type: string
  readonly data: Record<string, unknown>
}

interface PendingAction {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

const UNKNOWN_SEND_ERRORS = new Set(['SOCIAL_ACTION_TIMEOUT', 'SOCIAL_CONNECTION_LOST', 'SOCIAL_WRITE_UNKNOWN'])
const MAX_OWN_MESSAGE_IDS = 256
const MAX_PENDING_ACTIONS = 128
const MAX_PROCESSING_MESSAGES = 128

function id(value: unknown): string {
  if (typeof value === 'string' && value.length > 0 && value.length <= 256) return value
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  fail('SOCIAL_PROTOCOL_ID_INVALID')
}

function fitsUtf8Bytes(value: unknown, maxBytes: number): value is string {
  if (typeof value !== 'string' || value.length > maxBytes) return false
  return value.length * 3 <= maxBytes || Buffer.byteLength(value) <= maxBytes
}

function referenceKey(conversation: Readonly<Conversation>, messageId: string): string {
  return JSON.stringify([conversation.type, conversation.type === 'channel' ? conversation.guildId : '', conversation.id, messageId])
}

function isSegment(item: unknown): item is OneBotSegment {
  return plain(item) && typeof item.type === 'string' && item.data !== null && typeof item.data === 'object'
}

function segments(value: unknown): OneBotSegment[] {
  // Never parse raw markup strings or interpolate text into protocol segments.
  if (!isArray(value)) return []
  return value.filter(isSegment)
}

export function normalizeEvent(
  event: unknown,
  config: Pick<OneBotDriverConfig, 'id' | 'platform' | 'provider'>,
  self: IdentityRecord,
  knownSelfMessageIds: ReadonlySet<string> = new Set(),
): OneBotNormalizedMessage | null {
  if (!plain(event) || event.type !== 'message') return null
  const selfObj = plain(event.self) ? event.self : null
  const eventSelf = id(selfObj?.user_id)
  if (eventSelf !== self.protocolUserId || selfObj?.platform !== config.platform) {
    fail('SOCIAL_EVENT_IDENTITY_MISMATCH')
  }
  const kind = event.detail_type
  let conversation: Conversation
  if (kind === 'private') conversation = { type: 'direct', id: id(event.user_id) }
  else if (kind === 'group') conversation = { type: 'group', id: id(event.group_id) }
  else if (kind === 'channel') conversation = { type: 'channel', id: id(event.channel_id), guildId: id(event.guild_id) }
  else return null
  const parts = segments(event.message)
  let content = ''
  let mentionsSelf = false
  let replyToSelf = false
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (part.type === 'text' && typeof part.data.text === 'string') {
      content += part.data.text
    } else if (part.type === 'mention' && String(part.data.user_id) === self.protocolUserId) {
      mentionsSelf = true
    } else if (
      part.type === 'reply'
      // Only bounded, observed own sends prove reply authorship; no nickname/ID guessing.
      && knownSelfMessageIds.has(referenceKey(conversation, String(part.data.message_id)))
    ) {
      replyToSelf = true
    }
  }
  if (!content.trim()) return null
  const senderObj = plain(event.sender) ? event.sender : null
  const senderId = id(event.user_id ?? senderObj?.user_id)
  return {
    connectionId: config.id,
    platform: config.platform,
    provider: config.provider,
    self,
    messageId: id(event.message_id ?? event.id),
    conversation,
    sender: {
      id: senderId,
      ...(text(senderObj?.nickname) ? { name: senderObj.nickname } : {}),
      ...(typeof senderObj?.is_bot === 'boolean' ? { isBot: senderObj.is_bot } : {}),
    },
    text: content,
    sentAt: typeof event.time === 'number' && Number.isFinite(event.time) ? event.time * 1000 : Date.now(),
    mentionsSelf,
    replyToSelf,
  }
}

export function createOneBotDriver(
  config: OneBotDriverConfig,
  {
    token,
    socketFactory = url => new WebSocket(url),
    actionTimeoutMs = 10000,
    reconnectMs = 1000,
    maxReconnectMs = 30000,
    maxFrameBytes = 1024 * 1024,
  }: OneBotDriverOptions = {},
): OneBotDriver {
  let socket: OneBotSocketLike | null = null
  let callbacks: SocialDriverCallbacks | null = null
  let identity: IdentityRecord | null = null
  let stopped = true
  let timer: ReturnType<typeof setTimeout> | null = null
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null
  let retry = 0
  let epoch = 0
  let processingMessages = 0
  const pending = new Map<string, PendingAction>()
  const ownMessageIds = new Set<string>()
  function rememberOwn(conversation: Readonly<Conversation>, messageId: string): void {
    ownMessageIds.add(referenceKey(conversation, messageId))
    while (ownMessageIds.size > MAX_OWN_MESSAGE_IDS) {
      const oldest = ownMessageIds.values().next().value
      if (oldest === undefined) break
      ownMessageIds.delete(oldest)
    }
  }
  function status(value: string, reason?: string): void {
    try {
      callbacks?.onStatus(value, reason)
    } catch {
      /* ignore callback errors */
    }
  }
  function clearPending(): void {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(codedError('SOCIAL_CONNECTION_LOST'))
    }
    pending.clear()
  }
  function action(actionName: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const activeSocket = socket
    if (!activeSocket || activeSocket.readyState !== 1) return Promise.reject(codedError('SOCIAL_NOT_CONNECTED'))
    if (pending.size >= MAX_PENDING_ACTIONS) return Promise.reject(codedError('SOCIAL_BACKPRESSURE'))
    const echo = randomUUID()
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(echo)
        reject(codedError('SOCIAL_ACTION_TIMEOUT'))
      }, actionTimeoutMs)
      pending.set(echo, { resolve, reject, timer: timeout })
      try {
        activeSocket.send(JSON.stringify({
          action: actionName,
          params,
          echo,
          ...(identity ? { self: { platform: config.platform, user_id: identity.protocolUserId } } : {}),
        }))
      } catch {
        clearTimeout(timeout)
        pending.delete(echo)
        reject(codedError('SOCIAL_WRITE_UNKNOWN'))
      }
    })
  }
  function scheduleReconnect(): void {
    if (stopped || timer) return
    const delay = Math.min(maxReconnectMs, reconnectMs * 2 ** Math.min(retry++, 10))
    timer = setTimeout(() => {
      timer = null
      connect()
    }, delay)
    timer.unref?.()
  }
  async function getSelfIdentity(): Promise<IdentityRecord> {
    const requestedEpoch = epoch
    const rawInfo = await action('get_self_info')
    const info = plain(rawInfo) ? rawInfo : null
    const protocolUserId = id(info?.user_id)
    if (info?.platform !== undefined && info.platform !== config.platform) {
      fail('SOCIAL_EVENT_IDENTITY_MISMATCH')
    }
    if (info?.platform === undefined) {
      const rawState = await action('get_status')
      const bots = plain(rawState) && isArray(rawState.bots) ? rawState.bots : null
      const matched = bots !== null && bots.some(bot =>
        plain(bot) && plain(bot.self) && bot.self.platform === config.platform && String(bot.self.user_id) === protocolUserId,
      )
      if (!matched) fail('SOCIAL_EVENT_IDENTITY_MISMATCH')
    }
    if (stopped || requestedEpoch !== epoch || socket?.readyState !== 1) fail('SOCIAL_CONNECTION_LOST')
    const rawDisplayName = info?.nickname ?? info?.user_displayname ?? info?.user_name
    identity = {
      connectionId: config.id,
      platform: config.platform,
      provider: config.provider,
      protocolUserId,
      ...(text(rawDisplayName) ? { displayName: rawDisplayName } : {}),
      verifiedAt: new Date().toISOString(),
    }
    return structuredClone(identity)
  }
  function connect(): void {
    if (stopped) return
    const current = ++epoch
    identity = null
    ownMessageIds.clear()
    status('starting')
    try {
      const url = new URL(config.endpoint)
      // OneBot access_token query authentication; never return/log this URL.
      if (token) url.searchParams.set('access_token', token)
      socket = socketFactory(url.toString())
    } catch {
      status('error', 'SOCIAL_CONNECT_FAILED')
      scheduleReconnect()
      return
    }
    const ws = socket
    if (handshakeTimer) clearTimeout(handshakeTimer)
    handshakeTimer = setTimeout(() => {
      if (!stopped && current === epoch) {
        status('error', 'SOCIAL_HANDSHAKE_TIMEOUT')
        ws.close()
      }
    }, actionTimeoutMs * 3)
    handshakeTimer.unref?.()
    ws.addEventListener('open', async () => {
      if (stopped || current !== epoch) return
      try {
        await getSelfIdentity()
        if (current === epoch && !stopped) {
          if (handshakeTimer) clearTimeout(handshakeTimer)
          handshakeTimer = null
          retry = 0
          status('connected')
        }
      } catch {
        if (current === epoch && !stopped) {
          status('error', 'SOCIAL_HANDSHAKE_FAILED')
          ws.close()
        }
      }
    })
    ws.addEventListener('message', async payload => {
      if (stopped || current !== epoch) return
      try {
        if (!fitsUtf8Bytes(payload.data, maxFrameBytes)) fail('SOCIAL_FRAME_INVALID')
        const rawEvent: unknown = JSON.parse(payload.data)
        if (!plain(rawEvent)) fail('SOCIAL_EVENT_REJECTED')
        if (rawEvent.echo !== undefined) {
          const echoKey = String(rawEvent.echo)
          const entry = pending.get(echoKey)
          if (entry) {
            pending.delete(echoKey)
            clearTimeout(entry.timer)
            if ((rawEvent.status === 'ok' || rawEvent.status === 'async') && (rawEvent.retcode === 0 || rawEvent.retcode === 1)) {
              entry.resolve(rawEvent.data)
            } else {
              entry.reject(codedError('SOCIAL_ACTION_REJECTED'))
            }
            return
          }
        }
        if (!identity) return
        const message = normalizeEvent(rawEvent, config, identity, ownMessageIds)
        if (message?.sender.id === identity.protocolUserId) rememberOwn(message.conversation, message.messageId)
        if (message) {
          if (processingMessages >= MAX_PROCESSING_MESSAGES) fail('SOCIAL_BACKPRESSURE')
          processingMessages++
          try {
            await callbacks?.onMessage(message)
          } finally {
            processingMessages--
          }
        }
      } catch (error) {
        if (stopped || current !== epoch) return
        const code = getErrorCode(error)
        status('error', code === 'SOCIAL_EVENT_IDENTITY_MISMATCH' ? code : 'SOCIAL_EVENT_REJECTED')
        // Fail closed, then reconnect with fresh identity; never leave an open but permanently muted socket.
        ws.close()
      }
    })
    ws.addEventListener('error', () => {
      if (current === epoch && !stopped) status('error', 'SOCIAL_SOCKET_ERROR')
    })
    ws.addEventListener('close', () => {
      if (current !== epoch) return
      if (handshakeTimer) clearTimeout(handshakeTimer)
      handshakeTimer = null
      identity = null
      clearPending()
      if (!stopped) {
        status('disconnected')
        scheduleReconnect()
      }
    })
  }
  return {
    connectionId: config.id,
    async start(value) {
      if (!stopped) return
      callbacks = value
      stopped = false
      connect()
    },
    async stop() {
      stopped = true
      epoch++
      if (timer) clearTimeout(timer)
      if (handshakeTimer) clearTimeout(handshakeTimer)
      timer = null
      handshakeTimer = null
      clearPending()
      identity = null
      const ws = socket
      socket = null
      try {
        ws?.close()
      } catch {
        /* ignore close errors */
      }
    },
    getSelfIdentity,
    async sendText({ conversation, text: content, replyToMessageId }) {
      if (!identity || stopped) return { status: 'failed', errorCode: 'SOCIAL_NOT_CONNECTED' }
      const sendEpoch = epoch
      try {
        if (!text(content, 8000)) fail('SOCIAL_INVALID_TEXT')
        const message: OneBotSegment[] = [{ type: 'text', data: { text: content } }]
        if (replyToMessageId) message.unshift({ type: 'reply', data: { message_id: id(replyToMessageId) } })
        const params: Record<string, unknown> = {
          detail_type: conversation.type === 'direct' ? 'private' : conversation.type,
          message,
        }
        if (conversation.type === 'channel') {
          params.guild_id = id(conversation.guildId)
          params.channel_id = id(conversation.id)
        } else {
          params[conversation.type === 'direct' ? 'user_id' : 'group_id'] = id(conversation.id)
        }
        const rawResult = await action('send_message', params)
        const result = plain(rawResult) ? rawResult : null
        const hasMessageId = result?.message_id !== undefined
        const sentMessageId = hasMessageId ? id(result.message_id) : undefined
        if (sentMessageId !== undefined && sendEpoch === epoch) rememberOwn(conversation, sentMessageId)
        return {
          status: 'accepted',
          ...(sentMessageId !== undefined ? { messageId: sentMessageId } : {}),
        }
      } catch (error) {
        const code = getErrorCode(error)
        const unknown = code !== undefined && UNKNOWN_SEND_ERRORS.has(code)
        return {
          status: unknown ? 'unknown' : 'failed',
          errorCode: unknown ? 'SOCIAL_SEND_UNKNOWN' : 'SOCIAL_SEND_FAILED',
        }
      }
    },
  }
}
