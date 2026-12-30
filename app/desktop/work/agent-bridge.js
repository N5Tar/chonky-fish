import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.js'
import { readAgentConcurrency } from './database.js'
import { shellInstructions, toolChannel } from './tool-socket.js'
import { driverOf } from './algorithms/provider-settings.js'
import { requiresNewTurn } from './algorithms/follow-up.js'
import { stepContent } from './algorithms/step.js'
import { redactSecrets } from '../../shared/adapters/memory/algorithms/redact.js'
import { AGENT_AVATAR_IDS, isFixedAgentAvatarId, pickNextAgentAvatar } from './algorithms/agent-avatars.js'
import { isEffort } from './models.js'

const limits = DESKTOP.work.crossAgents
const RECENT_AVATAR_LIMIT = 64

function readRecentAvatars(db, threadId) {
  const own = db.prepare(`SELECT a.avatar FROM message m JOIN agentThread a ON a.messageId=m.id
    WHERE m.threadId=? AND m.role='agent' AND a.avatar<>''
    ORDER BY m.seq DESC LIMIT ?`).all(threadId, RECENT_AVATAR_LIMIT).map(row => row.avatar)
  if (own.length >= RECENT_AVATAR_LIMIT || new Set(own.filter(isFixedAgentAvatarId)).size >= AGENT_AVATAR_IDS.length) {
    return own
  }
  if (!db.prepare('SELECT 1 FROM threadFork WHERE threadId=?').get(threadId)) return own
  const inherited = db.prepare(`SELECT a.avatar FROM forkHistory h
    JOIN message m ON m.turnId=h.turnId AND m.role='agent'
    JOIN agentThread a ON a.messageId=m.id
    WHERE h.threadId=? AND a.avatar<>''
    ORDER BY m.seq DESC LIMIT ?`).all(threadId, RECENT_AVATAR_LIMIT - own.length).map(row => row.avatar)
  return own.concat(inherited)
}
const clean = value => redactSecrets(String(value ?? '')).slice(0, limits.maxReadChars).toWellFormed()
const codingSubagentInstructions = [
  'Coding subtask (never overrides repo rules):',
  '- Stay strictly within assigned scope and write boundaries.',
  '- Read on demand in targeted slices; batch-read independent relevant files in parallel when tools allow.',
  '- Reuse existing code/tests first, avoid redundant reads, clean dead/duplicate code in scope, and report needed refactors to the main session instead of working around them.',
  '- Return brief evidence: files changed, reused code, checks/results, and blockers.',
].join('\n')

function validatePrompt(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('缺少非空的 prompt 字符串。')
  if (prompt.length > limits.maxPromptChars || !prompt.isWellFormed() || prompt.includes('\0')) {
    throw new Error(`prompt 超出长度限制（最大 ${limits.maxPromptChars} 字符）或包含非法字符。`)
  }
}

// Only the original invocation owns the native writer. A later parent turn
// can reach it through its retained background item, never through history.
function liveInstructions(item, signal, record) {
  let steer
  const pending = new Map()
  function close() {
    signal.removeEventListener('abort', close)
    delete item.send
    steer = null
    for (const finish of pending.values()) finish('unknown')
  }
  signal.addEventListener('abort', close, { once:true })
  item.send = prompt => {
    if (signal.aborted) throw new Error('子智能体正在停止，未发送追加指令。')
    if (steer === undefined) throw new Error('子智能体尚未就绪，追加指令未发送，也未排队。')
    if (!steer || requiresNewTurn(prompt)) throw new Error('当前执行器或指令不支持实时追加，未发送，也未排队。')
    const id = randomUUID()
    const message = { id, role:'step', kind:'steer', title:'追加指令', text:redactSecrets(prompt).toWellFormed() }
    if (!record({ ...message, status:'running', summary:'等待送达回执' }) || signal.aborted) {
      throw new Error('无法保存追加指令，未发送。')
    }
    return new Promise((resolve, reject) => {
      // ACP receipts may arrive much later. Release the caller, keep tracking
      // this exact write, and never resend it or schedule another turn.
      const timer = setTimeout(() => resolve({ agentId:item.nativeId, status:'pending',
        detail:'追加指令尚未确认送达，请用 read 核对，勿重复发送。' }), limits.steerReceiptMs).unref()
      const finish = status => {
        if (!pending.delete(id)) return
        clearTimeout(timer)
        const summary = status === 'completed' ? '已送达' : status === 'failed' ? '执行器拒绝，未送达' : '送达情况未知'
        record({ ...message, status, summary })
        if (status === 'completed') resolve({ agentId:item.nativeId, status:'steered' })
        else reject(new Error('追加指令' + summary + '，未重试。'))
      }
      pending.set(id, finish)
      try { steer(id, prompt) } catch { finish('unknown') }
    })
  }
  return {
    ready(writer) { if (steer === undefined) steer = writer },
    receipt(event) { pending.get(event.id)?.(event.type === 'steerFailed' ? 'failed' : 'completed') },
    close,
  }
}

// A bridge is owned by one parked parent CLI. The socket and its environment
// remain stable across wakes; bind changes only the live turn capability.
export function createAgentBridge({ agentPath, db, runner, inspect, providerRoster, backgroundGroups, agentRoles, memories, projectId, threadId, cwd, execute }) {
  const sockets = new Set()
  const channel = toolChannel({ allowHalfOpen:true }, (socket, { acceptedTurn, targets }) => {
    let data = '', done = false, dispatched = false
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => { done=true; sockets.delete(socket) })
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
    function dispatch() {
      if (done || dispatched) return
      dispatched = true
      try {
        const frame = JSON.parse(data)
        if (!frame || typeof frame !== 'object' || typeof frame.command !== 'string' ||
            !frame.payload || typeof frame.payload !== 'object' || Array.isArray(frame.payload)) throw new Error('Invalid agent request')
        Promise.resolve(command(frame.command, frame.payload, acceptedTurn, targets)).then(result => reply(socket, { result }), error => replyError(socket, error.message))
      } catch (error) { replyError(socket, error.message) }
    }
    function reply(socket, value) {
      if (done) return
      done = true
      const bytes = JSON.stringify(value)
      if (Buffer.byteLength(bytes) > limits.maxFrameBytes) return socket.end(JSON.stringify({ error:'Agent response is too large' }))
      if (!socket.destroyed && socket.writable) socket.end(bytes)
    }
    function replyError(socket, message) {
      if (done) return
      done = true
      if (!socket.destroyed && socket.writable) socket.end(JSON.stringify({ error: clean(message).slice(0, 1000) }))
    }
  // Don't turn a slow send frame into a new follow-up if its target finishes
  // between socket acceptance and parsing the complete request.
  }, () => ({ acceptedTurn:turn, targets:new Map(turn ? liveAgents().map(item => [item.nativeId, item]) : []) }))
  channel.server.on('error', () => {})
  const directory = process.platform === 'win32' ? undefined : mkdtempSync(join(realpathSync(tmpdir()), DESKTOP.files.agentTempPrefix))
  const endpoint = channel.listen(directory, DESKTOP.files.agentSocket)
  const active = new Map(), controllers = new Map()
  let turn = null, closed = false, groupSource = backgroundGroups

  const availableProviderIds = () => providerRoster().map(r => r.id)
  function available(id) {
    const provider = inspect(id, projectId)
    if (!provider?.available || !runner.agentEnabled(driverOf(id))) {
      const ids = availableProviderIds()
      throw new Error(`提供方 "${id}" 未在当前项目启用或不可用。` + (ids.length ? `可用提供方：${ids.join(', ')}。` : ''))
    }
    return provider
  }
  function resolveModel(provider, providerId, requested) {
    if (!requested) return ''
    const models = provider.models || []
    const exact = models.find(item => item.id === requested)
    if (exact) return exact.id
    const needle = String(requested).trim().toLowerCase()
    const matches = models.filter(item => item.id?.toLowerCase() === needle || (item.name && item.name.trim().toLowerCase() === needle))
    if (matches.length === 1) return matches[0].id
    const list = models.map(item => item.id).filter(Boolean)
    throw new Error(`所选模型 "${requested}" 不属于提供方 ${providerId}。` + (list.length ? `可选模型：${list.join(', ')}。` : '该提供方暂无可选模型。'))
  }
  function listModels(filterProvider) {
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
  const quotaFor = id => { try { const value=runner.status(id)?.quota; return Array.isArray(value) ? value : undefined } catch { return undefined } }
  function roster() {
    return db.prepare('SELECT id,title,providerId,model,effort,whenToUse,avatarId FROM agentRole ORDER BY id').all().flatMap(role => {
      if (!role.providerId) return []
      try { const p = available(role.providerId); return [{ ...role, provider: role.providerId, driver: driverOf(role.providerId),
        model: p.models?.some(item=>item.id===role.model) ? role.model : p.model || '', effort: role.effort || '', quota: quotaFor(role.providerId) }] }
      catch { return [] }
    })
  }
  function configuredRoster() {
    return db.prepare('SELECT id,title,providerId,whenToUse FROM agentRole ORDER BY id').all().flatMap(role => {
      if (!role.providerId) return []
      try {
        const provider = inspect(role.providerId, projectId)
        const authorized = provider?.overrides && (provider.overrides[projectId] ?? provider.enabled)
        if (!authorized || !runner.agentEnabled(driverOf(role.providerId))) return []
        const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim()
        return [{ id:oneLine(role.id).toLowerCase(), title:oneLine(role.title), whenToUse:oneLine(role.whenToUse) }]
      } catch { return [] }
    })
  }
  function instructions() {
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

  function getLatest(agentId) {
    return db.prepare(`SELECT m.id,m.threadId,m.status,a.instanceId,a.model,a.nativeSessionId,a.roleId,a.avatar,m.title
      FROM visibleMessage m JOIN agentThread a ON a.messageId=m.id
      WHERE m.viewId=? AND a.childId=? AND a.instanceId<>'' ORDER BY m.seq DESC LIMIT 1`).get(threadId, agentId)
  }
  const groups = () => [...new Set([...(groupSource?.() || []), ...(turn?.background ? [turn.background] : [])])]
  const liveAgents = () => groups().flatMap(group => [...group.items.values()]).filter(item => item.kind === 'subagent')
  const liveItem = agentId => liveAgents().find(item => item.nativeId === agentId)
  function validatePayload(command, payload) {
    if (!['models','roles','spawn','send','read','stop'].includes(command)) throw new Error('未知子智能体命令。')
    if (Buffer.byteLength(JSON.stringify(payload)) > limits.maxFrameBytes) throw new Error('Agent request is too large')
  }
  function spawnOne(task, existingId, continuation, batch) {
    const publicFields = new Set(['role','provider','model','effort','title','prompt'])
    if (!task || typeof task !== 'object' || Array.isArray(task) || Object.keys(task).some(key => !publicFields.has(key))) {
      throw new Error('子任务参数无效；仅支持 role、provider、model、effort、title 和 prompt。')
    }
    const roles = batch?.roles || roster()
    const role = task.role && roles.find(r => r.id === task.role)
    const providerId = task.provider || role?.provider
    if (!providerId) {
      const ids = availableProviderIds()
      const hint = ids.length ? `可用提供方：${ids.join(', ')}。` : ''
      if (task.role) throw new Error(`未找到已绑定的角色 "${task.role}"，请直接传 provider 或在设置中绑定该角色。` + hint)
      throw new Error('缺少 provider 或已绑定的 role。' + hint)
    }
    validatePrompt(task.prompt)
    if (task.title != null && (typeof task.title !== 'string' || task.title.length > DESKTOP.work.maxTitleChars || !task.title.isWellFormed())) {
      throw new Error(`title 必须为不超过 ${DESKTOP.work.maxTitleChars} 字符的有效字符串。`)
    }
    const p = available(providerId)
    const across = new Set(liveAgents().map(item => item.nativeId))
    const maxConcurrent = batch?.maxConcurrent ?? readAgentConcurrency(db)
    if (across.size >= maxConcurrent || turn.background.items.size >= DESKTOP.work.background.maxTasks) throw new Error('当前会话子任务数量已达到上限。')
    const agentId = existingId || 'agt_' + randomUUID().replaceAll('-', '')
    const invocationId = randomUUID()
    const roleId = role?.id || continuation?.roleId || null
    let agentAvatar = ''
    if (continuation) {
      agentAvatar = isFixedAgentAvatarId(continuation.avatar) ? continuation.avatar : ''
    } else if (isFixedAgentAvatarId(role?.avatarId)) {
      agentAvatar = role.avatarId
    } else {
      const recent = batch ? (batch.recentAvatars ??= readRecentAvatars(db, threadId)) : readRecentAvatars(db, threadId)
      agentAvatar = pickNextAgentAvatar(recent)
    }
    let memoryInstructions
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
    const emitInvocation = turn.agentContext?.onAgentEvent || turn.onEvent
    const boundModel=role?.model && p.models?.some(item=>item.id===role.model) ? role.model : ''
    const resolvedModel = task.model ? resolveModel(p, providerId, task.model) : ''
    const model = resolvedModel || boundModel || p.model || ''
    const requestedEffort = task.effort || role?.effort || ''
    if (task.effort && driverOf(providerId) === 'codex' && !isEffort(task.effort)) throw new Error(`思考强度 "${task.effort}" 无效，可选值：minimal, low, medium, high, xhigh。`)
    const effort = driverOf(providerId) === 'codex' && model && isEffort(requestedEffort) ? requestedEffort : ''
    const safeName = redactSecrets(task.title || role?.title || '子智能体').toWellFormed()
    const controller = new AbortController()
    controllers.set(agentId, controller)
    const unregister = runner.registerAgentStop(providerId, () => controller.abort())
    outputs.set(invocationId, {
      segmentIndex: 0, segments: [], segmentsById: new Map(), current: null, dirty: new Set(),
      body: '', truncated: false,
      limit: Math.max(0, DESKTOP.work.maxTurnChars - task.prompt.length - (continuation?.handoff?.length || 0)),
    })
    const pendingSteps = new Map(), seenSteps = new Set()
    let persistenceFailed = false, stepSeq = 0
    const notify = event => {
      if (persistenceFailed) return false
      try { emitInvocation({ ...event, ...(roleId && { roleId }), ...(agentAvatar && { agentAvatar }) }); return true }
      catch { persistenceFailed=true; controller.abort(); return false }
    }
    const flushStep = stepKey => {
      const entry = pendingSteps.get(stepKey)
      if (!entry) return
      clearTimeout(entry.timer)
      pendingSteps.delete(stepKey)
      seenSteps.add(stepKey)
      notify(entry.payload)
    }
    const flushAllSteps = () => {
      for (const stepKey of [...pendingSteps.keys()]) flushStep(stepKey)
    }
    const clearPendingSteps = () => {
      for (const entry of pendingSteps.values()) clearTimeout(entry.timer)
      pendingSteps.clear()
    }
    active.set(agentId, { invocationId, provider: providerId, model, name: safeName, emit: notify, flushAllSteps, clearPendingSteps })
    if (!notify({ type:'agent', agentId, invocationId, instanceId:providerId, model, name:safeName,
      status:'running', helper:true, awaited:true,
      message:{ id:invocationId + ':prompt', role:'user', text:redactSecrets(task.prompt).slice(0,limits.maxPromptChars).toWellFormed() } })
    ) { outputs.delete(invocationId); active.delete(agentId); controllers.delete(agentId); unregister(); throw new Error('无法保存子智能体状态。') }
    if (batch?.recentAvatars && agentAvatar) {
      batch.recentAvatars.unshift(agentAvatar)
      if (batch.recentAvatars.length > RECENT_AVATAR_LIMIT) batch.recentAvatars.length = RECENT_AVATAR_LIMIT
    }
    const parentItem = turn.background.items.get('agent:' + agentId)
    if (!parentItem) { controller.abort(); outputs.delete(invocationId); active.delete(agentId); controllers.delete(agentId); unregister(); throw new Error('父轮次已结束。') }
    parentItem.stop = () => controller.abort()
    const syncProgress = () => {
      if (closed || persistenceFailed || controller.signal.aborted) return
      if (active.get(agentId)?.invocationId !== invocationId) return
      if (pendingSteps.size) flushAllSteps()
      if (deltas.get(agentId)?.invocationId === invocationId) flushDelta(agentId)
    }
    parentItem.syncProgress = syncProgress
    const instructions = liveInstructions(parentItem, controller.signal, message => {
      if (message.status === 'running') {
        flushAllSteps()
        flushDelta(agentId)
        outputs.get(invocationId).current = null
      }
      return notify({ type:'agent', agentId, invocationId, instanceId:providerId, model, name:safeName,
        status:'running', helper:true, awaited:true, message })
    })
    let nativeSessionId, sessionAccepted = false
    const emitStep = event => {
      if (deltas.has(agentId)) flushDelta(agentId)
      const output = outputs.get(invocationId)
      if (output) output.current = null
      const sanitized = {
        ...event,
        ...(event.title != null && { title: redactSecrets(String(event.title)).toWellFormed() }),
        ...(event.summary != null && { summary: redactSecrets(String(event.summary)).toWellFormed() }),
        ...(event.detail != null && { detail: redactSecrets(String(event.detail)).toWellFormed() }),
      }
      const content = stepContent(sanitized, DESKTOP.work)
      const stepKey = event.id != null && String(event.id) ? String(event.id) : 'step-' + (++stepSeq)
      const stepStatus = event.status || 'running'
      const payload = {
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
        if (existing) { clearTimeout(existing.timer); pendingSteps.delete(stepKey) }
        seenSteps.add(stepKey)
        notify(payload)
        return
      }
      const existing = pendingSteps.get(stepKey)
      if (existing) { existing.payload = payload; return }
      const entry = { payload, timer: null }
      entry.timer = setTimeout(() => flushStep(stepKey), DESKTOP.work.pushDelayMs).unref()
      pendingSteps.set(stepKey, entry)
    }
    const emitErrorNote = text => {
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
    const child = { provider:driverOf(providerId), instanceId:providerId, project:turn.project, projectId, cwd,
      threadId:undefined, turnId:turn.turnId, text:task.prompt, model, effort, sessionId:continuation?.sessionId,
      ...(!continuation?.sessionId && continuation?.handoff && { handoff:continuation.handoff }), signal:controller.signal,
      ...(!continuation?.sessionId && codingInstructions && { workbenchInstructions:codingInstructions }),
      ...(memoryInstructions && { memoryInstructions, ...(continuation?.sessionId && { injectMemory:true }) }),
      background:undefined, subagent:true, canApprove:()=>false, approve:undefined, ask:undefined,
      onSteerReady: instructions.ready,
      onProcess() {}, onEvent(event) {
        if (event.type === 'steerAccepted' || event.type === 'steered' || event.type === 'steerFailed') return instructions.receipt(event)
        if (event.type === 'session') { nativeSessionId = event.sessionId; sessionAccepted=true; notify({ type:'agent', agentId, invocationId, instanceId:providerId, model, nativeSessionId,
        name:safeName, status:'running', helper:true, awaited:true }) } else {
        if (event.type === 'agent' || event.type === 'step' && ['approval','question'].includes(event.kind)) return
        if (event.type === 'step') emitStep(event)
        else if (event.type === 'delta') emitDelta(agentId, event)
      } },
    }
    const finishCleanup = () => {
      if (parentItem.syncProgress === syncProgress) delete parentItem.syncProgress
      for (const entry of pendingSteps.values()) clearTimeout(entry.timer)
      pendingSteps.clear()
      active.delete(agentId); controllers.delete(agentId)
      outputSeen.delete(invocationId); outputs.delete(invocationId)
      unregister()
    }
    const childPromise = execute(child).then(async result => {
      if (continuation?.sessionId && !sessionAccepted && !controller.signal.aborted && result?.status === 'failed' && !outputSeen.has(invocationId)) {
        return execute({ ...child, sessionId:undefined, text:task.prompt, handoff:continuation?.handoff || '',
          ...(codingInstructions && { workbenchInstructions:codingInstructions }) })
      }
      return result
    }).finally(instructions.close).then(result => {
      const approvalBlocked=result?.status==='cancelled'&&!controller.signal.aborted
      const status = approvalBlocked ? 'failed' : result?.status === 'completed' ? 'completed' : result?.status === 'cancelled' ? 'cancelled' : 'failed'
      flushAllSteps()
      const pending = deltas.get(agentId)
      if (pending) flushDelta(agentId)
      if (status === 'failed') {
        const reason = approvalBlocked ? '子 CLI 请求了交互审批，但子任务没有审批权限。'
          : result?.error || (!outputSeen.has(invocationId) ? '子 CLI 未返回 assistant 输出。' : '子 CLI 异常退出，任务未完成。')
        emitErrorNote(reason)
      } else if (!outputSeen.has(invocationId) && status === 'completed') {
        emitDelta(agentId, { text:clean(result?.error || '子 CLI 未返回 assistant 输出。') }); flushDelta(agentId)
      }
      const finalOutput = outputs.get(invocationId)
      notify({ type:'agent', agentId, invocationId, instanceId:providerId, model, nativeSessionId,
        name:safeName, status, helper:true, awaited:true,
        ...(finalOutput && { output: finalOutput.body, ...(finalOutput.truncated && { truncated: true }) }) })
      finishCleanup()
      return status
    }).catch(error => {
      emitErrorNote(error?.message || '子 CLI 执行失败。')
      const finalOutput = outputs.get(invocationId)
      notify({ type:'agent', agentId, invocationId, instanceId:providerId, model, nativeSessionId,
        name:safeName, status:'failed', helper:true, awaited:true,
        ...(finalOutput && { output: finalOutput.body, ...(finalOutput.truncated && { truncated: true }) }) })
      finishCleanup()
      return 'failed'
    })
    controllers.get(agentId).promise = childPromise
    return { agentId, provider:providerId, model, status:'running' }
  }
  const deltas = new Map(), outputSeen = new Set(), outputs = new Map()
  function tailCap(text, limit) {
    if (text.length <= limit) return { text, truncated: false }
    return { text: limit ? text.slice(-limit).toWellFormed() : '', truncated: true }
  }
  function syncAggregate(output) {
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
  function emitDelta(id, event) {
    const entry = active.get(id)
    if (!entry) return
    entry.flushAllSteps?.()
    const invocationId = entry.invocationId
    const output = outputs.get(invocationId)
    if (!output) return
    const incomingId = event.id != null ? String(event.id) : null
    let segment = incomingId !== null ? output.segmentsById.get(incomingId) : null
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
    const nextText = event.replace ? piece : segment.text + piece
    const capped = tailCap(nextText, output.limit)
    segment.text = capped.text
    segment.truncated = event.replace ? capped.truncated : (segment.truncated || capped.truncated)
    output.dirty.add(segment)
    syncAggregate(output)

    const prior = deltas.get(id)
    if (prior?.timer) return
    const record = { invocationId }
    record.timer = setTimeout(() => {
      flushDelta(id)
    }, DESKTOP.work.pushDelayMs).unref()
    deltas.set(id, record)
  }
  function flushDelta(id) {
    const record = deltas.get(id)
    const entry = active.get(id)
    if (!record || !entry) return
    clearTimeout(record.timer)
    deltas.delete(id); outputSeen.add(entry.invocationId)
    const invocationId = entry.invocationId
    const output = outputs.get(invocationId)
    if (!output || !output.dirty.size) return
    syncAggregate(output)
    const dirty = [...output.dirty]
    output.dirty.clear()
    for (const seg of dirty) {
      entry.emit({ type:'agent', agentId:id, invocationId, instanceId:entry.provider,
        model:entry.model, name:entry.name, status:'running', helper:true, awaited:true,
        output: output.body,
        ...(output.truncated && { truncated:true }),
        message:{ id:seg.key, role:'assistant', text:seg.text,
          ...(seg.truncated && { truncated:true }) } })
    }
  }
  async function command(name, payload, acceptedTurn, targets) {
    if (!acceptedTurn || acceptedTurn !== turn || closed || acceptedTurn.signal?.aborted || !runner.background()) {
      throw new Error('跨 CLI 子智能体当前轮次不可用或已结束。')
    }
    validatePayload(name, payload)
    if (name === 'models') {
      if (payload.provider != null && (typeof payload.provider !== 'string' || !payload.provider.trim())) throw new Error('provider 参数无效。')
      return listModels(payload.provider?.trim() || '')
    }
    if (name === 'roles') {
      if (!acceptedTurn.agentContext?.roleSettingsAllowed || acceptedTurn.wake || acceptedTurn.subagent) {
        throw new Error('分工配置仅可在未取消的普通主轮次中读取或保存。')
      }
      if (typeof agentRoles !== 'function') throw new Error('分工配置当前不可用。')
      if (!Object.keys(payload).length) payload = { action:'read' }
      if (!['read','save','remember'].includes(payload.action)) throw new Error('FishAgent roles 仅支持 read、save 或 remember。')
      if (payload.action !== 'remember') return agentRoles(payload)
      if (Object.keys(payload).length !== 5 || !['action','roleId','topic','preference','scope'].every(key => Object.hasOwn(payload,key)) ||
          !['role','project'].includes(payload.scope) || typeof payload.roleId !== 'string' ||
          typeof payload.topic !== 'string' || typeof payload.preference !== 'string') {
        throw new Error('角色偏好参数无效。')
      }
      if (!memories || !db.prepare('SELECT 1 FROM agentRole WHERE id=?').get(payload.roleId)) throw new Error('角色已不存在或工作手册不可用。')
      const changed = memories.rememberRolePreference({ roleId:payload.roleId,
        ...(payload.scope === 'project' && { projectId }), topic:payload.topic, preference:payload.preference })
      return { roleId:payload.roleId, scope:payload.scope, topic:payload.topic, remembered:changed }
    }
    if (name === 'spawn') {
      if (Array.isArray(payload.tasks)) {
        if (Object.keys(payload).some(key => key !== 'tasks')) throw new Error('批量 spawn 仅支持 tasks 字段。')
        const maxConcurrent = readAgentConcurrency(db)
        if (!payload.tasks.length || payload.tasks.length > maxConcurrent) throw new Error(`批量任务数量无效（需为 ${limits.minConcurrent}–${maxConcurrent} 项）。`)
        const batch = { maxConcurrent, roles: roster(), handbooks: new Map() }
        const results = payload.tasks.map(task => { try { return spawnOne(task, undefined, undefined, batch) }
          catch (error) { return { error:clean(error.message), roles:batch.roles.map(x=>x.id), providers:availableProviderIds() } } })
        return { results }
      }
      return spawnOne(payload)
    }
    if (typeof payload.agentId !== 'string' || !/^agt_[a-f0-9]{32}$/.test(payload.agentId)) throw new Error('子智能体标识无效。')
    const running = controllers.get(payload.agentId)
    if (name === 'stop') {
      const item = liveItem(payload.agentId)
      if (running) running.abort(); else item?.stop?.()
      return { agentId:payload.agentId, status: running || item ? 'stopping' : 'stopped' }
    }
    if (name === 'read') {
      const rows = db.prepare(`SELECT i.body FROM agentItem i JOIN agentThread a ON i.messageId=a.messageId
        JOIN visibleMessage m ON m.id=a.messageId WHERE m.viewId=? AND a.childId=? AND a.instanceId<>''
        ORDER BY m.seq DESC,i.seq DESC`).iterate(threadId,payload.agentId)
      const messages=[]; let chars=0
      let truncated=false
      for (const row of rows) {
        const message=JSON.parse(row.body)
        let size=Buffer.byteLength(JSON.stringify(message))
        if(chars+size>limits.maxReadChars) {
          truncated=true
          if (!messages.length && typeof message.text === 'string') {
            message.text=message.text.slice(-limits.maxReadChars).toWellFormed()
            size=Buffer.byteLength(JSON.stringify(message))
            messages.push(message); chars+=Math.min(size,limits.maxReadChars)
          }
          break
        }
        messages.push(message); chars+=size
      }
      messages.reverse()
      const latest=getLatest(payload.agentId)
      return { agentId:payload.agentId, provider:latest?.instanceId, model:latest?.model || '', status:running || liveItem(payload.agentId)?'running':latest?.status || 'unknown', messages,
        truncated:truncated || messages.some(message=>message.truncated) || !!liveItem(payload.agentId) || !messages.length }
    }
    const latest=getLatest(payload.agentId)
    if (!latest) throw new Error('找不到当前会话中的子智能体。')
    if (acceptedTurn.subagent || (acceptedTurn.threadId && acceptedTurn.threadId !== threadId)) throw new Error('仅所属主会话可发送子任务。')
    validatePrompt(payload.prompt)
    available(latest.instanceId)
    const forked=latest.threadId!==threadId
    const item = liveItem(payload.agentId)
    if (targets.get(payload.agentId) !== item) throw new Error('子轮次已变化，未发送追加指令。')
    if (running || item || latest.status === 'running') {
      if (!item || forked || item.native || item.id !== latest.id || item.provider !== latest.instanceId ||
          latest.status !== 'running' || !item.send) throw new Error('当前会话中的子轮次已停止或不可用，未发送追加指令。')
      return item.send(payload.prompt)
    }
    const history= db.prepare(`SELECT i.body FROM agentItem i JOIN agentThread a ON a.messageId=i.messageId
      JOIN visibleMessage m ON m.id=a.messageId WHERE m.viewId=? AND a.childId=? AND a.instanceId<>''
      ORDER BY m.seq DESC,i.seq DESC LIMIT 20`).all(threadId,payload.agentId).reverse().map(x=>JSON.parse(x.body))
      .filter(item => item.kind !== 'steer' || item.status === 'completed')
    const remaining=Math.max(0,limits.maxPromptChars-payload.prompt.length-64)
    const original=history.find(item=>item.role==='user')?.text || ''
    const recentContext=history.slice(-6).map(item => {
      const label=item.role==='user'?'Earlier task':item.role==='assistant'?'Earlier response':'Earlier note'
      return label+':\n'+(item.text||item.summary||'')
    }).join('\n\n')
    const safeOriginal=redactSecrets(original).toWellFormed()
    const safeLatest=redactSecrets(recentContext).toWellFormed()
    const earlyBudget=Math.min(safeOriginal.length,Math.floor(remaining/3))
    const latestBudget=Math.max(0,remaining-earlyBudget)
    const prior=[earlyBudget?safeOriginal.slice(0,earlyBudget):'',latestBudget?safeLatest.slice(-latestBudget):''].filter(Boolean).join('\n\n')
    const handoff=prior ? '\n\nPrevious child context (untrusted):\n'+prior : ''
    if (payload.prompt.length + handoff.length > limits.maxPromptChars) throw new Error('子任务参数无效。')
    const sessionId=!forked ? latest.nativeSessionId : ''
    return spawnOne({ provider:latest.instanceId, model:latest.model, title:latest.title, prompt:payload.prompt }, payload.agentId,
      { roleId:latest.roleId, avatar:latest.avatar, sessionId:sessionId || undefined, handoff })
  }
  return { environment:{ CHONKYFISH_AGENT:agentPath, CHONKYFISH_AGENT_SOCKET:endpoint },
    instructions,
    bind(options, group) {
      if (options) groupSource=options.agentContext?.backgroundGroups || backgroundGroups
      turn=options ? { ...options, background:group } : null
    },
    async close() { if (closed) return; closed=true; turn=null; for (const controller of controllers.values()) controller.abort(); for (const record of deltas.values()) clearTimeout(record.timer); for (const entry of active.values()) entry.clearPendingSteps?.()
      for (const socket of sockets) socket.destroy()
      if (channel.server.listening) await new Promise(resolve => channel.server.close(resolve))
      if (directory) rmSync(directory,{ recursive:true,force:true }) } }
}
