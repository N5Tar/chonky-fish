import { conversationId as providerId, apiId } from '../../providers/algorithms/catalog.js'
import { unpackCatalogs } from '../../providers/algorithms/catalog-wire.js'
import { driverOf, effective } from '../../work/algorithms/provider-settings.js'
import { copyableDraftText, decodeDraft, isBloodlustCommand } from '../../work/algorithms/composer.js'
import { isValidSettledRetentionDays } from '../../work/algorithms/settled-retention.js'
import { t } from '../i18n.js'
import { cachedWorktreeMatches, isReusableWorktreeThread, resolveThreadWorktreeTarget } from './algorithms/worktree-session.js'
import { isPendingFollowUpVisible, pendingUserBubble } from './algorithms/send-start-render.js'

const utf8Encoder = new TextEncoder()
const EMPTY_SETTLEMENTS = new Map()
/** 同一会话的设置和发送按顺序处理，其他会话独立接收回执；Composer 输入仅保留在当前会话内存中。 */
const running = thread => ['starting', 'running', 'waiting', 'cancelling'].includes(thread?.status)
const active = item => !!item?.turnId && running(item) && item.status !== 'cancelling'
const startsTurn = task => task?.type === 'startTurn' || task?.type === 'retryTurn'
const submitting = task => startsTurn(task) || task?.type === 'followUp'
const locked = thread => !!thread?.background || running(thread)
const validState = value => Array.isArray(value?.projects) && Array.isArray(value?.threads)
const editingFollowUp = item => item?.followUps?.find(entry => entry.savedDraft != null)

function scopedState(state, projectId) {
  if (!state.providerSettings) return state
  const providers = Object.fromEntries(Object.entries(state.providers).map(([id, info]) =>
    [id, effective(info, projectId) ? info : { ...info, available: false, disabled: true, reason: '已停用此提供方，请切换模型或前往设置启用。' }]))
  return { ...state, providers }
}
const savingDraft = task => task?.type === 'saveDraft' || task?.type === 'saveSessionDraft'
const changingCheckout = task => task?.type === 'setWorkspace' || task?.type === 'switchBranch'
const blocking = task => task && !savingDraft(task) && !['loadModels', 'refreshModels', 'renameThread', 'pinProject'].includes(task.type)

export function createWorkspace({ post, changed, prefix, maxDraftChars, maxTitleChars,
  maxRequestBytes = globalThis.__WORK_MAX_REQUEST_BYTES__,
  maxRequestIdChars = globalThis.__WORK_MAX_REQUEST_ID_CHARS__,
  settledRetention, initialSelection, onBloodlust }) {
  let state = { projects: [], threads: [] }
  let projectId = null, threadId = null, selection = 0, preferred = null
  const pending = new Map()
  let serial = 0, error = '', ready = false, disconnected = false
  let cachedScoped = { state: null, projectId: null, value: null }
  const queue = []
  const reads = new Map()
  const repositories = new Map()
  // 当前会话的未发送输入仅驻留内存，切换会话或重开后不落盘、不回填。
  let composerVersion = 0
  let composer = { threadId: null, draft: null, version: 0 }
  // 编辑排队消息时暂存同一会话的内存输入，更新/取消后恢复，切换会话即丢弃。
  let stashed = null
  const setComposer = (nextThread, draft) => {
    composer = { threadId: nextThread, draft, version: ++composerVersion }
  }
  // 模型/强度/权限选择独立于输入框文本，避免切换设置时保存正文。
  const choices = new Map()
  const errors = new Map()
  // 空白会话只在窗口中预留 ID。需要落库（首发/工作区/议题）时仅写入空白元数据行。
  const local = new Map()
  const project = () => state.projects.find(item => item.id === projectId)
  const stored = id => state.threads.find(item => item.id === id)
  const findThread = id => stored(id) || local.get(id)
  const draftOfActive = item => composer.threadId === item?.id && composer.draft !== null
    ? composer.draft
    : (editingFollowUp(item) ? item?.draft ?? '' : '')
  const textOf = item => item?.id === threadId ? draftOfActive(item) : ''
  const findTask = match => {
    for (const task of pending.values()) if (match(task)) return task
    for (const task of queue) if (match(task)) return task
  }
  const someTask = match => findTask(match) !== undefined
  const busy = () => someTask(task => blocking(task) && (task.body.threadId ?? task.movingDraftId ?? null) === threadId)
  const hasCheckoutTask = id => someTask(task => changingCheckout(task) && task.body.threadId === id)
  const waitingSend = id => findTask(item => submitting(item) && item.body.threadId === id)
  function getScopedState() {
    if (cachedScoped.state === state && cachedScoped.projectId === projectId) return cachedScoped.value
    const value = scopedState(state, projectId)
    cachedScoped = { state, projectId, value }
    return value
  }
  function pendingSettlements() {
    let map = null
    const visit = task => {
      if (task?.type !== 'setSettled') return
      if (!map) map = new Map()
      map.set(task.body.threadId, { settled: task.body.settled, startedAt: task.startedAt })
    }
    for (const task of pending.values()) visit(task)
    for (const task of queue) visit(task)
    return map || EMPTY_SETTLEMENTS
  }

  function thread() {
    const item = findThread(threadId)
    const choice = choices.get(threadId)
    if (!item || !choice) return item
    const next = {
      ...item,
      ...(choice.chooseModel && { reconfirm: false, modelGeneration: choice.modelGeneration }),
      provider: choice.provider ?? item.provider,
      model: choice.model ?? item.model,
      effort: choice.effort ?? item.effort,
      ...(choice.agyPermission !== undefined && { agyPermission: choice.agyPermission }),
    }
    if (active(item) && (next.provider !== item.provider || next.model !== item.model || next.effort !== item.effort)) next.canSteer = false
    return next
  }

  function available(item) {
    if (state.providers?.[item?.provider]?.removed?.includes(item?.model)) return false
    if (item?.reconfirm || (item?.modelGeneration !== undefined && item.modelGeneration !== (state.providers?.[item.provider]?.generation || ''))) return false
    if (apiId(item?.provider) && !state.providers?.[item.provider]?.models?.some(m => m.id === item.model)) return false
    return item && !item.worktreeUnavailable && providerId(item.provider) && effective(state.providers?.[item.provider], item.projectId) && state.providers?.[item.provider]?.available === true &&
      state.projects.some(p => p.id === item.projectId && !p.unavailable) &&
      !item.backgroundStopping && ['idle', 'completed', 'failed', 'cancelled', 'unknown', 'background'].includes(item.status)
  }

  const canFollow = item => !!state.followUpMode && active(item)
  function validControl(type, body) {
    const current = stored(body.threadId)
    if (type === 'stopBackground') return current?.turnId === body.turnId && !!current?.background?.length &&
      !current.backgroundStopping && !running(current)
    if (type === 'retryTurn') return available(current) && current.canRetry && current.turnId === body.turnId
    if (type === 'startTurn') return available(current) && current.draft === (body.expectedDraft ?? body.draft)
    if (type === 'followUp') return canFollow(current) && current.turnId === body.turnId && current.draft === (body.expectedDraft ?? body.draft)
    if (type === 'manageFollowUp') return current?.turnId === body.turnId &&
      current.followUps?.some(item => item.id === body.inputId && item.state !== 'steering') &&
      (body.action !== 'promote' || canFollow(current))
    if (type === 'moveSessionDraft') return current?.isDraft && current.projectId === body.projectId
    if (type === 'setWorkspace' || type === 'switchBranch') {
      if (!current || locked(current) || current.projectId !== body.projectId) return false
      if (type === 'setWorkspace' && body.previousThreadId) {
        const source = stored(body.previousThreadId)
        if (!source || source.projectId !== body.projectId || !isReusableWorktreeThread(source)) return false
      }
      return true
    }
    if (type === 'removeProject') return !state.threads.some(t => t.projectId === body.projectId && locked(t))
    if (type === 'forkThread') return current?.messages.some(row => row.id === body.messageId && row.role === 'assistant')
    if (type === 'correctMessage') return current?.messages.some(row => row.id === body.messageId && row.role === 'user')
    if (type === 'deleteThread') return current && !locked(current)
    if (type === 'renameThread') return current && !current.isDraft
    if (type === 'setSettled') return state.supportsSettlement && current && !current.isDraft && !locked(current)
    if (['answer', 'answerQuestions', 'cancel'].includes(type)) {
      if (!body.turnId || current?.turnId !== body.turnId) return false
      if (type === 'cancel') return running(current) && current.status !== 'cancelling'
      return current.status === 'waiting' && current.approvals?.some(a =>
        a.id === body.approvalId && (type === 'answerQuestions'
          ? a.questions?.length && Array.isArray(body.answers)
          : a.options.some(option => option.id === body.optionId)))
    }
    return true
  }

  function send(task) {
    const requestId = prefix + '-' + ++serial
    pending.set(requestId, task)
    try {
      post({ requestId, type: task.type, ...task.body })
    } catch {
      receive({ type: 'disconnected' })
    }
  }

  function fail(body, reason) {
    if (body.threadId) errors.set(body.threadId, reason)
    else error = reason
  }

  function pump() {
    const occupied = new Set([...pending.values()].map(task => task.body.threadId))
    while (queue.length) {
      const index = queue.findIndex(task => !occupied.has(task.body.threadId))
      if (index < 0) break
      const [task] = queue.splice(index, 1)
      const item = findThread(task.body.threadId)
      if (savingDraft(task)) {
        if (!item) continue
        if (task.kind === 'followUp') {
          task.type = 'saveDraft'
          task.body = { threadId: item.id, draft: task.followUpDraft }
        } else {
          const saved = stored(item.id)
          const draft = task.draftOverride !== undefined
            ? task.draftOverride
            : (item.isDraft && !saved ? '' : (saved?.draft ?? ''))
          const choice = task.choice
          const targetProvider = choice?.provider ?? item.provider
          task.type = item.isDraft ? 'saveSessionDraft' : 'saveDraft'
          task.body = { threadId: item.id, draft }
          if (choice?.agyPermission !== undefined) task.body.agyPermission = choice.agyPermission
          if (item.isDraft) Object.assign(task.body, { projectId: item.projectId, provider: targetProvider })
          if (item.isDraft || choice?.chooseModel) {
            const previous = saved?.provider === targetProvider ? saved : null
            const switching = !item.isDraft && !!saved && saved.provider !== targetProvider
            const nextModel = choice?.model ?? (item.isDraft ? item.model : previous?.model) ?? ''
            const nextEffort = choice?.effort ?? (item.isDraft ? item.effort : previous?.effort) ?? ''
            if (switching) task.body.provider = targetProvider
            if (switching || nextModel !== (previous?.model || '') || (choice?.chooseModel && previous?.reconfirm)) task.body.model = nextModel
            if (task.body.model !== undefined && apiId(targetProvider)) task.body.provider = targetProvider
            const generation = choice?.modelGeneration ?? (!saved ? item.modelGeneration : undefined)
            if (generation !== undefined) task.body.modelGeneration = generation
            if (nextEffort !== (previous?.effort || '') || (task.body.model && nextEffort)) {
              task.body.effort = nextEffort
            }
          }
        }
      }
      const staleSource = task.targetWorktreePath && stored(task.body.previousThreadId)?.worktreePath !== task.targetWorktreePath
      if (staleSource || !validControl(task.type, task.body) ||
          (startsTurn(task) && (item.provider !== task.provider || item.projectId !== task.projectId ||
            (item.agyPermission ?? 'full') !== task.agyPermission ||
            item.workspaceId !== task.workspaceId || (item.model || '') !== task.model || (item.effort || '') !== task.effort))) {
        fail(task.activateOnSuccess ? {} : task.body, task.activateOnSuccess ? t('sidebar.worktreeChanged') : '工作状态已变化，请核对当前会话后再操作。')
        continue
      }
      occupied.add(task.body.threadId)
      send(task)
    }
  }

  function queueMetadata(id, draftOverride) {
    const choice = choices.get(id)
    const task = { type: 'saveDraft', kind: 'metadata', body: { threadId: id }, choice, draftOverride, selection }
    queue.push(task)
    return task
  }

  // Only creates the SQLite thread row for a local blank session (e.g. before linking an issue).
  // Never writes the composer's unsent text.
  async function persistNewThread(id) {
    const selected = selection
    if (!ready || threadId !== id || !local.has(id)) {
      throw new Error('会话已变更，请核对后重试。')
    }
    const requestId = prefix + '-' + ++serial
    const item = local.get(id)
    const choice = choices.get(id)
    const provider = choice?.provider ?? item.provider
    const body = { threadId: id, projectId: item.projectId, provider, draft: '' }
    if (choice?.agyPermission !== undefined) body.agyPermission = choice.agyPermission
    const nextModel = choice?.model ?? item.model ?? ''
    const nextEffort = choice?.effort ?? item.effort ?? ''
    if (nextModel) body.model = nextModel
    const generation = choice?.modelGeneration ?? item.modelGeneration
    if (generation !== undefined) body.modelGeneration = generation
    if (nextEffort) body.effort = nextEffort
    const reply = await new Promise(resolve => {
      reads.set(requestId, { resolve })
      try { post({ requestId, type: 'saveSessionDraft', ...body }) }
      catch { reads.delete(requestId); resolve(null) }
    })
    if (reply?.ok && validState(reply.state)) {
      apply(reply.state)
      if (choices.get(id) === choice) choices.delete(id)
      changed()
    }
    if (!ready || selected !== selection || threadId !== id || !stored(id)) {
      throw new Error(reply?.error || '会话已变更或未能创建会话，请核对后重试。')
    }
  }

  function activate(nextProject, nextThread) {
    const switchedThread = nextThread !== threadId
    selection++
    projectId = nextProject
    threadId = nextThread
    if (switchedThread) {
      setComposer(nextThread, null)
      stashed = null
    }
    error = ''
  }

  function isReusableBlank(item, nextProject, expectedWorktreePath = '') {
    if (!item || item.projectId !== nextProject || !item.isDraft || item.envMode === 'worktree' || item.preparingWorktree) return false
    if (expectedWorktreePath) {
      if (item.worktreePath !== expectedWorktreePath || item.worktreeUnavailable || item.worktreeCleaned) return false
    } else if (item.worktreePath) return false
    return !errors.has(item.id) && !hasCheckoutTask(item.id) && !waitingSend(item.id) && !item.draft &&
      !(item.id === threadId && composer.threadId === item.id && composer.draft) &&
      !state.issues?.some(issue => issue.threadIds.includes(item.id))
  }

  function isCleanCandidate(item, nextProject) {
    if (!item || !providerId(item.provider)) return false
    const info = state.providers?.[item.provider]
    if (!effective(info, nextProject) || item.reconfirm) return false
    if (item.modelGeneration !== undefined && item.modelGeneration !== (info?.generation || '')) return false
    const model = item.model || ''
    if (info?.removed?.includes(model)) return false
    if (apiId(item.provider) && model && !info?.models?.some(m => m.id === model && !m.hidden)) return false
    return true
  }

  function createLocalDraft(nextProject, { preferCleanModel = false, fallbackPrior = null } = {}) {
    const current = thread()
    const prior = preferCleanModel
      ? [preferred, current, fallbackPrior, state.threads.find(item => item.projectId === nextProject)]
          .find(candidate => isCleanCandidate(candidate, nextProject))
      : (preferred || current || state.threads.find(item => item.projectId === nextProject))
    const last = prior?.provider
    const providers = Object.keys(state.providers ?? {}).filter(id => providerId(id) && effective(state.providers[id], nextProject))
    const installed = name => providers.includes(name) && (state.providers[name].available || state.providers[name].checking)
    const provider = last || providers.find(installed) || providers[0] || 'codex'
    const id = crypto.randomUUID()
    const model = provider === last ? prior.model || '' : ''
    const effort = model ? prior.effort || '' : ''
    const modelGeneration = preferCleanModel
      ? (provider === last ? (prior?.modelGeneration ?? state.providers?.[provider]?.generation) : state.providers?.[provider]?.generation)
      : (prior?.modelGeneration ?? state.providers?.[provider]?.generation)
    local.set(id, { id, projectId: nextProject, provider, model, effort,
      ...(!preferCleanModel && prior?.reconfirm && { reconfirm: true }),
      modelGeneration, isDraft: true, title: '新会话', draft: '',
      status: 'idle', messages: [], approvals: [] })
    return id
  }

  function blank(nextProject) {
    const target = state.projects.find(p => p.id === nextProject)
    if (!target || target.unavailable) return
    const current = thread()
    const previous = isReusableBlank(current, nextProject)
      ? current
      : [...local.values(), ...state.threads].find(item => isReusableBlank(item, nextProject))
    if (previous) {
      activate(nextProject, previous.id)
      return
    }
    activate(nextProject, createLocalDraft(nextProject))
  }

  function newWorktreeSession(value) {
    const source = stored(value.fromThreadId)
    const targetProject = source && state.projects.find(p => p.id === source.projectId)
    const target = resolveThreadWorktreeTarget(state, source, targetProject)
    const changedPath = value.expectedWorktreePath !== undefined && (!target.ok || target.worktreePath !== value.expectedWorktreePath)
    if (!target.ok || changedPath) {
      error = changedPath ? t('sidebar.worktreeChanged') : t('sidebar.worktreeUnavailable')
      changed()
      return
    }
    if (target.kind === 'local') return select(target.projectId)
    const current = thread()
    const reusable = isReusableBlank(current, target.projectId, target.worktreePath)
      ? current
      : state.threads.find(item => isReusableBlank(item, target.projectId, target.worktreePath))
    if (reusable) {
      activate(target.projectId, reusable.id)
      if (repositories.has(target.projectId) && !cachedWorktreeMatches(repositories.get(target.projectId), reusable.worktreePath, reusable.branch)) {
        loadRefs(true)
      }
      changed('focus')
      return
    }
    const inflight = findTask(task =>
      task.type === 'setWorkspace' && task.activateOnSuccess &&
      task.body.projectId === target.projectId &&
      task.targetWorktreePath === target.worktreePath)
    if (inflight) {
      inflight.selection = selection
      return
    }
    const id = createLocalDraft(target.projectId, { preferCleanModel: true, fallbackPrior: source })
    error = ''
    const meta = queueMetadata(id, '')
    meta.worktreeSession = true
    queue.push({
      type: 'setWorkspace',
      body: {
        threadId: id,
        projectId: target.projectId,
        envMode: 'local',
        branch: '',
        isRemote: false,
        previousThreadId: target.previousThreadId,
        startFromOrigin: false,
      },
      selection,
      activateOnSuccess: true,
      targetWorktreePath: target.worktreePath,
    })
    pump()
    changed()
  }

  function openProject(id) {
    const recent = state.threads.find(item => item.projectId === id && !item.isDraft)
    if (recent) activate(id, recent.id)
    else blank(id)
  }

  function select(nextProject, nextThread = null) {
    if (nextThread && findThread(nextThread)?.projectId !== nextProject) return
    if (!state.projects.some(item => item.id === nextProject)) return
    if (nextThread) activate(nextProject, nextThread)
    else blank(nextProject)
    changed('focus')
  }

  function fitsRequest(type, body) {
    if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes <= 0 ||
        !Number.isSafeInteger(maxRequestIdChars) || maxRequestIdChars <= 0) return false
    const maxId = 'x'.repeat(maxRequestIdChars)
    const frame = {
      requestId: maxId,
      type,
      ...body,
      ...(type === 'startTurn' && {
        expectedProvider: maxId,
        expectedProjectId: maxId,
        expectedModel: maxId,
        expectedEffort: maxId,
        expectedWorkspaceId: maxId,
      }),
    }
    return utf8Encoder.encode(JSON.stringify(frame)).length + 1 <= maxRequestBytes
  }

  function editDraft(draft) {
    const current = thread()
    if (!current || draft.length > maxDraftChars) return
    setComposer(threadId, draft)
    changed('status')
  }

  function moveDraft(targetProjectId) {
    const current = thread()
    if (!current?.isDraft || current.projectId === targetProjectId ||
        !state.projects.some(item => item.id === targetProjectId && !item.unavailable)) return
    if (local.has(threadId)) {
      // 在标题里切换项目时保留这份空白新会话的身份、执行器和当前内存输入。
      for (const [id, item] of local) {
        if (item.projectId === targetProjectId && id !== threadId) local.delete(id)
      }
      local.get(threadId).projectId = targetProjectId
      activate(targetProjectId, threadId)
      changed('focus')
      return
    }
    if (choices.has(threadId)) queueMetadata(threadId)
    queue.push({ type: 'moveSessionDraft', body: { threadId, projectId, targetProjectId }, selection })
    pump()
    changed()
  }

  // Git discovery is independent of the send queue. Late results
  // belong to the project which requested them, never the current selection.
  function loadRefs(force = false) {
    if (!ready || !state.supportsWorktrees || !project() || project().scratch || project().unavailable) return
    const id = projectId
    const cached = repositories.get(id)
    if (cached?.loading || (cached && !force)) return
    const requestId = prefix + '-' + ++serial
    repositories.set(id, { ...cached, loading: true, requestId, error: '' })
    reads.set(requestId, { resolve(reply) {
      if (repositories.get(id)?.requestId !== requestId) return
      repositories.set(id, reply?.ok && reply.git ? reply.git :
        { ...cached, error: reply?.error || '无法读取 Git 分支。', loading: false })
      if (projectId === id) changed()
    } })
    try { post({ type: 'loadRefs', requestId, projectId: id }) }
    catch { reads.delete(requestId); repositories.delete(id) }
  }

  // Settings has no selected thread. Keep a scan off the send queue.
  async function manageWorktrees(type, body = {}) {
    const offline = { ok: false, error: '请重新连接工作台后刷新工作树。' }
    if (!ready || !state.supportsWorktrees) return offline
    const requestId = prefix + '-' + ++serial
    const reply = await new Promise(resolve => {
      reads.set(requestId, { resolve })
      try { post({ type, requestId, ...body }) }
      catch { reads.delete(requestId); resolve(null) }
    })
    if (!reply || !ready) return offline
    if (type === 'cleanWorktrees' && reply.ok) {
      if (!validState(reply.state)) return offline
      if (reply.removed) repositories.clear()
      apply(reply.state)
      if (reply.removed) loadRefs()
      changed()
    }
    return reply
  }

  function changeCheckout(type, value, current) {
    const git = repositories.get(projectId)
    if (!current || locked(current) || !git?.isRepo || !value) return
    const body = { threadId, projectId }
    if (type === 'setWorkspace') {
      const previous = value.worktreePath && state.threads.find(item =>
        item.projectId === projectId && item.worktreePath === value.worktreePath && isReusableWorktreeThread(item))
      if (value.worktreePath && !previous) return
      const base = value.envMode === 'worktree'
      const ref = base && (value.branch
        ? git.refs.find(r => r.name === value.branch && (value.isRemote === undefined || r.isRemote === value.isRemote))
        : git.refs.find(r => r.isDefault) ?? git.refs.find(r => r.current))
      if (base && !ref) {
        fail(body, '没有可用的起始分支，请先在仓库中创建提交。')
        changed()
        return
      }
      Object.assign(body, { envMode: value.envMode, branch: ref?.name || '', isRemote: !!ref?.isRemote,
        previousThreadId: previous?.id || '', startFromOrigin: value.startFromOrigin !== false })
    } else Object.assign(body, { branch: value.branch, create: !!value.create, isRemote: !!value.isRemote })
    if (local.has(threadId)) queueMetadata(threadId, '')
    errors.delete(threadId)
    queue.push({ type, body, selection })
    pump()
    changed()
  }

  function action(type, value) {
    if (type === 'openCompanion' || type === 'openScheduledTasks') {
      // 原生页面切换没有回执，不进入工作请求队列。
      try { post({ requestId: prefix + '-' + ++serial, type }) }
      catch {
        error = type === 'openCompanion' ? '无法切换到宠物陪伴。' : '无法切换到定时任务。'
        changed()
      }
      return
    }
    if (ready && type === 'newSession') {
      if (value && typeof value === 'object') return newWorktreeSession(value)
      return select(value ?? projectId)
    }
    if (ready && type === 'openScratch') {
      const existing = state.projects.find(item => item.scratch)
      if (existing?.unavailable) {
        error = '无项目会话目录不可用。请恢复原目录后重试。'
        return changed()
      }
      if (existing) return value === 'move' ? moveDraft(existing.id) : select(existing.id)
      if (someTask(task => task.type === type)) return
      const movingDraftId = value === 'move' && thread()?.isDraft ? threadId : null
      queue.push({ type, body: {}, selection, movingDraftId })
      pump()
      changed()
      return
    }
    if (ready && type === 'pinProject') {
      if (!state.projects.some(p => p.id === value.projectId) || typeof value.pinned !== 'boolean') return
      queue.push({ type, body: { projectId: value.projectId, pinned: value.pinned }, selection })
      pump()
      return
    }
    if (type === 'renameThread') {
      if (!ready || !validControl(type, value)) return
      const title = value.title.trim()
      error = !title ? '会话标题不能为空。' : Array.from(title).length > maxTitleChars
        ? '会话标题最多 ' + maxTitleChars + ' 个字符。' : ''
      if (!error) {
        queue.push({ type, body: { threadId: value.threadId, title }, selection })
        pump()
      }
      changed()
      return
    }
    if (busy() || (!ready && type !== 'snapshot')) return
    const body = {}
    const current = thread()
    if (type === 'setWorkspace' || type === 'switchBranch') return changeCheckout(type, value, current)
    if (type === 'moveSessionDraft') return moveDraft(value)
    if (type === 'refreshModels' || type === 'loadModels') {
      if (someTask(item => item.type === type)) return
      queue.push({ type, body, selection })
      pump()
      return
    }
    if (type === 'setAgyPermission') {
      if (!current || driverOf(current.provider) !== 'agy' || !['ask', 'full'].includes(value) ||
          active(current) || waitingSend(threadId) || current.status === 'background') return
      const previous = choices.get(threadId)
      choices.set(threadId, {
        ...previous,
        provider: previous?.provider ?? current.provider,
        agyPermission: value,
      })
      changed('model')
      return
    }
    if (type === 'setModel') {
      const { provider, model, effort = '' } = value || {}
      if (!current || !providerId(provider) || !effective(state.providers?.[provider], projectId) || (state.providerSettings && !state.providers[provider]) || typeof model !== 'string' || typeof effort !== 'string' ||
          project()?.unavailable ||
          (effort && (!model || driverOf(provider) !== 'codex'))) return
      preferred = { provider, model, effort, modelGeneration: state.providers?.[provider]?.generation }
      if (current.reconfirm || current.modelGeneration !== preferred.modelGeneration || current.provider !== provider || (current.model || '') !== model || (current.effort || '') !== effort) {
        const previous = choices.get(threadId)
        choices.set(threadId, { ...previous, ...preferred, chooseModel: true })
      }
      changed('model')
      return
    }
    let retrievedDraft
    let followUpEditDraft
    let composerVersionAtSend = null
    let pendingStart = null
    let startedAt = ''
    if (type === 'setSettled') {
      if (typeof value?.settled !== 'boolean' || someTask(task => task.type === 'setSettled' && task.body.threadId === value.threadId)) return
      Object.assign(body, { threadId: value.threadId, settled: value.settled })
      startedAt = new Date().toISOString()
    } else if ((type === 'forkThread' || type === 'correctMessage') && current) {
      Object.assign(body, { threadId, messageId: value })
    } else if (type === 'deleteThread' && current) body.threadId = threadId
    else if (type === 'removeProject' && project()) body.projectId = value ?? projectId
    else if (type === 'history') {
      if (!current?.historyTruncated) return
      const before = current.messages[0]?.id || 'latest'
      Object.assign(body, { threadId, before })
    } else if (type === 'startTurn' || type === 'followUp') {
      const draft = textOf(current)
      if (!draft.trim()) return
      if (type === 'followUp') {
        if (!canFollow(current) || !['steer', 'queue'].includes(value)) return
        Object.assign(body, { turnId: current.turnId, mode: value })
      } else if (!available(current)) return
      Object.assign(body, { threadId, draft, inputId: crypto.randomUUID() })
      composerVersionAtSend = composer.threadId === threadId ? composer.version : null
    } else if (type === 'manageFollowUp') {
      if (!current || !['promote', 'edit', 'remove', 'update', 'discard'].includes(value?.action)) return
      Object.assign(body, { threadId, turnId: current.turnId, inputId: value.id, action: value.action })
      if (value.action === 'edit') {
        const target = current.followUps?.find(item => item.id === value.id)
        if (target && target.state !== 'queued' && target.state !== 'steering') {
          if (editingFollowUp(current) || textOf(current)) {
            fail(body, editingFollowUp(current) ? '请先完成或取消当前排队消息编辑。' : '请先处理输入框中的内容。')
            changed()
            return
          }
          retrievedDraft = target.text
          body.action = 'remove'
        }
      } else if (value.action === 'update') {
        if (!editingFollowUp(current)) return
        followUpEditDraft = textOf(current)
      }
    } else if (type === 'setFollowUpMode') {
      if (!state.followUpMode || !['steer', 'queue'].includes(value)) return
      body.mode = value
    } else if (['cancel', 'answer', 'answerQuestions', 'stopBackground', 'retryTurn'].includes(type)) {
      if (!current || value?.threadId !== threadId) return
      Object.assign(body, { threadId, turnId: value.turnId })
      if (type === 'answer') Object.assign(body, { approvalId: value.approvalId, optionId: value.optionId })
      if (type === 'answerQuestions') Object.assign(body, { approvalId: value.approvalId, answers: value.answers })
    } else if (type === 'setNotice') {
      if (!state.noticeEnabled || !['off', 'attention', 'all'].includes(value)) return
      body.level = value
    } else if (type === 'setLocale') {
      if (!['system', 'zh-CN', 'en'].includes(value)) return
      body.locale = value
    } else if (type === 'setSettledRetentionDays') {
      const days = typeof value === 'number' ? value : value?.days
      if (!settledRetention || !isValidSettledRetentionDays(days, settledRetention)) return
      body.days = days
    } else if (!['snapshot', 'chooseProject'].includes(type)) return
    if (!['startTurn', 'followUp'].includes(type) && !validControl(type, body)) return
    if (type === 'startTurn' || type === 'followUp') {
      const saved = stored(threadId)
      const choice = choices.get(threadId)
      const needsMetadata = !saved || !!choice
      const hasTask = someTask(task => task.body.threadId === threadId)
      if (!needsMetadata && saved && !hasTask && typeof saved.draft === 'string' &&
          !editingFollowUp(saved) && (type !== 'followUp' || saved.turnId === current.turnId) &&
          fitsRequest(type, { ...body, expectedDraft: saved.draft })) {
        body.expectedDraft = saved.draft
      } else {
        const savedDraft = typeof saved?.draft === 'string' ? saved.draft : ''
        const expected = (savedDraft && fitsRequest(type, { ...body, expectedDraft: savedDraft })) ? savedDraft : ''
        queueMetadata(threadId, expected)
        body.expectedDraft = expected
      }
      if (type === 'startTurn') {
        pendingStart = {
          inputId: body.inputId,
          row: { id: 'pending/' + body.inputId, role: 'user', text: body.draft, pending: true },
        }
      }
    } else if (type === 'manageFollowUp' && value.action === 'update') {
      queue.push({ type: 'saveDraft', kind: 'followUp', body: { threadId }, followUpDraft: followUpEditDraft, selection })
    } else if (type === 'retryTurn' && choices.has(threadId)) {
      queueMetadata(threadId)
    }
    if (!ready && type !== 'snapshot') return
    error = ''
    errors.delete(threadId)
    queue.push({ type, body, selection, projectId, workspaceId: current?.workspaceId, agyPermission: current?.agyPermission ?? 'full', provider: current?.provider, model: current?.model || '', effort: current?.effort || '',
      retrievedDraft, composerVersion: composerVersionAtSend,
      ...(pendingStart && { pendingStart }),
      ...(startedAt && { startedAt }),
      moveOnChoose: type === 'chooseProject' && value === 'move' && current?.isDraft })
    pump()
    changed()
  }

  function apply(next) {
    if (ready && next.revision < state.revision) return
    const known = new Map(state.threads.map(t => [t.id, t]))
    for (const id of repositories.keys()) if (!next.projects.some(p => p.id === id)) repositories.delete(id)
    let refresh = false
    for (const item of next.threads) {
      const prior = known.get(item.id)
      if (!prior) continue
      const treeChanged = prior.worktreePath !== item.worktreePath &&
        (!item.worktreePath || !cachedWorktreeMatches(repositories.get(item.projectId), item.worktreePath, item.branch))
      const stale = treeChanged || prior.worktreeCleaned !== item.worktreeCleaned || (running(prior) && !running(item))
      if (!stale) continue
      if (item.projectId === projectId) refresh = true
      else repositories.delete(item.projectId)
    }
    state = { ...next, threads: next.threads.map(item => {
      local.delete(item.id)
      const previous = known.get(item.id)
      if (!item.historyTruncated || !previous) return item
      if (!item.messages.length) {
        if (previous.messages.length && item.turnId === previous.turnId && item.updatedAt === previous.updatedAt) {
          return { ...item, historyTruncated: previous.historyTruncated, messages: previous.messages,
            completedTurns: previous.completedTurns }
        }
        return item
      }
      const offset = previous.messages.findIndex(message => message.id === item.messages[0].id)
      if (offset < 1) return item
      return { ...item, historyTruncated: previous.historyTruncated, messages: [...previous.messages.slice(0, offset), ...item.messages],
        completedTurns: { ...previous.completedTurns, ...item.completedTurns } }
    }) }
    for (const [id, item] of local) if (!state.projects.some(p => p.id === item.projectId)) local.delete(id)
    // A missing instance remains the selected, unavailable target until
    // the user explicitly chooses another account.
    ready = true
    disconnected = false
    // 只在首次有效快照恢复定位，断线重连和手动刷新沿用当前选择。
    if (initialSelection) {
      const saved = initialSelection
      initialSelection = null
      if (state.projects.some(p => p.id === saved.projectId)) {
        projectId = saved.projectId
        if (saved.threadId === null) blank(projectId)
        else if (stored(saved.threadId)?.projectId === projectId) activate(projectId, saved.threadId)
      }
    }
    if (!project() || !findThread(threadId)) {
      // 定位失效时优先回到同一项目的最近正式会话，不自动打开旧草稿。
      const recent = state.threads.find(item => (!project() || item.projectId === projectId) && !item.isDraft)
      projectId = recent?.projectId ?? project()?.id ?? state.projects[0]?.id ?? null
      threadId = recent?.id ?? null
      setComposer(threadId, null)
      stashed = null
      if (!recent && projectId) blank(projectId)
    } else if (thread()?.projectId !== projectId) projectId = thread().projectId
    if (stashed && !findThread(stashed.threadId)) stashed = null
    for (const id of errors.keys()) if (!findThread(id)) errors.delete(id)
    if (refresh && repositories.get(projectId)?.isRepo) loadRefs(true)
  }

  function readPage(type, before) {
    if (!ready || !threadId) return Promise.resolve(null)
    return new Promise(resolve => {
      const requestId = prefix + '-' + ++serial
      reads.set(requestId, { resolve })
      try { post({ requestId, type, threadId, before }) }
      catch { reads.delete(requestId); resolve(null) }
    })
  }

  // Use the history cursor without blocking the composer or redrawing every
  // intermediate page. A later navigation invalidates an outstanding jump.
  async function loadThrough(messageId, signal) {
    const selected = selection
    const pages = []
    let before = stored(threadId)?.messages[0]?.id ?? 'latest'
    const start = before
    for (;;) {
      const page = await readPage('history', before)
      if (signal.aborted || selected !== selection || !ready) return false
      const item = stored(threadId)
      if (!item || (item.messages[0]?.id ?? 'latest') !== start) return false
      if (!page?.ok || !page.messages?.length || page.messages[0].id === before) {
        fail({ threadId }, page?.error || '无法定位原消息。')
        changed()
        return false
      }
      pages.push(page)
      if (page.messages.some(row => row.id === messageId) || !page.historyTruncated) {
        for (const part of pages) Object.assign(item.completedTurns ??= {}, part.completedTurns)
        item.messages = pages.reverse().flatMap(part => part.messages).concat(item.messages)
        item.historyTruncated = page.historyTruncated === true
        changed()
        return true
      }
      before = page.messages[0].id
    }
  }

  async function loadThroughTurn(turnId, signal) {
    const selected = selection
    const pages = []
    let before = stored(threadId)?.messages[0]?.id ?? 'latest'
    const start = before
    for (;;) {
      const page = await readPage('history', before)
      if (signal.aborted || selected !== selection || !ready) return false
      const item = stored(threadId)
      if (!item || (item.messages[0]?.id ?? 'latest') !== start) return false
      if (!page?.ok || !page.messages?.length || page.messages[0].id === before) return false
      pages.push(page)
      if (page.messages.some(row => row.turnId === turnId) || !page.historyTruncated) {
        for (const part of pages) Object.assign(item.completedTurns ??= {}, part.completedTurns)
        item.messages = pages.reverse().flatMap(part => part.messages).concat(item.messages)
        item.historyTruncated = page.historyTruncated === true
        changed()
        return page.messages.some(row => row.turnId === turnId)
      }
      before = page.messages[0].id
    }
  }

  function readDetail(type, messageId) {
    const agent = type === 'agentThread'
    const message = stored(threadId)?.messages.find(m => m.id === messageId)
    const task = stored(threadId)?.background?.find(t => t.id === messageId)
    const background = task && (task.kind === 'subagent') === agent
    if (!ready || !background && (!message || (agent ? message.role !== 'agent' : message.role !== 'step' || message.text !== null))) {
      return Promise.resolve(null)
    }
    return new Promise(resolve => {
      const requestId = prefix + '-' + ++serial
      reads.set(requestId, { threadId, messageId, role: agent ? 'agent' : 'step', resolve })
      try { post({ requestId, type, threadId, messageId }) }
      catch { reads.delete(requestId); resolve(null) }
    })
  }

  function receive(reply) {
    reply = unpackCatalogs(reply)
    if (reply?.type === 'disconnected') {
      ready = false
      disconnected = true
      repositories.clear()
      for (const task of reads.values()) task.resolve(null)
      reads.clear()
      // 取回请求可能已经移除了队列项，但回执尚未到达。只在原会话保留可核对的内容。
      const retrieval = [...pending.values()].find(task => task.body?.threadId === threadId && task.retrievedDraft !== undefined)
      if (retrieval && !textOf(thread()) && !editingFollowUp(thread())) setComposer(threadId, retrieval.retrievedDraft)
      pending.clear()
      queue.length = 0
      for (const id of [...local.keys()]) if (id !== threadId) local.delete(id)
      error = '与工作进程的连接已断开。请重新连接并核对执行结果，未确认的操作不会重发。'
      if (retrieval && composer.draft !== retrieval.retrievedDraft) error += '取回结果未确认，原消息：' + copyableDraftText(retrieval.retrievedDraft)
      changed()
      return
    }
    if (reply?.type === 'update' && !reply.requestId) {
      if (!ready || !validState(reply.state) || !Number.isSafeInteger(reply.state.revision) ||
          reply.state.revision < (state.revision ?? 0)) return
      apply(reply.state)
      changed()
      return
    }
    const read = reads.get(reply?.requestId)
    if (read) {
      reads.delete(reply.requestId)
      if (!read.messageId) return read.resolve(reply)
      const exists = stored(read.threadId)?.background?.some(t => t.id === read.messageId) || stored(read.threadId)?.messages.some(m => m.id === read.messageId && m.role === read.role)
      const result = read.role === 'agent' ? (Array.isArray(reply.agents) ? reply.agents : null) :
        typeof reply.text === 'string' ? reply.text : null
      read.resolve(exists && reply.ok ? result : null)
      return
    }
    const task = pending.get(reply?.requestId)
    if (!task) return
    pending.delete(reply.requestId)
    const { type, body } = task
    const ok = reply.ok === true && validState(reply.state)
    const reason = typeof reply.error === 'string' && reply.error || '未能读取本机工作记录。'
    if (type === 'history') {
      const item = stored(body.threadId)
      if (item && reply.ok === true && Array.isArray(reply.messages) && (item.messages[0]?.id || 'latest') === body.before) {
        const seen = new Set(item.messages.map(message => message.id))
        const earlier = reply.messages.filter(message => !seen.has(message.id))
        item.messages = [...earlier, ...item.messages]
        item.completedTurns = { ...reply.completedTurns, ...item.completedTurns }
        item.historyTruncated = reply.historyTruncated === true
      } else fail(body, reason)
      pump()
      changed()
      return
    }
    const inPlace = task.selection === selection
    let focus = false
    let bloodlust = null
    if (ok) {
      const initial = !ready
      const hadTargetCache = type === 'setWorkspace' && task.activateOnSuccess && repositories.has(body.projectId)
      apply(reply.state)
      if (type === 'switchBranch' || type === 'deleteThread' || (type === 'snapshot' && !initial)) loadRefs(true)
      if (reply.warning) error = reply.warning
      if (type === 'deleteThread' || type === 'removeProject') {
        for (const id of choices.keys()) if (!findThread(id)) choices.delete(id)
      }
      if (inPlace) {
        if (type === 'forkThread' || type === 'correctMessage') {
          const fork = stored(reply.threadId)
          if (fork && fork.projectId === task.projectId && fork.id !== body.threadId) {
            activate(fork.projectId, fork.id)
            if (type === 'correctMessage' && fork.draft) setComposer(fork.id, fork.draft)
            focus = true
          } else fail(body, type === 'correctMessage' ? '已创建纠错会话，请刷新后从侧栏打开。' : '已创建分叉，请刷新后从侧栏打开。')
        } else if (type === 'setWorkspace' && task.activateOnSuccess) {
          const created = stored(body.threadId)
          if (created && created.projectId === body.projectId &&
              created.worktreePath === task.targetWorktreePath &&
              !created.worktreeUnavailable && !created.worktreeCleaned) {
            activate(created.projectId, created.id)
            if (hadTargetCache && !cachedWorktreeMatches(repositories.get(created.projectId), created.worktreePath, created.branch)) {
              loadRefs(true)
            }
            focus = true
          } else {
            error = t('sidebar.worktreeUnavailable')
          }
        } else if (type === 'chooseProject' || type === 'openScratch') {
          if (task.movingDraftId) {
            if (thread()?.isDraft && threadId === task.movingDraftId) moveDraft(reply.projectId)
          } else if (task.moveOnChoose) moveDraft(reply.projectId)
          else if (type === 'openScratch') blank(reply.projectId)
          else openProject(reply.projectId)
          focus = true
        } else if (type === 'moveSessionDraft' || submitting(task) || type === 'manageFollowUp' || (initial && thread()?.isDraft)) {
          focus = true
        }
      }
    }
    if (savingDraft(task)) {
      const saved = ok && reply.state.threads.find(item => item.id === body.threadId)
      const confirmed = saved && saved.draft === body.draft &&
        (body.provider === undefined || saved.provider === body.provider) &&
        (body.agyPermission === undefined || saved.agyPermission === body.agyPermission) &&
        (body.effort === undefined || (saved.effort || '') === body.effort) &&
        (body.model === undefined || (saved.model || '') === body.model) && (type !== 'saveSessionDraft' ||
        (saved.isDraft && saved.projectId === body.projectId))
      if (confirmed && task.kind !== 'followUp' && choices.get(body.threadId) === task.choice) {
        choices.delete(body.threadId)
      }
      if (!confirmed) {
        const index = queue.findIndex(item => item.body.threadId === body.threadId &&
          (changingCheckout(item) || ['setSettled', 'moveSessionDraft', 'manageFollowUp', 'forkThread', 'correctMessage', 'retryTurn'].includes(item.type) || submitting(item)))
        if (index !== -1) queue.splice(index, 1)
        const message = ok ? (task.kind === 'followUp' ? '未能确认待发消息修改。' : '未能确认会话设置已保存。') : reason
        if (task.worktreeSession) {
          local.delete(body.threadId)
          error = message
        } else fail(body, message)
      }
    } else if (task.type === 'startTurn' || task.type === 'followUp') {
      if (ok) {
        if (composer.threadId === body.threadId && composer.version === task.composerVersion) {
          setComposer(threadId, null)
        }
        if (inPlace && threadId === body.threadId && isBloodlustCommand(decodeDraft(body.draft).text)) {
          bloodlust = { threadId: body.threadId, inputId: body.inputId, type: task.type }
        }
      } else {
        const lost = composer.threadId === body.threadId && composer.draft !== null && composer.draft !== task.body.draft
        if (lost) {
          const prefix = reply.cancelled ? '已取消发送。' : reason + ' '
          fail(body, prefix + '未发出的上一条内容（当前输入已保留）：' + copyableDraftText(task.body.draft))
        } else if (!reply.cancelled) fail(body, reason)
      }
    } else if (type === 'manageFollowUp' && ok) {
      if (task.retrievedDraft !== undefined) {
        if (threadId !== body.threadId) {
          fail(body, '已取回消息，但会话已切换：' + copyableDraftText(task.retrievedDraft))
        } else if (editingFollowUp(stored(body.threadId)) || (composer.threadId === body.threadId && !!composer.draft)) {
          fail(body, '已取回消息，但当前输入已保留：' + copyableDraftText(task.retrievedDraft))
        } else {
          setComposer(threadId, task.retrievedDraft)
        }
      } else if (body.action === 'edit' && threadId === body.threadId && editingFollowUp(stored(body.threadId))) {
        stashed = composer.threadId === body.threadId && composer.draft !== null
          ? { threadId: body.threadId, inputId: body.inputId, draft: composer.draft }
          : null
        setComposer(threadId, null)
      } else if (body.action === 'update' || body.action === 'discard') {
        if (threadId === body.threadId) {
          const restore = stashed && stashed.threadId === body.threadId && stashed.inputId === body.inputId ? stashed.draft : null
          setComposer(threadId, restore)
          if (stashed?.threadId === body.threadId) stashed = null
        } else if (stashed?.threadId === body.threadId) {
          stashed = null
        }
      }
    } else if (!ok && !reply.cancelled) {
      if (type === 'renameThread' || task.activateOnSuccess) error = reason
      else fail(body, reason)
    }
    pump()
    changed(focus ? 'focus' : undefined)
    if (bloodlust && typeof onBloodlust === 'function' && threadId === bloodlust.threadId) {
      onBloodlust(bloodlust)
    }
  }

  function listedDrafts() {
    const drafts = []
    for (const item of [...local.values(), ...state.threads]) {
      if (!item.isDraft) continue
      if (state.issues?.some(issue => issue.threadIds.includes(item.id))) {
        drafts.push({ id: item.id, projectId: item.projectId, title: '新会话' })
      }
    }
    return drafts
  }

  async function requestIssue(input, sourceId) {
    const requestId = prefix + '-' + ++serial
    const reply = await new Promise(resolve => {
      reads.set(requestId, { resolve })
      try { post({ type: 'issues', requestId, input, ...(sourceId && { threadId: sourceId }) }) }
      catch { reads.delete(requestId); resolve(null) }
    })
    if (!reply?.ok || !ready || !state.issues) throw new Error(reply?.error || '议题不可用，请重新连接工作台。')
    if (validState(reply.state)) {
      apply(reply.state)
      changed()
    }
    return reply.data
  }

  return {
    select, action, editDraft, receive, loadRefs,
    retryInitialSnapshot() {
      if (ready || disconnected) return
      // A user-requested retry supersedes only the unanswered startup read.
      // A late response must not overwrite the new selection.
      for (const [id, task] of pending) {
        if (task.type !== 'snapshot') continue
        pending.delete(id)
        action('snapshot')
        return
      }
    },
    markRead() {
      const item = stored(threadId)
      if (!ready || !item?.unread || item.status !== 'completed' || item.backgroundWaiting || !item.turnId) return
      const { turnId } = item
      if ([...reads.values()].some(read => read.readTurn === turnId)) return
      // This receipt must not block the composer or change the current selection.
      const requestId = prefix + '-' + ++serial
      reads.set(requestId, { readTurn: turnId, resolve(reply) {
        if (reply?.ok && validState(reply.state)) {
          apply(reply.state)
          changed()
        }
      } })
      try { post({ type: 'markRead', requestId, threadId, turnId }) }
      catch { reads.delete(requestId) }
    },
    openRelatedThread(id) {
      const source = stored(id)
      if (source) return select(source.projectId, source.id)
      error = '原对话已不可用。'
      changed()
    },
    openScheduledRun({ projectId: targetProjectId, threadId: targetThreadId } = {}) {
      const target = stored(targetThreadId)
      if (!target || target.isDraft || target.projectId !== targetProjectId) {
        return { ok: false, reason: 'work_thread_missing' }
      }
      select(target.projectId, target.id)
      return { ok: true, thread: target }
    },
    async providers(input) {
      if (!ready || !state.providerSettings) throw new Error('请重新连接工作台。')
      const requestId = prefix + '-' + ++serial
      const reply = await new Promise(resolve => {
        reads.set(requestId, { resolve })
        try { post({ type: 'providerSettings', input, requestId }) }
        catch { reads.delete(requestId); resolve(null) }
      })
      if (!reply?.ok) throw new Error(reply?.error || '工作台连接已断开。')
      if (validState(reply.state)) {
        apply(reply.state)
        changed()
      }
      return reply.data
    },
    async memories(input) {
      if (!ready || !input || typeof input.action !== 'string') throw new Error('请重新连接工作台。')
      const requestId = prefix + '-' + ++serial
      const reply = await new Promise(resolve => {
        reads.set(requestId, { resolve })
        try { post({ type: 'memories', input, requestId }) }
        catch { reads.delete(requestId); resolve(null) }
      })
      if (!reply?.ok) {
        if (reply?.cancelled) return { cancelled: true }
        throw new Error(reply?.error || '工作台连接已断开。')
      }
      if (validState(reply.state)) {
        apply(reply.state)
        changed()
      }
      return reply.data
    },
    async agentRoles(input) {
      if (!ready || !input || typeof input.action !== 'string') throw new Error('请重新连接工作台。')
      const requestId = prefix + '-' + ++serial
      const reply = await new Promise(resolve => {
        reads.set(requestId, { resolve })
        try { post({ type: 'agentRoles', input, requestId }) }
        catch { reads.delete(requestId); resolve(null) }
      })
      if (!reply?.ok) throw new Error(reply?.error || '工作台连接已断开。')
      if (validState(reply.state)) {
        apply(reply.state)
        changed()
      }
      return reply.data
    },
    async spells(input) {
      if (!ready || !input || typeof input.action !== 'string') throw new Error('请重新连接工作台。')
      const requestId = prefix + '-' + ++serial
      const reply = await new Promise(resolve => {
        reads.set(requestId, { resolve })
        try { post({ type: 'spells', input, requestId }) }
        catch { reads.delete(requestId); resolve(null) }
      })
      if (!reply?.ok) throw new Error(reply?.error || '工作台连接已断开。')
      if (validState(reply.state)) {
        apply(reply.state)
        changed()
      }
      return reply.data
    },
    async callMonitor() {
      if (!ready) throw new Error('Disconnected')
      const requestId = prefix + '-' + ++serial
      const reply = await new Promise(resolve => {
        reads.set(requestId, { resolve })
        try { post({ type: 'callMonitor', requestId }) }
        catch { reads.delete(requestId); resolve(null) }
      })
      if (!reply?.ok) throw new Error('Monitor unavailable')
      return reply.data
    },
    async storage(input) {
      if (!ready || !input || typeof input.action !== 'string') throw new Error('请重新连接工作台。')
      const requestId = prefix + '-' + ++serial
      const reply = await new Promise(resolve => {
        reads.set(requestId, { resolve })
        try { post({ type: 'storage', input, requestId }) }
        catch { reads.delete(requestId); resolve(null) }
      })
      if (!reply?.ok) throw new Error(reply?.error || '工作台连接已断开。')
      return reply.data
    },
    async setSettledRetentionDays(days) {
      if (!ready) throw new Error('请重新连接工作台。')
      if (!settledRetention) throw new Error('收尾会话清理配置不可用。')
      if (!isValidSettledRetentionDays(days, settledRetention)) {
        const { disabledValue, minDays, maxDays } = settledRetention
        throw new Error(`保留天数须为 ${disabledValue}（关闭）或 ${minDays} 至 ${maxDays} 之间的整数。`)
      }
      const requestId = prefix + '-' + ++serial
      const reply = await new Promise(resolve => {
        reads.set(requestId, { resolve })
        try { post({ type: 'setSettledRetentionDays', days, requestId }) }
        catch { reads.delete(requestId); resolve(null) }
      })
      if (!reply?.ok) throw new Error(reply?.error || '保存收尾会话清理设置失败，请重试。')
      if (validState(reply.state)) {
        apply(reply.state)
        changed()
      } else {
        action('snapshot')
      }
      return reply.state?.settledRetentionDays ?? days
    },
    async issues(input, sourceId) {
      if (!ready || !state.issues) throw new Error('议题插件不可用。')
      if (sourceId) {
        if (threadId !== sourceId) throw new Error('当前会话已变更。')
        if (local.has(sourceId)) await persistNewThread(sourceId)
        if (!state.issues || !stored(sourceId)) {
          throw new Error('会话已变更或未能创建会话，请核对后重试。')
        }
      }
      const data = await requestIssue(input, sourceId)
      if (input.action !== 'read') return data
      // Join transport fragments before parsing Markdown. A table, code fence
      // or inline document may cross a page boundary.
      while (data.next) {
        const page = await requestIssue({ ...input, cursor: data.next })
        const last = data.notes.at(-1)
        if (page.notes[0]?.id === last.id) last.text += page.notes.shift().text
        data.notes.push(...page.notes)
        data.next = page.next
      }
      return data
    },
    async details(input) {
      if (!ready || !state.details || !thread()) throw new Error('请重新连接工作台。')
      const requestId = prefix + '-' + ++serial
      const reply = await new Promise(resolve => {
        reads.set(requestId, { resolve })
        try { post({ type:'threadDetails', requestId, projectId, threadId, workspaceId:thread().workspaceId || '', input }) }
        catch { reads.delete(requestId); resolve(null) }
      })
      if (!reply?.ok) throw new Error(reply?.error || '工作台连接已断开。')
      return reply.data
    },
    listWorktrees: () => manageWorktrees('listWorktrees'),
    cleanWorktrees: worktreeIds => manageWorktrees('cleanWorktrees', { worktreeIds }),
    history: { index: before => readPage('historyIndex', before), loadThrough, loadThroughTurn },
    readStep: id => readDetail('stepOutput', id),
    readAgent: id => readDetail('agentThread', id),
    view() {
      const current = thread()
      const sending = waitingSend(threadId)
      const editing = editingFollowUp(current)
      const draft = (composer.threadId === threadId && composer.draft !== null)
        ? composer.draft
        : (sending?.body.draft ?? (editing ? current?.draft ?? '' : ''))
      // Keep the original draft for recovery, but let the user type the next message immediately.
      const editorDraft = sending?.body.draft != null && (composer.draft === null || sending.composerVersion === composer.version) ? '' : draft
      const pendingMessage = sending?.type === 'startTurn' ? pendingUserBubble(sending.pendingStart, current) : null
      const pendingFollowUp = isPendingFollowUpVisible(sending, current)
        ? { id: sending.body.inputId, text: sending.body.draft, mode: sending.body.mode } : null
      return {
        state: getScopedState(), project: project(), thread: current, ready, busy: busy(), disconnected,
        forking: findTask(task => (task?.type === 'forkThread' || task?.type === 'correctMessage') && task.body.threadId === threadId)?.body.messageId,
        git: { ...repositories.get(projectId), busy: hasCheckoutTask(threadId) },
        localDrafts: [...local.values()], drafts: listedDrafts(), persisted: !!stored(threadId),
        error: error || errors.get(threadId) || '', draft, editorDraft, sending: Boolean(sending),
        pendingMessage, pendingFollowUp, pendingSettlements: pendingSettlements(),
        canChooseModel: ready && !busy() && !!current && !project()?.unavailable,
        running: running(current),
        editing,
        canRetry: ready && !busy() && !!current?.canRetry && available(current),
        canSend: ready && !busy() && Boolean((editing || available(current) || canFollow(current)) && draft.trim()),
        canRemove: ready && !busy() && (current ? !locked(current) : !state.threads.some(t => t.projectId === projectId && locked(t))),
      }
    },
  }
}
