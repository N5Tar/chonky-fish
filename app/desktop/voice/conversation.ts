/**
 * 桌面会话语音适配：
 * 把桌宠会话契约 { getSessionId, getEpoch, getMessages, isRunning, onChange, send }
 * 适配为 core/modules/voice/service.ts 的 conversation 端口。
 *
 * 关键不变量：
 * - conversationRef.bindingRevision 绑定 chat.getEpoch()，reset/切会话立即失效。
 * - follow() 建立基线，绝不回放历史消息。
 * - 仅播报本通话内新触发且已定稿（streaming !== true）、附合法 sourceRef:{sessionId,seq} 的可见回复。
 * - 通话中用户打字也会纳入本通话并自动播报新回复，同时压制旧回复播报。
 * - 近端打断只调用 foreground.interrupt（停止当前生成轮次），不取消外部任务。
 */

export interface DesktopConversationRef {
  readonly runtimeId: string
  readonly conversationId: string
  readonly bindingRevision: string
}

export interface DesktopChatSourceRef {
  readonly sessionId: string
  readonly seq: number
}

export interface DesktopChatMessage {
  readonly id?: string
  readonly role?: string
  readonly text?: string
  readonly streaming?: boolean
  readonly sourceRef?: DesktopChatSourceRef | null
}

export interface DesktopVoiceChatPort {
  getSessionId(): string
  getEpoch(): string | number
  getMessages(): readonly DesktopChatMessage[]
  isRunning(): boolean
  onChange(listener: () => void): (() => void) | void
  send(text: string): Promise<unknown> | unknown
}

export interface ForegroundExpectedTurn {
  readonly conversationTurnId: string
  readonly responseId: string
  readonly stepId: string
}

export interface ForegroundInspectResult {
  readonly available?: boolean
  readonly valid?: boolean
  readonly running?: boolean
  readonly reason?: string
  readonly expected?: ForegroundExpectedTurn
}

export interface ForegroundInterruptResult {
  readonly status?: string
  readonly reason?: string
  readonly interruptionId?: string
}

export interface DesktopForegroundPort {
  inspect?(ref: DesktopConversationRef): Promise<ForegroundInspectResult>
  interrupt?(request: {
    readonly conversationRef: DesktopConversationRef
    readonly interruptionId: string
    readonly expected: ForegroundExpectedTurn
    readonly acceptedInputId: string
    readonly acceptedSubmissionId: string
  }): Promise<ForegroundInterruptResult>
}

export interface VoiceSourceOperation {
  readonly signal?: AbortSignal
  readonly operationId?: string
}

export interface CreateDesktopConversationOptions {
  readonly chat?: DesktopVoiceChatPort | null
  readonly foreground?: DesktopForegroundPort | null
  readonly registerVoiceSource?: (payload: {
    readonly conversationRef: DesktopConversationRef
    readonly inputId: string | undefined
    readonly submissionId: string
    readonly text: string
    readonly operation?: VoiceSourceOperation
  }) => Promise<{ readonly registered?: boolean } | null | undefined>
  readonly releaseVoiceSource?: (payload: {
    readonly conversationRef: DesktopConversationRef
    readonly submissionId: string
  }) => Promise<unknown>
}

export interface ConversationBatchEvent {
  readonly type: string
  readonly [key: string]: unknown
}

export interface ConversationBatch {
  readonly streamGeneration: string
  readonly cursor: string
  readonly reset: boolean
  readonly events: ConversationBatchEvent[]
}

interface TurnState {
  readonly id: string
  readonly inputIds: string[]
  readonly submissionIds: string[]
  replied: boolean
}

interface FollowRecord {
  readonly ref: DesktopConversationRef
  readonly onBatch?: (batch: ConversationBatch) => void
  readonly streamGeneration: string
  cursor: number
  turnSeq: number
  readonly seenMessageIds: Set<string>
  readonly seenSourceSeqs: Set<number>
  readonly pendingVoiceTexts: string[]
  readonly pendingReplies: DesktopChatMessage[]
  currentTurn: TurnState | null
  submittingCount: number
  closed: boolean
  unsubscribe: (() => void) | void
  dispose(): void
}

interface ScopeEntry {
  readonly ref: DesktopConversationRef
  record: FollowRecord | null
}

interface PreparedSubmission {
  readonly inputId: string | undefined
  readonly submissionId: string
  readonly conversationRef: DesktopConversationRef
  readonly scopeId: string
  readonly text: string
  accepted: boolean
  sourceRegistered: boolean
  sourceReleased: boolean
  readonly foregroundState: ForegroundInspectResult | null
  readonly foregroundExpected: ForegroundExpectedTurn | null
}

interface RejectedSubmission {
  readonly scopeId: string
  readonly code: string
}

export interface DesktopConversationPort {
  inspect(ref: DesktopConversationRef): Promise<{ available: boolean; valid: boolean; running?: boolean; reason?: string }>
  retain(ref: DesktopConversationRef, options?: { readonly scopeId?: string }): Promise<void>
  release(ref: DesktopConversationRef, options?: { readonly scopeId?: string }): Promise<void>
  prepareSubmission(options?: {
    readonly inputId?: string
    readonly conversationRef?: DesktopConversationRef
    readonly text?: string
    readonly operation?: VoiceSourceOperation
    readonly scopeId?: string
  }): Promise<{ submissionId: string }>
  abandonSubmission(options?: {
    readonly submissionId?: string
    readonly conversationRef?: DesktopConversationRef
    readonly scopeId?: string
  }): Promise<boolean>
  submit(options?: {
    readonly inputId?: string
    readonly submissionId?: string
    readonly conversationRef?: DesktopConversationRef
    readonly text?: string
    readonly operation?: VoiceSourceOperation
    readonly scopeId?: string
  }): Promise<
    | { accepted: true; evidence: 'prompt-receipt'; foreground: ForegroundInterruptResult }
    | { accepted: false; rejected: boolean; outcome: string; code: string; message?: string }
  >
  inspectAdmission(options?: { readonly submissionId?: string; readonly scopeId?: string }): Promise<
    | { status: 'accepted'; accepted: true; evidence: 'prompt-receipt' }
    | { status: 'rejected'; outcome: 'not_applied'; code: string }
    | { status: 'unknown'; outcome: 'unknown' }
  >
  follow(ref: DesktopConversationRef, options?: {
    readonly onBatch?: (batch: ConversationBatch) => void
    readonly signal?: AbortSignal
    readonly scopeId?: string
  }): Promise<() => void>
  dispose(): Promise<void>
}

const refKey = (ref: DesktopConversationRef | null | undefined): string =>
  `${ref?.runtimeId}\0${ref?.conversationId}\0${ref?.bindingRevision}`
const makeId = (prefix: string): string =>
  `${prefix}-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`}`
const codedError = (message: string, code: string): Error =>
  Object.assign(new Error(message), { code, outcome: 'not_applied' })

function readErrorMeta(error: unknown): { code?: string; outcome?: string; message?: string } {
  if (!error || typeof error !== 'object') return {}
  return {
    code: 'code' in error && typeof error.code === 'string' ? error.code : undefined,
    outcome: 'outcome' in error && typeof error.outcome === 'string' ? error.outcome : undefined,
    message: 'message' in error && typeof error.message === 'string' ? error.message : undefined,
  }
}

function validSourceRef(
  msg: DesktopChatMessage | null | undefined,
  sessionId: string,
): msg is DesktopChatMessage & { readonly sourceRef: DesktopChatSourceRef } {
  const ref = msg?.sourceRef
  return Boolean(
    ref
    && typeof ref === 'object'
    && ref.sessionId === sessionId
    && Number.isSafeInteger(ref.seq)
    && ref.seq >= 0,
  )
}

function isCompleteChat(chat: unknown): chat is DesktopVoiceChatPort {
  return chat !== null && typeof chat === 'object'
    && 'getSessionId' in chat && typeof chat.getSessionId === 'function'
    && 'getEpoch' in chat && typeof chat.getEpoch === 'function'
    && 'getMessages' in chat && typeof chat.getMessages === 'function'
    && 'isRunning' in chat && typeof chat.isRunning === 'function'
    && 'onChange' in chat && typeof chat.onChange === 'function'
    && 'send' in chat && typeof chat.send === 'function'
}

export function createDesktopConversation({
  chat,
  foreground,
  registerVoiceSource,
  releaseVoiceSource,
}: CreateDesktopConversationOptions = {}): DesktopConversationPort {
  if (!isCompleteChat(chat)) {
    throw new TypeError('Desktop chat contract is incomplete')
  }
  if (typeof registerVoiceSource !== 'function' || typeof releaseVoiceSource !== 'function') {
    throw new TypeError('Voice source registration and release are required')
  }
  const activeChat = chat
  const registerSource = registerVoiceSource
  const releaseSource = releaseVoiceSource

  const scopes = new Map<string, ScopeEntry>()
  const prepared = new Map<string, PreparedSubmission>()
  const rejections = new Map<string, RejectedSubmission>()
  let disposed = false

  function isCurrentRef(ref: DesktopConversationRef | null | undefined): ref is DesktopConversationRef {
    if (disposed || !ref) return false
    return ref.conversationId === activeChat.getSessionId() && ref.bindingRevision === String(activeChat.getEpoch())
  }

  function removePendingVoiceText(record: FollowRecord, text: string): void {
    const idx = record.pendingVoiceTexts.indexOf(text.trim())
    if (idx >= 0) record.pendingVoiceTexts.splice(idx, 1)
  }

  async function releaseSourceOnce(item: PreparedSubmission): Promise<void> {
    if (!item.sourceRegistered || item.sourceReleased) return
    item.sourceReleased = true
    try { await releaseSource({ conversationRef: item.conversationRef, submissionId: item.submissionId }) } catch {}
  }

  function emit(record: FollowRecord, events: ConversationBatchEvent[], reset = false): void {
    if (record.closed || (!reset && !events.length)) return
    const batch: ConversationBatch = {
      streamGeneration: record.streamGeneration,
      cursor: String(record.cursor),
      reset,
      events,
    }
    try { record.onBatch?.(batch) } catch {}
  }

  function emitReply(
    record: FollowRecord,
    turn: TurnState,
    msg: DesktopChatMessage & { readonly sourceRef: DesktopChatSourceRef },
  ): ConversationBatchEvent {
    const seq = msg.sourceRef.seq
    record.cursor = Math.max(record.cursor, seq + 1)
    const replyId = `${turn.id}:message:${seq}`
    return {
      type: 'reply.message',
      replyId,
      conversationTurnId: turn.id,
      responseId: `${turn.id}:response:1`,
      stepId: `${turn.id}:step:1`,
      inputIds: [...turn.inputIds],
      submissionIds: [...turn.submissionIds],
      origin: 'local',
      text: msg.text,
      source: { sessionId: msg.sourceRef.sessionId, seq },
      // service.js 用 truthy 检查 surfaceRevision，seq === 0 时必须偏移 +1。
      surfaceRevision: seq + 1,
    }
  }

  function flushMessages(record: FollowRecord): void {
    if (record.closed) return
    if (!isCurrentRef(record.ref)) {
      emit(record, [{ type: 'stream.reset', reason: 'session-epoch-changed', baselineCursor: String(record.cursor) }], true)
      record.currentTurn = null
      record.pendingReplies.length = 0
      return
    }
    const rawMessages = activeChat.getMessages()
    const messages = Array.isArray(rawMessages) ? rawMessages : []
    const events: ConversationBatchEvent[] = []
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue
      const msgId = typeof msg.id === 'string' && msg.id ? msg.id : null
      if (msg.role === 'user') {
        if (msgId && record.seenMessageIds.has(msgId)) continue
        if (msgId) record.seenMessageIds.add(msgId)
        const text = typeof msg.text === 'string' ? msg.text.trim() : ''
        if (!text) continue
        // 若与刚提交的语音文本匹配，则归入语音输入，不重复创建 typed 轮次。
        const echoIndex = record.pendingVoiceTexts.indexOf(text)
        if (echoIndex >= 0) {
          record.pendingVoiceTexts.splice(echoIndex, 1)
          continue
        }
        // 通话内用户主动打字：新建 local 轮次并允许自动播报其回复。
        const submissionId = makeId('typed')
        const turnId = `${record.ref.runtimeId}:${record.ref.conversationId}:turn:${++record.turnSeq}`
        const turn: TurnState = { id: turnId, inputIds: [], submissionIds: [submissionId], replied: false }
        record.currentTurn = turn
        record.pendingReplies.length = 0
        events.push(
          { type: 'turn.started', conversationTurnId: turnId },
          { type: 'input.accepted', submissionId, evidence: 'session-message', origin: 'local' },
          { type: 'input.consumed', inputId: null, submissionId, messageId: msgId || submissionId, conversationTurnId: turnId, stepId: `${turnId}:step:1`, origin: 'local', inputSource: 'typed' },
        )
        continue
      }
      if (msg.role !== 'fish' || msg.streaming === true) continue
      const text = typeof msg.text === 'string' ? msg.text.trim() : ''
      if (!text || !validSourceRef(msg, record.ref.conversationId)) continue
      const seq = msg.sourceRef.seq
      if (record.seenSourceSeqs.has(seq) || (msgId && record.seenMessageIds.has(msgId))) continue
      record.seenSourceSeqs.add(seq)
      if (msgId) record.seenMessageIds.add(msgId)
      if (record.submittingCount > 0) {
        record.pendingReplies.push(msg)
        continue
      }
      if (!record.currentTurn) continue
      record.currentTurn.replied = true
      events.push(emitReply(record, record.currentTurn, msg))
    }
    if (!activeChat.isRunning() && record.currentTurn?.replied) {
      events.push({ type: 'turn.ended', conversationTurnId: record.currentTurn.id, outcome: 'completed' })
      record.currentTurn = null
    }
    emit(record, events)
  }

  function findRecordForScope(scopeId: string, ref: DesktopConversationRef): FollowRecord | null {
    const scope = scopes.get(scopeId)
    if (!scope || refKey(scope.ref) !== refKey(ref)) return null
    return scope.record
  }

  async function interruptIfRunning(
    item: PreparedSubmission,
    conversationRef: DesktopConversationRef,
  ): Promise<ForegroundInterruptResult> {
    if (!item.foregroundExpected || typeof foreground?.interrupt !== 'function') {
      return { status: 'unavailable', reason: item.foregroundState?.reason || 'not-running' }
    }
    const interruptionId = `voice-interruption:${item.submissionId}`
    try {
      return await foreground.interrupt({
        conversationRef,
        interruptionId,
        expected: item.foregroundExpected,
        acceptedInputId: item.inputId || item.submissionId,
        acceptedSubmissionId: item.submissionId,
      })
    } catch {
      return { status: 'outcome-unknown', reason: 'foreground-control-failed', interruptionId }
    }
  }

  return {
    async inspect(ref) {
      if (!isCurrentRef(ref)) return { available: false, valid: false, reason: 'VOICE_TARGET_STALE' }
      return { available: true, valid: true, running: Boolean(activeChat.isRunning()) }
    },
    async retain(ref, { scopeId } = {}) {
      if (!scopeId || typeof scopeId !== 'string') throw codedError('Voice scopeId is required', 'VOICE_SCOPE_REQUIRED')
      if (!isCurrentRef(ref)) throw codedError('Voice target is stale', 'VOICE_TARGET_STALE')
      scopes.get(scopeId)?.record?.dispose()
      scopes.set(scopeId, { ref: { ...ref }, record: null })
    },
    async release(_ref, { scopeId } = {}) {
      if (!scopeId) return
      const scope = scopes.get(scopeId)
      if (!scope) return
      scope.record?.dispose()
      scopes.delete(scopeId)
      for (const [subId, item] of prepared) {
        if (item.scopeId === scopeId) {
          prepared.delete(subId)
          await releaseSourceOnce(item)
        }
      }
      for (const [subId, item] of rejections) {
        if (item.scopeId === scopeId) rejections.delete(subId)
      }
    },
    async prepareSubmission({ inputId, conversationRef, text = '', operation, scopeId } = {}) {
      if (operation?.signal?.aborted) throw codedError('Voice submission cancelled', 'VOICE_PREPARE_CANCELLED')
      if (!scopeId || !isCurrentRef(conversationRef) || !scopes.has(scopeId)) {
        throw codedError('Voice target changed before submission', 'VOICE_TARGET_STALE')
      }
      const submissionId = makeId('dt-sub')
      let foregroundState: ForegroundInspectResult | null = null
      try {
        if (typeof foreground?.inspect === 'function' && activeChat.isRunning()) {
          foregroundState = await foreground.inspect(conversationRef)
        }
      } catch {
        foregroundState = { available: false, reason: 'foreground-inspection-failed' }
      }
      if (operation?.signal?.aborted || disposed || !scopes.has(scopeId) || !isCurrentRef(conversationRef)) {
        throw codedError(
          'Voice target changed before source registration',
          operation?.signal?.aborted ? 'VOICE_PREPARE_CANCELLED' : 'VOICE_TARGET_STALE',
        )
      }
      const item: PreparedSubmission = {
        inputId,
        submissionId,
        conversationRef: { ...conversationRef },
        scopeId,
        text,
        accepted: false,
        sourceRegistered: false,
        sourceReleased: false,
        foregroundState,
        foregroundExpected: foregroundState?.available === true && foregroundState.expected ? foregroundState.expected : null,
      }
      prepared.set(submissionId, item)
      try {
        const result = await registerSource({ conversationRef, inputId, submissionId, text, operation })
        if (result?.registered !== true) {
          throw codedError('Voice source registration was not confirmed', 'VOICE_SOURCE_REGISTRATION_FAILED')
        }
        item.sourceRegistered = true
        if (operation?.signal?.aborted || disposed || !scopes.has(scopeId) || !isCurrentRef(conversationRef)) {
          throw codedError(
            'Voice source registration cancelled',
            operation?.signal?.aborted ? 'VOICE_PREPARE_CANCELLED' : 'VOICE_TARGET_STALE',
          )
        }
      } catch (error: unknown) {
        prepared.delete(submissionId)
        await releaseSourceOnce(item)
        if (error instanceof Error && Object.isExtensible(error)) {
          throw Object.assign(error, { outcome: 'not_applied' })
        }
        const meta = readErrorMeta(error)
        throw codedError(meta.message || String(error), meta.code || 'VOICE_SOURCE_REGISTRATION_FAILED')
      }
      return { submissionId }
    },
    async abandonSubmission({ submissionId, scopeId } = {}) {
      if (!submissionId) return false
      const item = prepared.get(submissionId)
      if (!item || item.scopeId !== scopeId || item.accepted) return false
      prepared.delete(submissionId)
      await releaseSourceOnce(item)
      return true
    },
    async submit({ inputId, submissionId, conversationRef, text = '', operation, scopeId } = {}) {
      const item = submissionId ? prepared.get(submissionId) : undefined
      if (!submissionId || !scopeId || !item || item.scopeId !== scopeId || !isCurrentRef(conversationRef)) {
        return { accepted: false, rejected: true, outcome: 'not_applied', code: 'VOICE_TARGET_STALE' }
      }
      const record = findRecordForScope(scopeId, conversationRef)
      if (!record || record.closed) {
        prepared.delete(submissionId)
        await releaseSourceOnce(item)
        return { accepted: false, rejected: true, outcome: 'not_applied', code: 'VOICE_TARGET_STALE' }
      }
      record.submittingCount += 1
      record.pendingVoiceTexts.push(text.trim())
      record.pendingReplies.length = 0
      let sendStarted = false
      try {
        // 先打断正在生成的旧轮次（如用户插话），但不取消外部任务。
        const fg = await interruptIfRunning(item, conversationRef)
        // interruptIfRunning 可能挂起：发送前复查 disposed、取消、scope、目标与 record。
        if (
          disposed
          || operation?.signal?.aborted
          || prepared.get(submissionId) !== item
          || !scopes.has(scopeId)
          || !isCurrentRef(conversationRef)
          || record.closed
          || findRecordForScope(scopeId, conversationRef) !== record
        ) {
          record.submittingCount = Math.max(0, record.submittingCount - 1)
          removePendingVoiceText(record, text)
          if (record.submittingCount === 0) record.pendingReplies.length = 0
          prepared.delete(submissionId)
          await releaseSourceOnce(item)
          const code = operation?.signal?.aborted ? 'VOICE_SUBMIT_CANCELLED' : 'VOICE_TARGET_STALE'
          return { accepted: false, rejected: true, outcome: 'not_applied', code }
        }
        sendStarted = true
        await activeChat.send(text)
        item.accepted = true
        prepared.delete(submissionId)
        // 已被会话受理后立即释放来源登记，避免登记表只增不减达到上限。
        void releaseSourceOnce(item)
        record.submittingCount = Math.max(0, record.submittingCount - 1)
        if (!record.closed && isCurrentRef(conversationRef) && findRecordForScope(scopeId, conversationRef) === record) {
          const turnId = `${conversationRef.runtimeId}:${conversationRef.conversationId}:turn:${++record.turnSeq}`
          const turn: TurnState = { id: turnId, inputIds: inputId ? [inputId] : [], submissionIds: [submissionId], replied: false }
          record.currentTurn = turn
          const events: ConversationBatchEvent[] = [
            { type: 'turn.started', conversationTurnId: turnId },
            { type: 'input.accepted', submissionId, evidence: 'prompt-receipt', origin: 'local' },
            { type: 'input.consumed', inputId: inputId || null, submissionId, messageId: submissionId, conversationTurnId: turnId, stepId: `${turnId}:step:1`, origin: 'local', inputSource: 'voice' },
          ]
          // 冲刷 send 期间极速到达的最终回复
          for (const msg of record.pendingReplies.splice(0)) {
            if (validSourceRef(msg, conversationRef.conversationId)) {
              turn.replied = true
              events.push(emitReply(record, turn, msg))
            }
          }
          if (!activeChat.isRunning() && turn.replied) {
            events.push({ type: 'turn.ended', conversationTurnId: turnId, outcome: 'completed' })
            record.currentTurn = null
          }
          emit(record, events)
        }
        return { accepted: true, evidence: 'prompt-receipt', foreground: fg }
      } catch (error: unknown) {
        const meta = readErrorMeta(error)
        record.submittingCount = Math.max(0, record.submittingCount - 1)
        removePendingVoiceText(record, text)
        if (record.submittingCount === 0) record.pendingReplies.length = 0
        prepared.delete(submissionId)
        rejections.set(submissionId, { scopeId, code: meta.code || 'VOICE_SUBMIT_FAILED' })
        await releaseSourceOnce(item)
        return {
          accepted: false,
          rejected: !sendStarted || meta.outcome === 'not_applied',
          outcome: meta.outcome || 'not_applied',
          code: meta.code || 'VOICE_SUBMIT_FAILED',
          message: meta.message || '发送失败',
        }
      }
    },
    async inspectAdmission({ submissionId, scopeId } = {}) {
      if (!submissionId) return { status: 'unknown', outcome: 'unknown' }
      const item = prepared.get(submissionId)
      if (item && item.scopeId === scopeId && item.accepted) {
        return { status: 'accepted', accepted: true, evidence: 'prompt-receipt' }
      }
      const rejected = rejections.get(submissionId)
      if (rejected && rejected.scopeId === scopeId) {
        return { status: 'rejected', outcome: 'not_applied', code: rejected.code }
      }
      return { status: 'unknown', outcome: 'unknown' }
    },
    async follow(ref, { onBatch, signal, scopeId } = {}) {
      const scope = scopeId ? scopes.get(scopeId) : undefined
      if (!scope || refKey(scope.ref) !== refKey(ref)) {
        throw codedError('Voice call scope was not retained', 'VOICE_SCOPE_STALE')
      }
      const seenMessageIds = new Set<string>()
      const seenSourceSeqs = new Set<number>()
      const rawMessages = activeChat.getMessages()
      for (const msg of Array.isArray(rawMessages) ? rawMessages : []) {
        if (typeof msg?.id === 'string' && msg.id) seenMessageIds.add(msg.id)
        if (validSourceRef(msg, ref.conversationId)) seenSourceSeqs.add(msg.sourceRef.seq)
      }
      const onAbort = () => record.dispose()
      const record: FollowRecord = {
        ref: { ...ref },
        onBatch,
        streamGeneration: makeId('dt-stream'),
        cursor: 0,
        turnSeq: 0,
        seenMessageIds,
        seenSourceSeqs,
        pendingVoiceTexts: [],
        pendingReplies: [],
        currentTurn: null,
        submittingCount: 0,
        closed: false,
        unsubscribe: undefined,
        dispose() {
          if (record.closed) return
          record.closed = true
          try { if (typeof record.unsubscribe === 'function') record.unsubscribe() } catch {}
          record.unsubscribe = undefined
          signal?.removeEventListener('abort', onAbort)
          if (scope.record === record) scope.record = null
        },
      }
      scope.record = record
      record.unsubscribe = activeChat.onChange(() => flushMessages(record))
      signal?.addEventListener('abort', onAbort, { once: true })
      emit(record, [], true)
      if (signal?.aborted) record.dispose()
      return () => record.dispose()
    },
    async dispose() {
      disposed = true
      for (const scope of scopes.values()) scope.record?.dispose()
      scopes.clear()
      prepared.clear()
      rejections.clear()
    },
  }
}
