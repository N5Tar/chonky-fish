/**
 * 桌面版社交工具与主会话投递桥接。
 *
 * 复用 page-server 已挂载的 context.social 与 context.peers：
 *   - 鱼鱼主会话可用 `social_send_owner_message`（主动私聊钉钉主人），以及在入站社交消息轮次期间可用的
 *     `SOCIAL_TOOL_NAMES`（`social_list_identities` / `social_list_inbox` / `social_read_messages` / `social_send_message`）；
 *   - 通过 `createMainDeliveryPump` 监听收件箱未读通知，主人私聊投递到桌面主会话（`runtime.deliver`），
 *     正常纯文本最终回复由 `createChannelReply` 自动回投原渠道；若该轮已调用 `social_send_message` 回复则不重复自动回投；
 *   - 不重复注册 `/chonkyfish/social`（已由 page-server 注册）；缺少社交服务时不装任何工具或循环。
 */
import { digest, fail, plain, publicError, serial, text } from '../../../core/modules/social/core.ts'
import { createMainDeliveryPump } from '../../../core/modules/social/main-delivery-pump.ts'
import type { SocialService } from '../../../core/modules/social/service.ts'
import type { SocialScope } from '../../../core/modules/social/policy.ts'
import { createOwnerSendTool, createSocialTools } from '../../shared/adapters/social/tools.ts'
import { platform } from '../../shared/platform/index.ts'
import { createChannelReply } from '../../shared/storage/social/index.ts'
import { readJson, writeJson } from '../../shared/storage/social/json.ts'

const SOURCE = 'chonkyfish-social'
const MAX_DELIVERIES = 256

export interface SocialConversation {
  readonly id: string
  readonly type: 'direct' | 'group' | 'channel'
}

export type { SocialScope }

interface SocialDeliveryRecord {
  readonly batchId: string
  messageId: string
  readonly fromSeq: number
  readonly throughSeq: number
  readonly eventOffset?: number
  readonly format?: 'plain-user-v1'
  readonly contentHash?: string
  status: 'attempted' | 'acknowledged'
}

interface SocialDeliveryRow {
  readonly key: string
  readonly sessionKey: string
  readonly identityRevision: string
  readonly connectionId: string
  readonly platform: string
  readonly conversation: SocialConversation
  readonly sessionId: string
  readonly delivery: SocialDeliveryRecord
}

interface SocialDeliveriesState {
  readonly version: 1
  readonly deliveries: SocialDeliveryRow[]
}

export interface SocialMessageSource {
  readonly kind?: string
  readonly deliveryId?: string
  readonly batchId?: string
  readonly connectionId?: string
  readonly platform?: string
  readonly conversation?: SocialConversation
}

export interface SocialRuntimeEntry {
  readonly id: string
  readonly role: string
  readonly content?: unknown
  readonly source?: SocialMessageSource | null
  readonly tool_calls?: readonly { readonly id?: string; readonly function?: { readonly name?: string } }[]
}

export interface SocialToolDef {
  readonly name: string
  execute(args: unknown, exec?: unknown): Promise<unknown>
}

export interface SocialRuntime {
  readonly sessionId: string
  isRunning(): boolean
  getEntries?(): readonly SocialRuntimeEntry[]
  deliver(sessionId: string, text: string, options: { readonly source: SocialMessageSource }): Promise<{ readonly ok?: boolean; readonly error?: string; readonly messageId?: string } | null | undefined>
  on(event: string, listener: (payload?: unknown) => void): () => void
  readonly tools: {
    register(tool: SocialToolDef, options?: { when(): boolean }): () => void
  }
}

export type SocialServicePort = Pick<SocialService,
  'listNotices' | 'subscribe' | 'issueScope' | 'revokeScope' | 'scopedIdentity' | 'scopedNotices'
  | 'readBatch' | 'acknowledgeBatch' | 'send' | 'sendOwner'
>

export interface SocialPeersPort {
  inspect?(): { readonly peerCount?: number }
  isOwner(message: { readonly conversation: SocialConversation }, identityRevision: string): boolean
}

export interface SocialToolsContext {
  readonly social?: SocialServicePort | null
  readonly peers?: SocialPeersPort | null
  readonly resources?: {
    readonly paths?: {
      readonly socialMainDeliveries?: string
      readonly socialChannelReplies?: string
    }
  }
  readonly socialRetryMs?: number
}

interface PendingDelivery {
  readonly deliveryId: string
  readonly connectionId: string
  readonly conversation: SocialConversation
  readonly identityRevision: string
  readonly sessionKey: string
  readonly contentHash: string
  readonly text: string
  messageId: string | null
  readonly row: SocialDeliveryRow
}

interface ActiveTurnState {
  readonly turn: number
  readonly isSocial: boolean
  mixed?: boolean
  sentViaTool?: boolean
  deliveryMessageId?: string | null
}

interface ChannelReplyService {
  register(input: object): Promise<unknown> | unknown
  onEvent(sessionId: string, event: object): void
  process(sessionId?: string): Promise<{ readonly pending?: boolean }>
  inspect?(): unknown
  close?(): Promise<unknown> | unknown
}

export interface SocialBridge {
  inspect(): object
  scopeForAgent(): SocialScope | null
  markSentViaTool(): void
  processReplies(sessionId?: string): Promise<{ readonly pending?: boolean }>
  view(input: { readonly connectionId: string; readonly conversation: SocialConversation }): Promise<{ readonly status: string; readonly reason?: string; readonly sessionId?: string; readonly batchId?: string; readonly throughSeq?: number; readonly sentAutomatically?: boolean }>
  close(): Promise<void>
}

function validateDeliveriesState(state: unknown): SocialDeliveriesState {
  if (!plain(state)) throw fail('SOCIAL_DELIVERIES_INVALID')
  const candidate = state as { readonly version?: unknown; readonly deliveries?: unknown }
  const rawDeliveries = candidate.deliveries
  if (candidate.version !== 1 || !Array.isArray(rawDeliveries) || rawDeliveries.length > MAX_DELIVERIES) {
    throw fail('SOCIAL_DELIVERIES_INVALID')
  }
  const keys = new Set<string>()
  const deliveries: SocialDeliveryRow[] = []
  for (const rawRow of rawDeliveries) {
    if (!plain(rawRow)) throw fail('SOCIAL_DELIVERIES_INVALID')
    const row = rawRow as {
      readonly key?: unknown
      readonly sessionKey?: unknown
      readonly identityRevision?: unknown
      readonly connectionId?: unknown
      readonly platform?: unknown
      readonly conversation?: unknown
      readonly sessionId?: unknown
      readonly delivery?: unknown
    }
    if (!plain(row.conversation) || !plain(row.delivery)) throw fail('SOCIAL_DELIVERIES_INVALID')
    const conv = row.conversation as { readonly id?: unknown; readonly type?: unknown }
    const d = row.delivery as {
      readonly batchId?: unknown
      readonly messageId?: unknown
      readonly status?: unknown
      readonly fromSeq?: unknown
      readonly throughSeq?: unknown
      readonly eventOffset?: unknown
      readonly format?: unknown
      readonly contentHash?: unknown
    }
    if (
      typeof row.key !== 'string' || !text(row.key)
      || typeof row.sessionKey !== 'string' || !text(row.sessionKey, 2048)
      || typeof row.identityRevision !== 'string' || !text(row.identityRevision)
      || typeof row.connectionId !== 'string' || !text(row.connectionId)
      || typeof row.platform !== 'string' || !text(row.platform)
      || typeof conv.id !== 'string' || !text(conv.id)
      || (conv.type !== 'direct' && conv.type !== 'group' && conv.type !== 'channel')
      || typeof row.sessionId !== 'string' || !text(row.sessionId)
      || row.key !== digest(JSON.stringify([row.sessionKey, row.identityRevision]))
      || keys.has(row.key)
      || typeof d.batchId !== 'string' || !text(d.batchId)
      || typeof d.messageId !== 'string' || !text(d.messageId)
      || (d.status !== 'attempted' && d.status !== 'acknowledged')
      || typeof d.fromSeq !== 'number' || !Number.isSafeInteger(d.fromSeq) || d.fromSeq < 1
      || typeof d.throughSeq !== 'number' || !Number.isSafeInteger(d.throughSeq) || d.throughSeq < d.fromSeq
    ) {
      throw fail('SOCIAL_DELIVERIES_INVALID')
    }
    if (d.eventOffset !== undefined && (typeof d.eventOffset !== 'number' || !Number.isSafeInteger(d.eventOffset) || d.eventOffset < 0)) {
      throw fail('SOCIAL_DELIVERIES_INVALID')
    }
    if (d.format !== undefined && (d.format !== 'plain-user-v1' || typeof d.contentHash !== 'string' || !text(d.contentHash))) {
      throw fail('SOCIAL_DELIVERIES_INVALID')
    }
    keys.add(row.key)
    deliveries.push({
      key: row.key,
      sessionKey: row.sessionKey,
      identityRevision: row.identityRevision,
      connectionId: row.connectionId,
      platform: row.platform,
      conversation: { id: conv.id, type: conv.type },
      sessionId: row.sessionId,
      delivery: {
        batchId: d.batchId,
        messageId: d.messageId,
        fromSeq: d.fromSeq,
        throughSeq: d.throughSeq,
        ...(d.eventOffset !== undefined && { eventOffset: d.eventOffset }),
        ...(d.format === 'plain-user-v1' && typeof d.contentHash === 'string' && { format: d.format, contentHash: d.contentHash }),
        status: d.status,
      },
    })
  }
  return { version: 1, deliveries }
}

async function createDesktopSocialBridge({
  runtime,
  service,
  peers,
  resources,
}: {
  readonly runtime: SocialRuntime
  readonly service: SocialServicePort
  readonly peers: SocialPeersPort | null
  readonly resources: SocialToolsContext['resources']
}): Promise<SocialBridge> {
  const deliveriesFile = resources?.paths?.socialMainDeliveries || null
  const channelRepliesFile = resources?.paths?.socialChannelReplies || null
  const state: SocialDeliveriesState = deliveriesFile
    ? validateDeliveriesState(await readJson(deliveriesFile, { version: 1, deliveries: [] }))
    : { version: 1, deliveries: [] }
  const rowByKey = new Map<string, SocialDeliveryRow>(state.deliveries.map(row => [row.key, row]))

  const queue: <T>(fn: () => Promise<T>, flush?: boolean) => Promise<T> = serial(32)
  const replies: ChannelReplyService | null = channelRepliesFile
    ? await createChannelReply({ file: channelRepliesFile, service, syncDirectory: platform.syncDirectory })
    : null

  let closed = false
  let poisoned = false
  let closePromise: Promise<void> | null = null
  let lastError: unknown = null
  let turnCounter = 0
  let pendingDelivery: PendingDelivery | null = null
  let currentTurn: ActiveTurnState | null = null
  let activeGrant: { readonly scope: SocialScope; readonly row: SocialDeliveryRow } | null = null

  function active(): void {
    if (closed) fail('SOCIAL_BRIDGE_CLOSED')
    if (poisoned) fail('SOCIAL_BRIDGE_STORAGE_UNCERTAIN')
  }

  async function persist(): Promise<void> {
    if (!deliveriesFile) return
    try {
      await writeJson(deliveriesFile, state, { syncDirectory: platform.syncDirectory })
    } catch {
      poisoned = true
      fail('SOCIAL_BRIDGE_STORAGE_UNCERTAIN')
    }
  }

  function revokeActiveGrant(): void {
    if (!activeGrant) return
    try { service.revokeScope(activeGrant.scope) } catch { /* ignore */ }
    activeGrant = null
  }

  function grantTurnScope(row: SocialDeliveryRow): SocialScope {
    revokeActiveGrant()
    const scope = service.issueScope({
      sessionId: runtime.sessionId,
      connectionId: row.connectionId,
      conversation: row.conversation,
    })
    if (scope.identityRevision !== row.identityRevision || scope.sessionKey !== row.sessionKey) {
      service.revokeScope(scope)
      fail('SOCIAL_SCOPE_STALE')
    }
    activeGrant = { scope, row }
    return scope
  }

  function toChannelReplyBlocks(entry: SocialRuntimeEntry): object[] {
    if (Array.isArray(entry.tool_calls) && entry.tool_calls.length) {
      return entry.tool_calls.map(call => ({ type: 'tool-call', id: call.id, name: call.function?.name }))
    }
    let contentText = ''
    if (typeof entry.content === 'string') {
      contentText = entry.content
    } else if (Array.isArray(entry.content)) {
      contentText = entry.content
        .filter((part): part is { readonly type: 'text'; readonly text: string } =>
          Boolean(part && typeof part === 'object' && 'type' in part && part.type === 'text' && 'text' in part && typeof part.text === 'string'))
        .map(part => part.text)
        .join('')
    }
    return [{ type: 'text', text: contentText }]
  }

  const unsubMessage = runtime.on('message', rawEntry => {
    if (closed || !rawEntry || typeof rawEntry !== 'object') return
    const entry = rawEntry as SocialRuntimeEntry
    if (entry.role === 'user' && entry.source?.kind === SOURCE && pendingDelivery && entry.source.deliveryId === pendingDelivery.deliveryId) {
      pendingDelivery.messageId = entry.id
      if (replies) {
        void replies.register({
          sessionId: runtime.sessionId,
          inboundMessageId: entry.id,
          connectionId: pendingDelivery.connectionId,
          conversation: pendingDelivery.conversation,
          identityRevision: pendingDelivery.identityRevision,
          sessionKey: pendingDelivery.sessionKey,
          contentHash: pendingDelivery.contentHash,
          eventOffset: 0,
        })
      }
      return
    }
    if (!currentTurn?.isSocial) return
    if (entry.role === 'user' && !entry.source) {
      currentTurn.mixed = true
      revokeActiveGrant()
      replies?.onEvent(runtime.sessionId, {
        type: 'user/message',
        surfaceOp: 'append',
        data: { id: entry.id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: String(entry.content || '') }] },
      })
      return
    }
    if (entry.role === 'assistant') {
      replies?.onEvent(runtime.sessionId, {
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          turn: currentTurn.turn,
          message: { id: entry.id, role: 'assistant', content: toChannelReplyBlocks(entry) },
        },
      })
    }
  })

  const unsubTurnStart = runtime.on('turn/start', payload => {
    if (closed) return
    const source = payload && typeof payload === 'object' && 'source' in payload
      ? (payload.source as SocialMessageSource | null | undefined)
      : undefined
    turnCounter += 1
    if (source?.kind === SOURCE && pendingDelivery && source.deliveryId === pendingDelivery.deliveryId) {
      const delivery = pendingDelivery
      currentTurn = {
        turn: turnCounter,
        isSocial: true,
        mixed: false,
        sentViaTool: false,
        deliveryMessageId: delivery.messageId,
      }
      try {
        grantTurnScope(delivery.row)
      } catch {
        revokeActiveGrant()
      }
      replies?.onEvent(runtime.sessionId, { type: 'turn/start', data: { turn: turnCounter } })
      replies?.onEvent(runtime.sessionId, {
        type: 'user/message',
        surfaceOp: 'append',
        data: { id: delivery.messageId, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: delivery.text }] },
      })
    } else {
      currentTurn = { turn: turnCounter, isSocial: false }
      revokeActiveGrant()
    }
  })

  const unsubTurnEnd = runtime.on('turn/end', payload => {
    if (closed) return
    const error = payload && typeof payload === 'object' && 'error' in payload ? payload.error : undefined
    if (currentTurn?.isSocial) {
      revokeActiveGrant()
      const reasonKind = currentTurn.sentViaTool ? 'interrupted' : (error ? 'error' : 'completed')
      replies?.onEvent(runtime.sessionId, {
        type: 'turn/end',
        data: { turn: currentTurn.turn, reason: { kind: reasonKind } },
      })
    }
    currentTurn = null
  })

  function scopeForAgent(): SocialScope | null {
    if (closed || poisoned || !activeGrant) return null
    try {
      service.scopedIdentity(activeGrant.scope)
      return activeGrant.scope
    } catch {
      revokeActiveGrant()
      return null
    }
  }

  function markSentViaTool(): void {
    if (currentTurn?.isSocial) currentTurn.sentViaTool = true
  }

  function entryCommittedInRuntime(row: SocialDeliveryRow): boolean {
    const delivery = row.delivery
    const entries = runtime.getEntries?.() || []
    return entries.some(entry =>
      entry?.role === 'user'
      && (entry.id === delivery.messageId
        || entry.source?.deliveryId === delivery.messageId
        || (entry.source?.kind === SOURCE && entry.source?.batchId === delivery.batchId && entry.source?.connectionId === row.connectionId)),
    )
  }

  return {
    inspect() {
      return {
        available: !closed && !poisoned,
        reason: closed ? 'SOCIAL_BRIDGE_CLOSED' : poisoned ? 'SOCIAL_BRIDGE_STORAGE_UNCERTAIN' : undefined,
        mode: 'main-session-auto',
        deliveryFormat: 'plain-user-v1',
        replyMode: 'automatic-final',
        bindingCount: peers?.inspect?.().peerCount ?? 0,
        targetSessionId: runtime.sessionId,
        replies: replies?.inspect?.() ?? [],
        ...(lastError ? { lastError } : {}),
      }
    },
    scopeForAgent,
    markSentViaTool,
    async processReplies(sessionId?: string) {
      active()
      if (sessionId !== undefined && !text(sessionId)) fail('SOCIAL_INVALID_INPUT')
      return replies ? replies.process(sessionId) : { pending: false }
    },
    view(input) {
      const clonedInput = structuredClone(input)
      return queue(async () => {
        active()
        const probe = service.issueScope({
          sessionId: 'desktop-social-probe',
          connectionId: clonedInput.connectionId,
          conversation: clonedInput.conversation,
        })
        try {
          const key = digest(JSON.stringify([probe.sessionKey, probe.identityRevision]))
          let row = rowByKey.get(key)
          if (row?.delivery.status === 'attempted') {
            if (!entryCommittedInRuntime(row)) fail('SOCIAL_DELIVERY_UNCERTAIN')
            await service.acknowledgeBatch(probe, {
              batchId: row.delivery.batchId,
              sessionKey: row.sessionKey,
              identityRevision: row.identityRevision,
              throughSeq: row.delivery.throughSeq,
            })
            row.delivery.status = 'acknowledged'
            await persist()
          }
          const batch = await service.readBatch(probe, { maxMessages: 1 })
          active()
          if (!batch) return { status: 'empty' }
          if (batch.messages.length !== 1) fail('SOCIAL_REPLY_BATCH_INVALID')
          const incoming = batch.messages[0]
          const ownerMain = incoming.conversation.type === 'direct' && peers?.isOwner(incoming, probe.identityRevision) === true
          if (!ownerMain) {
            return { status: 'pending', reason: 'SOCIAL_PEER_SESSION_UNAVAILABLE' }
          }
          if (runtime.isRunning()) {
            return { status: 'busy', sessionId: runtime.sessionId }
          }
          if (row?.delivery.batchId === batch.batchId) fail('SOCIAL_DELIVERY_UNCERTAIN')
          const identity = service.scopedIdentity(probe)
          const deliveryId = `social-${digest(JSON.stringify([key, batch.batchId]))}`
          const contentHash = digest(JSON.stringify([{ type: 'text', text: incoming.text }]))
          const next: SocialDeliveryRow = {
            key,
            sessionKey: probe.sessionKey,
            identityRevision: probe.identityRevision,
            connectionId: probe.connectionId,
            platform: identity.platform,
            conversation: probe.conversation,
            sessionId: runtime.sessionId,
            delivery: {
              batchId: batch.batchId,
              messageId: deliveryId,
              fromSeq: batch.fromSeq,
              throughSeq: batch.throughSeq,
              eventOffset: 0,
              format: 'plain-user-v1',
              contentHash,
              status: 'attempted',
            },
          }
          const previousRow = row ? structuredClone(row) : null
          if (!row) {
            if (state.deliveries.length >= MAX_DELIVERIES) {
              const evict = state.deliveries.findIndex(item => item.delivery.status === 'acknowledged')
              if (evict < 0) fail('SOCIAL_DELIVERY_CAPACITY')
              const [removed] = state.deliveries.splice(evict, 1)
              if (removed) rowByKey.delete(removed.key)
            }
            state.deliveries.push(next)
          } else {
            state.deliveries[state.deliveries.indexOf(row)] = next
          }
          rowByKey.set(key, next)
          row = next
          await persist()
          active()

          pendingDelivery = {
            deliveryId,
            connectionId: row.connectionId,
            conversation: row.conversation,
            identityRevision: row.identityRevision,
            sessionKey: row.sessionKey,
            contentHash,
            text: incoming.text,
            messageId: null,
            row,
          }
          let delivered: Awaited<ReturnType<SocialRuntime['deliver']>>
          try {
            delivered = await runtime.deliver(runtime.sessionId, incoming.text, {
              source: {
                kind: SOURCE,
                deliveryId,
                batchId: batch.batchId,
                connectionId: row.connectionId,
                platform: identity.platform,
                conversation: row.conversation,
              },
            })
          } finally {
            pendingDelivery = null
          }
          if (!delivered || !delivered.ok) {
            if (delivered?.error === 'agent-busy') {
              const idx = state.deliveries.indexOf(row)
              if (idx >= 0) {
                if (previousRow) {
                  state.deliveries[idx] = previousRow
                  rowByKey.set(key, previousRow)
                } else {
                  state.deliveries.splice(idx, 1)
                  rowByKey.delete(key)
                }
                await persist()
              }
              return { status: 'busy', sessionId: runtime.sessionId }
            }
            throw fail('SOCIAL_DELIVERY_UNCERTAIN')
          }
          if (delivered.messageId) row.delivery.messageId = delivered.messageId
          await service.acknowledgeBatch(probe, {
            batchId: batch.batchId,
            sessionKey: row.sessionKey,
            identityRevision: row.identityRevision,
            throughSeq: batch.throughSeq,
          })
          row.delivery.status = 'acknowledged'
          await persist()
          lastError = null
          return {
            status: 'viewed',
            sessionId: runtime.sessionId,
            batchId: batch.batchId,
            throughSeq: batch.throughSeq,
            sentAutomatically: false,
          }
        } catch (error: unknown) {
          lastError = publicError(error)
          throw error
        } finally {
          service.revokeScope(probe)
        }
      })
    },
    close() {
      if (closePromise) return closePromise
      closed = true
      revokeActiveGrant()
      try { unsubMessage?.() } catch { /* ignore */ }
      try { unsubTurnStart?.() } catch { /* ignore */ }
      try { unsubTurnEnd?.() } catch { /* ignore */ }
      const repliesClosing = replies?.close?.()
      closePromise = Promise.all([repliesClosing, queue(async () => {}, true)]).then(() => {})
      return closePromise
    },
  }
}

export async function install(runtime: SocialRuntime, context: SocialToolsContext = {}): Promise<{
  readonly bridge?: SocialBridge
  readonly pump?: { wake(): void; close(): Promise<unknown> | unknown }
  close(): Promise<void> | void
}> {
  const social = context.social
  if (!social) {
    return {
      close() {},
    }
  }

  let disposed = false
  const disposers: (() => void)[] = []
  const bridge = await createDesktopSocialBridge({
    runtime,
    service: social,
    peers: context.peers || null,
    resources: context.resources,
  })
  const pump: { wake(): void; close(): Promise<unknown> | unknown } = createMainDeliveryPump({
    service: social,
    bridge,
    retryMs: context.socialRetryMs ?? 2000,
  })

  disposers.push(runtime.on('turn/end', () => {
    if (!disposed) pump.wake()
  }))

  disposers.push(runtime.tools.register(createOwnerSendTool({ service: social }), {
    when: () => !disposed,
  }))

  const scopedTools: readonly SocialToolDef[] = createSocialTools({
    service: social,
    scopeForAgent: () => (disposed ? null : bridge.scopeForAgent()),
  })
  for (const tool of scopedTools) {
    const wrapped: SocialToolDef = tool.name === 'social_send_message'
      ? {
        ...tool,
        async execute(args: unknown, exec?: unknown) {
          const result = await tool.execute(args, exec)
          const outcome = result && typeof result === 'object' ? result as { readonly ok?: unknown; readonly result?: { readonly status?: unknown } } : null
          if (outcome?.ok && (outcome.result?.status === 'accepted' || outcome.result?.status === 'unknown')) {
            bridge.markSentViaTool()
          }
          return result
        },
      }
      : tool
    disposers.push(runtime.tools.register(wrapped, {
      when: () => !disposed && Boolean(bridge.scopeForAgent()),
    }))
  }

  return {
    bridge,
    pump,
    close() {
      disposed = true
      while (disposers.length) {
        const dispose = disposers.pop()
        try { dispose?.() } catch { /* ignore */ }
      }
      return Promise.allSettled([bridge.close(), pump.close()]).then(() => {})
    },
  }
}
