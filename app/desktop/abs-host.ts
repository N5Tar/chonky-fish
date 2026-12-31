/**
 * 桌面端 ABS 宿主适配器。
 * 对接 core/modules/abs/service.ts 所需的全部宿主契约（与 app/shared/adapters/abs/browser-evidence.ts 同形）：
 *   - environment()：基于当前桌面会话与 runtime.tools.has('web_search') 报告能力；
 *   - surfaceAction()：经 chat.deliver() 以旁白投递到桌面会话，不冒充主人；
 *   - 观测与活动事件：订阅 runtime 的 turn/start、turn/end、tool/call、tool/result、message，
 *     以及经 recordOwnerMessage() 上报的主人消息，产出 owner_message / exploration / activity_* 事件；
 *   - action selection lookup：支持 ABS service 注册与核验动作选择记录。
 */
import { createHash, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { AbsSelectionRecordView, AbsSelectionLookupKey } from '../../core/modules/abs/service.ts'
import { ABS_ACTION_INTENTS, ABS_NO_FEEDBACK_INTENTS } from '../../core/modules/abs/actions.ts'
import { DESKTOP, FILES, HOME_DIR, PERSONAL_PROFILE_CDP_TOOL } from '../../core/contracts/spec.ts'
import { browseEvidenceKey, shellWords } from '../shared/adapters/abs/browser-evidence.ts'
import { platform } from '../shared/platform/index.ts'

const ABS_ACTION_SOURCE = 'chonkyfish-abs-action'
const ACTION_INTENTS: ReadonlySet<string> = new Set(ABS_ACTION_INTENTS)
const NO_FEEDBACK_INTENTS: ReadonlySet<string> = new Set(ABS_NO_FEEDBACK_INTENTS)
const OBSERVED_TOOL_NAMES: ReadonlySet<string> = new Set(['web_search', 'read', 'read_image', 'write', 'edit', 'bash'])
const DISPATCH_STATUSES: ReadonlySet<string> = new Set(['reserved', 'enqueued', 'unknown'])
const SEQ_EPOCH_MS = 1700000000000
const CDP_SUFFIX = PERSONAL_PROFILE_CDP_TOOL.join('/')
const CDP_WIN_SUFFIX = PERSONAL_PROFILE_CDP_TOOL.join('\\')
const ERROR_PREFIX_RE = /^(工具执行失败：|没有这个工具：|工具参数不是合法 JSON：)/
const UNAVAILABLE_TOOL_RE = /^工具 .+ 当前不可用$/
const HTTP_URL_RE = /https?:\/\/[^\s<>"')\]`]+/g
const TRAILING_PUNCT_RE = /[.,;!?]+$/
const WIN_PYTHON_SCRIPT_RE = /^(\s*python3?\s+)("[^"]+"|\S+)(?=\s)/

const TURN_ERROR_CODES: ReadonlyMap<string, string> = new Map([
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

const STATUS_ERROR_CODES: ReadonlyMap<number, string> = new Map([
  [429, 'RATE_LIMIT'],
  [401, 'AUTH'],
  [403, 'AUTH'],
  [400, 'INVALID_REQUEST'],
  [422, 'INVALID_REQUEST'],
  [408, 'TIMEOUT'],
  [504, 'TIMEOUT'],
])

export type AbsSelectionRecord = AbsSelectionRecordView

export interface AbsActionSelectionLookup {
  find?(query: AbsSelectionLookupKey): AbsSelectionRecord | null | undefined
}

export interface AbsErrorLike {
  readonly name?: unknown
  readonly code?: unknown
  readonly status?: unknown
}

export interface AbsChatEntry {
  readonly role?: unknown
  readonly visible?: unknown
  readonly error?: unknown
  readonly content?: unknown
  readonly at?: unknown
}

export interface AbsToolCallPayload {
  readonly id?: unknown
  readonly callId?: unknown
  readonly name?: unknown
  readonly arguments?: unknown
}

export interface AbsTurnStartPayload {
  readonly sessionId?: unknown
  readonly source?: unknown
}

export interface AbsTurnEndPayload {
  readonly error?: AbsErrorLike | null
}

export interface AbsDeliverResult {
  readonly ok?: boolean
  readonly error?: string
}

export interface AbsChatPort {
  readonly sessionId?: unknown
  readonly tools?: { has?(name: string): boolean }
  isRunning?(): boolean
  on?(event: string, handler: (...args: unknown[]) => void): (() => void) | void
  deliver?(sessionId: string, text: string, options: { source: AbsActionSource }): Promise<AbsDeliverResult | null | undefined>
}

export interface AbsActionSource {
  readonly kind: typeof ABS_ACTION_SOURCE
  readonly selectionId: string
  readonly intent: string
  readonly reviewId: string | null | undefined
  readonly messageId: string
  readonly policyVersion: 'abs-action-v1'
}

export interface AbsResourcesLike {
  readonly paths?: {
    readonly abs?: unknown
    readonly proactive?: unknown
    readonly memory?: unknown
    readonly workspace?: unknown
    readonly personalProfile?: unknown
  }
}

export interface DesktopAbsHostOptions {
  readonly chat?: AbsChatPort
  readonly sessionId?: string
  readonly resources?: AbsResourcesLike | null
}

export interface AbsActionRejection {
  readonly accepted: false
  readonly definitive: true
  readonly status: 'rejected'
  readonly reason: string
}

export interface AbsActionUnknown {
  readonly accepted: false
  readonly definitive: false
  readonly status: 'unknown'
  readonly reason: 'deliver-outcome-unknown'
  readonly sessionId: string
  readonly reviewId: string | null | undefined
  readonly selectionId: string
  readonly messageId: string
}

export interface AbsActionAccepted {
  readonly accepted: true
  readonly status: 'accepted'
  readonly sessionId: string
  readonly selectionId: string
  readonly reviewId: string | null | undefined
  readonly messageId: string
}

export type AbsSurfaceActionResult = AbsActionRejection | AbsActionUnknown | AbsActionAccepted

export interface AbsSurfaceActionRequest {
  readonly text?: unknown
  readonly intent?: unknown
  readonly selectionId?: unknown
  readonly reviewId?: string | null
  readonly messageId?: string
  readonly expectedSessionId?: string
  readonly canDeliver?: () => string | null | undefined | false
}

export type AbsEventPayload = { readonly kind: string } & Record<string, unknown>
export type AbsListener = (event: AbsEventPayload) => void

export interface AbsEnvironment {
  readonly ownerSession:
    | { readonly available: false; readonly reason: string }
    | { readonly available: true; readonly sessionId: string; readonly busy: boolean; readonly queueBoundary: 'next-turn' }
  readonly search:
    | { readonly available: true }
    | { readonly available: false; readonly reason: string }
}

export interface DesktopAbsHost {
  boundSessionId(): string | null
  setActionSelectionLookup(lookup: AbsActionSelectionLookup | null | undefined): void
  getActionSelectionLookup(): AbsActionSelectionLookup | null
  subscribeObservation(callback: AbsListener): () => boolean
  subscribeActivity(callback: AbsListener): () => boolean
  recordOwnerMessage(): void
  environment(): Promise<AbsEnvironment>
  surfaceAction(request: AbsSurfaceActionRequest): Promise<AbsSurfaceActionResult>
  close(): void
}

interface RecordedCall {
  readonly seq: number
  readonly name: string
  readonly args: Record<string, unknown>
  readonly at: string
}

interface ActiveAction {
  readonly selection: AbsSelectionRecord | null
  readonly selectionId: string | null
  readonly messageId: string | null
  readonly intent: string | null
  readonly reviewId: string | null
  visibleEmitted: boolean
}

interface TurnRecord {
  readonly turn: number
  readonly sessionId: string
  readonly calls: Map<string, RecordedCall>
  toolCalls: number
  readonly stepSeen: boolean
  reviewId: string | null
  actionSelectionId: string | null
  action: ActiveAction | null
  inputSeen: boolean
  readonly mixed: boolean
}

interface PendingReview {
  readonly sessionId: string
  readonly reviewId: string | null | undefined
  readonly selectionId: string
  readonly intent: string
  readonly timer: ReturnType<typeof setTimeout>
}

interface TurnDiagnostic {
  readonly phase: 'not_executed' | 'before_tools' | 'during_tools' | 'after_tools'
  readonly code: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'
const nonEmptyText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const trimText = (value: unknown): string | null => (nonEmptyText(value) ? value.trim() : null)
const pickCallId = (call: AbsToolCallPayload | undefined): string | null =>
  nonEmptyText(call?.id) ? call.id : nonEmptyText(call?.callId) ? call.callId : null
const optPath = (value: unknown): string | null => (typeof value === 'string' ? resolve(value) : null)
const rejectAction = (reason: string): AbsActionRejection => ({ accepted: false, definitive: true, status: 'rejected', reason })

function httpUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    const { protocol } = new URL(value)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

function tryParseJson(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function resolveMaybeRelative(raw: unknown, workdir: unknown): string | null {
  const value = trimText(raw)
  if (!value) return null
  if (isAbsolute(value)) return resolve(value)
  return typeof workdir === 'string' && isAbsolute(workdir) ? resolve(workdir, value) : resolve(value)
}

function isAbsOwnPath(path: string, absDir: string | null): boolean {
  if (!path) return false
  if (absDir && platform.isWithin(absDir, path)) return true
  const parts = path.split(/[\\/]/)
  return parts.some((part, index) => part === HOME_DIR && parts[index + 1] === FILES.abs)
}

function extractHttpUrls(text: string): string[] {
  if (!text) return []
  const seen = new Set<string>()
  const matches = text.match(HTTP_URL_RE)
  if (!matches) return []
  for (const raw of matches) {
    const cleaned = raw.replace(TRAILING_PUNCT_RE, '')
    if (httpUrl(cleaned)) seen.add(cleaned)
  }
  return [...seen]
}

function isFlaggedError(value: unknown): boolean {
  return isRecord(value) && (value.isError === true || value.ok === false)
}

function isToolResultError(resultText: unknown, parsed: Record<string, unknown> | null): boolean {
  if (isFlaggedError(resultText) || isFlaggedError(parsed)) return true
  if (typeof resultText === 'string' && (ERROR_PREFIX_RE.test(resultText) || UNAVAILABLE_TOOL_RE.test(resultText))) {
    return true
  }
  return Boolean(parsed && (
    (typeof parsed.exitCode === 'number' && parsed.exitCode !== 0)
    || nonEmptyText(parsed.error)
    || isRecord(parsed.error)
  ))
}

function mapTurnErrorCode(error: AbsErrorLike | null | undefined): string {
  const code = String(error?.code ?? '').toUpperCase()
  return TURN_ERROR_CODES.get(code) ?? STATUS_ERROR_CODES.get(Number(error?.status)) ?? 'MODEL_ERROR'
}

function turnDiagnostic(error: AbsErrorLike | null | undefined, turn: TurnRecord): TurnDiagnostic | null {
  if (!turn.inputSeen || !turn.stepSeen) {
    return { phase: 'not_executed', code: error?.name === 'AbortError' ? 'ABORTED' : 'NOT_EXECUTED' }
  }
  if (!error) return null
  const phase = turn.toolCalls === 0 ? 'before_tools' : turn.calls.size > 0 ? 'during_tools' : 'after_tools'
  return error.name === 'AbortError'
    ? { phase: turn.toolCalls === 0 ? 'not_executed' : phase, code: 'ABORTED' }
    : { phase, code: mapTurnErrorCode(error) }
}

function hasVisibleAssistantText(entry: AbsChatEntry | null | undefined): boolean {
  if (!entry || entry.role !== 'assistant' || !entry.visible || entry.error) return false
  if (typeof entry.content === 'string') return nonEmptyText(entry.content)
  return Array.isArray(entry.content) && entry.content.some(part => isRecord(part) && part.type === 'text' && nonEmptyText(part.text))
}

function resolveCdpPath(configuredCdpPath: string | null, args: Record<string, unknown>): string | null {
  if (configuredCdpPath) return configuredCdpPath
  const words = shellWords(typeof args.command === 'string' ? args.command : '')
  if (!words || words.length !== 5) return null
  const script = words[1]
  return script === CDP_SUFFIX || script.endsWith('/' + CDP_SUFFIX) || script.endsWith('\\' + CDP_WIN_SUFFIX)
    ? resolveMaybeRelative(script, args.workdir)
    : null
}

function extractLocalEvidence(
  name: string,
  args: Record<string, unknown>,
  meta: Record<string, unknown>,
  parsed: Record<string, unknown> | null,
  resultText: unknown,
  path: string | null,
  allowedTarget: boolean,
): string | null {
  if (name === 'read') {
    if (Array.isArray(meta.lines)) {
      const texts: string[] = []
      let hasNonEmpty = false
      let allStrings = true
      for (const line of meta.lines) {
        if (!isRecord(line) || typeof line.text !== 'string') { allStrings = false; break }
        if (line.text.trim().length > 0) hasNonEmpty = true
        texts.push(line.text)
      }
      if (allStrings && hasNonEmpty) return texts.join('\n')
    }
    return path && !parsed && nonEmptyText(resultText) ? resultText : null
  }
  if (name === 'read_image') {
    const fromContent = Array.isArray(meta.content)
      ? meta.content.find(part =>
        isRecord(part) && part.type === 'image' && isRecord(part.attachment)
        && nonEmptyText(part.attachment.attachmentId) && Number(part.attachment.bytes) > 0)
      : undefined
    const attachment = isRecord(fromContent) && isRecord(fromContent.attachment)
      ? fromContent.attachment
      : isRecord(meta.attachment) ? meta.attachment : null
    if (attachment && nonEmptyText(attachment.attachmentId) && Number(attachment.bytes) > 0) return attachment.attachmentId
    return nonEmptyText(meta.attachmentId) && Number(meta.bytes) > 0 ? meta.attachmentId : null
  }
  if ((name === 'write' || name === 'edit') && allowedTarget) {
    if (Array.isArray(meta.diffs)) {
      const changed: string[] = []
      for (const diff of meta.diffs) {
        if (isRecord(diff) && typeof diff.oldText === 'string' && typeof diff.newText === 'string' && diff.oldText !== diff.newText) {
          changed.push(diff.newText)
        }
      }
      if (changed.length > 0) return changed.join('\n')
    }
    if (name === 'write' && nonEmptyText(args.content)) return args.content
    if (name === 'edit') {
      const oldText = args.oldText ?? args.old_string
      const newText = args.newText ?? args.new_string
      if (nonEmptyText(newText) && newText !== oldText) return newText
    }
  }
  return null
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw ?? {}
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function isValidWebSource(source: unknown): boolean {
  if (!isRecord(source) || !httpUrl(source.url)) return false
  return (source.title === undefined || typeof source.title === 'string')
    && (source.snippet === undefined || typeof source.snippet === 'string')
    && (source.publishedAt === undefined || typeof source.publishedAt === 'string')
}

function onChatEvent(
  chat: AbsChatPort,
  event: string,
  handler: (...args: unknown[]) => void,
  unsubscribes: Array<() => void>,
): void {
  if (typeof chat.on !== 'function') return
  const stop = chat.on(event, handler)
  if (typeof stop === 'function') unsubscribes.push(stop)
}

/**
 * 创建桌面端 ABS 宿主适配器。
 */
export function createDesktopAbsHost({ chat, sessionId = DESKTOP.sessionId, resources = null }: DesktopAbsHostOptions = {}): DesktopAbsHost {
  const observationListeners = new Set<AbsListener>()
  const activityListeners = new Set<AbsListener>()
  const pendingReviews = new Map<string, PendingReview>()
  const unsubscribes: Array<() => void> = []

  const absDir = optPath(resources?.paths?.abs)
    ?? (typeof resources?.paths?.proactive === 'string' ? resolve(dirname(resources.paths.proactive), FILES.abs) : null)
  const memoryRoot = optPath(resources?.paths?.memory)
  const workspaceRoot = optPath(resources?.paths?.workspace)
  const configuredCdpPath = typeof resources?.paths?.personalProfile === 'string'
    ? resolve(resources.paths.personalProfile, ...PERSONAL_PROFILE_CDP_TOOL)
    : null

  let actionLookup: AbsActionSelectionLookup | null = null
  let closed = false
  let seq = 0
  let turnCounter = 0
  let activeTurn: TurnRecord | null = null

  function nextSeq(): number {
    seq = Math.max(seq + 1, Math.max(1, (Date.now() - SEQ_EPOCH_MS) * 100))
    return seq
  }

  function boundSessionId(): string | null {
    return closed ? null : trimText(chat?.sessionId) ?? trimText(sessionId)
  }

  function notify(listeners: Set<AbsListener>, event: AbsEventPayload): void {
    if (closed) return
    for (const listener of listeners) {
      try { listener(event) } catch { /* listener error must not break desktop host */ }
    }
  }

  const emitObservation = (observation: AbsEventPayload): void => notify(observationListeners, observation)
  const emitActivity = (activity: AbsEventPayload): void => notify(activityListeners, activity)
  const emitLocal = (turn: TurnRecord, observation: AbsEventPayload): void => {
    if (!turn.action?.intent || !NO_FEEDBACK_INTENTS.has(turn.action.intent)) emitObservation(observation)
    emitActivity(observation)
  }

  const attributionFor = (turn: TurnRecord): 'unlinked' | 'self_review' | 'mixed' =>
    !turn.reviewId ? 'unlinked' : !turn.mixed && turn.inputSeen ? 'self_review' : 'mixed'

  function emitTurnActivity(turn: TurnRecord, phase: string, fields: Record<string, unknown>, at = new Date().toISOString()): void {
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

  function emitExploration(
    turn: TurnRecord,
    callId: string,
    recorded: RecordedCall,
    fields: Record<string, unknown>,
    local = true,
  ): void {
    const resultSeq = nextSeq()
    const event: AbsEventPayload = {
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

  function clearPending(messageId: string | null | undefined): void {
    if (!messageId) return
    const pending = pendingReviews.get(messageId)
    if (pending) clearTimeout(pending.timer)
    pendingReviews.delete(messageId)
  }

  function trustedAction(
    selectionId: unknown,
    sid: string,
    messageId: unknown,
    sourceIntent: unknown,
  ): AbsSelectionRecord | null {
    if (typeof actionLookup?.find !== 'function' || !nonEmptyText(selectionId) || !nonEmptyText(messageId)) return null
    let selection: AbsSelectionRecord | null | undefined
    try { selection = actionLookup.find({ selectionId, sessionId: sid, messageId }) } catch { return null }
    return selection
      && selection.sessionId === sid
      && selection.messageId === messageId
      && selection.selectionId === selectionId
      && selection.intent === sourceIntent
      && typeof selection.dispatchStatus === 'string'
      && DISPATCH_STATUSES.has(selection.dispatchStatus)
      ? selection
      : null
  }

  function createTurnRecord(sid: string): TurnRecord {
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

  function onTurnStart(payload: AbsTurnStartPayload = {}): void {
    if (closed) return
    const sid = trimText(payload?.sessionId) || boundSessionId()
    if (!sid) return
    const turn = createTurnRecord(sid)
    activeTurn = turn
    const source = isRecord(payload?.source) ? payload.source : null
    if (source?.kind !== ABS_ACTION_SOURCE) return

    const messageId = typeof source.messageId === 'string' ? source.messageId : null
    const selectionId = typeof source.selectionId === 'string' ? source.selectionId : null
    const sourceIntent = typeof source.intent === 'string' ? source.intent : null
    const sourceReviewId = typeof source.reviewId === 'string' ? source.reviewId : null
    clearPending(messageId)
    const selection = trustedAction(selectionId, sid, messageId, sourceIntent)
    turn.action = {
      selection,
      selectionId,
      messageId,
      intent: selection?.intent ?? sourceIntent,
      reviewId: selection?.reviewId ?? sourceReviewId,
      visibleEmitted: false,
    }
    if (selection) {
      turn.reviewId = selection.reviewId ?? null
      turn.actionSelectionId = selection.selectionId ?? null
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

  function onMessage(entry: AbsChatEntry | null | undefined): void {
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
      at: typeof entry.at === 'string' && entry.at ? entry.at : new Date().toISOString(),
    })
  }

  function onToolCall(call: AbsToolCallPayload = {}): void {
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
    const args = OBSERVED_TOOL_NAMES.has(name) ? parseToolArgs(call.arguments) : {}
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

  function onToolResult(call: AbsToolCallPayload = {}, resultText: unknown = ''): void {
    if (closed || !activeTurn) return
    const turn = activeTurn
    const callId = pickCallId(call)
    const recorded = callId ? turn.calls.get(callId) : null
    if (!callId || !recorded) return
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
      if (platform.name === 'win32' && configuredCdpPath && typeof recorded.args.command === 'string') {
        const command = recorded.args.command.replace(WIN_PYTHON_SCRIPT_RE, (raw, prefix: string, script: string) => (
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
      const meta = isRecord(parsed?.meta) ? parsed.meta : parsed ?? {}
      const rawPath = meta.path ?? recorded.args.path ?? recorded.args.file_path ?? null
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
    const meta = isRecord(parsed?.meta) ? parsed.meta : parsed
    if (meta && Array.isArray(meta.sources)) {
      if (!meta.sources.every(isValidWebSource)) return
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

  function onTurnEnd(payload: AbsTurnEndPayload = {}): void {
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

  if (chat) {
    onChatEvent(chat, 'turn/start', payload => onTurnStart(isRecord(payload) ? payload : undefined), unsubscribes)
    onChatEvent(chat, 'message', entry => onMessage(isRecord(entry) ? entry : undefined), unsubscribes)
    onChatEvent(chat, 'tool/call', call => onToolCall(isRecord(call) ? call : undefined), unsubscribes)
    onChatEvent(chat, 'tool/result', (call, resultText) => onToolResult(isRecord(call) ? call : undefined, resultText), unsubscribes)
    onChatEvent(chat, 'turn/end', payload => onTurnEnd(isRecord(payload) ? payload : undefined), unsubscribes)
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
        ? { available: true } as const
        : { available: false, reason: 'search-capability-unavailable' } as const
      if (!sid) return { ownerSession: { available: false, reason: 'no-panel-session' }, search }
      const busy = typeof chat?.isRunning === 'function' ? Boolean(chat.isRunning()) : false
      return { ownerSession: { available: true, sessionId: sid, busy, queueBoundary: 'next-turn' }, search }
    },
    async surfaceAction({ text: actionText, intent, selectionId, reviewId, messageId = randomUUID(), expectedSessionId, canDeliver }) {
      if (closed) return rejectAction('host-closed')
      if (!nonEmptyText(actionText) || typeof intent !== 'string' || !ACTION_INTENTS.has(intent) || !nonEmptyText(selectionId)) {
        return rejectAction('invalid-action')
      }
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

      let delivered: AbsDeliverResult | null | undefined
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
