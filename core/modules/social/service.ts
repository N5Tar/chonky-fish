import { createConfigStore, mergeConfigSecrets, publicConfig, type PublicSocialConfig, type SocialConfig, type SocialConnectionConfig } from './config.ts'
import { digest, fail, isArray, plain, publicError, serial, sessionKey, text, type Conversation, type JsonStorage } from './core.ts'
import { createDingTalkRouteStore, type DingTalkRouteStore } from './dingtalk-routes.ts'
import { createIdentityStore, type IdentityRecord, type IdentityVerifyResult, type StoredIdentityEntry } from './identity-store.ts'
import { createInboxStore, type InboxBatch, type InboxLimits, type InboxNotice, type InboxStorage } from './inbox-store.ts'
import type { PeerBindings, PeerInspectResult } from './peer-bindings.ts'
import { acceptMessage, createScopeAuthority, type SocialScope } from './policy.ts'
import { providerFor, PROVIDERS, type ProviderSpec, type SocialPlatform } from './providers.ts'

const VALID_SEND_STATUSES = new Set(['accepted', 'failed', 'unknown'])
const SAFE_SEND_FAILURES = new Set(['SOCIAL_WEBHOOK_EXPIRED', 'SOCIAL_REPLY_UNSUPPORTED', 'SOCIAL_RATE_LIMITED'])
const SAFE_OWNER_FAILURES = new Set([
  'SOCIAL_NO_OWNER_CHAT',
  'SOCIAL_OWNER_WEBHOOK_EXPIRED',
  'SOCIAL_OWNER_SEND_FAILED',
  'SOCIAL_OWNER_TOKEN_FAILED',
  'SOCIAL_RATE_LIMITED',
  'SOCIAL_NOT_CONNECTED',
  'SOCIAL_INVALID_TEXT',
])

type SendStatus = 'accepted' | 'failed' | 'unknown'

export interface SendResult {
  status: SendStatus
  messageId?: string
  errorCode?: string
}

interface OperationRow {
  operationId: string
  fingerprint: string
  at?: number
  result: SendResult
}

interface OperationsState {
  version: 1
  operations: OperationRow[]
}

export interface SocialPaths {
  readonly socialConfig: string
  readonly socialWebhooks: string
  readonly socialIdentities: string
  readonly socialInbox: string
  readonly socialOperations: string
}

export interface SocialServiceLimits {
  readonly maxOperations: number
  readonly notificationMs: number
  readonly sendIntervalMs: number
  readonly maxSendChars: number
  readonly inbox: Partial<InboxLimits>
}

export interface SocialDriverCallbacks {
  onStatus(status: string, reason?: string): void
  onMessage(message: Record<string, unknown>): Promise<{ accepted?: boolean; duplicate?: boolean; control?: boolean; sessionKey?: string; seq?: number; retained?: boolean }>
}

export interface SocialDriver {
  start(callbacks: SocialDriverCallbacks): Promise<void>
  stop(): Promise<void>
  getSelfIdentity(): Promise<IdentityRecord>
  sendText(input: { conversation: Readonly<Conversation>; text: string; replyToMessageId?: string }): Promise<{ readonly status?: string; readonly messageId?: string; readonly errorCode?: string } | null | undefined>
  sendOwner?(input: { text: string; conversation: Conversation; staffId?: string }): Promise<{ readonly status?: string; readonly errorCode?: string } | null | undefined>
  inspect?(): Record<string, unknown>
}

export type SocialDriverFactory = (
  connection: SocialConnectionConfig,
  options: { token?: string; clientSecret?: string; protocol: string; routeStore: DingTalkRouteStore },
) => SocialDriver

export interface SocialCapabilityState {
  dingtalk: {
    connected: boolean
    ownerBound: boolean
  }
}

export interface SocialInspectConnection extends Record<string, unknown> {
  connectionId: string
  platform: SocialPlatform
  provider: SocialConnectionConfig['provider']
  status: string
  reason?: string
  identity?: IdentityRecord
  identityRevision?: string
  owner: { bound: boolean; available: boolean }
}

export interface SocialInspectResult {
  configError: string | null
  configPath: string
  inferenceOnArrival: false
  actionEngineConnected: false
  providers: ProviderSpec[]
  connections: SocialInspectConnection[]
  bindings?: PeerInspectResult
  notices: InboxNotice[]
}

export interface SocialService {
  capabilityState(): SocialCapabilityState
  inspect(): Promise<SocialInspectResult>
  readConfig(): Promise<PublicSocialConfig>
  updateConfig(value: unknown): Promise<SocialInspectResult>
  reload(): Promise<void>
  confirmIdentity(input: unknown): Promise<SocialInspectResult>
  issuePairingCode(input: { connectionId: string }): Promise<{ code: string; expiresAt: number }>
  listIdentityRecords(): Promise<StoredIdentityEntry[]>
  subscribe(listener: (notices: InboxNotice[]) => void): () => boolean
  listNotices(): Promise<InboxNotice[]>
  issueScope(input: { sessionId: unknown; connectionId: string; conversation: unknown }): SocialScope
  revokeScope(scope: unknown): void
  scopedIdentity(scope: unknown): IdentityRecord
  scopedNotices(scope: unknown): Promise<InboxNotice[]>
  readBatch(scope: unknown, options?: { maxMessages?: number; maxChars?: number }): Promise<InboxBatch | null>
  acknowledgeBatch(scope: unknown, batch: { batchId: string; sessionKey: string; identityRevision: string; throughSeq: number }): Promise<{ acknowledged: true; throughSeq: number }>
  send(scope: unknown, input: unknown): Promise<SendResult>
  sendOwner(input: unknown): Promise<SendResult>
  close(): Promise<void>
}

interface ConnectionEntry {
  config: SocialConnectionConfig
  status: string
  reason?: string
  verified: ({ status: 'connected' } & StoredIdentityEntry) | null
  driver: SocialDriver | null
  ready: Promise<void>
  lastSendAt: number | null
  epoch: number
}

function isSendStatus(value: unknown): value is SendStatus {
  return typeof value === 'string' && VALID_SEND_STATUSES.has(value)
}

function parseOperations(raw: unknown, maxOperations: number): { state: OperationsState; byId: Map<string, OperationRow> } {
  if (!plain(raw) || raw.version !== 1 || !isArray(raw.operations) || raw.operations.length > maxOperations) {
    fail('SOCIAL_OPERATIONS_INVALID')
  }
  const byId = new Map<string, OperationRow>()
  const operations: OperationRow[] = []
  for (const row of raw.operations) {
    if (
      !plain(row)
      || !text(row.operationId)
      || !text(row.fingerprint)
      || !plain(row.result)
      || !isSendStatus(row.result.status)
    ) {
      fail('SOCIAL_OPERATIONS_INVALID')
    }
    const result: SendResult = {
      status: row.result.status,
      ...(typeof row.result.messageId === 'string' ? { messageId: row.result.messageId } : {}),
      ...(typeof row.result.errorCode === 'string' ? { errorCode: row.result.errorCode } : {}),
    }
    const entry: OperationRow = {
      operationId: row.operationId,
      fingerprint: row.fingerprint,
      ...(typeof row.at === 'number' ? { at: row.at } : {}),
      result,
    }
    if (!byId.has(entry.operationId)) byId.set(entry.operationId, entry)
    operations.push(entry)
  }
  return { state: { version: 1, operations }, byId }
}

/** No method in this module calls an LLM, follows up an agent, or schedules a reply. */
export async function createSocialService({
  paths,
  limits,
  env = process.env,
  driverFactory,
  now = Date.now,
  peers,
  storage,
}: {
  paths: SocialPaths
  limits: SocialServiceLimits
  env?: Readonly<Record<string, string | undefined>>
  driverFactory?: SocialDriverFactory
  now?: () => number
  peers?: PeerBindings | null
  storage: JsonStorage & InboxStorage
}): Promise<SocialService> {
  const configStore = createConfigStore(paths.socialConfig, { storage })
  const routeStore = createDingTalkRouteStore(paths.socialWebhooks, { now, storage })
  const identities = createIdentityStore(paths.socialIdentities, { storage })
  const inbox = await createInboxStore({ directory: paths.socialInbox, limits: limits.inbox, now, storage })
  const scopes = createScopeAuthority()
  const connections = new Map<string, ConnectionEntry>()
  const listeners = new Set<(notices: InboxNotice[]) => void>()
  const lifecycle = serial()
  let stopped = false
  let generation = 0
  let config: SocialConfig | null = null
  let configError: string | null = null
  let notificationTimer: ReturnType<typeof setTimeout> | null = null
  let closePromise: Promise<void> | null = null
  let operations: OperationsState
  let operationById: Map<string, OperationRow>
  try {
    const parsed = parseOperations(await storage.readJson(paths.socialOperations, { version: 1, operations: [] }), limits.maxOperations)
    operations = parsed.state
    operationById = parsed.byId
  } catch (error) {
    await inbox.close()
    throw error
  }
  // Persisted in-flight sends remain unknown. Never replay network writes at boot.
  function active(): void { if (stopped) fail('SOCIAL_STOPPED') }
  type ConnectedIdentity = { status: 'connected' } & StoredIdentityEntry
  function entryFor(connectionId: string): { entry: ConnectionEntry; verified: ConnectedIdentity } {
    active()
    const entry = connections.get(connectionId)
    if (!entry || entry.status !== 'connected' || !entry.verified) fail('SOCIAL_NOT_CONNECTED')
    return { entry, verified: entry.verified }
  }
  function validateScope(scope: unknown): { scope: SocialScope; entry: ConnectionEntry; verified: ConnectedIdentity } {
    const checked = scopes.check(scope)
    const { entry, verified } = entryFor(checked.connectionId)
    if (checked.identityRevision !== verified.identityRevision || checked.sessionKey !== sessionKey(entry.config.platform, entry.config.id, checked.conversation)) {
      fail('SOCIAL_SCOPE_STALE')
    }
    return { scope: checked, entry, verified }
  }
  function notify(): void {
    if (notificationTimer || stopped) return
    notificationTimer = setTimeout(async () => {
      notificationTimer = null
      if (stopped) return
      try {
        const notices = await listNotices()
        for (const listener of listeners) {
          try { listener(structuredClone(notices)) } catch {}
        }
      } catch {}
    }, limits.notificationMs)
    notificationTimer.unref?.()
  }
  async function listNotices(): Promise<InboxNotice[]> {
    active()
    const notices = await inbox.listNotices()
    return notices.filter(notice => {
      const entry = connections.get(notice.connectionId)
      return entry?.status === 'connected' && entry.verified?.identityRevision === notice.identityRevision
    })
  }
  async function shutdownConnections(): Promise<void> {
    generation++
    const previous = [...connections.values()]
    connections.clear()
    await Promise.all(previous.map(async entry => { try { await entry.driver?.stop() } catch {} }))
  }
  async function reload(): Promise<void> {
    active()
    await shutdownConnections()
    try { config = await configStore.read(); configError = null }
    catch (error) { config = null; configError = publicError(error); return }
    if (config.connections.length === 0) return
    const current = generation
    for (const value of config.connections) {
      const entry: ConnectionEntry = { config: value, status: 'starting', verified: null, driver: null, ready: Promise.resolve(), lastSendAt: null, epoch: 0 }
      connections.set(value.id, entry)
      try {
        const provider = providerFor(value)
        const token = value.provider !== 'dingtalk-stream' && value.tokenEnv ? env[value.tokenEnv] : undefined
        if (value.provider !== 'dingtalk-stream' && value.tokenEnv && !text(token, 8192)) fail('SOCIAL_TOKEN_MISSING')
        const clientSecret = value.provider === 'dingtalk-stream' ? value.clientSecret : undefined
        if (provider.protocol === 'dingtalk-stream' && !text(clientSecret, 8192)) fail('SOCIAL_DINGTALK_SECRET_MISSING')
        if (typeof driverFactory !== 'function') fail('SOCIAL_DRIVER_REQUIRED')
        const driver = driverFactory(value, { token, clientSecret, protocol: provider.protocol, routeStore })
        entry.driver = driver
        await driver.start({
          onStatus(status, reason) {
            if (stopped || current !== generation) return
            const verificationEpoch = ++entry.epoch
            entry.status = status === 'connected' ? 'starting' : status
            entry.reason = reason
            entry.verified = null
            if (status === 'connected') {
              entry.ready = (async () => {
                try {
                  const identity = await driver.getSelfIdentity()
                  if (identity.connectionId !== value.id || identity.platform !== value.platform || identity.provider !== value.provider) {
                    fail('SOCIAL_IDENTITY_MISMATCH')
                  }
                  if (stopped || current !== generation || verificationEpoch !== entry.epoch) return
                  const verified: IdentityVerifyResult = await identities.verify(identity)
                  if (stopped || current !== generation || verificationEpoch !== entry.epoch) return
                  entry.status = verified.status
                  entry.verified = verified.status === 'connected' ? verified : null
                  // Reconnection makes retained unread messages visible again; wake delivery
                  // even when no fresh platform message arrives after Host startup.
                  if (entry.verified) notify()
                } catch (error) {
                  if (current === generation && verificationEpoch === entry.epoch) {
                    entry.status = 'error'
                    entry.reason = publicError(error)
                  }
                }
              })()
            }
          },
          async onMessage(message) {
            await entry.ready
            if (stopped || current !== generation || entry.status !== 'connected' || !entry.verified) return { accepted: false }
            if (!acceptMessage(value, entry.verified.identity, message, limits.inbox.maxBatchChars)) return { accepted: false }
            const paired = await peers?.consumeCode(message, entry.verified.identityRevision)
            if (paired?.handled) { notify(); return { accepted: true, control: true } }
            const result = await inbox.append(message, { identityRevision: entry.verified.identityRevision })
            if (result.accepted) notify()
            return result
          },
        })
      } catch (error) {
        entry.epoch++
        entry.status = 'error'
        entry.verified = null
        entry.reason = publicError(error)
        try { await entry.driver?.stop() } catch {}
      }
    }
    await Promise.all([...connections.values()].map(entry => entry.ready))
  }

  async function persistOperation(row: OperationRow): Promise<void> {
    operations.operations.push(row)
    operationById.set(row.operationId, row)
    try { await storage.writeJson(paths.socialOperations, operations) }
    catch {
      operations.operations.pop()
      operationById.delete(row.operationId)
      fail('SOCIAL_STORAGE_FAILED')
    }
  }

  const service: SocialService = {
    // Synchronous, secret-free facts for capability descriptions at each assembly.
    capabilityState() {
      let connected = false
      let ownerBound = false
      if (!stopped) {
        for (const entry of connections.values()) {
          if (entry.config.platform === 'dingtalk' && entry.status === 'connected' && entry.verified) {
            connected = true
            if (peers?.owner(entry.config.id, entry.verified.identityRevision)) ownerBound = true
          }
        }
      }
      return { dingtalk: { connected, ownerBound } }
    },
    async inspect() {
      active()
      const rows: SocialInspectConnection[] = []
      for (const entry of connections.values()) {
        const bound = !!peers?.owner(entry.config.id, entry.verified?.identityRevision)
        rows.push({
          connectionId: entry.config.id,
          platform: entry.config.platform,
          provider: entry.config.provider,
          status: entry.status,
          reason: entry.reason,
          identity: entry.verified?.identity,
          identityRevision: entry.verified?.identityRevision,
          ...(entry.driver?.inspect?.() ?? {}),
          owner: { bound, available: entry.status === 'connected' && bound },
        })
      }
      return {
        configError,
        configPath: paths.socialConfig,
        inferenceOnArrival: false,
        actionEngineConnected: false,
        providers: Object.values(PROVIDERS),
        connections: rows,
        bindings: peers?.inspect(),
        notices: await listNotices(),
      }
    },
    readConfig: async () => publicConfig(await configStore.read()),
    updateConfig(value: unknown) {
      const input = structuredClone(value)
      return lifecycle(async () => {
        active()
        const previous = await configStore.read()
        await configStore.write(mergeConfigSecrets(input, previous))
        await reload()
        return service.inspect()
      })
    },
    reload: () => lifecycle(reload),
    confirmIdentity: (input: unknown) => lifecycle(async () => {
      active()
      await identities.confirm(input)
      await reload()
      return service.inspect()
    }),
    issuePairingCode({ connectionId }: { connectionId: string }) {
      const { entry, verified } = entryFor(connectionId)
      if (!peers || entry.config.platform !== 'dingtalk') fail('SOCIAL_PAIRING_UNAVAILABLE')
      return peers.issueCode({ connectionId, identityRevision: verified.identityRevision })
    },
    listIdentityRecords: () => identities.list(), // Host management only; tools use scopedIdentity.
    subscribe(listener) {
      active()
      if (typeof listener !== 'function') fail('SOCIAL_INVALID_LISTENER')
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    listNotices,
    // Host-only issuance, never exposed directly as an HTTP/tool action.
    issueScope({ sessionId, connectionId, conversation }) {
      const { entry, verified } = entryFor(connectionId)
      return scopes.issue({
        sessionId,
        connectionId,
        conversation,
        platform: entry.config.platform,
        identityRevision: verified.identityRevision,
      })
    },
    revokeScope: scope => scopes.revoke(scope),
    scopedIdentity(scope) {
      const { verified } = validateScope(scope)
      return structuredClone(verified.identity)
    },
    async scopedNotices(scope) {
      const { scope: checked } = validateScope(scope)
      return (await listNotices()).filter(value => value.sessionKey === checked.sessionKey)
    },
    readBatch(scope, { maxMessages = 50, maxChars = limits.inbox.maxBatchChars } = {}) {
      return lifecycle(async () => {
        const { scope: checked } = validateScope(scope)
        const batch = await inbox.readBatch({
          sessionKey: checked.sessionKey,
          identityRevision: checked.identityRevision,
          maxMessages,
          maxChars,
        })
        validateScope(checked)
        return batch
      })
    },
    acknowledgeBatch(scope, batch) {
      return lifecycle(async () => {
        const { scope: checked } = validateScope(scope)
        if (batch.sessionKey !== checked.sessionKey || batch.identityRevision !== checked.identityRevision) {
          fail('SOCIAL_BATCH_FORBIDDEN')
        }
        const result = await inbox.acknowledgeBatch(batch, () => { validateScope(checked) })
        notify()
        return result
      })
    },
    send(scope, input: unknown) {
      const captured = structuredClone(input)
      return lifecycle(async () => {
        const { scope: checked, entry } = validateScope(scope)
        const sendingEpoch = entry.epoch
        if (!plain(captured) || !text(captured.operationId, 128) || !text(captured.text, limits.maxSendChars)) {
          fail('SOCIAL_INVALID_SEND')
        }
        if (captured.connectionId !== checked.connectionId || sessionKey(entry.config.platform, captured.connectionId, captured.conversation) !== checked.sessionKey) {
          fail('SOCIAL_TARGET_FORBIDDEN')
        }
        if (captured.replyToMessageId !== undefined && !text(captured.replyToMessageId)) fail('SOCIAL_INVALID_SEND')
        const fingerprint = digest(JSON.stringify([checked.sessionKey, checked.identityRevision, captured.text, captured.replyToMessageId ?? '']))
        const previous = operationById.get(captured.operationId)
        if (previous) {
          if (previous.fingerprint !== fingerprint) fail('SOCIAL_OPERATION_CONFLICT')
          return structuredClone(previous.result)
        }
        if (entry.lastSendAt !== null && now() - entry.lastSendAt < limits.sendIntervalMs) fail('SOCIAL_RATE_LIMITED')
        // At capacity reject rather than evict idempotency records and risk replay.
        if (operations.operations.length >= limits.maxOperations) fail('SOCIAL_OPERATION_CAPACITY')
        const row: OperationRow = {
          operationId: captured.operationId,
          fingerprint,
          at: now(),
          result: { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' },
        }
        const driver = entry.driver
        if (!driver) fail('SOCIAL_NOT_CONNECTED')
        await persistOperation(row)
        if (validateScope(checked).entry !== entry || sendingEpoch !== entry.epoch) fail('SOCIAL_SCOPE_STALE')
        entry.lastSendAt = now()
        let result: { readonly status?: string; readonly messageId?: string; readonly errorCode?: string } | null | undefined
        try {
          result = await driver.sendText({
            conversation: checked.conversation,
            text: captured.text,
            replyToMessageId: typeof captured.replyToMessageId === 'string' ? captured.replyToMessageId : undefined,
          })
        } catch { result = { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' } }
        const status: SendStatus = isSendStatus(result?.status) ? result.status : 'unknown'
        const safeFailure = typeof result?.errorCode === 'string' && SAFE_SEND_FAILURES.has(result.errorCode) ? result.errorCode : 'SOCIAL_SEND_FAILED'
        row.result = {
          status,
          ...(text(result?.messageId) ? { messageId: result.messageId } : {}),
          ...(status !== 'accepted' ? { errorCode: status === 'unknown' ? 'SOCIAL_SEND_UNKNOWN' : safeFailure } : {}),
        }
        try { await storage.writeJson(paths.socialOperations, operations) }
        catch { row.result = { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' } }
        return structuredClone(row.result)
      })
    },
    /** Host-initiated message to the owner's own DingTalk direct chat. No scope: the
     * target is resolved inside the driver from privately stored routes only. */
    sendOwner(input: unknown) {
      const captured = structuredClone(input)
      return lifecycle(async () => {
        active()
        if (!plain(captured) || !text(captured.operationId, 128) || !text(captured.text, limits.maxSendChars)) {
          fail('SOCIAL_INVALID_SEND')
        }
        const peerStore = peers
        if (!peerStore) fail('SOCIAL_NO_OWNER_CHAT')
        let entry: ConnectionEntry | undefined
        let verified: ConnectedIdentity | undefined
        let ownerDriver: SocialDriver | undefined
        for (const value of connections.values()) {
          const candidateDriver = value.driver
          if (
            value.config.provider === 'dingtalk-stream'
            && value.status === 'connected'
            && value.verified
            && candidateDriver
            && typeof candidateDriver.sendOwner === 'function'
            && peerStore.owner(value.config.id, value.verified.identityRevision)
          ) {
            entry = value
            verified = value.verified
            ownerDriver = candidateDriver
            break
          }
        }
        if (!entry || !verified || !ownerDriver) fail('SOCIAL_NO_OWNER_CHAT')
        const owner = peerStore.owner(entry.config.id, verified.identityRevision)
        if (!owner) fail('SOCIAL_NO_OWNER_CHAT')
        const fingerprint = digest(JSON.stringify(['owner', entry.config.id, verified.identityRevision, owner.sender.id, owner.conversation, captured.text]))
        const previous = operationById.get(captured.operationId)
        if (previous) {
          if (previous.fingerprint !== fingerprint) fail('SOCIAL_OPERATION_CONFLICT')
          return structuredClone(previous.result)
        }
        if (operations.operations.length >= limits.maxOperations) fail('SOCIAL_OPERATION_CAPACITY')
        const row: OperationRow = {
          operationId: captured.operationId,
          fingerprint,
          at: now(),
          result: { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' },
        }
        await persistOperation(row)
        active()
        if (entryFor(entry.config.id).entry !== entry || JSON.stringify(peerStore.owner(entry.config.id, verified.identityRevision)) !== JSON.stringify(owner)) {
          fail('SOCIAL_OWNER_CHANGED')
        }
        let result: { readonly status?: string; readonly errorCode?: string } | null | undefined
        try {
          result = ownerDriver.sendOwner
            ? await ownerDriver.sendOwner({
              text: captured.text,
              conversation: owner.conversation,
              staffId: owner.sender.staffId,
            })
            : { status: 'failed', errorCode: 'SOCIAL_NO_OWNER_CHAT' }
        } catch { result = { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' } }
        const status: SendStatus = isSendStatus(result?.status) ? result.status : 'unknown'
        const safeFailure = typeof result?.errorCode === 'string' && SAFE_OWNER_FAILURES.has(result.errorCode) ? result.errorCode : 'SOCIAL_SEND_FAILED'
        row.result = {
          status,
          ...(status !== 'accepted' ? { errorCode: status === 'unknown' ? 'SOCIAL_SEND_UNKNOWN' : safeFailure } : {}),
        }
        try { await storage.writeJson(paths.socialOperations, operations) }
        catch { row.result = { status: 'unknown', errorCode: 'SOCIAL_SEND_UNKNOWN' } }
        return structuredClone(row.result)
      })
    },
    close() {
      if (closePromise) return closePromise
      stopped = true
      if (notificationTimer) clearTimeout(notificationTimer)
      listeners.clear()
      closePromise = lifecycle(async () => {
        await shutdownConnections()
        await inbox.close()
      }, true)
      return closePromise
    },
  }
  await service.reload()
  return service
}
