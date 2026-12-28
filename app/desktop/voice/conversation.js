/**
 * 桌面会话语音适配：
 * 把桌宠会话契约 { getSessionId, getEpoch, getMessages, isRunning, onChange, send }
 * 适配为 core/modules/voice/service.js 的 conversation 端口。
 *
 * 关键不变量：
 * - conversationRef.bindingRevision 绑定 chat.getEpoch()，reset/切会话立即失效。
 * - follow() 建立基线，绝不回放历史消息。
 * - 仅播报本通话内新触发且已定稿（streaming !== true）、附合法 sourceRef:{sessionId,seq} 的可见回复。
 * - 通话中用户打字也会纳入本通话并自动播报新回复，同时压制旧回复播报。
 * - 近端打断只调用 foreground.interrupt（停止当前生成轮次），不取消外部任务。
 */

const refKey = ref => `${ref?.runtimeId}\0${ref?.conversationId}\0${ref?.bindingRevision}`
const makeId = prefix => `${prefix}-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`}`

function validSourceRef(msg, sessionId) {
  const ref = msg?.sourceRef
  return Boolean(
    ref
    && typeof ref === 'object'
    && ref.sessionId === sessionId
    && Number.isSafeInteger(ref.seq)
    && ref.seq >= 0,
  )
}

export function createDesktopConversation({
  chat,
  foreground,
  registerVoiceSource,
  releaseVoiceSource,
} = {}) {
  if (!chat || typeof chat.getSessionId !== 'function' || typeof chat.getEpoch !== 'function'
    || typeof chat.getMessages !== 'function' || typeof chat.isRunning !== 'function'
    || typeof chat.onChange !== 'function' || typeof chat.send !== 'function') {
    throw new TypeError('Desktop chat contract is incomplete')
  }
  if (typeof registerVoiceSource !== 'function' || typeof releaseVoiceSource !== 'function') {
    throw new TypeError('Voice source registration and release are required')
  }

  const scopes = new Map()
  const prepared = new Map()
  const rejections = new Map()
  let disposed = false

  function isCurrentRef(ref) {
    if (disposed || !ref) return false
    return ref.conversationId === chat.getSessionId() && ref.bindingRevision === String(chat.getEpoch())
  }

  function removePendingVoiceText(record, text) {
    const idx = record.pendingVoiceTexts.indexOf(text.trim())
    if (idx >= 0) record.pendingVoiceTexts.splice(idx, 1)
  }

  async function releaseSourceOnce(item) {
    if (!item?.sourceRegistered || item.sourceReleased) return
    item.sourceReleased = true
    try { await releaseVoiceSource({ conversationRef: item.conversationRef, submissionId: item.submissionId }) } catch {}
  }

  function emit(record, events, reset = false) {
    if (record.closed || (!reset && !events.length)) return
    const batch = {
      streamGeneration: record.streamGeneration,
      cursor: String(record.cursor),
      reset,
      events,
    }
    try { record.onBatch?.(batch) } catch {}
  }

  function emitReply(record, turn, msg) {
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

  function flushMessages(record) {
    if (record.closed) return
    if (!isCurrentRef(record.ref)) {
      emit(record, [{ type: 'stream.reset', reason: 'session-epoch-changed', baselineCursor: String(record.cursor) }], true)
      record.currentTurn = null
      record.pendingReplies.length = 0
      return
    }
    const messages = Array.isArray(chat.getMessages()) ? chat.getMessages() : []
    const events = []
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
        const turn = { id: turnId, inputIds: [], submissionIds: [submissionId], replied: false }
        record.currentTurn = turn
        record.pendingReplies.length = 0
        events.push(
          { type: 'turn.started', conversationTurnId: turnId },
          { type: 'input.accepted', submissionId, evidence: 'session-message', origin: 'local' },
          { type: 'input.consumed', inputId: null, submissionId, messageId: msgId || submissionId, conversationTurnId: turnId, stepId: `${turnId}:step:1`, origin: 'local', inputSource: 'typed' },
        )
        continue
      }
      if (msg.role !== 'fish') continue
      if (msg.streaming === true) continue
      const text = typeof msg.text === 'string' ? msg.text.trim() : ''
      if (!text) continue
      if (!validSourceRef(msg, record.ref.conversationId)) continue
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
    if (!chat.isRunning() && record.currentTurn?.replied) {
      events.push({ type: 'turn.ended', conversationTurnId: record.currentTurn.id, outcome: 'completed' })
      record.currentTurn = null
    }
    emit(record, events)
  }

  function findRecordForScope(scopeId, ref) {
    const scope = scopes.get(scopeId)
    if (!scope || refKey(scope.ref) !== refKey(ref)) return null
    return scope.record
  }

  async function interruptIfRunning(item, conversationRef) {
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
      return { available: true, valid: true, running: Boolean(chat.isRunning()) }
    },
    async retain(ref, { scopeId } = {}) {
      if (!scopeId || typeof scopeId !== 'string') throw Object.assign(new Error('Voice scopeId is required'), { code: 'VOICE_SCOPE_REQUIRED', outcome: 'not_applied' })
      if (!isCurrentRef(ref)) throw Object.assign(new Error('Voice target is stale'), { code: 'VOICE_TARGET_STALE', outcome: 'not_applied' })
      scopes.set(scopeId, { ref: { ...ref }, record: null })
    },
    async release(ref, { scopeId } = {}) {
      const scope = scopes.get(scopeId)
      if (!scope) return
      if (scope.record) scope.record.dispose()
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
    async prepareSubmission({ inputId, conversationRef, text, operation, scopeId } = {}) {
      if (operation?.signal?.aborted) throw Object.assign(new Error('Voice submission cancelled'), { code: 'VOICE_PREPARE_CANCELLED', outcome: 'not_applied' })
      if (!isCurrentRef(conversationRef) || !scopes.has(scopeId)) {
        throw Object.assign(new Error('Voice target changed before submission'), { code: 'VOICE_TARGET_STALE', outcome: 'not_applied' })
      }
      const submissionId = makeId('dt-sub')
      let foregroundState = null
      try {
        if (typeof foreground?.inspect === 'function' && chat.isRunning()) {
          foregroundState = await foreground.inspect(conversationRef)
        }
      } catch {
        foregroundState = { available: false, reason: 'foreground-inspection-failed' }
      }
      if (operation?.signal?.aborted || disposed || !scopes.has(scopeId) || !isCurrentRef(conversationRef)) {
        throw Object.assign(new Error('Voice target changed before source registration'), { code: operation?.signal?.aborted ? 'VOICE_PREPARE_CANCELLED' : 'VOICE_TARGET_STALE', outcome: 'not_applied' })
      }
      const item = {
        inputId,
        submissionId,
        conversationRef: { ...conversationRef },
        scopeId,
        text,
        accepted: false,
        sourceRegistered: false,
        sourceReleased: false,
        foregroundState,
        foregroundExpected: foregroundState?.available === true ? foregroundState.expected : null,
      }
      prepared.set(submissionId, item)
      try {
        const result = await registerVoiceSource({ conversationRef, inputId, submissionId, text, operation })
        if (result?.registered !== true) throw Object.assign(new Error('Voice source registration was not confirmed'), { code: 'VOICE_SOURCE_REGISTRATION_FAILED', outcome: 'not_applied' })
        item.sourceRegistered = true
        if (operation?.signal?.aborted || disposed || !scopes.has(scopeId) || !isCurrentRef(conversationRef)) {
          throw Object.assign(new Error('Voice source registration cancelled'), { code: operation?.signal?.aborted ? 'VOICE_PREPARE_CANCELLED' : 'VOICE_TARGET_STALE', outcome: 'not_applied' })
        }
      } catch (error) {
        prepared.delete(submissionId)
        await releaseSourceOnce(item)
        throw Object.assign(error, { outcome: 'not_applied' })
      }
      return { submissionId }
    },
    async abandonSubmission({ submissionId, conversationRef, scopeId } = {}) {
      const item = prepared.get(submissionId)
      if (!item || item.scopeId !== scopeId || item.accepted) return false
      prepared.delete(submissionId)
      await releaseSourceOnce(item)
      return true
    },
    async submit({ inputId, submissionId, conversationRef, text, operation, scopeId } = {}) {
      const item = prepared.get(submissionId)
      if (!item || item.scopeId !== scopeId || !isCurrentRef(conversationRef)) {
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
        await chat.send(text)
        item.accepted = true
        prepared.delete(submissionId)
        // 已被会话受理后立即释放来源登记，避免登记表只增不减达到上限。
        void releaseSourceOnce(item)
        record.submittingCount = Math.max(0, record.submittingCount - 1)
        if (!record.closed && isCurrentRef(conversationRef) && findRecordForScope(scopeId, conversationRef) === record) {
          const turnId = `${conversationRef.runtimeId}:${conversationRef.conversationId}:turn:${++record.turnSeq}`
          const turn = { id: turnId, inputIds: inputId ? [inputId] : [], submissionIds: [submissionId], replied: false }
          record.currentTurn = turn
          const events = [
            { type: 'turn.started', conversationTurnId: turnId },
            { type: 'input.accepted', submissionId, evidence: 'prompt-receipt', origin: 'local' },
            { type: 'input.consumed', inputId: inputId || null, submissionId, messageId: submissionId, conversationTurnId: turnId, stepId: `${turnId}:step:1`, origin: 'local', inputSource: 'voice' },
          ]
          // 冲刷 send 期间极速到达的最终回复
          for (const msg of record.pendingReplies.splice(0)) {
            turn.replied = true
            events.push(emitReply(record, turn, msg))
          }
          if (!chat.isRunning() && turn.replied) {
            events.push({ type: 'turn.ended', conversationTurnId: turnId, outcome: 'completed' })
            record.currentTurn = null
          }
          emit(record, events)
        }
        return { accepted: true, evidence: 'prompt-receipt', foreground: fg }
      } catch (error) {
        record.submittingCount = Math.max(0, record.submittingCount - 1)
        removePendingVoiceText(record, text)
        if (record.submittingCount === 0) record.pendingReplies.length = 0
        prepared.delete(submissionId)
        rejections.set(submissionId, { scopeId, code: error?.code || 'VOICE_SUBMIT_FAILED' })
        await releaseSourceOnce(item)
        return {
          accepted: false,
          rejected: !sendStarted || error?.outcome === 'not_applied',
          outcome: error?.outcome || 'not_applied',
          code: error?.code || 'VOICE_SUBMIT_FAILED',
          message: error?.message || '发送失败',
        }
      }
    },
    async inspectAdmission({ submissionId, scopeId } = {}) {
      const item = prepared.get(submissionId)
      if (item?.scopeId === scopeId && item.accepted) {
        return { status: 'accepted', accepted: true, evidence: 'prompt-receipt' }
      }
      const rejected = rejections.get(submissionId)
      if (rejected?.scopeId === scopeId) {
        return { status: 'rejected', outcome: 'not_applied', code: rejected.code }
      }
      return { status: 'unknown', outcome: 'unknown' }
    },
    async follow(ref, { onBatch, signal, scopeId } = {}) {
      const scope = scopes.get(scopeId)
      if (!scope || refKey(scope.ref) !== refKey(ref)) {
        throw Object.assign(new Error('Voice call scope was not retained'), { code: 'VOICE_SCOPE_STALE', outcome: 'not_applied' })
      }
      const seenMessageIds = new Set()
      const seenSourceSeqs = new Set()
      for (const msg of Array.isArray(chat.getMessages()) ? chat.getMessages() : []) {
        if (typeof msg?.id === 'string' && msg.id) seenMessageIds.add(msg.id)
        if (validSourceRef(msg, ref.conversationId)) seenSourceSeqs.add(msg.sourceRef.seq)
      }
      const record = {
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
        unsubscribe: null,
        dispose() {
          if (record.closed) return
          record.closed = true
          try { record.unsubscribe?.() } catch {}
          record.unsubscribe = null
          signal?.removeEventListener('abort', onAbort)
          if (scope.record === record) scope.record = null
        },
      }
      const onAbort = () => record.dispose()
      scope.record = record
      record.unsubscribe = chat.onChange(() => flushMessages(record))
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
