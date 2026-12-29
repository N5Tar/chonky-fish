import { createHash } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { redactSecrets } from '../../../shared/adapters/memory/algorithms/redact.js'
import { decodeDraft, isNativeCommand } from './composer.js'
import { plainDraftText } from './citations.js'
import { requiresNewTurn } from './follow-up.js'
import { finalReply } from './handoff.js'

const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu
const DANGEROUS_TEXT_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u
const NATIVE_SLASH_COMMAND = /^\s*\/(?:compact|help|review)(?:\s|$)/i
const IDENTIFIER_RE = /^[A-Za-z0-9_.:-]+$/
const REF_RE = /^[pst]_[a-f0-9]{16}$/
const POSIX_PATH_RE = /(?<![A-Za-z0-9:\/_.-])\/(?:Users|home|private|var|tmp|etc|opt|Library|Volumes|Applications|System|root|srv|mnt|media)(?:\/[^\s"'`<>|;,)\]]*)+/g
const WIN_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:\\(?:[^\s"'`<>|;,)\]]+\\?)+|(?<![A-Za-z0-9_])[A-Za-z]:\/(?:[^\s"'`<>|;,)\]]+\/?)+/g
const UNC_PATH_RE = /(?<![A-Za-z0-9_])\\\\[^\s\\"'`<>|;,)\]]+\\[^\s"'`<>|;,)\]]+/g
const STATUS_FILTERS = new Set(['all', 'active', 'waiting', 'completed', 'failed', 'idle'])
const WRITE_OPS = new Set(['session_create', 'session_send', 'session_settle'])

export const isCompanionWriteOp = op => WRITE_OPS.has(op)

export function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function isSafeIdentifier(value, maxChars = DESKTOP.work.companion.maxOriginFieldChars) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxChars && IDENTIFIER_RE.test(value)
}

export function isOpaqueRef(value, prefix) {
  return typeof value === 'string' && REF_RE.test(value) && value.startsWith(prefix)
}

export function validateOrigin(origin, limits = DESKTOP.work.companion, { requireMessage = true } = {}) {
  if (!isPlainObject(origin)) return null
  const keys = Object.keys(origin)
  if (!keys.every(key => key === 'sessionId' || key === 'epoch' || key === 'messageId' || key === 'itemId')) return null
  if (!isSafeIdentifier(origin.sessionId, limits.maxOriginFieldChars)) return null
  if (!isSafeIdentifier(origin.epoch, limits.maxOriginFieldChars)) return null
  if (origin.messageId !== undefined && !isSafeIdentifier(origin.messageId, limits.maxOriginFieldChars)) return null
  if (origin.itemId !== undefined && !isSafeIdentifier(origin.itemId, limits.maxOriginFieldChars)) return null
  if (requireMessage && !origin.messageId) return null
  return {
    sessionId: origin.sessionId,
    epoch: origin.epoch,
    ...(origin.messageId ? { messageId: origin.messageId } : {}),
    ...(origin.itemId ? { itemId: origin.itemId } : {}),
  }
}

export function validateCompanionEnvelope(frame, limits = DESKTOP.work.companion) {
  if (!isPlainObject(frame)) return { ok: false, code: 'INVALID_REQUEST', message: '工作台请求格式无效。' }
  const allowed = new Set(['type', 'requestId', 'op', 'args', 'origin'])
  if (Object.keys(frame).some(key => !allowed.has(key))) {
    return { ok: false, code: 'INVALID_REQUEST', message: '工作台请求包含未允许字段。' }
  }
  if (!isSafeIdentifier(frame.requestId, DESKTOP.work.maxRequestIdChars)) {
    return { ok: false, code: 'INVALID_REQUEST', message: '工作台请求标识无效。' }
  }
  if (typeof frame.op !== 'string' || !limits.operations.includes(frame.op)) {
    return { ok: false, code: 'INVALID_OPERATION', message: '不支持的工作台操作。' }
  }
  if (!isPlainObject(frame.args)) {
    return { ok: false, code: 'INVALID_ARGUMENTS', message: '工作台操作参数无效。' }
  }
  const bytes = Buffer.byteLength(JSON.stringify(frame))
  if (bytes > limits.maxFrameBytes) {
    return { ok: false, code: 'FRAME_TOO_LARGE', message: '工作台请求过大。' }
  }
  const origin = validateOrigin(frame.origin, limits, { requireMessage: true })
  if (!origin) {
    return { ok: false, code: 'INVALID_ORIGIN', message: '缺少有效的陪伴消息来源，已拒绝操作。' }
  }
  return { ok: true, requestId: frame.requestId, op: frame.op, args: frame.args, origin }
}

export function normalizePlainWorkText(raw, limits = DESKTOP.work.companion) {
  if (typeof raw !== 'string' || !raw.isWellFormed()) {
    return { ok: false, code: 'INVALID_TEXT', message: '需求必须是有效文本。' }
  }
  if (DANGEROUS_TEXT_CHARS.test(raw) || raw.includes('\x1e')) {
    return { ok: false, code: 'INVALID_TEXT', message: '只能转发普通纯文本，不支持附件引用或控制字符。' }
  }
  const normalized = raw.replace(/\r\n?/g, '\n').trim()
  if (!normalized) {
    return { ok: false, code: 'EMPTY_TEXT', message: '需求内容不能为空。' }
  }
  if (normalized.length > limits.maxMessageChars) {
    return { ok: false, code: 'TEXT_TOO_LONG', message: `需求文本不能超过 ${limits.maxMessageChars} 字。` }
  }
  if (isNativeCommand(normalized) || requiresNewTurn(normalized) || NATIVE_SLASH_COMMAND.test(normalized)) {
    return { ok: false, code: 'COMMAND_NOT_ALLOWED', message: '不能转发工作台内部命令。' }
  }
  return { ok: true, text: normalized }
}

export function normalizeQuery(raw, limits = DESKTOP.work.companion) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, query: '' }
  if (typeof raw !== 'string' || !raw.isWellFormed()) {
    return { ok: false, code: 'INVALID_ARGUMENTS', message: '关键词格式无效。' }
  }
  const query = stripVTControlCharacters(raw).replace(CONTROL_CHARS, '').replace(/\s+/g, ' ').trim()
  if (query.length > limits.maxQueryChars) {
    return { ok: false, code: 'INVALID_ARGUMENTS', message: `关键词不能超过 ${limits.maxQueryChars} 字。` }
  }
  return { ok: true, query }
}

export function normalizeLimit(raw, fallback, max) {
  if (raw === undefined) return { ok: true, limit: fallback }
  if (!Number.isInteger(raw) || raw < 1 || raw > max) {
    return { ok: false, code: 'INVALID_ARGUMENTS', message: `分页大小须在 1 到 ${max} 之间。` }
  }
  return { ok: true, limit: raw }
}

export function normalizeStatusFilter(raw) {
  if (raw === undefined || raw === '') return { ok: true, status: 'all' }
  if (typeof raw !== 'string' || !STATUS_FILTERS.has(raw)) {
    return { ok: false, code: 'INVALID_ARGUMENTS', message: '不支持的状态筛选条件。' }
  }
  return { ok: true, status: raw }
}

export function redactCompanionText(raw, maxChars) {
  const input = typeof raw === 'string' ? raw : ''
  if (!input) return { text: '', truncated: false }
  let clean = stripVTControlCharacters(input)
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS, '')
    .toWellFormed()
  clean = redactSecrets(clean)
  clean = clean
    .replace(UNC_PATH_RE, '[路径已省略]')
    .replace(WIN_PATH_RE, '[路径已省略]')
    .replace(POSIX_PATH_RE, '[路径已省略]')
    .toWellFormed()
  if (maxChars && clean.length > maxChars) {
    return { text: clean.slice(0, Math.max(1, maxChars - 1)).toWellFormed() + '…', truncated: true }
  }
  return { text: clean, truncated: false }
}

export function publicUserText(raw) {
  const decoded = decodeDraft(typeof raw === 'string' ? raw : '')
  return plainDraftText(decoded).trim() || (decoded.replyTo?.text ? `[引用回复] ${decoded.replyTo.text}` : '')
}

export function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function decodeCursor(raw, maxChars = DESKTOP.work.companion.maxCursorChars) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, cursor: null }
  if (typeof raw !== 'string' || raw.length > maxChars || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    return { ok: false, code: 'INVALID_CURSOR', message: '分页游标无效。' }
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (!isPlainObject(parsed)) return { ok: false, code: 'INVALID_CURSOR', message: '分页游标无效。' }
    return { ok: true, cursor: parsed }
  } catch {
    return { ok: false, code: 'INVALID_CURSOR', message: '分页游标无效。' }
  }
}

export function deriveHandoffInputId({ origin }) {
  const item = origin.itemId || '1'
  const digest = createHash('sha256')
    .update(JSON.stringify(['companion-handoff-v1', origin.sessionId, origin.epoch, origin.messageId, item]))
    .digest('hex')
    .slice(0, 32)
  return 'cfh-' + digest
}

export function projectFingerprint(project, selection) {
  return JSON.stringify([
    project.id,
    project.path || '',
    project.device || '',
    project.inode || '',
    Number(Boolean(project.scratch)),
    selection?.ok === true ? 'ready' : (selection?.status || 'unavailable'),
    selection?.provider || '',
    selection?.model || '',
    selection?.effort || '',
    selection?.agyPermission || '',
  ])
}

export function sessionFingerprint(row) {
  return JSON.stringify([
    row.id,
    row.projectId,
    row.projectPath || '',
    row.projectDevice || '',
    row.projectInode || '',
    Number(Boolean(row.projectScratch)),
    row.provider || '',
    row.model || '',
    row.effort || '',
    row.agyPermission || 'full',
    row.settledAt || '',
    row.checkoutId || '',
    row.checkoutMode || 'local',
    row.checkoutBranch || '',
    Number(Boolean(row.checkoutRemote)),
    Number(Boolean(row.checkoutStartFromOrigin)),
    row.checkoutPath || '',
    row.checkoutDevice || '',
    row.checkoutInode || '',
    Number(Boolean(row.checkoutCleaned)),
  ])
}

export function deriveSessionStatus({ turnStatus, pendingCount = 0, backgroundWaiting = false, backgroundCount = 0 }) {
  if (pendingCount > 0 || turnStatus === 'waiting') {
    return { status: 'waiting_user', isActive: true, backgroundActive: backgroundCount > 0 }
  }
  if (turnStatus === 'cancelling') {
    return { status: 'cancelling', isActive: true, backgroundActive: backgroundCount > 0 }
  }
  if (turnStatus === 'starting' || turnStatus === 'running') {
    return { status: 'running', isActive: true, backgroundActive: backgroundCount > 0 }
  }
  if (turnStatus === 'background') {
    return {
      status: backgroundWaiting ? 'running' : 'completed',
      isActive: backgroundWaiting,
      backgroundActive: backgroundCount > 0,
    }
  }
  const allowed = new Set(['idle', 'completed', 'failed', 'cancelled', 'unknown'])
  return {
    status: allowed.has(turnStatus) ? turnStatus : 'unknown',
    isActive: false,
    backgroundActive: backgroundCount > 0,
  }
}

export function matchesStatusFilter(derivedStatus, filter) {
  if (filter === 'all') return true
  if (filter === 'active') return derivedStatus === 'running' || derivedStatus === 'cancelling' || derivedStatus === 'waiting_user'
  if (filter === 'waiting') return derivedStatus === 'waiting_user'
  return derivedStatus === filter
}

export function selectProjectProvider({ candidates = [], priorThread = null }) {
  const available = candidates.filter(item => item && item.available && item.enabled !== false && item.pluginEnabled !== false)
  if (!available.length) {
    return { ok: false, code: 'NO_PROVIDER', status: 'unavailable', message: '该项目当前没有可用执行器，请回工作台检查或启用执行器。' }
  }
  if (priorThread?.provider) {
    const matched = available.find(item => item.id === priorThread.provider)
    if (matched) {
      const priorModel = typeof priorThread.model === 'string' ? priorThread.model : ''
      const modelKnown = !priorModel || !Array.isArray(matched.models) || !matched.models.length ||
        matched.models.some(model => model.id === priorModel && !model.hidden)
      const model = modelKnown ? priorModel : ''
      const effort = model && typeof priorThread.effort === 'string' ? priorThread.effort : ''
      const agyPermission = matched.driver === 'agy' && priorThread.agyPermission === 'ask' ? 'ask' : 'full'
      return {
        ok: true,
        status: 'ready',
        provider: matched.id,
        label: matched.label || matched.name || matched.driver || matched.id,
        model,
        effort,
        agyPermission,
      }
    }
  }
  if (available.length === 1) {
    const only = available[0]
    return {
      ok: true,
      status: 'ready',
      provider: only.id,
      label: only.label || only.name || only.driver || only.id,
      model: '',
      effort: '',
      agyPermission: 'full',
    }
  }
  return {
    ok: false,
    code: 'AMBIGUOUS_PROVIDER',
    status: 'needs_selection',
    message: '该项目还没有可沿用的历史执行器，且有多个可用执行器，请回工作台创建并选择执行器。',
  }
}

export function providerDisplayLabel(providerId, info) {
  if (info?.name) return info.name
  const driver = String(providerId || '').split('.')[0]
  return { codex: 'Codex', agy: 'Antigravity', dsh: 'DeepSeek Harness', grok: 'Grok', cursor: 'Cursor' }[driver] || driver || '未知执行器'
}

export function mergeVisibleMessages(rows) {
  const merged = []
  for (const row of rows) {
    if (row.role === 'user') {
      merged.push({ ...row, parts: [row.text] })
      continue
    }
    if (row.role !== 'assistant') continue
    const previous = merged.at(-1)
    const sameReply = previous?.role === 'assistant' && previous.turnId === row.turnId
    if (sameReply && (row.status === 'continuation' || (row.status === '' && previous.status === ''))) {
      previous.parts.push(row.text)
      if (!previous.phase && row.phase) previous.phase = row.phase
      continue
    }
    if (row.status === 'continuation') continue
    merged.push({ ...row, parts: [row.text] })
  }
  return merged.map(({ parts, ...rest }) => ({ ...rest, body: parts.join('') }))
}

export function extractPendingSummary(bodies) {
  const kinds = new Set()
  let count = 0
  for (const raw of bodies) {
    count += 1
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed?.questions) && parsed.questions.length) kinds.add('question')
      else kinds.add('approval')
    } catch {
      kinds.add('approval')
    }
  }
  return {
    count,
    kinds: [...kinds],
    ...(count > 0 ? { note: '有待用户在工作台处理的确认项，桌宠无法代为批准或回答。' } : {}),
  }
}

export function selectTurnReplies(messages) {
  const assistants = messages.filter(item => item.role === 'assistant' && item.body.trim())
  const chosen = finalReply(assistants)
  return {
    hasFinalReply: Boolean(chosen),
    selected: chosen ? messages.filter(item => item.role === 'user' || item === chosen) : messages.filter(item => item.role === 'user' || item.body.trim()),
  }
}
