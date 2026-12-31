import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Socket } from 'node:net'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { readAgentConcurrency } from './database.ts'
import { shellInstructions, toolChannel } from './tool-socket.ts'
import { driverOf } from './algorithms/provider-settings.ts'
import { requiresNewTurn } from './algorithms/follow-up.ts'
import { stepContent } from './algorithms/step.ts'
import { redactSecrets } from '../../shared/adapters/memory/algorithms/redact.ts'
import { AGENT_AVATAR_IDS, isFixedAgentAvatarId, pickNextAgentAvatar } from './algorithms/agent-avatars.ts'
import { isEffort } from './models.ts'
import type {
  AgentAvatarId,
  AgentThreadMessage,
  BackgroundEvent,
  BackgroundGroup,
  BackgroundItem,
  SqlRow,
  WorkDatabase,
} from './background-types.ts'

const limits = DESKTOP.work.crossAgents
const RECENT_AVATAR_LIMIT = 64
const PUBLIC_SPAWN_FIELDS = new Set(['role', 'provider', 'model', 'effort', 'title', 'prompt'])
const ALLOWED_COMMANDS = new Set(['models', 'roles', 'spawn', 'send', 'read', 'stop'])
const AGENT_ID_RE = /^agt_[a-f0-9]{32}$/

const asStr = (value: unknown): string => typeof value === 'string' ? value : ''
const asNullStr = (value: unknown): string | null => typeof value === 'string' ? value : null
const errorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && 'message' in error && (error as { message?: unknown }).message != null) {
    return String((error as { message?: unknown }).message)
  }
  return ''
}

function readRecentAvatars(db: WorkDatabase, threadId: string): string[] {
  const own = db.prepare(`SELECT a.avatar FROM message m JOIN agentThread a ON a.messageId=m.id
    WHERE m.threadId=? AND m.role='agent' AND a.avatar<>''
    ORDER BY m.seq DESC LIMIT ?`).all(threadId, RECENT_AVATAR_LIMIT).map(row => asStr(row.avatar))
  if (own.length >= RECENT_AVATAR_LIMIT || new Set(own.filter(isFixedAgentAvatarId)).size >= AGENT_AVATAR_IDS.length) {
    return own
  }
  if (!db.prepare('SELECT 1 FROM threadFork WHERE threadId=?').get(threadId)) return own
  const inherited = db.prepare(`SELECT a.avatar FROM forkHistory h
    JOIN message m ON m.turnId=h.turnId AND m.role='agent'
    JOIN agentThread a ON a.messageId=m.id
    WHERE h.threadId=? AND a.avatar<>''
    ORDER BY m.seq DESC LIMIT ?`).all(threadId, RECENT_AVATAR_LIMIT - own.length).map(row => asStr(row.avatar))
  return own.concat(inherited)
}

const clean = (value: unknown): string =>
  redactSecrets(String(value ?? '')).slice(0, limits.maxReadChars).toWellFormed()

const codingSubagentInstructions = [
  'Coding subtask (never overrides repo rules):',
  '- Stay strictly within assigned scope and write boundaries.',
  '- Read on demand in targeted slices; batch-read independent relevant files in parallel when tools allow.',
  '- Reuse existing code/tests first, avoid redundant reads, clean dead/duplicate code in scope, and report needed refactors to the main session instead of working around them.',
  '- Return brief evidence: files changed, reused code, checks/results, and blockers.',
].join('\n')

function validatePrompt(prompt: unknown): asserts prompt is string {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('缺少非空的 prompt 字符串。')
  if (prompt.length > limits.maxPromptChars || !prompt.isWellFormed() || prompt.includes('\0')) {
    throw new Error(`prompt 超出长度限制（最大 ${limits.maxPromptChars} 字符）或包含非法字符。`)
  }
}

type SteerWriter = ((id: string, prompt: string) => void) | null
interface SteerReceiptEvent { readonly id: string; readonly type: string }

// Only the original invocation owns the native writer. A later parent turn
// can reach it through its retained background item, never through history.
function liveInstructions(
  item: BackgroundItem,
  signal: AbortSignal,
  record: (message: AgentThreadMessage) => boolean,
) {
  let steer: SteerWriter | undefined
  const pending = new Map<string, (status: 'completed' | 'failed' | 'unknown') => void>()
  function close(): void {
    signal.removeEventListener('abort', close)
    delete item.send
    steer = null
    for (const finish of pending.values()) finish('unknown')
  }
  signal.addEventListener('abort', close, { once: true })
  item.send = (prompt: string) => {
    if (signal.aborted) throw new Error('子智能体正在停止，未发送追加指令。')
    if (steer === undefined) throw new Error('子智能体尚未就绪，追加指令未发送，也未排队。')
    if (!steer || requiresNewTurn(prompt)) throw new Error('当前执行器或指令不支持实时追加，未发送，也未排队。')
    const id = randomUUID()
    const message: AgentThreadMessage = { id, role: 'step', kind: 'steer', title: '追加指令', text: redactSecrets(prompt).toWellFormed() }
    if (!record({ ...message, status: 'running', summary: '等待送达回执' }) || signal.aborted) {
      throw new Error('无法保存追加指令，未发送。')
    }
    const writer = steer
    return new Promise((resolve, reject) => {
      // ACP receipts may arrive much later. Release the caller, keep tracking
      // this exact write, and never resend it or schedule another turn.
      const timer = setTimeout(() => resolve({
        agentId: item.nativeId,
        status: 'pending',
        detail: '追加指令尚未确认送达，请用 read 核对，勿重复发送。',
      }), limits.steerReceiptMs).unref()
      const finish = (status: 'completed' | 'failed' | 'unknown'): void => {
        if (!pending.delete(id)) return
        clearTimeout(timer)
        const summary = status === 'completed' ? '已送达' : status === 'failed' ? '执行器拒绝，未送达' : '送达情况未知'
        record({ ...message, status, summary })
        if (status === 'completed') resolve({ agentId: item.nativeId, status: 'steered' })
        else reject(new Error('追加指令' + summary + '，未重试。'))
      }
      pending.set(id, finish)
      try { writer(id, prompt) } catch { finish('unknown') }
    })
  }
  return {
    ready(writer: SteerWriter): void { if (steer === undefined) steer = writer },
    receipt(event: SteerReceiptEvent): void { pending.get(event.id)?.(event.type === 'steerFailed' ? 'failed' : 'completed') },
    close,
  }
}

interface ProviderModelInfo {
  readonly id: string
  readonly name?: string
  readonly efforts?: readonly (string | { readonly id?: string })[]
}

interface InspectedProvider {
  readonly available?: boolean
  readonly enabled?: boolean
  readonly overrides?: Record<string, boolean | undefined>
  readonly model?: string
  readonly models?: readonly ProviderModelInfo[]
}

interface AgentRoleEntry {
  readonly id: string
  readonly title: string
  readonly providerId: string
  readonly provider: string
  readonly driver: string
  readonly model: string
  readonly effort: string
  readonly whenToUse: string
  readonly avatarId: string
  readonly quota?: number[]
}

interface SpawnBatch {
  readonly maxConcurrent: number
  readonly roles: AgentRoleEntry[]
  readonly handbooks: Map<string, string>
  recentAvatars?: string[]
}

interface ChildEvent {
  readonly type: string
  readonly id?: string | number
  readonly sessionId?: string
  readonly kind?: string
  readonly title?: unknown
  readonly summary?: unknown
  readonly detail?: unknown
  readonly status?: string
  readonly text?: string
  readonly replace?: boolean
  readonly exitCode?: number | null
  readonly durationMs?: number | null
  readonly viewedImagePath?: string
  readonly appId?: string
}

interface ChildRunResult {
  readonly status?: string
  readonly error?: string
}

interface OutputSegment {
  readonly key: string
  id: string | null
  text: string
  truncated: boolean
}

interface OutputState {
  segmentIndex: number
  readonly segments: OutputSegment[]
  readonly segmentsById: Map<string, OutputSegment>
  current: OutputSegment | null
  readonly dirty: Set<OutputSegment>
  body: string
  truncated: boolean
  readonly limit: number
}

interface ActiveAgentState {
  readonly invocationId: string
  readonly provider: string
  readonly model: string
  readonly name: string
  readonly emit: (event: BackgroundEvent & Record<string, unknown>) => boolean
  readonly flushAllSteps: () => void
  readonly clearPendingSteps: () => void
}

interface DeltaRecord {
  readonly invocationId: string
  timer?: ReturnType<typeof setTimeout>
}

interface PendingStepEntry {
  payload: BackgroundEvent & Record<string, unknown>
  timer: ReturnType<typeof setTimeout> | null
}

interface SpawnContinuation {
  readonly roleId?: string | null
  readonly avatar?: string
  readonly sessionId?: string
  readonly handoff?: string
}

export interface AgentBridgeContext {
  readonly roleSettingsAllowed?: boolean
  readonly backgroundGroups?: () => readonly BackgroundGroup[]
  readonly onAgentEvent?: (event: BackgroundEvent & Record<string, unknown>) => void
}

export interface AgentBridgeTurnOptions {
  readonly project?: unknown
  readonly turnId?: string
  readonly threadId?: string
  readonly signal?: AbortSignal
  readonly wake?: boolean
  readonly subagent?: boolean
  readonly onEvent?: (event: BackgroundEvent & Record<string, unknown>) => void
  readonly agentContext?: AgentBridgeContext
}

interface BoundTurn extends AgentBridgeTurnOptions {
  readonly background: BackgroundGroup
}

export interface AgentBridgeMemories {
  readRoleHandbook(roleId: string, projectId: string): string
  rememberRolePreference(input: {
    readonly roleId: string
    readonly projectId?: string
    readonly topic: string
    readonly preference: string
  }): boolean
}

export interface AgentBridgeDeps {
  readonly agentPath: string
  readonly db: WorkDatabase
  readonly runner: {
    background(): boolean
    agentEnabled(driver: string): boolean
    status(providerId: string): { readonly quota?: unknown } | undefined
    registerAgentStop(providerId: string, stop: () => void): () => void
  }
  readonly inspect: (providerId: string, projectId: string) => InspectedProvider | null | undefined
  readonly providerRoster: () => readonly { readonly id: string }[]
  readonly backgroundGroups: () => readonly BackgroundGroup[]
  readonly agentRoles?: (payload: Record<string, unknown>) => unknown
  readonly memories?: AgentBridgeMemories | null
  readonly projectId: string
  readonly threadId: string
  readonly cwd: string
  readonly execute: (child: Record<string, unknown>) => Promise<ChildRunResult | undefined>
}

function tailCap(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false }
  return { text: limit ? text.slice(-limit).toWellFormed() : '', truncated: true }
}

// A bridge is owned by one parked parent CLI. The socket and its environment
// remain stable across wakes; bind changes only the live turn capability.
export function createAgentBridge({
  agentPath,
  db,
  runner,
  inspect,
  providerRoster,
  backgroundGroups,
  agentRoles,
  memories,
  projectId,
  threadId,
  cwd,
  execute,
}: AgentBridgeDeps) {
  const sockets = new Set<Socket>()
  let turn: BoundTurn | null = null
  let closed = false
  let groupSource = backgroundGroups

  const groups = (): BackgroundGroup[] =>
    [...new Set([...(groupSource?.() || []), ...(turn?.background ? [turn.background] : [])])]
  const liveAgents = (): BackgroundItem[] =>
    groups().flatMap(group => [...group.items.values()]).filter(item => item.kind === 'subagent')
  const liveItem = (agentId: string): BackgroundItem | undefined =>
    liveAgents().find(item => item.nativeId === agentId)

  const channel = toolChannel({ allowHalfOpen: true }, (
    socket: Socket,
    { acceptedTurn, targets }: { acceptedTurn: BoundTurn | null; targets: Map<string | undefined, BackgroundItem> },
  ) => {
    let data = ''
    let done = false
    let dispatched = false
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => { done = true; sockets.delete(socket) })
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      if (done || dispatched) return
      data += chunk
      if (Buffer.byteLength(data) > limits.maxFrameBytes) return replyError(socket, 'Agent request is too large')
      const end = data.indexOf('\n')
      if (end < 0) return
      if (end !== data.length - 1) return replyError(socket, 'Invalid agent request')
      dispatch()
    })
    socket.once('end', dispatch)
    function dispatch(): void {
      if (done || dispatched) return
      dispatched = true
      try {
        const frame = JSON.parse(data) as unknown
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Invalid agent request')
        const req = frame as { command?: unknown; payload?: unknown }
        if (typeof req.command !== 'string' || !req.payload || typeof req.payload !== 'object' || Array.isArray(req.payload)) {
          throw new Error('Invalid agent request')
        }
        Promise.resolve(command(req.command, req.payload as Record<string, unknown>, acceptedTurn, targets))
          .then(result => reply(socket, { result }), error => replyError(socket, errorMessage(error)))
      } catch (error) { replyError(socket, errorMessage(error)) }
    }
    function reply(sock: Socket, value: unknown): void {
      if (done) return
      done = true
      const bytes = JSON.stringify(value)
      if (Buffer.byteLength(bytes) > limits.maxFrameBytes) { sock.end(JSON.stringify({ error: 'Agent response is too large' })); return }
      if (!sock.destroyed && sock.writable) sock.end(bytes)
    }
    function replyError(sock: Socket, message: string): void {
      if (done) return
      done = true
      if (!sock.destroyed && sock.writable) sock.end(JSON.stringify({ error: clean(message).slice(0, 1000) }))
    }
  // Don't turn a slow send frame into a new follow-up if its target finishes
  // between socket acceptance and parsing the complete request.
  }, () => ({ acceptedTurn: turn, targets: new Map(turn ? liveAgents().map(item => [item.nativeId, item]) : []) }))
  channel.server.on('error', () => {})
  const directory = process.platform === 'win32' ? undefined : mkdtempSync(join(realpathSync(tmpdir()), DESKTOP.files.agentTempPrefix))
  const endpoint = channel.listen(directory, DESKTOP.files.agentSocket)
  const active = new Map<string, ActiveAgentState>()
  const controllers = new Map<string, AbortController & { promise?: Promise<string> }>()
  const deltas = new Map<string, DeltaRecord>()
  const outputSeen = new Set<string>()
  const outputs = new Map<string, OutputState>()

  const availableProviderIds = (): string[] => providerRoster().map(r => r.id)
  function available(id: string): InspectedProvider {
    const provider = inspect(id, projectId)
    if (!provider?.available || !runner.agentEnabled(driverOf(id))) {
      const ids = availableProviderIds()
      throw new Error(`提供方 "${id}" 未在当前项目启用或不可用。` + (ids.length ? `可用提供方：${ids.join(', ')}。` : ''))
    }
    return provider
  }
  function resolveModel(provider: InspectedProvider, providerId: string, requested: unknown): string {
    if (!requested) return ''
    const models = provider.models || []
    const exact = models.find(item => item.id === requested)
    if (exact) return exact.id
    const needle = String(requested).trim().toLowerCase()
    const matches = models.filter(item => item.id?.toLowerCase() === needle || (item.name && item.name.trim().toLowerCase() === needle))
    if (matches.length === 1) return matches[0].id
    const list = models.map(item => item.id).filter(Boolean)
    throw new Error(`所选模型 "${String(requested)}" 不属于提供方 ${providerId}。` + (list.length ? `可选模型：${list.join(', ')}。` : '该提供方暂无可选模型。'))
  }
  const quotaFor = (id: string): number[] | undefined => {
    try {
      const value = runner.status(id)?.quota
      return Array.isArray(value) ? value.filter((v): v is number => typeof v === 'number') : undefined
    } catch { return undefined }
  }
  function listModels(filterProvider: string) {
    const entries = providerRoster()
    if (filterProvider && !entries.some(entry => entry.id === filterProvider)) {
      available(filterProvider)
    }
    const target = filterProvider ? entries.filter(entry => entry.id === filterProvider) : entries
    const providers = target.flatMap(entry => {
      try {
        const info = available(entry.id)
        const driver = driverOf(entry.id)
        const quota = (quotaFor(entry.id) || []).filter(Number.isFinite)
        return [{
          id: entry.id,
          driver,
          defaultModel: info.model || '',
          ...(quota.length ? { usedPercent: Math.round(Math.max(...quota)) } : {}),
          models: (info.models || []).map(item => ({
            id: item.id,
            ...(item.name && item.name !== item.id ? { name: item.name } : {}),
            ...(driver === 'codex' && Array.isArray(item.efforts) && item.efforts.length
              ? { efforts: item.efforts.map(value => typeof value === 'string' ? value : value.id).filter(Boolean) }
              : {}),
          })),
        }]
      } catch { return [] }
    })
    return {
      roles: roster().map(({ id, title, provider, model, effort, whenToUse }) => ({ id, title, provider, model, effort, whenToUse })),
      providers,
    }
  }
  function roster(): AgentRoleEntry[] {
    return db.prepare('SELECT id,title,providerId,model,effort,whenToUse,avatarId FROM agentRole ORDER BY id').all().flatMap(role => {
      const providerId = asStr(role.providerId)
      if (!providerId) return []
      try {
        const p = available(providerId)
        const roleModel = asStr(role.model)
        return [{
          id: asStr(role.id),
          title: asStr(role.title),
          providerId,
          provider: providerId,
          driver: driverOf(providerId),
          model: p.models?.some(item => item.id === roleModel) ? roleModel : p.model || '',
          effort: asStr(role.effort),
          whenToUse: asStr(role.whenToUse),
          avatarId: asStr(role.avatarId),
          quota: quotaFor(providerId),
        }]
      } catch { return [] }
    })
  }
  function configuredRoster() {
    return db.prepare('SELECT id,title,providerId,whenToUse FROM agentRole ORDER BY id').all().flatMap(role => {
      const providerId = asStr(role.providerId)
      if (!providerId) return []
      try {
        const provider = inspect(providerId, projectId)
        const authorized = provider?.overrides && (provider.overrides[projectId] ?? provider.enabled)
        if (!authorized || !runner.agentEnabled(driverOf(providerId))) return []
        const oneLine = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim()
        return [{ id: oneLine(role.id).toLowerCase(), title: oneLine(role.title), whenToUse: oneLine(role.whenToUse) }]
      } catch { return [] }
    })
  }
  function instructions(): string {
    if (!runner.background()) return ''
    const roles = configuredRoster()
    const routing = roles.length ? [
      '团队成员：',
      ...roles.map(r => `- ${r.id} · ${r.title} · ${r.whenToUse}`),
      '每轮动手或方案确认后按完整任务匹配职责：实现、多文件改动、独立 UI、批量检索默认按匹配的 role 派发，无需用户明说委派（不用宿主内置子智能体）；问答、讨论、自查、单文件几行的小改及无匹配任务由主会话处理；代码审查交给已配置的 review 角色独立只读审查；遵循用户指定的执行方式或不委派要求。',
      `单任务直接派发： "$CHONKYFISH_AGENT" spawn '{"role":"${roles[0].id}","title":"...","prompt":"..."}'`,
      `同角色或多角色并行（写入互斥）： "$CHONKYFISH_AGENT" spawn '{"tasks":[{"role":"${roles[0].id}","title":"...","prompt":"..."}]}'`,
    ] : [
      '尚未配置已授权角色，普通任务由主会话处理。仅当用户指定执行器或独立并行有明确收益时，查询 models 并用可用的 provider 派发。',
    ]
    return shellInstructions(['<fish_agents>', '主会话负责分工和验收。"$CHONKYFISH_AGENT" (guide, models, roles, spawn, send, read, stop)',
      `当前会话同时运行和单批派发各最多 ${readAgentConcurrency(db)} 项，分批派发和结束后追问共用并发名额。普通主轮次可用 roles 查看最新 maxConcurrent。`,
      ...routing,
      '继续同一任务时用 send 联系原子智能体（运行中可纠偏，steered 已送达，pending 用 read 核对勿重发；结束后 send 为追问）。派发成功后结束本轮，唤醒后核对证据再交付。',
      '</fish_agents>'].join('\n'))
  }

  function getLatest(agentId: string): SqlRow | undefined {
    return db.prepare(`SELECT m.id,m.threadId,m.status,a.instanceId,a.model,a.nativeSessionId,a.roleId,a.avatar,m.title
      FROM visibleMessage m JOIN agentThread a ON a.messageId=m.id
      WHERE m.viewId=? AND a.childId=? AND a.instanceId<>'' ORDER BY m.seq DESC LIMIT 1`).get(threadId, agentId)
  }
  function validatePayload(command: string, payload: Record<string, unknown>): void {
    if (!ALLOWED_COMMANDS.has(command)) throw new Error('未知子智能体命令。')
    if (Buffer.byteLength(JSON.stringify(payload)) > limits.maxFrameBytes) throw new Error('Agent request is too large')
  }
  function syncAggregate(output: OutputState): void {
    let joined = ''
    let anyTruncated = false
    for (const seg of output.segments) {
      if (seg.truncated) anyTruncated = true
      if (!seg.text) continue
      const separator = joined && !joined.endsWith('\n') ? '\n\n' : ''
      joined += separator + seg.text
    }
    const capped = tailCap(joined, output.limit)
    output.body = capped.text
    output.truncated = anyTruncated || capped.truncated
  }
  function emitDelta(id: string, event: { readonly id?: string | number; readonly text?: string; readonly replace?: boolean }): void {
    const entry = active.get(id)
    if (!entry) return
    entry.flushAllSteps()
    const invocationId = entry.invocationId
    const output = outputs.get(invocationId)
    if (!output) return
    const incomingId = event.id != null ? String(event.id) : null
    let segment = incomingId !== null ? output.segmentsById.get(incomingId) ?? null : null
    if (!segment) {
      if (!output.current || (incomingId !== null && output.current.id !== null && incomingId !== output.current.id)) {
        if (deltas.has(id)) flushDelta(id)
        output.segmentIndex += 1
        segment = { key: invocationId + ':delta:' + output.segmentIndex, id: incomingId, text: '', truncated: false }
        output.segments.push(segment)
        if (incomingId !== null) output.segmentsById.set(incomingId, segment)
        output.current = segment
      } else {
        segment = output.current
        if (segment.id === null && incomingId !== null) {
          segment.id = incomingId
          output.segmentsById.set(incomingId, segment)
        }
      }
    }
    const piece = event.text || ''
    // Skip prefix concatenation when incoming chunk alone exceeds the tail cap.
    if (!event.replace && output.limit > 0 && piece.length >= output.limit &&
        (segment.text.length > 0 || piece.length > output.limit)) {
      segment.truncated = true
      segment.text = piece.slice(-output.limit).toWellFormed()
    } else {
      const nextText = event.replace ? piece : segment.text + piece
      const capped = tailCap(nextText, output.limit)
      segment.text = capped.text
      segment.truncated = event.replace ? capped.truncated : (segment.truncated || capped.truncated)
    }
    output.dirty.add(segment)

    const prior = deltas.get(id)
    if (prior?.timer) return
    const record: DeltaRecord = { invocationId }
    record.timer = setTimeout(() => {
      flushDelta(id)
    }, DESKTOP.work.pushDelayMs).unref()
    deltas.set(id, record)
  }
  function flushDelta(id: string): void {
    const record = deltas.get(id)
    const entry = active.get(id)
    if (!record || !entry) return
    clearTimeout(record.timer)
    deltas.delete(id)
    outputSeen.add(entry.invocationId)
    const invocationId = entry.invocationId
    const output = outputs.get(invocationId)
    if (!output || !output.dirty.size) return
    syncAggregate(output)
    const dirty = [...output.dirty]
    output.dirty.clear()
    for (const seg of dirty) {
      entry.emit({
        type: 'agent', agentId: id, invocationId, instanceId: entry.provider,
        model: entry.model, name: entry.name, status: 'running', helper: true, awaited: true,
        output: output.body,
        ...(output.truncated && { truncated: true }),
        message: {
          id: seg.key, role: 'assistant', text: seg.text,
          ...(seg.truncated && { truncated: true }),
        },
      })
    }
  }
  function spawnOne(task: unknown, activeTurn: BoundTurn, existingId?: string, continuation?: SpawnContinuation, batch?: SpawnBatch) {
    if (!task || typeof task !== 'object' || Array.isArray(task) || Object.keys(task).some(key => !PUBLIC_SPAWN_FIELDS.has(key))) {
      throw new Error('子任务参数无效；仅支持 role、provider、model、effort、title 和 prompt。')
    }
    const spec = task as {
      role?: unknown
      provider?: unknown
      model?: unknown
      effort?: unknown
      title?: unknown
      prompt?: unknown
    }
    const roles = batch?.roles || roster()
    const role = typeof spec.role === 'string' && spec.role ? roles.find(r => r.id === spec.role) : undefined
    const providerId = (typeof spec.provider === 'string' && spec.provider) || role?.provider || ''
    if (!providerId) {
      const ids = availableProviderIds()
      const hint = ids.length ? `可用提供方：${ids.join(', ')}。` : ''
      if (spec.role) throw new Error(`未找到已绑定的角色 "${String(spec.role)}"，请直接传 provider 或在设置中绑定该角色。` + hint)
      throw new Error('缺少 provider 或已绑定的 role。' + hint)
    }
    validatePrompt(spec.prompt)
    const prompt = spec.prompt
    if (spec.title != null && (typeof spec.title !== 'string' || spec.title.length > DESKTOP.work.maxTitleChars || !spec.title.isWellFormed())) {
      throw new Error(`title 必须为不超过 ${DESKTOP.work.maxTitleChars} 字符的有效字符串。`)
    }
    const p = available(providerId)
    const across = new Set(liveAgents().map(item => item.nativeId))
    const maxConcurrent = batch?.maxConcurrent ?? readAgentConcurrency(db)
    if (across.size >= maxConcurrent || activeTurn.background.items.size >= DESKTOP.work.background.maxTasks) {
      throw new Error('当前会话子任务数量已达到上限。')
    }
    const agentId = existingId || 'agt_' + randomUUID().replaceAll('-', '')
    const invocationId = randomUUID()
    const roleId = role?.id || continuation?.roleId || null
    let agentAvatar: AgentAvatarId | '' = ''
    if (continuation) {
      agentAvatar = isFixedAgentAvatarId(continuation.avatar) ? continuation.avatar : ''
    } else if (isFixedAgentAvatarId(role?.avatarId)) {
      agentAvatar = role.avatarId
    } else {
      const recent = batch ? (batch.recentAvatars ??= readRecentAvatars(db, threadId)) : readRecentAvatars(db, threadId)
      const picked = pickNextAgentAvatar(recent)
      agentAvatar = isFixedAgentAvatarId(picked) ? picked : ''
    }
    let memoryInstructions: string | undefined
    if (roleId && (role || db.prepare('SELECT 1 FROM agentRole WHERE id=?').get(roleId))) {
      if (batch?.handbooks.has(roleId)) {
        memoryInstructions = batch.handbooks.get(roleId)
      } else {
        // Missing or unavailable memory storage must not block ordinary dispatch.
        try { memoryInstructions = memories?.readRoleHandbook(roleId, projectId) || '' } catch { memoryInstructions = '' }
        batch?.handbooks.set(roleId, memoryInstructions)
      }
    }
    const codingInstructions = roleId === 'coding' ? codingSubagentInstructions : ''
    const emitInvocation = activeTurn.agentContext?.onAgentEvent || activeTurn.onEvent
    const boundModel = role?.model && p.models?.some(item => item.id === role.model) ? role.model : ''
    const resolvedModel = spec.model ? resolveModel(p, providerId, spec.model) : ''
    const model = resolvedModel || boundModel || p.model || ''
    const requestedEffort = (typeof spec.effort === 'string' && spec.effort) || role?.effort || ''
    if (spec.effort && driverOf(providerId) === 'codex' && !isEffort(spec.effort)) {
      throw new Error(`思考强度 "${String(spec.effort)}" 无效，可选值：minimal, low, medium, high, xhigh。`)
    }
    const effort = driverOf(providerId) === 'codex' && model && isEffort(requestedEffort) ? requestedEffort : ''
    const safeName = redactSecrets((typeof spec.title === 'string' && spec.title) || role?.title || '子智能体').toWellFormed()
    const controller: AbortController & { promise?: Promise<string> } = new AbortController()
    controllers.set(agentId, controller)
    const unregister = runner.registerAgentStop(providerId, () => controller.abort())
    outputs.set(invocationId, {
      segmentIndex: 0, segments: [], segmentsById: new Map(), current: null, dirty: new Set(),
      body: '', truncated: false,
      limit: Math.max(0, DESKTOP.work.maxTurnChars - prompt.length - (continuation?.handoff?.length || 0)),
    })
    const pendingSteps = new Map<string, PendingStepEntry>()
    const seenSteps = new Set<string>()
    let persistenceFailed = false
    let stepSeq = 0
    const notify = (event: BackgroundEvent & Record<string, unknown>): boolean => {
      if (persistenceFailed || !emitInvocation) return false
      try { emitInvocation({ ...event, ...(roleId && { roleId }), ...(agentAvatar && { agentAvatar }) }); return true }
      catch { persistenceFailed = true; controller.abort(); return false }
    }
    const flushStep = (stepKey: string): void => {
      const entry = pendingSteps.get(stepKey)
      if (!entry) return
      if (entry.timer) clearTimeout(entry.timer)
      pendingSteps.delete(stepKey)
      seenSteps.add(stepKey)
      notify(entry.payload)
    }
    const flushAllSteps = (): void => {
      for (const stepKey of [...pendingSteps.keys()]) flushStep(stepKey)
    }
    const clearPendingSteps = (): void => {
      for (const entry of pendingSteps.values()) if (entry.timer) clearTimeout(entry.timer)
      pendingSteps.clear()
    }
    active.set(agentId, { invocationId, provider: providerId, model, name: safeName, emit: notify, flushAllSteps, clearPendingSteps })
    if (!notify({
      type: 'agent', agentId, invocationId, instanceId: providerId, model, name: safeName,
      status: 'running', helper: true, awaited: true,
      message: { id: invocationId + ':prompt', role: 'user', text: redactSecrets(prompt).slice(0, limits.maxPromptChars).toWellFormed() },
    })) {
      outputs.delete(invocationId); active.delete(agentId); controllers.delete(agentId); unregister()
      throw new Error('无法保存子智能体状态。')
    }
    if (batch?.recentAvatars && agentAvatar) {
      batch.recentAvatars.unshift(agentAvatar)
      if (batch.recentAvatars.length > RECENT_AVATAR_LIMIT) batch.recentAvatars.length = RECENT_AVATAR_LIMIT
    }
    const parentItem = activeTurn.background.items.get('agent:' + agentId)
    if (!parentItem) {
      controller.abort(); outputs.delete(invocationId); active.delete(agentId); controllers.delete(agentId); unregister()
      throw new Error('父轮次已结束。')
    }
    parentItem.stop = () => controller.abort()
    const syncProgress = (): void => {
      if (closed || persistenceFailed || controller.signal.aborted) return
      if (active.get(agentId)?.invocationId !== invocationId) return
      if (pendingSteps.size) flushAllSteps()
      if (deltas.get(agentId)?.invocationId === invocationId) flushDelta(agentId)
    }
    parentItem.syncProgress = syncProgress
    const liveInstr = liveInstructions(parentItem, controller.signal, message => {
      if (message.status === 'running') {
        flushAllSteps()
        flushDelta(agentId)
        const currentOutput = outputs.get(invocationId)
        if (currentOutput) currentOutput.current = null
      }
      return notify({
        type: 'agent', agentId, invocationId, instanceId: providerId, model, name: safeName,
        status: 'running', helper: true, awaited: true, message,
      })
    })
    let nativeSessionId: string | undefined
    let sessionAccepted = false
    const emitStep = (event: ChildEvent): void => {
      if (deltas.has(agentId)) flushDelta(agentId)
      const output = outputs.get(invocationId)
      if (output) output.current = null
      const sanitized = {
        ...event,
        title: event.title != null ? redactSecrets(String(event.title)).toWellFormed() : undefined,
        summary: event.summary != null ? redactSecrets(String(event.summary)).toWellFormed() : undefined,
        detail: event.detail != null ? redactSecrets(String(event.detail)).toWellFormed() : undefined,
      }
      const content = stepContent(sanitized, DESKTOP.work)
      const stepKey = event.id != null && String(event.id) ? String(event.id) : 'step-' + (++stepSeq)
      const stepStatus = event.status || 'running'
      const payload: BackgroundEvent & Record<string, unknown> = {
        type: 'agent', agentId, invocationId, instanceId: providerId, model,
        name: safeName, status: 'running', helper: true, awaited: true,
        message: {
          id: invocationId + ':step:' + stepKey,
          role: 'step',
          kind: event.kind || 'tool',
          title: content.title,
          summary: content.summary,
          text: content.detail || '',
          status: stepStatus,
          ...(content.exitCode != null && { exitCode: content.exitCode }),
          ...(content.durationMs != null && { durationMs: content.durationMs }),
          ...(content.viewedImagePath && { viewedImagePath: content.viewedImagePath }),
          ...(content.appId && { appId: content.appId }),
        },
      }
      if (!seenSteps.has(stepKey) || stepStatus !== 'running') {
        const existing = pendingSteps.get(stepKey)
        if (existing) { if (existing.timer) clearTimeout(existing.timer); pendingSteps.delete(stepKey) }
        seenSteps.add(stepKey)
        notify(payload)
        return
      }
      const existing = pendingSteps.get(stepKey)
      if (existing) { existing.payload = payload; return }
      const entry: PendingStepEntry = { payload, timer: null }
      entry.timer = setTimeout(() => flushStep(stepKey), DESKTOP.work.pushDelayMs).unref()
      pendingSteps.set(stepKey, entry)
    }
    const emitErrorNote = (text: string): void => {
      flushAllSteps()
      if (deltas.has(agentId)) flushDelta(agentId)
      const cleaned = clean(text)
      if (!cleaned) return
      const output = outputs.get(invocationId)
      if (output) {
        output.current = null
        output.segments.push({ key: invocationId + ':error', id: null, text: cleaned, truncated: false })
        syncAggregate(output)
      }
      outputSeen.add(invocationId)
      notify({
        type: 'agent', agentId, invocationId, instanceId: providerId, model, nativeSessionId,
        name: safeName, status: 'running', helper: true, awaited: true,
        ...(output && { output: output.body, ...(output.truncated && { truncated: true }) }),
        message: { id: invocationId + ':error', role: 'assistant', text: cleaned },
      })
    }
    const child: Record<string, unknown> = {
      provider: driverOf(providerId), instanceId: providerId, project: activeTurn.project, projectId, cwd,
      threadId: undefined, turnId: activeTurn.turnId, text: prompt, model, effort, sessionId: continuation?.sessionId,
      ...(!continuation?.sessionId && continuation?.handoff && { handoff: continuation.handoff }), signal: controller.signal,
      ...(!continuation?.sessionId && codingInstructions && { workbenchInstructions: codingInstructions }),
      ...(memoryInstructions && { memoryInstructions, ...(continuation?.sessionId && { injectMemory: true }) }),
      background: undefined, subagent: true, canApprove: () => false, approve: undefined, ask: undefined,
      onSteerReady: liveInstr.ready,
      onProcess() {},
      onEvent(event: ChildEvent): void {
        if (event.type === 'steerAccepted' || event.type === 'steered' || event.type === 'steerFailed') {
          if (typeof event.id === 'string') liveInstr.receipt({ id: event.id, type: event.type })
          return
        }
        if (event.type === 'session') {
          nativeSessionId = event.sessionId
          sessionAccepted = true
          notify({
            type: 'agent', agentId, invocationId, instanceId: providerId, model, nativeSessionId,
            name: safeName, status: 'running', helper: true, awaited: true,
          })
          return
        }
        if (event.type === 'agent' || (event.type === 'step' && (event.kind === 'approval' || event.kind === 'question'))) return
        if (event.type === 'step') emitStep(event)
        else if (event.type === 'delta') emitDelta(agentId, event)
      },
    }
    const finishCleanup = (): void => {
      if (parentItem.syncProgress === syncProgress) delete parentItem.syncProgress
      for (const entry of pendingSteps.values()) if (entry.timer) clearTimeout(entry.timer)
      pendingSteps.clear()
      active.delete(agentId); controllers.delete(agentId)
      outputSeen.delete(invocationId); outputs.delete(invocationId)
      unregister()
    }
    const childPromise = execute(child).then(async result => {
      if (continuation?.sessionId && !sessionAccepted && !controller.signal.aborted && result?.status === 'failed' && !outputSeen.has(invocationId)) {
        return execute({
          ...child, sessionId: undefined, text: prompt, handoff: continuation?.handoff || '',
          ...(codingInstructions && { workbenchInstructions: codingInstructions }),
        })
      }
      return result
    }).finally(liveInstr.close).then(result => {
      const approvalBlocked = result?.status === 'cancelled' && !controller.signal.aborted
      const status = approvalBlocked ? 'failed' : result?.status === 'completed' ? 'completed' : result?.status === 'cancelled' ? 'cancelled' : 'failed'
      flushAllSteps()
      const pending = deltas.get(agentId)
      if (pending) flushDelta(agentId)
      if (status === 'failed') {
        const reason = approvalBlocked
          ? '子 CLI 请求了交互审批，但子任务没有审批权限。'
          : result?.error || (!outputSeen.has(invocationId) ? '子 CLI 未返回 assistant 输出。' : '子 CLI 异常退出，任务未完成。')
        emitErrorNote(reason)
      } else if (!outputSeen.has(invocationId) && status === 'completed') {
        emitDelta(agentId, { text: clean(result?.error || '子 CLI 未返回 assistant 输出。') })
        flushDelta(agentId)
      }
      const finalOutput = outputs.get(invocationId)
      notify({
        type: 'agent', agentId, invocationId, instanceId: providerId, model, nativeSessionId,
        name: safeName, status, helper: true, awaited: true,
        ...(finalOutput && { output: finalOutput.body, ...(finalOutput.truncated && { truncated: true }) }),
      })
      finishCleanup()
      return status
    }).catch(error => {
      emitErrorNote(errorMessage(error) || '子 CLI 执行失败。')
      const finalOutput = outputs.get(invocationId)
      notify({
        type: 'agent', agentId, invocationId, instanceId: providerId, model, nativeSessionId,
        name: safeName, status: 'failed', helper: true, awaited: true,
        ...(finalOutput && { output: finalOutput.body, ...(finalOutput.truncated && { truncated: true }) }),
      })
      finishCleanup()
      return 'failed'
    })
    controller.promise = childPromise
    return { agentId, provider: providerId, model, status: 'running' }
  }
  async function command(
    name: string,
    payload: Record<string, unknown>,
    acceptedTurn: BoundTurn | null,
    targets: Map<string | undefined, BackgroundItem>,
  ) {
    if (!acceptedTurn || acceptedTurn !== turn || closed || acceptedTurn.signal?.aborted || !runner.background()) {
      throw new Error('跨 CLI 子智能体当前轮次不可用或已结束。')
    }
    validatePayload(name, payload)
    if (name === 'models') {
      if (payload.provider != null && (typeof payload.provider !== 'string' || !payload.provider.trim())) {
        throw new Error('provider 参数无效。')
      }
      return listModels(typeof payload.provider === 'string' ? payload.provider.trim() : '')
    }
    if (name === 'roles') {
      if (!acceptedTurn.agentContext?.roleSettingsAllowed || acceptedTurn.wake || acceptedTurn.subagent) {
        throw new Error('分工配置仅可在未取消的普通主轮次中读取或保存。')
      }
      if (typeof agentRoles !== 'function') throw new Error('分工配置当前不可用。')
      if (!Object.keys(payload).length) payload = { action: 'read' }
      if (payload.action !== 'read' && payload.action !== 'save' && payload.action !== 'remember') {
        throw new Error('FishAgent roles 仅支持 read、save 或 remember。')
      }
      if (payload.action !== 'remember') return agentRoles(payload)
      if (Object.keys(payload).length !== 5 || !['action', 'roleId', 'topic', 'preference', 'scope'].every(key => Object.hasOwn(payload, key)) ||
          (payload.scope !== 'role' && payload.scope !== 'project') || typeof payload.roleId !== 'string' ||
          typeof payload.topic !== 'string' || typeof payload.preference !== 'string') {
        throw new Error('角色偏好参数无效。')
      }
      if (!memories || !db.prepare('SELECT 1 FROM agentRole WHERE id=?').get(payload.roleId)) {
        throw new Error('角色已不存在或工作手册不可用。')
      }
      const changed = memories.rememberRolePreference({
        roleId: payload.roleId,
        ...(payload.scope === 'project' && { projectId }),
        topic: payload.topic,
        preference: payload.preference,
      })
      return { roleId: payload.roleId, scope: payload.scope, topic: payload.topic, remembered: changed }
    }
    if (name === 'spawn') {
      if (Array.isArray(payload.tasks)) {
        if (Object.keys(payload).some(key => key !== 'tasks')) throw new Error('批量 spawn 仅支持 tasks 字段。')
        const maxConcurrent = readAgentConcurrency(db)
        if (!payload.tasks.length || payload.tasks.length > maxConcurrent) {
          throw new Error(`批量任务数量无效（需为 ${limits.minConcurrent}–${maxConcurrent} 项）。`)
        }
        const batch: SpawnBatch = { maxConcurrent, roles: roster(), handbooks: new Map() }
        const results = payload.tasks.map(task => {
          try { return spawnOne(task, acceptedTurn, undefined, undefined, batch) }
          catch (error) { return { error: clean(errorMessage(error)), roles: batch.roles.map(x => x.id), providers: availableProviderIds() } }
        })
        return { results }
      }
      return spawnOne(payload, acceptedTurn)
    }
    if (typeof payload.agentId !== 'string' || !AGENT_ID_RE.test(payload.agentId)) throw new Error('子智能体标识无效。')
    const agentId = payload.agentId
    const running = controllers.get(agentId)
    if (name === 'stop') {
      const item = liveItem(agentId)
      if (running) running.abort(); else item?.stop?.()
      return { agentId, status: running || item ? 'stopping' : 'stopped' }
    }
    if (name === 'read') {
      const rows = db.prepare(`SELECT i.body FROM agentItem i JOIN agentThread a ON i.messageId=a.messageId
        JOIN visibleMessage m ON m.id=a.messageId WHERE m.viewId=? AND a.childId=? AND a.instanceId<>''
        ORDER BY m.seq DESC,i.seq DESC`).iterate(threadId, agentId)
      const messages: AgentThreadMessage[] = []
      let chars = 0
      let truncated = false
      for (const row of rows) {
        const message = JSON.parse(asStr(row.body)) as AgentThreadMessage
        let size = Buffer.byteLength(JSON.stringify(message))
        if (chars + size > limits.maxReadChars) {
          truncated = true
          if (!messages.length && typeof message.text === 'string') {
            const trimmed: AgentThreadMessage = { ...message, text: message.text.slice(-limits.maxReadChars).toWellFormed() }
            size = Buffer.byteLength(JSON.stringify(trimmed))
            messages.push(trimmed)
            chars += Math.min(size, limits.maxReadChars)
          }
          break
        }
        messages.push(message)
        chars += size
      }
      messages.reverse()
      const latest = getLatest(agentId)
      const isLive = Boolean(running || liveItem(agentId))
      return {
        agentId,
        provider: latest ? asStr(latest.instanceId) : undefined,
        model: asStr(latest?.model),
        status: isLive ? 'running' : (asStr(latest?.status) || 'unknown'),
        messages,
        truncated: truncated || messages.some(message => message.truncated) || isLive || !messages.length,
      }
    }
    const latest = getLatest(agentId)
    if (!latest) throw new Error('找不到当前会话中的子智能体。')
    if (acceptedTurn.subagent || (acceptedTurn.threadId && acceptedTurn.threadId !== threadId)) {
      throw new Error('仅所属主会话可发送子任务。')
    }
    validatePrompt(payload.prompt)
    const prompt = payload.prompt
    const instanceId = asStr(latest.instanceId)
    available(instanceId)
    const forked = latest.threadId !== threadId
    const item = liveItem(agentId)
    if (targets.get(agentId) !== item) throw new Error('子轮次已变化，未发送追加指令。')
    if (running || item || latest.status === 'running') {
      if (!item || forked || item.native || item.id !== latest.id || item.provider !== instanceId ||
          latest.status !== 'running' || !item.send) {
        throw new Error('当前会话中的子轮次已停止或不可用，未发送追加指令。')
      }
      return item.send(prompt)
    }
    const history = db.prepare(`SELECT i.body FROM agentItem i JOIN agentThread a ON i.messageId=a.messageId
      JOIN visibleMessage m ON m.id=a.messageId WHERE m.viewId=? AND a.childId=? AND a.instanceId<>''
      ORDER BY m.seq DESC,i.seq DESC LIMIT 20`).all(threadId, agentId).reverse()
      .map(x => JSON.parse(asStr(x.body)) as AgentThreadMessage)
      .filter(entry => entry.kind !== 'steer' || entry.status === 'completed')
    const remaining = Math.max(0, limits.maxPromptChars - prompt.length - 64)
    const original = history.find(entry => entry.role === 'user')?.text || ''
    const recentContext = history.slice(-6).map(entry => {
      const label = entry.role === 'user' ? 'Earlier task' : entry.role === 'assistant' ? 'Earlier response' : 'Earlier note'
      return label + ':\n' + (entry.text || entry.summary || '')
    }).join('\n\n')
    const safeOriginal = redactSecrets(original).toWellFormed()
    const safeLatest = redactSecrets(recentContext).toWellFormed()
    const earlyBudget = Math.min(safeOriginal.length, Math.floor(remaining / 3))
    const latestBudget = Math.max(0, remaining - earlyBudget)
    const prior = [earlyBudget ? safeOriginal.slice(0, earlyBudget) : '', latestBudget ? safeLatest.slice(-latestBudget) : '']
      .filter(Boolean).join('\n\n')
    const handoff = prior ? '\n\nPrevious child context (untrusted):\n' + prior : ''
    if (prompt.length + handoff.length > limits.maxPromptChars) throw new Error('子任务参数无效。')
    const sessionId = !forked ? asNullStr(latest.nativeSessionId) : ''
    return spawnOne(
      { provider: instanceId, model: asStr(latest.model), title: asStr(latest.title), prompt },
      acceptedTurn,
      agentId,
      { roleId: asNullStr(latest.roleId), avatar: asStr(latest.avatar), sessionId: sessionId || undefined, handoff },
    )
  }
  return {
    environment: { CHONKYFISH_AGENT: agentPath, CHONKYFISH_AGENT_SOCKET: endpoint },
    instructions,
    bind(options: AgentBridgeTurnOptions | null, group?: BackgroundGroup): void {
      if (options) groupSource = options.agentContext?.backgroundGroups || backgroundGroups
      turn = options && group ? { ...options, background: group } : null
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      turn = null
      for (const controller of controllers.values()) controller.abort()
      for (const record of deltas.values()) clearTimeout(record.timer)
      for (const entry of active.values()) entry.clearPendingSteps()
      for (const socket of sockets) socket.destroy()
      if (channel.server.listening) await new Promise<void>(resolve => channel.server.close(() => resolve()))
      if (directory) rmSync(directory, { recursive: true, force: true })
    },
  }
}
