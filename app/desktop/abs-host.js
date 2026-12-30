/**
 * 桌面端 ABS 宿主适配器。
 * 对接 core/modules/abs/service.js 所需的全部宿主契约（与 app/shared/adapters/abs/browser-evidence.js 同形）：
 *   - environment()：基于当前桌面会话与 runtime.tools.has('web_search') 报告能力；
 *   - surfaceAction()：经 chat.deliver() 以旁白投递到桌面会话，不冒充主人；
 *   - 观测与活动事件：订阅 runtime 的 turn/start、turn/end、tool/call、tool/result、message，
 *     以及经 recordOwnerMessage() 上报的主人消息，产出 owner_message / exploration / activity_* 事件；
 *   - action selection lookup：支持 ABS service 注册与核验动作选择记录。
 */
import { createHash, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, resolve } from 'node:path'
import { ABS_ACTION_INTENTS, ABS_NO_FEEDBACK_INTENTS } from '../../core/modules/abs/actions.js'
import { DESKTOP, FILES, HOME_DIR, PERSONAL_PROFILE_CDP_TOOL } from '../../core/contracts/spec.js'
import { browseEvidenceKey, shellWords } from '../shared/adapters/abs/browser-evidence.js'
import { platform } from '../shared/platform/index.js'

const ABS_ACTION_SOURCE = 'chonkyfish-abs-action'
const ACTION_INTENTS = new Set(ABS_ACTION_INTENTS)
const NO_FEEDBACK_INTENTS = new Set(ABS_NO_FEEDBACK_INTENTS)
const OBSERVED_TOOL_NAMES = new Set(['web_search', 'read', 'read_image', 'write', 'edit', 'bash'])
const DISPATCH_STATUSES = new Set(['reserved', 'enqueued', 'unknown'])
const SEQ_EPOCH_MS = 1700000000000

const TURN_ERROR_CODES = new Map([
  ['TRANSPORT', 'TRANSPORT'],
  ['TRANSPORT_TIMEOUT', 'TIMEOUT'],
  ['TIMEOUT', 'TIMEOUT'],
  ['ETIMEDOUT', 'TIMEOUT'],
  ['QUOTA', 'QUOTA'],
  ['RATE_LIMIT', 'RATE_LIMIT'],
  ['RATE_LIMITED', 'RATE_LIMIT'],
  ['AUTH', 'AUTH'],
  ['UNAUTHORIZED', 'AUTH'],
  ['INVALID_REQUEST', 'INVALID_REQUEST'],
])

const STATUS_ERROR_CODES = new Map([
  [429, 'RATE_LIMIT'],
  [401, 'AUTH'],
  [403, 'AUTH'],
  [400, 'INVALID_REQUEST'],
  [422, 'INVALID_REQUEST'],
  [408, 'TIMEOUT'],
  [504, 'TIMEOUT'],
])

const nonEmptyText = value => typeof value === 'string' && value.trim().length > 0
const trimText = value => (nonEmptyText(value) ? value.trim() : null)
const pickCallId = call => (nonEmptyText(call?.id) ? call.id : nonEmptyText(call?.callId) ? call.callId : null)
const optPath = value => (typeof value === 'string' ? resolve(value) : null)
const rejectAction = reason => ({ accepted: false, definitive: true, status: 'rejected', reason })

function httpUrl(value) {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol)
  } catch {
    return false
  }
}

function tryParseJson(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function resolveMaybeRelative(raw, workdir) {
  const value = trimText(raw)
  if (!value) return null
  if (isAbsolute(value)) return resolve(value)
  return typeof workdir === 'string' && isAbsolute(workdir) ? resolve(workdir, value) : resolve(value)
}

function isAbsOwnPath(path, absDir) {
  if (!path) return false
  if (absDir && platform.isWithin(absDir, path)) return true
  const parts = path.split(/[\\/]/)
  return parts.some((part, index) => part === HOME_DIR && parts[index + 1] === FILES.abs)
}

function extractHttpUrls(text) {
  if (typeof text !== 'string' || !text) return []
  const seen = new Set()
  for (const raw of text.match(/https?:\/\/[^\s<>"')\]`]+/g) || []) {
    const cleaned = raw.replace(/[.,;!?]+$/, '')
    if (httpUrl(cleaned)) seen.add(cleaned)
  }
  return [...seen]
}

function isToolResultError(resultText, parsed) {
  const isFlagged = obj => obj && typeof obj === 'object' && (obj.isError === true || obj.ok === false)
  if (isFlagged(resultText) || isFlagged(parsed)) return true
  if (typeof resultText === 'string' && (/^(工具执行失败：|没有这个工具：|工具参数不是合法 JSON：)/.test(resultText) || /^工具 .+ 当前不可用$/.test(resultText))) {
    return true
  }
  return Boolean(parsed && typeof parsed === 'object' && (
    (typeof parsed.exitCode === 'number' && parsed.exitCode !== 0)
    || nonEmptyText(parsed.error)
    || (parsed.error && typeof parsed.error === 'object')
  ))
}

function mapTurnErrorCode(error) {
  const code = String(error?.code ?? '').toUpperCase()
  return TURN_ERROR_CODES.get(code) ?? STATUS_ERROR_CODES.get(Number(error?.status)) ?? 'MODEL_ERROR'
}

function turnDiagnostic(error, turn) {
  if (!turn.inputSeen || !turn.stepSeen) {
    return { phase: 'not_executed', code: error?.name === 'AbortError' ? 'ABORTED' : 'NOT_EXECUTED' }
  }
  if (!error) return null
  const phase = turn.toolCalls === 0 ? 'before_tools' : turn.calls.size > 0 ? 'during_tools' : 'after_tools'
  return error.name === 'AbortError'
    ? { phase: turn.toolCalls === 0 ? 'not_executed' : phase, code: 'ABORTED' }
    : { phase, code: mapTurnErrorCode(error) }
}

function hasVisibleAssistantText(entry) {
  if (!entry || entry.role !== 'assistant' || !entry.visible || entry.error) return false
  if (typeof entry.content === 'string') return nonEmptyText(entry.content)
  return Array.isArray(entry.content) && entry.content.some(part => part?.type === 'text' && nonEmptyText(part.text))
}

function resolveCdpPath(configuredCdpPath, args) {
  if (configuredCdpPath) return configuredCdpPath
  const words = shellWords(typeof args?.command === 'string' ? args.command : '')
  if (!words || words.length !== 5) return null
  const script = words[1]
  const suffix = PERSONAL_PROFILE_CDP_TOOL.join('/')
  const winSuffix = PERSONAL_PROFILE_CDP_TOOL.join('\\')
  return script === suffix || script.endsWith('/' + suffix) || script.endsWith('\\' + winSuffix)
    ? resolveMaybeRelative(script, args?.workdir)
    : null
}

function extractLocalEvidence(name, args, meta, parsed, resultText, path, allowedTarget) {
  if (name === 'read') {
    if (Array.isArray(meta?.lines) && meta.lines.every(line => line && typeof line.text === 'string') && meta.lines.some(line => nonEmptyText(line.text))) {
      return meta.lines.map(line => line.text).join('\n')
    }
    return path && !parsed && nonEmptyText(resultText) ? resultText : null
  }
  if (name === 'read_image') {
    const fromContent = Array.isArray(meta?.content)
      ? meta.content.find(part => part?.type === 'image' && nonEmptyText(part.attachment?.attachmentId) && part.attachment.bytes > 0)
      : null
    const attachment = fromContent?.attachment ?? meta?.attachment ?? null
    if (nonEmptyText(attachment?.attachmentId) && Number(attachment?.bytes) > 0) return attachment.attachmentId
    return nonEmptyText(meta?.attachmentId) && Number(meta?.bytes) > 0 ? meta.attachmentId : null
  }
  if ((name === 'write' || name === 'edit') && allowedTarget) {
    const changed = (Array.isArray(meta?.diffs) ? meta.diffs : []).filter(
      diff => diff && typeof diff.oldText === 'string' && typeof diff.newText === 'string' && diff.oldText !== diff.newText,
    )
    if (changed.length > 0) return changed.map(diff => diff.newText).join('\n')
    if (name === 'write' && nonEmptyText(args?.content)) return args.content
    if (name === 'edit') {
      const oldText = args?.oldText ?? args?.old_string
      const newText = args?.newText ?? args?.new_string
      if (nonEmptyText(newText) && newText !== oldText) return newText
    }
  }
  return null
}

/**
 * 创建桌面端 ABS 宿主适配器。
 *
 * @param {{ chat?: any, sessionId?: string, resources?: any }} [options]
 */
export function createDesktopAbsHost({ chat, sessionId = DESKTOP.sessionId, resources = null } = {}) {
  const observationListeners = new Set()
  const activityListeners = new Set()
  const pendingReviews = new Map()
  const unsubscribes = []

  const absDir = optPath(resources?.paths?.abs)
    ?? (typeof resources?.paths?.proactive === 'string' ? resolve(dirname(resources.paths.proactive), FILES.abs) : null)
  const memoryRoot = optPath(resources?.paths?.memory)
  const workspaceRoot = optPath(resources?.paths?.workspace)
  const configuredCdpPath = typeof resources?.paths?.personalProfile === 'string'
    ? resolve(resources.paths.personalProfile, ...PERSONAL_PROFILE_CDP_TOOL)
    : null

  let actionLookup = null
  let closed = false
  let seq = 0
  let turnCounter = 0
  let activeTurn = null

  function nextSeq() {
    seq = Math.max(seq + 1, Math.max(1, (Date.now() - SEQ_EPOCH_MS) * 100))
    return seq
  }

  function boundSessionId() {
    return closed ? null : trimText(chat?.sessionId) ?? trimText(sessionId)
  }

  function notify(listeners, event) {
    if (closed) return
    for (const listener of listeners) {
      try { listener(event) } catch { /* listener error must not break desktop host */ }
    }
  }

  const emitObservation = observation => notify(observationListeners, observation)
  const emitActivity = activity => notify(activityListeners, activity)
  const emitLocal = (turn, observation) => {
    if (!NO_FEEDBACK_INTENTS.has(turn?.action?.intent)) emitObservation(observation)
    emitActivity(observation)
  }

  const attributionFor = turn => (!turn?.reviewId ? 'unlinked' : !turn.mixed && turn.inputSeen ? 'self_review' : 'mixed')

  function emitTurnActivity(turn, phase, fields, at = new Date().toISOString()) {
    emitActivity({
      kind: 'activity_turn',
      phase,
      reviewId: turn.reviewId ?? null,
      sessionId: turn.sessionId,
      turn: turn.turn,
      claimStatus: 'claimed',
      turnStatus: 'pending',
      attribution: turn.reviewId ? 'self_review' : 'unlinked',
      ...fields,
      at,
    })
  }

  function emitExploration(turn, callId, recorded, fields, local = true) {
    const resultSeq = nextSeq()
    const event = {
      kind: 'exploration',
      sessionId: turn.sessionId,
      seq: resultSeq,
      turn: turn.turn,
      reviewId: turn.reviewId ?? null,
      attribution: attributionFor(turn),
      callId,
      callSeq: recorded.seq,
      resultSeq,
      at: new Date().toISOString(),
      sources: 0,
      activity: recorded.name,
      ...fields,
    }
    if (local) emitLocal(turn, event)
    else emitActivity(event)
  }

  function clearPending(messageId) {
    if (!messageId) return
    clearTimeout(pendingReviews.get(messageId)?.timer)
    pendingReviews.delete(messageId)
  }

  function trustedAction(selectionId, sid, messageId, sourceIntent) {
    if (typeof actionLookup?.find !== 'function' || !nonEmptyText(selectionId) || !nonEmptyText(messageId)) return null
    let selection
    try { selection = actionLookup.find({ selectionId, sessionId: sid, messageId }) } catch { return null }
    return selection
      && selection.sessionId === sid
      && selection.messageId === messageId
      && selection.selectionId === selectionId
      && selection.intent === sourceIntent
      && DISPATCH_STATUSES.has(selection.dispatchStatus)
      ? selection
      : null
  }

  function createTurnRecord(sid) {
    turnCounter += 1
    return {
      turn: turnCounter,
      sessionId: sid,
      calls: new Map(),
      toolCalls: 0,
      stepSeen: true,
      reviewId: null,
      actionSelectionId: null,
      action: null,
      inputSeen: false,
      mixed: false,
    }
  }

  function onTurnStart(payload = {}) {
    if (closed) return
    const sid = trimText(payload?.sessionId) || boundSessionId()
    if (!sid) return
    const turn = createTurnRecord(sid)
    activeTurn = turn
    const source = payload?.source && typeof payload.source === 'object' ? payload.source : null
    if (source?.kind !== ABS_ACTION_SOURCE) return

    clearPending(source.messageId)
    const selection = trustedAction(source.selectionId, sid, source.messageId, source.intent)
    turn.action = {
      selection,
      selectionId: source.selectionId,
      messageId: source.messageId,
      intent: selection?.intent ?? source.intent,
      reviewId: selection?.reviewId ?? source.reviewId ?? null,
      visibleEmitted: false,
    }
    if (selection) {
      turn.reviewId = selection.reviewId
      turn.actionSelectionId = selection.selectionId
    }
    // 桌面端 chat.deliver() 在入队前已将旁白写入 session.entries。
    turn.inputSeen = true
    const nowIso = new Date().toISOString()
    emitTurnActivity(turn, 'claimed', { inputStatus: 'pending' }, nowIso)
    if (turn.reviewId) {
      emitTurnActivity(turn, 'input', { inputStatus: 'appended' }, nowIso)
      emitTurnActivity(turn, 'step', { inputStatus: 'appended' }, nowIso)
    }
  }

  function onMessage(entry) {
    if (
      closed || !activeTurn || !entry || !activeTurn.action?.selection
      || !activeTurn.inputSeen || !activeTurn.stepSeen || activeTurn.mixed
      || activeTurn.action.visibleEmitted || !hasVisibleAssistantText(entry)
    ) return
    activeTurn.action.visibleEmitted = true
    emitActivity({
      kind: 'activity_visible',
      selectionId: activeTurn.action.selectionId,
      reviewId: activeTurn.reviewId,
      sessionId: activeTurn.sessionId,
      turn: activeTurn.turn,
      at: entry.at || new Date().toISOString(),
    })
  }

  function onToolCall(call = {}) {
    if (closed) return
    const callId = pickCallId(call)
    const name = nonEmptyText(call?.name) ? call.name : null
    if (!callId || !name) return
    if (!activeTurn) {
      const sid = boundSessionId()
      if (!sid) return
      activeTurn = createTurnRecord(sid)
    }
    const turn = activeTurn
    let args = {}
    if (OBSERVED_TOOL_NAMES.has(name)) {
      try { args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments ?? {} } catch { args = {} }
    }
    const callSeq = nextSeq()
    const at = new Date().toISOString()
    turn.toolCalls += 1
    turn.calls.set(callId, { seq: callSeq, name, args, at })
    emitActivity({
      kind: 'activity_attempt',
      sessionId: turn.sessionId,
      turn: turn.turn,
      reviewId: turn.reviewId ?? null,
      attribution: attributionFor(turn),
      seq: callSeq,
      callId,
      activity: name,
      at,
    })
  }

  function onToolResult(call = {}, resultText = '') {
    if (closed || !activeTurn) return
    const turn = activeTurn
    const callId = pickCallId(call)
    const recorded = callId ? turn.calls.get(callId) : null
    if (!recorded) return
    turn.calls.delete(callId)

    const parsed = tryParseJson(resultText)
    const isError = isToolResultError(resultText, parsed)

    if (recorded.name === 'bash' && !isError) {
      const outputText = typeof parsed?.stdout === 'string'
        ? parsed.stdout
        : typeof parsed?.output === 'string' ? parsed.output : typeof resultText === 'string' ? resultText : ''
      const effectiveCdpPath = resolveCdpPath(configuredCdpPath, recorded.args)
      // The evidence parser interprets backslashes as POSIX escapes. Normalize
      // only the known Windows script argument, never the expression or output.
      let evidenceArgs = recorded.args
      if (platform.name === 'win32' && configuredCdpPath && typeof recorded.args?.command === 'string') {
        const command = recorded.args.command.replace(/^(\s*python3?\s+)("[^"]+"|\S+)(?=\s)/, (raw, prefix, script) => (
          script === configuredCdpPath || script === '"' + configuredCdpPath + '"' ? prefix + script.replaceAll('\\', '/') : raw
        ))
        evidenceArgs = { ...recorded.args, command }
      }
      const evidenceKey = browseEvidenceKey(evidenceArgs, outputText, effectiveCdpPath)
      if (evidenceKey) {
        emitExploration(turn, callId, recorded, { result: 'local_content_found', activity: 'browse', evidenceKey })
        return
      }
    }

    if (recorded.name !== 'web_search') {
      const meta = parsed?.meta ?? parsed ?? {}
      const rawPath = meta?.path ?? recorded.args?.path ?? recorded.args?.file_path ?? null
      const path = nonEmptyText(rawPath) ? resolveMaybeRelative(rawPath, workspaceRoot) : null
      if (path && isAbsOwnPath(path, absDir)) return
      const memory = memoryRoot !== null && path !== null && platform.isWithin(memoryRoot, path)
      const allowedTarget = workspaceRoot || memoryRoot
        ? Boolean(path && (memory || (workspaceRoot && platform.isWithin(workspaceRoot, path))))
        : Boolean(path)
      const evidence = isError ? null : extractLocalEvidence(recorded.name, recorded.args, meta, parsed, resultText, path, allowedTarget)
      const verified = evidence !== null && evidence.trim().length > 0
      emitExploration(turn, callId, recorded, {
        result: isError ? 'failed' : verified ? 'local_content_found' : 'unverified_activity',
        ...(verified ? { evidenceKey: createHash('sha256').update(`${recorded.name}:${path || ''}:${evidence}`).digest('hex') } : {}),
      }, OBSERVED_TOOL_NAMES.has(recorded.name))
      return
    }

    if (isError) {
      emitExploration(turn, callId, recorded, { result: 'failed' })
      return
    }
    const meta = parsed?.meta ?? parsed
    if (meta && Array.isArray(meta.sources)) {
      const valid = meta.sources.every(source => (
        source && httpUrl(source.url)
        && ['title', 'snippet', 'publishedAt'].every(key => source[key] === undefined || typeof source[key] === 'string')
      ))
      if (!valid) return
      emitExploration(turn, callId, recorded, {
        result: meta.sources.length > 0 ? 'explore_content_found' : 'explore_no_usable_content',
        sources: meta.sources.length,
      })
      return
    }
    if (typeof resultText === 'string') {
      const count = extractHttpUrls(resultText).length
      emitExploration(turn, callId, recorded, {
        result: count > 0 ? 'explore_content_found' : 'explore_no_usable_content',
        sources: count,
      })
    }
  }

  function onTurnEnd(payload = {}) {
    if (closed || !activeTurn) return
    const turn = activeTurn
    activeTurn = null
    if (!turn.reviewId) return
    const error = payload?.error ?? null
    const executed = turn.inputSeen && turn.stepSeen
    emitTurnActivity(turn, 'ended', {
      inputStatus: turn.mixed ? 'mixed' : turn.inputSeen ? 'appended' : 'not_appended',
      turnStatus: !error && executed ? 'completed' : error && error.name !== 'AbortError' && executed ? 'failed' : 'unknown',
      turnDiagnostic: turnDiagnostic(error, turn),
      attribution: turn.mixed ? 'mixed' : 'self_review',
    })
  }

  if (typeof chat?.on === 'function') {
    for (const [event, handler] of [
      ['turn/start', onTurnStart],
      ['message', onMessage],
      ['tool/call', onToolCall],
      ['tool/result', onToolResult],
      ['turn/end', onTurnEnd],
    ]) {
      const stop = chat.on(event, handler)
      if (typeof stop === 'function') unsubscribes.push(stop)
    }
  }

  return {
    boundSessionId,
    setActionSelectionLookup(lookup) { actionLookup = lookup ?? null },
    getActionSelectionLookup: () => actionLookup,
    subscribeObservation(callback) {
      observationListeners.add(callback)
      return () => observationListeners.delete(callback)
    },
    subscribeActivity(callback) {
      activityListeners.add(callback)
      return () => activityListeners.delete(callback)
    },
    recordOwnerMessage() {
      const sid = boundSessionId()
      if (!sid) return
      emitObservation({
        kind: 'owner_message',
        sessionId: sid,
        seq: nextSeq(),
        ...(activeTurn ? { turn: activeTurn.turn } : {}),
        at: new Date().toISOString(),
        sourceKind: 'user',
      })
    },
    async environment() {
      if (closed) {
        return {
          ownerSession: { available: false, reason: 'host-closed' },
          search: { available: false, reason: 'host-closed' },
        }
      }
      const sid = boundSessionId()
      const search = chat?.tools?.has?.('web_search') === true
        ? { available: true }
        : { available: false, reason: 'search-capability-unavailable' }
      if (!sid) return { ownerSession: { available: false, reason: 'no-panel-session' }, search }
      const busy = typeof chat?.isRunning === 'function' ? Boolean(chat.isRunning()) : false
      return { ownerSession: { available: true, sessionId: sid, busy, queueBoundary: 'next-turn' }, search }
    },
    async surfaceAction({ text: actionText, intent, selectionId, reviewId, messageId = randomUUID(), expectedSessionId, canDeliver }) {
      if (closed) return rejectAction('host-closed')
      if (!nonEmptyText(actionText) || !ACTION_INTENTS.has(intent) || !nonEmptyText(selectionId)) return rejectAction('invalid-action')
      const sid = boundSessionId()
      if (!sid) return rejectAction('no-panel-session')
      if (expectedSessionId && expectedSessionId !== sid) return rejectAction('session-binding-changed')
      const blocked = canDeliver?.()
      if (blocked) return rejectAction(blocked)
      if (typeof chat?.deliver !== 'function') return rejectAction('session-controller-unavailable')
      if (typeof chat.isRunning === 'function' && chat.isRunning()) return rejectAction('agent-busy')

      const pendingTimer = setTimeout(() => pendingReviews.delete(messageId), 30 * 60 * 1000)
      pendingTimer.unref?.()
      pendingReviews.set(messageId, { sessionId: sid, reviewId, selectionId, intent, timer: pendingTimer })

      let delivered
      try {
        // 内部行动是旁白：不冒充主人发言，经会话投递驱动一轮并把鱼鱼回复推到页面。
        delivered = await chat.deliver(sid, actionText, {
          source: { kind: ABS_ACTION_SOURCE, selectionId, intent, reviewId, messageId, policyVersion: 'abs-action-v1' },
        })
      } catch {
        return { accepted: false, definitive: false, status: 'unknown', reason: 'deliver-outcome-unknown', sessionId: sid, reviewId, selectionId, messageId }
      }
      if (!delivered?.ok) {
        clearPending(messageId)
        return rejectAction(delivered?.error || 'deliver-failed')
      }
      return { accepted: true, status: 'accepted', sessionId: sid, selectionId, reviewId, messageId }
    },
    close() {
      closed = true
      for (const stop of unsubscribes.splice(0).reverse()) {
        try { stop() } catch { /* already gone */ }
      }
      for (const pending of pendingReviews.values()) clearTimeout(pending.timer)
      pendingReviews.clear()
      observationListeners.clear()
      activityListeners.clear()
      activeTurn = null
      actionLookup = null
    },
  }
}
