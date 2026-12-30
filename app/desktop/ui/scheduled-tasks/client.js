/**
 * Formal Desktop Scheduled Tasks UI (Step 2B: Yueyue execution management only).
 * Strict pure DOM rendering; writes go exclusively through the native parent-process bridge.
 */
import { syncLocale, t } from '../i18n.js'
import { createScheduledTasksBridge } from './bridge.js'
import {
  ACTOR_REGISTRY,
  COMMON_TIMEZONES,
  DISPLAY_WEEKDAYS,
  actorOf,
  buildCreatePayload,
  buildUpdatePayload,
  defaultOnceAtInZone,
  describeDeliveryReceipt,
  describePauseReason,
  describeRunReason,
  describeRunStatus,
  describeRunTrigger,
  describeSource,
  filterRuns,
  filterTasks,
  formatDateTimeInZone,
  formatDateTimeInputInZone,
  formatDuration,
  formatScheduleSummary,
  hasActiveRuns,
  jumpReasonMessage,
  mapErrorMessage,
  normalizeDaysOfWeek,
  resolveRunJumpTarget,
  toggleWeekday,
} from './algorithms/schedule-view.js'

const STYLE_ID = 'cf-scheduled-tasks-style'
const STYLE_TEXT = typeof __SCHEDULED_TASKS_CSS__ === 'string' ? __SCHEDULED_TASKS_CSS__ : ''
const POLL_INTERVAL_MS = 2500
const POST_TRIAL_POLL_MS = 30_000
const JUMP_STORAGE_KEY = 'cf.scheduledTasks.jumpTurn'

function injectStyles() {
  if (typeof document === 'undefined' || !STYLE_TEXT || document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = STYLE_TEXT
  document.head.appendChild(style)
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue
    if (key === 'className') node.className = value
    else if (key === 'text') node.textContent = String(value)
    else if (key === 'dataset' && typeof value === 'object') {
      for (const [dk, dv] of Object.entries(value)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv)
      }
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value)
    } else if (key === 'value') {
      node.value = String(value)
    } else if (key === 'disabled' || key === 'hidden' || key === 'required' || key === 'checked' || key === 'selected') {
      node[key] = Boolean(value)
    } else {
      node.setAttribute(key, value === true ? '' : String(value))
    }
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
  }
  return node
}

function makeSvg(paths, viewBox = '0 0 24 24') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', viewBox)
  svg.setAttribute('aria-hidden', 'true')
  for (const spec of paths) {
    const tag = spec.tag || 'path'
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [k, v] of Object.entries(spec)) {
      if (k !== 'tag') node.setAttribute(k, String(v))
    }
    svg.append(node)
  }
  return svg
}

const ICONS = {
  plus: () => makeSvg([{ d: 'M12 5v14M5 12h14' }]),
  refresh: () => makeSvg([{ d: 'M20 11a8 8 0 1 1-2.34-5.66L20 8' }, { d: 'M20 3v5h-5' }]),
  search: () => makeSvg([{ tag: 'circle', cx: 11, cy: 11, r: 7 }, { d: 'm16.5 16.5 4.5 4.5' }]),
  list: () => makeSvg([{ d: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01' }]),
  back: () => makeSvg([{ d: 'm15 18-6-6 6-6' }]),
  work: () => makeSvg([{ tag: 'rect', x: 3, y: 6, width: 18, height: 14, rx: 3 }, { d: 'M8 6V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v1M3 12h18M12 11v3' }]),
}

export function mountScheduledTasksPage(config = globalThis.__CHONKYFISH_SCHEDULED_TASKS__ || {}, {
  fetcher = (...args) => globalThis.fetch(...args),
  win = typeof window !== 'undefined' ? window : null,
  doc = typeof document !== 'undefined' ? document : null,
  now = () => Date.now(),
  setTimer = (...args) => setTimeout(...args),
  clearTimer = id => clearTimeout(id),
} = {}) {
  injectStyles()
  syncLocale({ resolvedLocale: config.locale || 'zh-CN' })

  const root = doc?.getElementById('scheduled-tasks-root')
  if (!root) return { dispose() {} }

  const bridge = createScheduledTasksBridge(config, { win })
  const limits = config.limits || {}
  const locale = config.locale || 'zh-CN'

  const createInitialState = (companionName = t('companion.defaultName')) => ({
    companionName,
    revoked: false,
    loading: true,
    loadError: '',
    timezoneDefault: 'Asia/Shanghai',
    items: [],
    target: null,
    runs: [],
    taskRuns: [],
    taskRunsForId: null,
    searchQuery: '',
    scopeFilter: 'all',
    runsActorFilter: 'all',
    runsStatusFilter: 'all',
    viewMode: 'empty', // empty | task | create | edit | runs | run
    mobilePane: 'list', // list | detail
    selectedTaskId: null,
    selectedRunId: null,
    returnTo: { viewMode: 'runs', taskId: null },
    form: null,
    formErrors: {},
    formErrorBanner: '',
    conflict: false,
    busyAction: '',
    notice: null, // { tone, text }
    jumpCheck: { runId: null, status: 'idle', result: null },
    postTrialPollUntil: 0,
    dialogTask: null,
    projects: [],
    projectsLoaded: false,
    projectsNextOffset: null,
    projectsLoading: false,
    projectsError: '',
    projectNames: Object.create(null),
    sessionsByProject: new Map(),
    jumpErrorBanner: '',
    jumpingWork: false,
  })
  const state = createInitialState()

  let disposed = false
  let pollTimer = null
  let toastTimer = null
  let refreshSeq = 0
  let jumpSeq = 0
  let lastFocusedBeforeDialog = null

  const toastEl = el('div', { className: 'st-toast', role: 'status', 'aria-live': 'polite', hidden: true })
  const dialogTitleEl = el('h3', { text: t('scheduledTasks.deleteTitle') })
  const dialogBodyEl = el('p')
  const dialogCancelBtn = el('button', {
    type: 'button',
    className: 'cf-btn is-ghost is-sm',
    text: t('scheduledTasks.actionCancel'),
    onClick: () => closeDeleteDialog(),
  })
  const dialogConfirmBtn = el('button', {
    type: 'button',
    className: 'cf-btn is-danger is-sm',
    text: t('scheduledTasks.deleteConfirm'),
    onClick: () => { void confirmDelete() },
  })
  const dialogEl = el('dialog', { className: 'st-dialog', 'aria-modal': 'true' },
    dialogTitleEl,
    dialogBodyEl,
    el('div', { className: 'st-dialog-actions' }, dialogCancelBtn, dialogConfirmBtn),
  )
  dialogEl.addEventListener('cancel', event => {
    event.preventDefault()
    closeDeleteDialog()
  })
  doc.body?.append(toastEl, dialogEl)

  const canManage = () => Boolean(config.manageActive && bridge.available && !state.revoked)

  function showToast(text) {
    if (!text || disposed) return
    toastEl.textContent = String(text)
    toastEl.hidden = false
    clearTimer(toastTimer)
    toastTimer = setTimer(() => { toastEl.hidden = true }, 2600)
  }

  function updateRailCompanionLabel() {
    const btn = doc.querySelector('[data-rail-nav="companion"]')
    if (btn) {
      btn.setAttribute('title', state.companionName)
      btn.setAttribute('aria-label', state.companionName)
    }
  }

  function actorNames() {
    return {
      yueyue: state.companionName,
      work: t('scheduledTasks.actorWork'),
    }
  }

  function resolveProjectName(projectId) {
    if (!projectId) return ''
    return state.projectNames[projectId] || ''
  }

  function resolveSessionTitle(projectId, threadId) {
    if (!projectId || !threadId) return ''
    const entry = state.sessionsByProject.get(projectId)
    const found = entry?.sessions?.find(row => row.threadId === threadId)
    return found?.title || ''
  }

  function actorChip(role, projectId = null) {
    const label = role === 'work'
      ? (resolveProjectName(projectId) || t('scheduledTasks.actorWork'))
      : state.companionName
    const avatar = role === 'yueyue' && config.avatarSrc
      ? el('img', { className: 'st-avatar', src: config.avatarSrc, alt: '' })
      : role === 'work'
        ? el('span', { className: 'st-avatar is-work', 'aria-hidden': 'true' }, ICONS.work())
        : el('span', { className: 'st-avatar', text: '🐟', 'aria-hidden': 'true' })
    return el('span', { className: 'st-actor-chip' }, avatar, label)
  }

  function mergeProjects(rows, reset) {
    const list = reset ? [] : state.projects.slice()
    const seen = new Set(list.map(row => row.projectId))
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row?.projectId) continue
      const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : row.projectId
      state.projectNames[row.projectId] = name
      if (!seen.has(row.projectId)) {
        seen.add(row.projectId)
        list.push({ projectId: row.projectId, name })
      } else {
        const existing = list.find(entry => entry.projectId === row.projectId)
        if (existing) existing.name = name
      }
    }
    state.projects = list
  }

  async function loadProjects({ reset = false, ensureIds = [], quiet = false } = {}) {
    if (!canManage() || !config.workActive || state.projectsLoading) return
    const offset = reset ? 0 : (state.projectsNextOffset ?? 0)
    if (!reset && state.projectsLoaded && state.projectsNextOffset === null) {
      if (!ensureIds.some(id => id && !state.projectNames[id])) return
    }
    state.projectsLoading = true
    if (!quiet) {
      state.projectsError = ''
      render()
    }
    try {
      let currentOffset = offset
      let didReset = reset
      let pagesFetched = 0
      while (pagesFetched < 5) {
        const res = await bridge.request({ action: 'projects', ...(currentOffset > 0 ? { offset: currentOffset } : {}) })
        if (disposed || state.revoked) return
        if (!res?.ok) {
          if (res?.error?.code === 'DISABLED' && /未授权/.test(res.error.message || '')) return handleRevoked()
          state.projectsError = mapErrorMessage(res?.error, t)
          return
        }
        mergeProjects(res.projects, didReset)
        didReset = false
        state.projectsLoaded = true
        state.projectsNextOffset = Number.isSafeInteger(res.nextOffset) ? res.nextOffset : null
        state.projectsError = ''
        pagesFetched += 1
        const stillMissing = ensureIds.some(id => id && !state.projectNames[id])
        if (!stillMissing || state.projectsNextOffset === null) break
        currentOffset = state.projectsNextOffset
      }
    } finally {
      state.projectsLoading = false
      if (!disposed) render()
    }
  }

  async function loadSessions(projectId, { reset = false } = {}) {
    if (!canManage() || !config.workActive || !projectId) return
    const prev = state.sessionsByProject.get(projectId) || { sessions: [], loaded: false, nextOffset: null, loading: false, error: '' }
    if (prev.loading) return
    const offset = reset ? 0 : (prev.nextOffset ?? 0)
    if (!reset && prev.loaded && prev.nextOffset === null) return
    state.sessionsByProject.set(projectId, { ...prev, loading: true, error: '' })
    render()
    try {
      const res = await bridge.request({ action: 'sessions', projectId, ...(offset > 0 ? { offset } : {}) })
      if (disposed || state.revoked) return
      const cur = state.sessionsByProject.get(projectId) || prev
      if (!res?.ok) {
        if (res?.error?.code === 'DISABLED' && /未授权/.test(res.error.message || '')) return handleRevoked()
        state.sessionsByProject.set(projectId, { ...cur, loading: false, error: mapErrorMessage(res?.error, t) })
        return
      }
      const list = reset ? [] : cur.sessions.slice()
      const seen = new Set(list.map(row => row.threadId))
      for (const row of Array.isArray(res.sessions) ? res.sessions : []) {
        if (!row?.threadId) continue
        const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : row.threadId
        if (!seen.has(row.threadId)) {
          seen.add(row.threadId)
          list.push({ threadId: row.threadId, title })
        }
      }
      state.sessionsByProject.set(projectId, {
        sessions: list,
        loaded: true,
        nextOffset: Number.isSafeInteger(res.nextOffset) ? res.nextOffset : null,
        loading: false,
        error: '',
      })
    } finally {
      if (!disposed) render()
    }
  }

  function statusPill(label, tone = '') {
    return el('span', { className: `st-pill ${tone}`.trim() },
      el('span', { className: 'st-dot', 'aria-hidden': 'true' }),
      label,
    )
  }

  function stopPolling() {
    if (pollTimer !== null) {
      clearTimer(pollTimer)
      pollTimer = null
    }
  }

  function shouldPoll() {
    if (disposed || !canManage()) return false
    if (doc.visibilityState === 'hidden') return false
    if (hasActiveRuns(state.runs)) return true
    return now() < state.postTrialPollUntil
  }

  function schedulePoll() {
    stopPolling()
    if (!shouldPoll()) return
    pollTimer = setTimer(async () => {
      pollTimer = null
      if (!shouldPoll()) return
      await refreshData({ silent: true })
      schedulePoll()
    }, POLL_INTERVAL_MS)
  }

  async function hydrateCompanionName() {
    if (!config.stateActive || !config.routes?.state || typeof fetcher !== 'function') return
    try {
      const response = await fetcher(config.routes.state, { cache: 'no-store' })
      if (!response.ok) return
      const payload = await response.json().catch(() => null)
      const name = payload?.state?.name
      if (!disposed && typeof name === 'string' && name.trim()) {
        state.companionName = name.trim()
        updateRailCompanionLabel()
        render()
      }
    } catch { /* fallback to defaultName */ }
  }

  async function loadReadonlySchedule() {
    if (!config.scheduleActive || !config.routes?.schedule) {
      state.loading = false
      render()
      return
    }
    const seq = ++refreshSeq
    state.loading = true
    state.loadError = ''
    render()
    try {
      const response = await fetcher(config.routes.schedule, { cache: 'no-store' })
      const data = await response.json().catch(() => null)
      if (disposed || seq !== refreshSeq) return
      if (!response.ok || data?.ok !== true) {
        state.loadError = data?.error?.message || (typeof data?.error === 'string' ? data.error : data?.error?.code) || `HTTP ${response.status}`
        state.items = []
      } else {
        state.items = Array.isArray(data.items) ? data.items : []
        if (data.timezoneDefault) state.timezoneDefault = data.timezoneDefault
      }
    } catch {
      if (!disposed && seq === refreshSeq) {
        state.loadError = t('scheduledTasks.errorUnknown')
        state.items = []
      }
    } finally {
      if (!disposed && seq === refreshSeq) {
        state.loading = false
        render()
      }
    }
  }

  async function refreshTaskRuns(taskId) {
    if (!canManage() || !taskId) {
      state.taskRuns = []
      state.taskRunsForId = null
      return
    }
    const res = await bridge.request({ action: 'runs', id: taskId })
    if (disposed || state.revoked) return
    if (res?.ok && Array.isArray(res.runs)) {
      if (state.selectedTaskId === taskId) {
        state.taskRuns = res.runs
        state.taskRunsForId = taskId
      }
    } else if (res?.error?.code === 'DISABLED') {
      handleRevoked()
    }
  }

  function handleRevoked() {
    if (state.revoked) return
    refreshSeq += 1
    jumpSeq += 1
    stopPolling()
    clearTimer(toastTimer)
    toastTimer = null
    toastEl.textContent = ''
    toastEl.hidden = true
    closeDeleteDialog(false)
    Object.assign(state, createInitialState(state.companionName), { revoked: true })
    void loadReadonlySchedule()
  }

  async function refreshData({ silent = false } = {}) {
    if (!canManage()) return loadReadonlySchedule()
    const seq = ++refreshSeq
    if (!silent) {
      state.loading = true
      state.loadError = ''
      render()
    }
    try {
      const [listRes, runsRes] = await Promise.all([
        bridge.request({ action: 'list' }),
        bridge.request({ action: 'runs' }),
      ])
      if (disposed || seq !== refreshSeq || state.revoked) return
      if (!listRes?.ok) {
        if (listRes?.error?.code === 'DISABLED') return handleRevoked()
        if (!silent) state.loadError = mapErrorMessage(listRes?.error, t)
        return
      }
      state.items = Array.isArray(listRes.items) ? listRes.items : []
      if (listRes.timezoneDefault) state.timezoneDefault = listRes.timezoneDefault
      state.target = listRes.target && listRes.target.sessionId && listRes.target.epoch
        ? { sessionId: listRes.target.sessionId, epoch: String(listRes.target.epoch) }
        : null

      if (runsRes?.ok && Array.isArray(runsRes.runs)) {
        state.runs = runsRes.runs
        if (!hasActiveRuns(state.runs) && state.notice?.kind === 'trialSubmitted') {
          state.notice = null
          state.postTrialPollUntil = 0
        }
      } else if (runsRes?.error?.code === 'DISABLED') {
        return handleRevoked()
      }

      if (state.selectedTaskId && !state.items.some(item => item.id === state.selectedTaskId)) {
        if (state.viewMode === 'task' || state.viewMode === 'edit') {
          state.selectedTaskId = null
          state.viewMode = state.items.length ? 'task' : 'empty'
        }
      }
      if (!state.selectedTaskId && state.viewMode === 'empty' && state.items.length > 0) {
        state.selectedTaskId = state.items[0].id
        state.viewMode = 'task'
      }
      if (state.selectedTaskId && state.viewMode === 'task') {
        state.taskRuns = state.runs.filter(run => run.taskId === state.selectedTaskId)
        state.taskRunsForId = state.selectedTaskId
      }
      if (state.viewMode === 'run' && state.selectedRunId) {
        const currentRun = findRunById(state.selectedRunId)
        if (currentRun) void verifyRunJumpTarget(currentRun)
      }
      if (config.workActive) {
        const neededProjectIds = [
          ...state.items.filter(item => actorOf(item) === 'work').map(item => item.target?.projectId),
          ...state.runs.filter(run => actorOf(run) === 'work').map(run => run.projectId),
        ].filter(Boolean)
        if (neededProjectIds.some(id => !state.projectNames[id])) {
          void loadProjects({ reset: !state.projectsLoaded, ensureIds: neededProjectIds, quiet: true })
        }
      }
    } finally {
      if (!disposed && seq === refreshSeq && !state.revoked) {
        state.loading = false
        render()
        schedulePoll()
      }
    }
  }

  function findTaskById(id) {
    return state.items.find(item => item.id === id) || null
  }

  function findRunById(id) {
    return state.runs.find(run => run.id === id) || state.taskRuns.find(run => run.id === id) || null
  }

  async function verifyRunJumpTarget(run) {
    const seq = ++jumpSeq
    state.jumpErrorBanner = ''
    if (!run) {
      state.jumpCheck = { runId: null, status: 'done', result: { available: false, reason: 'no_receipt' } }
      render()
      return
    }
    if (actorOf(run) === 'work') {
      const result = resolveRunJumpTarget(run, null, { chatActive: config.chatActive, workActive: config.workActive })
      state.jumpCheck = { runId: run.id, status: 'done', result }
      render()
      return
    }
    if (!config.chatActive) {
      state.jumpCheck = { runId: run.id, status: 'done', result: { available: false, reason: 'chat_disabled' } }
      render()
      return
    }
    if (!run.sessionId || !run.epoch || !run.messageId) {
      const result = resolveRunJumpTarget(run, null, { chatActive: true, workActive: config.workActive })
      state.jumpCheck = { runId: run.id, status: 'done', result }
      render()
      return
    }
    state.jumpCheck = { runId: run.id, status: 'checking', result: null }
    try {
      const response = await fetcher(config.routes.chat, { cache: 'no-store' })
      const snapshot = await response.json().catch(() => null)
      if (disposed || seq !== jumpSeq || state.revoked) return
      const result = resolveRunJumpTarget(run, snapshot, { chatActive: config.chatActive, workActive: config.workActive })
      state.jumpCheck = { runId: run.id, status: 'done', result }
      render()
    } catch {
      if (disposed || seq !== jumpSeq || state.revoked) return
      state.jumpCheck = { runId: run.id, status: 'done', result: { available: false, reason: 'chat_unavailable' } }
      render()
    }
  }

  function openTask(taskId) {
    state.selectedTaskId = taskId
    state.viewMode = 'task'
    state.mobilePane = 'detail'
    state.conflict = false
    state.formErrorBanner = ''
    state.formErrors = {}
    state.notice = null
    state.jumpErrorBanner = ''
    state.taskRuns = state.runs.filter(run => run.taskId === taskId)
    state.taskRunsForId = taskId
    const task = findTaskById(taskId)
    render()
    void refreshTaskRuns(taskId).then(() => { if (!disposed) render() })
    if (task && actorOf(task) === 'work' && config.workActive && task.target?.projectId) {
      if (!state.projectNames[task.target.projectId]) void loadProjects({ reset: !state.projectsLoaded, ensureIds: [task.target.projectId], quiet: true })
      if (task.target.threadId) void loadSessions(task.target.projectId, { reset: true })
    }
  }

  function openCreateForm(initialActor = null) {
    if (!canManage()) return
    const tz = state.timezoneDefault || 'Asia/Shanghai'
    const defaultActor = initialActor === 'work' && config.workActive
      ? 'work'
      : (state.scopeFilter === 'work' && config.workActive ? 'work' : 'yueyue')
    state.viewMode = 'create'
    state.mobilePane = 'detail'
    state.conflict = false
    state.formErrors = {}
    state.formErrorBanner = ''
    state.notice = null
    state.form = {
      actor: defaultActor,
      projectId: state.projects[0]?.projectId || '',
      targetMode: 'new',
      threadId: '',
      reselectTarget: false,
      targetTouched: true,
      title: '',
      prompt: '',
      recurrence: 'daily',
      at: '09:00',
      onceAt: defaultOnceAtInZone(tz, now()),
      clockAt: '09:00',
      daysOfWeek: [1, 2, 3, 4, 5],
      timezone: tz,
      timezoneCustom: !COMMON_TIMEZONES.includes(tz),
      misfirePolicy: 'skip',
    }
    render()
    if (defaultActor === 'work' && config.workActive) {
      void loadProjects({ reset: !state.projectsLoaded })
    }
  }

  function openEditForm(task, { reselectTarget = false } = {}) {
    if (!canManage() || !task) return
    const tz = task.timezone || state.timezoneDefault || 'Asia/Shanghai'
    const onceFormatted = task.recurrence === 'once'
      ? formatDateTimeInputInZone(task.at, tz)
      : defaultOnceAtInZone(tz, now())
    const clockFormatted = task.recurrence === 'once' ? '09:00' : task.at
    const role = actorOf(task)
    const projectId = role === 'work' ? (task.target?.projectId || '') : ''
    const threadId = role === 'work' ? (task.target?.threadId || '') : ''
    state.selectedTaskId = task.id
    state.viewMode = 'edit'
    state.mobilePane = 'detail'
    state.conflict = false
    state.formErrors = {}
    state.formErrorBanner = ''
    state.notice = null
    state.form = {
      id: task.id,
      version: task.version,
      source: task.source ?? null,
      pauseReason: task.pauseReason || null,
      enabled: Boolean(task.enabled),
      actor: role,
      projectId,
      targetMode: threadId ? 'session' : 'new',
      threadId,
      reselectTarget: Boolean(reselectTarget),
      targetTouched: false,
      title: task.title,
      prompt: task.prompt,
      recurrence: task.recurrence,
      at: task.recurrence === 'once' ? onceFormatted : clockFormatted,
      onceAt: onceFormatted,
      clockAt: clockFormatted,
      daysOfWeek: normalizeDaysOfWeek(task.daysOfWeek),
      timezone: tz,
      timezoneCustom: !COMMON_TIMEZONES.includes(tz),
      misfirePolicy: task.misfirePolicy === 'catchup_latest' ? 'catchup_latest' : 'skip',
    }
    render()
    if (role === 'work' && config.workActive) {
      void loadProjects({ reset: !state.projectsLoaded, ensureIds: projectId ? [projectId] : [] })
      if (projectId && threadId) void loadSessions(projectId, { reset: true })
    }
  }

  function clearTrialNotice() {
    if (state.notice?.kind === 'trialSubmitted') state.notice = null
  }

  function openGlobalRuns() {
    state.viewMode = 'runs'
    state.mobilePane = 'detail'
    state.selectedRunId = null
    state.returnTo = { viewMode: 'runs', taskId: null }
    clearTrialNotice()
    render()
    void refreshData({ silent: true })
  }

  function openTaskRuns(taskId) {
    state.selectedTaskId = taskId
    state.viewMode = 'runs'
    state.mobilePane = 'detail'
    state.returnTo = { viewMode: 'task', taskId }
    clearTrialNotice()
    render()
    void refreshTaskRuns(taskId).then(() => { if (!disposed) render() })
  }

  function openRunDetail(runId, returnTo) {
    const run = findRunById(runId)
    if (!run) return
    state.selectedRunId = runId
    state.returnTo = returnTo || { viewMode: 'runs', taskId: null }
    state.viewMode = 'run'
    state.mobilePane = 'detail'
    clearTrialNotice()
    render()
    void verifyRunJumpTarget(run)
  }

  function openDeleteDialog(task) {
    if (!canManage() || !task) return
    state.dialogTask = task
    lastFocusedBeforeDialog = doc.activeElement
    dialogBodyEl.textContent = t('scheduledTasks.deleteMessage', { title: task.title })
    if (typeof dialogEl.showModal === 'function') dialogEl.showModal()
    else dialogEl.setAttribute('open', '')
    dialogCancelBtn.focus?.()
  }

  function closeDeleteDialog(restoreFocus = true) {
    state.dialogTask = null
    dialogBodyEl.textContent = ''
    if (typeof dialogEl.close === 'function' && dialogEl.open) dialogEl.close()
    else dialogEl.removeAttribute('open')
    if (restoreFocus) lastFocusedBeforeDialog?.focus?.()
    lastFocusedBeforeDialog = null
  }

  async function confirmDelete() {
    const task = state.dialogTask
    if (!task || state.busyAction) return
    state.busyAction = 'delete'
    dialogConfirmBtn.disabled = true
    try {
      const res = await bridge.request({ action: 'delete', id: task.id, version: task.version })
      if (disposed || state.revoked) return
      if (!res?.ok) {
        if (res?.error?.code === 'DISABLED') {
          closeDeleteDialog()
          return handleRevoked()
        }
        closeDeleteDialog()
        state.notice = { tone: 'is-danger', text: mapErrorMessage(res?.error, t) }
        if (res?.error?.code === 'VERSION_CONFLICT') await refreshData({ silent: true })
        else render()
        return
      }
      closeDeleteDialog()
      state.selectedTaskId = null
      state.viewMode = 'empty'
      state.mobilePane = 'list'
      showToast(t('scheduledTasks.deleteSaved', { title: task.title }))
      await refreshData({ silent: true })
    } finally {
      state.busyAction = ''
      dialogConfirmBtn.disabled = false
      if (!disposed) render()
    }
  }

  async function toggleTask(task) {
    if (!canManage() || !task || state.busyAction) return
    const action = task.enabled ? 'disable' : 'enable'
    state.busyAction = action
    render()
    try {
      const res = await bridge.request({ action, id: task.id, version: task.version })
      if (disposed || state.revoked) return
      if (!res?.ok) {
        if (res?.error?.code === 'DISABLED') return handleRevoked()
        state.notice = { tone: 'is-danger', text: mapErrorMessage(res?.error, t) }
        if (res?.error?.code === 'VERSION_CONFLICT') await refreshData({ silent: true })
        return
      }
      const actionLabel = action === 'disable' ? t('scheduledTasks.actionPause') : t('scheduledTasks.actionResume')
      showToast(t('scheduledTasks.toggleSaved', { action: actionLabel, title: task.title }))
      state.notice = null
      await refreshData({ silent: true })
    } finally {
      state.busyAction = ''
      if (!disposed) render()
    }
  }

  async function runTrial(task) {
    if (!canManage() || !task || state.busyAction) return
    const isWork = actorOf(task) === 'work'
    if (isWork) {
      if (!config.workActive || !task.enabled || task.pauseReason || !task.target?.projectId || !Number.isSafeInteger(task.target?.generation)) return
    } else if (!task.enabled || !state.target) {
      return
    }
    state.busyAction = 'trial'
    state.notice = null
    render()
    try {
      const target = isWork
        ? {
          projectId: task.target.projectId,
          threadId: task.target.threadId ?? null,
          generation: task.target.generation,
        }
        : state.target
      const res = await bridge.request({
        action: 'trial',
        id: task.id,
        version: task.version,
        target,
      })
      if (disposed || state.revoked) return
      if (!res?.ok) {
        if (res?.error?.code === 'DISABLED' && /未授权/.test(res.error.message || '')) return handleRevoked()
        state.notice = { tone: 'is-danger', text: t('scheduledTasks.trialFailed', { reason: mapErrorMessage(res?.error, t) }) }
        await refreshData({ silent: true })
        return
      }
      state.postTrialPollUntil = now() + POST_TRIAL_POLL_MS
      state.notice = { kind: 'trialSubmitted', tone: 'is-info', text: t('scheduledTasks.trialSubmitted') }
      showToast(t('scheduledTasks.trialSubmitted'))
      await refreshData({ silent: true })
      schedulePoll()
    } finally {
      state.busyAction = ''
      if (!disposed) render()
    }
  }

  async function submitForm(event) {
    event?.preventDefault?.()
    if (!canManage() || !state.form || state.busyAction) return
    const isEdit = state.viewMode === 'edit'
    const original = isEdit ? findTaskById(state.form.id) : null
    const draft = {
      ...state.form,
      at: state.form.recurrence === 'once' ? state.form.onceAt : state.form.clockAt,
    }
    const built = isEdit
      ? buildUpdatePayload(
        original ? { ...original, version: state.form.version } : { id: state.form.id, version: state.form.version, actor: state.form.actor },
        draft,
        limits,
        { reselectTarget: Boolean(state.form.reselectTarget || state.form.targetTouched) },
      )
      : buildCreatePayload(draft, limits)

    if (!built.ok) {
      state.formErrors = built.errors || {}
      state.formErrorBanner = ''
      render()
      return
    }
    if (isEdit && !built.changed) {
      showToast(t('scheduledTasks.noChanges'))
      state.viewMode = 'task'
      render()
      return
    }

    state.busyAction = 'save'
    state.formErrors = {}
    state.formErrorBanner = ''
    render()
    try {
      const res = await bridge.request(built.payload)
      if (disposed || state.revoked) return
      if (!res?.ok) {
        if (res?.error?.code === 'DISABLED' && /未授权/.test(res.error.message || '')) return handleRevoked()
        if (res?.error?.code === 'VERSION_CONFLICT') {
          // Never overwrite the user's draft automatically.
          state.conflict = true
          state.formErrorBanner = ''
          return
        }
        state.formErrorBanner = mapErrorMessage(res?.error, t)
        if (res?.error?.code === 'INVALID_TARGET' && config.workActive) {
          void loadProjects({ reset: true })
          if (state.form.projectId) void loadSessions(state.form.projectId, { reset: true })
        }
        return
      }
      const saved = res.item
      state.conflict = false
      state.selectedTaskId = saved?.id || state.selectedTaskId
      state.viewMode = 'task'
      state.mobilePane = 'detail'
      state.form = null
      showToast(t(isEdit ? 'scheduledTasks.updateSaved' : 'scheduledTasks.createSaved', { title: saved?.title || draft.title }))
      await refreshData({ silent: true })
    } finally {
      state.busyAction = ''
      if (!disposed) render()
    }
  }

  function renderReadonlyView() {
    root.dataset.readonlyOnly = 'true'
    const tz = state.timezoneDefault || 'Asia/Shanghai'
    const enabledCount = state.items.filter(item => item.enabled === true).length
    const backoffCount = state.items.filter(item => Boolean(item.backoffUntil)).length
    const reasonText = state.revoked
      ? t('scheduledTasks.readonlyRevoked')
      : config.managePendingRestart
        ? t('scheduledTasks.readonlyPendingRestart')
        : !config.scheduleActive
          ? t('scheduledTasks.readonlyScheduleOff')
          : !config.manageActive
            ? t('scheduledTasks.readonlyPluginOff')
            : t('scheduledTasks.readonlyBrowser')

    const cards = []
    if (state.loading) {
      cards.push(el('div', { className: 'st-empty', text: t('scheduledTasks.loading') }))
    } else if (state.loadError) {
      cards.push(el('div', { className: 'st-banner is-danger' },
        el('div', { className: 'st-banner-title', text: t('scheduledTasks.loadFailed', { reason: state.loadError }) }),
      ))
    } else if (config.scheduleActive) {
      if (state.items.length === 0) {
        cards.push(el('div', { className: 'st-empty' },
          el('strong', { text: t('scheduledTasks.emptyTasks') }),
        ))
      } else {
        for (const item of state.items) {
          const itemTz = item.timezone || tz
          cards.push(el('article', { className: 'st-readonly-card' },
            el('div', { className: 'st-readonly-head' },
              el('strong', { text: item.title || item.id }),
              el('div', { className: 'st-run-row-meta' },
                statusPill(item.enabled ? t('scheduledTasks.statusEnabled') : t('scheduledTasks.statusPaused'), item.enabled ? 'is-ok' : ''),
                item.backoffUntil ? statusPill(t('scheduledTasks.statusBackoff'), 'is-warn') : null,
              ),
            ),
            el('div', { className: 'st-run-row-meta' },
              actorChip('yueyue'),
              el('span', { text: formatScheduleSummary(item, t) }),
            ),
            el('div', { className: 'st-meta-grid' },
              metaItem(t('scheduledTasks.metaTimezone'), itemTz),
              metaItem(t('scheduledTasks.metaNextFire'), item.nextFireAt ? formatDateTimeInZone(item.nextFireAt, itemTz, locale) : t('scheduledTasks.metaNone')),
              metaItem(t('scheduledTasks.metaLastFired'), item.lastFiredAt ? formatDateTimeInZone(item.lastFiredAt, itemTz, locale) : t('scheduledTasks.metaNone')),
              metaItem(t('scheduledTasks.metaBackoff'), item.backoffUntil ? formatDateTimeInZone(item.backoffUntil, itemTz, locale) : t('scheduledTasks.metaNone')),
            ),
            item.prompt ? el('p', { className: 'st-prompt-box', text: item.prompt }) : null,
          ))
        }
      }
    }

    root.replaceChildren(el('div', { className: 'st-readonly-wrap' },
      el('div', { className: 'st-detail-bar', style: 'border-radius:12px;border:1px solid var(--cf-ring);' },
        el('h1', { className: 'st-detail-bar-title', text: t('scheduledTasks.heading') }),
        config.scheduleActive ? el('button', {
          type: 'button',
          className: 'cf-btn is-ghost is-sm',
          text: t('scheduledTasks.refresh'),
          disabled: state.loading,
          onClick: () => { void loadReadonlySchedule() },
        }) : null,
      ),
      el('section', { className: `st-banner ${state.revoked ? 'is-danger' : 'is-warn'}`, role: state.revoked ? 'alert' : 'status' },
        el('div', { className: 'st-banner-title', text: t('scheduledTasks.readonlyTitle') }),
        el('div', { text: reasonText }),
        el('div', { className: 'st-banner-actions' },
          el('a', { className: 'cf-btn is-primary is-sm', href: config.routes.plugins, text: t('scheduledTasks.openPlugins') }),
        ),
      ),
      config.scheduleActive ? el('section', { className: 'st-section' },
        el('div', { className: 'st-section-head' },
          el('h2', { text: t('scheduledTasks.legacyReadonlyNote') }),
          el('span', { className: 'st-pill', text: `${t('scheduledTasks.metaTimezone')} · ${tz}` }),
        ),
        el('div', { className: 'st-run-row-meta' },
          el('span', { className: 'st-counter', text: t('scheduledTasks.summaryTotal', { count: state.items.length }) }),
          el('span', { className: 'st-counter', text: t('scheduledTasks.summaryEnabled', { count: enabledCount }) }),
          el('span', { className: 'st-counter', text: `${t('scheduledTasks.statusBackoff')} · ${backoffCount}` }),
        ),
        ...cards,
      ) : null,
    ))
  }

  function renderListPane() {
    const names = actorNames()
    const visible = filterTasks(state.items, {
      actor: state.scopeFilter,
      query: state.searchQuery,
      actorNames: names,
      projectNames: state.projectNames,
    })

    const searchInput = el('input', {
      type: 'search',
      value: state.searchQuery,
      placeholder: t('scheduledTasks.searchPlaceholder'),
      'aria-label': t('scheduledTasks.searchLabel'),
      onInput: event => {
        state.searchQuery = event.target.value
        renderTaskListOnly()
      },
    })

    const taskScroll = el('div', { className: 'st-task-scroll', id: 'st-task-scroll' })

    function renderTaskListOnly() {
      const filtered = filterTasks(state.items, {
        actor: state.scopeFilter,
        query: state.searchQuery,
        actorNames: actorNames(),
        projectNames: state.projectNames,
      })
      if (state.loading && state.items.length === 0) {
        taskScroll.replaceChildren(el('div', { className: 'st-empty', text: t('scheduledTasks.loading') }))
        return
      }
      if (state.loadError && state.items.length === 0) {
        taskScroll.replaceChildren(el('div', { className: 'st-banner is-danger' },
          el('div', { text: t('scheduledTasks.loadFailed', { reason: state.loadError }) }),
        ))
        return
      }
      if (filtered.length === 0) {
        const isSearching = Boolean(state.searchQuery.trim())
        const isWorkTab = state.scopeFilter === 'work'
        taskScroll.replaceChildren(el('div', { className: 'st-empty' },
          el('strong', { text: isSearching ? t('scheduledTasks.emptySearch') : (isWorkTab ? t('scheduledTasks.emptyWorkTasks') : t('scheduledTasks.emptyTasks')) }),
          el('p', { text: isSearching ? t('scheduledTasks.emptySearchHint') : (isWorkTab ? t('scheduledTasks.emptyWorkTasksHint') : t('scheduledTasks.emptyTasksHint', { name: state.companionName })) }),
        ))
        return
      }
      taskScroll.replaceChildren(...filtered.map(item => {
        const selected = state.viewMode === 'task' && state.selectedTaskId === item.id
        const role = actorOf(item)
        const isDelegated = role === 'work' && item.source === 'yueyue'
        const statusLabel = item.pauseReason
          ? t('scheduledTasks.statusNeedsTarget')
          : (item.enabled ? t('scheduledTasks.statusEnabled') : t('scheduledTasks.statusPaused'))
        const statusTone = item.pauseReason ? 'is-warn' : (item.enabled ? 'is-ok' : '')
        return el('button', {
          type: 'button',
          className: `st-task-card${selected ? ' is-selected' : ''}${item.enabled ? '' : ' is-paused'}`,
          dataset: { taskId: item.id },
          'aria-current': selected ? 'true' : undefined,
          onClick: () => openTask(item.id),
        },
        el('div', { className: 'st-task-card-top' },
          el('span', { className: 'st-task-card-title', text: item.title }),
          statusPill(statusLabel, statusTone),
        ),
        el('div', { className: 'st-task-card-meta' },
          actorChip(role, item.target?.projectId),
          el('span', { text: formatScheduleSummary(item, t) }),
        ),
        (isDelegated || (role === 'work' && item.target?.threadId) || item.backoffUntil) ? el('div', { className: 'st-task-card-meta' },
          isDelegated ? el('span', { className: 'st-pill is-info', text: describeSource(item.source, state.companionName, t, role) }) : null,
          role === 'work' && item.target?.threadId ? el('span', { className: 'st-pill', text: t('scheduledTasks.targetSessionBadge') }) : null,
          item.backoffUntil ? el('span', { className: 'st-pill is-warn', text: t('scheduledTasks.statusBackoff') }) : null,
        ) : null,
        )
      }))
    }
    renderTaskListOnly()

    const enabledCount = state.items.filter(item => item.enabled).length
    const scopeTabs = [
      ['all', t('scheduledTasks.scopeAll')],
      ['yueyue', state.companionName],
      ['work', t('scheduledTasks.scopeWork')],
    ]

    return el('section', { className: 'st-list-pane', 'aria-label': t('scheduledTasks.heading') },
      el('div', { className: 'st-list-head' },
        el('div', { className: 'st-list-title-row' },
          el('h1', { text: t('scheduledTasks.heading') }),
          el('button', {
            type: 'button',
            className: 'st-icon-btn',
            title: t('scheduledTasks.refresh'),
            'aria-label': t('scheduledTasks.refresh'),
            disabled: state.loading,
            onClick: () => { void refreshData() },
          }, ICONS.refresh()),
          el('button', {
            type: 'button',
            className: 'st-icon-btn',
            title: t('scheduledTasks.globalRuns'),
            'aria-label': t('scheduledTasks.globalRuns'),
            onClick: () => openGlobalRuns(),
          }, ICONS.list()),
          el('button', {
            type: 'button',
            className: 'st-icon-btn is-primary',
            title: t('scheduledTasks.newTask'),
            'aria-label': t('scheduledTasks.newTask'),
            onClick: () => openCreateForm(),
          }, ICONS.plus()),
        ),
        el('label', { className: 'st-search' }, ICONS.search(), searchInput),
        el('div', { className: 'st-scope-tabs', role: 'tablist' },
          ...scopeTabs.map(([id, label]) => el('button', {
            type: 'button',
            role: 'tab',
            'aria-selected': state.scopeFilter === id ? 'true' : 'false',
            className: `st-scope-tab${state.scopeFilter === id ? ' is-active' : ''}`,
            text: label,
            onClick: () => {
              state.scopeFilter = id
              render()
            },
          })),
        ),
      ),
      taskScroll,
      el('div', { className: 'st-list-foot' },
        el('span', { text: `${t('scheduledTasks.summaryTotal', { count: visible.length })} · ${t('scheduledTasks.summaryEnabled', { count: enabledCount })}` }),
        el('button', {
          type: 'button',
          className: 'st-link-btn',
          text: t('scheduledTasks.summaryRuns', { count: state.runs.length }),
          onClick: () => openGlobalRuns(),
        }),
      ),
    )
  }

  function renderDetailBar(title, actions = [], onBack = null) {
    return el('header', { className: 'st-detail-bar' },
      el('button', {
        type: 'button',
        className: 'cf-btn is-ghost is-sm st-mobile-back',
        'aria-label': t('scheduledTasks.backToList'),
        onClick: onBack || (() => { state.mobilePane = 'list'; render() }),
      }, ICONS.back(), t('scheduledTasks.backToList')),
      el('h2', { className: 'st-detail-bar-title', text: title }),
      el('div', { className: 'st-detail-actions' }, ...actions),
    )
  }

  function renderNoticeBanner() {
    if (!state.notice) return null
    return el('div', { className: `st-banner ${state.notice.tone || 'is-info'}`, role: 'status' },
      el('div', { text: state.notice.text }),
    )
  }

  function renderRunRow(run, returnTo) {
    const statusInfo = describeRunStatus(run.status, t)
    const reasonText = describeRunReason(run.reason, t)
    const duration = formatDuration(run.startedAt, run.endedAt, t)
    return el('button', {
      type: 'button',
      className: 'st-run-row',
      dataset: { runId: run.id },
      onClick: () => openRunDetail(run.id, returnTo),
    },
    el('div', { className: 'st-run-row-top' },
      el('span', { className: 'st-run-row-title', text: run.title }),
      statusPill(statusInfo.label, statusInfo.tone),
    ),
    el('div', { className: 'st-run-row-meta' },
      actorChip(actorOf(run), run.projectId),
      el('span', { text: describeRunTrigger(run.trigger, t) }),
      el('span', { text: formatDateTimeInZone(run.scheduledAt, state.timezoneDefault, locale) }),
      duration ? el('span', { text: duration }) : null,
      reasonText ? el('span', { text: reasonText }) : null,
    ),
    )
  }

  function renderTaskDetail() {
    const task = findTaskById(state.selectedTaskId)
    if (!task) {
      return el('section', { className: 'st-detail-pane' },
        renderDetailBar(t('scheduledTasks.heading'), [
          el('button', { type: 'button', className: 'cf-btn is-primary is-sm', text: t('scheduledTasks.newTask'), onClick: () => openCreateForm() }),
          el('button', { type: 'button', className: 'cf-btn is-ghost is-sm', text: t('scheduledTasks.globalRuns'), onClick: () => openGlobalRuns() }),
        ]),
        el('div', { className: 'st-detail-scroll' },
          renderNoticeBanner(),
          el('div', { className: 'st-empty' },
            el('strong', { text: t('scheduledTasks.selectPrompt') }),
          ),
        ),
      )
    }
    const role = actorOf(task)
    const isWork = role === 'work'
    const tz = task.timezone || state.timezoneDefault
    const hasPauseReason = Boolean(task.pauseReason)
    const trialDisabled = isWork
      ? (!config.workActive || !task.enabled || hasPauseReason || !task.target?.projectId || !Number.isSafeInteger(task.target?.generation) || Boolean(state.busyAction))
      : (!task.enabled || !state.target || Boolean(state.busyAction))
    const trialHint = hasPauseReason
      ? t('scheduledTasks.trialDisabledInvalidTarget')
      : !task.enabled
        ? t('scheduledTasks.trialDisabledPaused')
        : isWork
          ? (!config.workActive ? t('scheduledTasks.trialDisabledWorkOff') : t('scheduledTasks.trialWorkReady'))
          : (!state.target ? t('scheduledTasks.trialDisabledNoTarget', { name: state.companionName }) : t('scheduledTasks.targetReady'))
    const taskRuns = (state.taskRunsForId === task.id ? state.taskRuns : state.runs.filter(run => run.taskId === task.id)).slice(0, 8)
    const returnTo = { viewMode: 'task', taskId: task.id }
    const projectLabel = isWork
      ? (resolveProjectName(task.target?.projectId) || t('scheduledTasks.targetProjectMissing'))
      : ''
    const sessionLabel = isWork
      ? (task.target?.threadId
        ? (resolveSessionTitle(task.target.projectId, task.target.threadId)
          ? t('scheduledTasks.targetSessionLabel', { title: resolveSessionTitle(task.target.projectId, task.target.threadId) })
          : t('scheduledTasks.targetSessionMissing'))
        : t('scheduledTasks.targetNewEachRun'))
      : ''

    return el('section', { className: 'st-detail-pane' },
      renderDetailBar(task.title, [
        el('button', {
          type: 'button',
          className: 'cf-btn is-ghost is-sm',
          text: t('scheduledTasks.actionEdit'),
          disabled: Boolean(state.busyAction),
          onClick: () => openEditForm(task),
        }),
        el('button', {
          type: 'button',
          className: 'cf-btn is-ghost is-sm',
          text: task.enabled ? t('scheduledTasks.actionPause') : t('scheduledTasks.actionResume'),
          disabled: Boolean(state.busyAction) || (!task.enabled && hasPauseReason),
          onClick: () => { void toggleTask(task) },
        }),
        el('button', {
          type: 'button',
          className: 'cf-btn is-primary is-sm',
          text: t('scheduledTasks.actionTrial'),
          disabled: trialDisabled,
          onClick: () => { void runTrial(task) },
        }),
        el('button', {
          type: 'button',
          className: 'cf-btn is-danger is-sm',
          text: t('scheduledTasks.actionDelete'),
          disabled: Boolean(state.busyAction),
          onClick: () => openDeleteDialog(task),
        }),
      ]),
      el('div', { className: 'st-detail-scroll' },
        renderNoticeBanner(),
        hasPauseReason ? el('section', { className: 'st-banner is-warn', role: 'alert' },
          el('div', { className: 'st-banner-title', text: t('scheduledTasks.statusNeedsTarget') }),
          el('div', { text: t('scheduledTasks.reselectTargetBanner', { reason: describePauseReason(task.pauseReason, t) }) }),
          el('div', { className: 'st-banner-actions' },
            el('button', {
              type: 'button',
              className: 'cf-btn is-primary is-sm',
              text: t('scheduledTasks.actionReselectTarget'),
              onClick: () => openEditForm(task, { reselectTarget: true }),
            }),
          ),
        ) : null,
        !hasPauseReason ? el('div', { className: `st-note ${trialDisabled ? 'is-warn' : 'is-ok'}`.trim(), text: trialHint }) : null,
        el('section', { className: 'st-section' },
          el('div', { className: 'st-section-head' },
            el('div', { className: 'st-run-row-meta' },
              statusPill(
                hasPauseReason ? t('scheduledTasks.statusNeedsTarget') : (task.enabled ? t('scheduledTasks.statusEnabled') : t('scheduledTasks.statusPaused')),
                hasPauseReason ? 'is-warn' : (task.enabled ? 'is-ok' : ''),
              ),
              task.backoffUntil ? statusPill(t('scheduledTasks.statusBackoff'), 'is-warn') : null,
            ),
          ),
          el('div', { className: 'st-meta-grid' },
            metaItem(t('scheduledTasks.metaActor'), actorChip(role, isWork ? task.target?.projectId : null)),
            metaItem(t('scheduledTasks.metaSource'), describeSource(task.source, state.companionName, t, role)),
            isWork ? metaItem(t('scheduledTasks.metaProject'), projectLabel) : null,
            isWork ? metaItem(t('scheduledTasks.metaTargetSession'), sessionLabel) : null,
            metaItem(t('scheduledTasks.metaRule'), formatScheduleSummary(task, t)),
            metaItem(t('scheduledTasks.metaTimezone'), tz),
            metaItem(t('scheduledTasks.metaMisfire'), task.misfirePolicy === 'catchup_latest' ? t('scheduledTasks.misfireCatchup') : t('scheduledTasks.misfireSkip')),
            metaItem(t('scheduledTasks.metaNextFire'), task.nextFireAt ? formatDateTimeInZone(task.nextFireAt, tz, locale) : t('scheduledTasks.metaNone')),
            metaItem(t('scheduledTasks.metaLastFired'), task.lastFiredAt ? formatDateTimeInZone(task.lastFiredAt, tz, locale) : t('scheduledTasks.metaNone')),
            task.backoffUntil ? metaItem(t('scheduledTasks.metaBackoff'), formatDateTimeInZone(task.backoffUntil, tz, locale)) : null,
          ),
        ),
        el('section', { className: 'st-section' },
          el('div', { className: 'st-section-head' }, el('h2', { text: t('scheduledTasks.metaPrompt') })),
          el('p', { className: 'st-prompt-box', text: task.prompt }),
        ),
        el('section', { className: 'st-section' },
          el('div', { className: 'st-section-head' },
            el('h2', { text: t('scheduledTasks.metaRecentRuns') }),
            el('button', {
              type: 'button',
              className: 'st-link-btn',
              text: t('scheduledTasks.viewAllTaskRuns'),
              onClick: () => openTaskRuns(task.id),
            }),
          ),
          hasActiveRuns(taskRuns) ? el('div', { className: 'st-note is-info', text: t('scheduledTasks.runsRefreshing') }) : null,
          taskRuns.length === 0
            ? el('div', { className: 'st-note', text: t('scheduledTasks.emptyRuns') })
            : el('div', { className: 'st-run-list' }, ...taskRuns.map(run => renderRunRow(run, returnTo))),
        ),
      ),
    )
  }

  function metaItem(label, value) {
    return el('div', { className: 'st-meta-item' },
      el('div', { className: 'st-meta-label', text: label }),
      el('div', { className: 'st-meta-value' }, value),
    )
  }

  function renderForm() {
    const isEdit = state.viewMode === 'edit'
    const form = state.form
    const maxTitle = limits.maxTitleChars || 80
    const maxPrompt = limits.maxPromptChars || 2000
    const isWork = form.actor === 'work'
    const errText = key => {
      if (!key) return ''
      if (key === 'scheduledTasks.validationTitleTooLong') return t(key, { max: maxTitle })
      if (key === 'scheduledTasks.validationPromptTooLong') return t(key, { max: maxPrompt })
      return t(key)
    }

    const sessionEntry = isWork && form.projectId
      ? (state.sessionsByProject.get(form.projectId) || { sessions: [], loaded: false, nextOffset: null, loading: false, error: '' })
      : null
    const projectMissingOption = isWork && form.projectId && state.projectsLoaded && !state.projects.some(p => p.projectId === form.projectId)
    const sessionMissingOption = isWork && form.targetMode === 'session' && form.threadId && sessionEntry?.loaded &&
      !sessionEntry.sessions.some(s => s.threadId === form.threadId)

    const titleCounter = el('span', {
      className: 'st-counter',
      text: t('scheduledTasks.charCount', { used: Array.from(form.title).length, max: maxTitle }),
    })
    const promptCounter = el('span', {
      className: 'st-counter',
      text: t('scheduledTasks.charCount', { used: Array.from(form.prompt).length, max: maxPrompt }),
    })

    const tzSelect = el('select', {
      className: 'st-select',
      'data-cf-native': true,
      'aria-label': t('scheduledTasks.fieldTimezone'),
      onChange: event => {
        const value = event.target.value
        if (value === '__custom__') {
          form.timezoneCustom = true
        } else {
          form.timezoneCustom = false
          form.timezone = value
        }
        render()
      },
    },
    ...COMMON_TIMEZONES.map(zone => el('option', {
      value: zone,
      text: zone,
      selected: !form.timezoneCustom && form.timezone === zone,
    })),
    el('option', {
      value: '__custom__',
      text: t('scheduledTasks.fieldTimezoneCustom'),
      selected: form.timezoneCustom,
    }))

    const cancelEdit = () => {
      state.form = null
      state.conflict = false
      state.formErrors = {}
      state.formErrorBanner = ''
      state.viewMode = isEdit && state.selectedTaskId ? 'task' : (state.items.length ? 'task' : 'empty')
      if (!isEdit) state.mobilePane = 'list'
      render()
    }

    return el('section', { className: 'st-detail-pane' },
      renderDetailBar(
        isEdit ? t('scheduledTasks.formEditTitle') : t('scheduledTasks.formCreateTitle'),
        [el('button', { type: 'button', className: 'cf-btn is-ghost is-sm', text: t('scheduledTasks.actionCancel'), onClick: cancelEdit })],
        cancelEdit,
      ),
      el('div', { className: 'st-detail-scroll' },
        state.conflict ? el('div', { className: 'st-banner is-warn', role: 'alert' },
          el('div', { className: 'st-banner-title', text: t('scheduledTasks.conflictTitle') }),
          el('div', { text: t('scheduledTasks.conflictBody') }),
          el('div', { className: 'st-banner-actions' },
            el('button', {
              type: 'button',
              className: 'cf-btn is-primary is-sm',
              text: t('scheduledTasks.conflictReload'),
              onClick: async () => {
                await refreshData({ silent: true })
                const latest = findTaskById(form.id)
                if (latest) openEditForm(latest)
                else {
                  state.viewMode = 'empty'
                  render()
                }
              },
            }),
            el('button', {
              type: 'button',
              className: 'cf-btn is-ghost is-sm',
              text: t('scheduledTasks.conflictKeep'),
              onClick: () => { state.conflict = false; render() },
            }),
          ),
        ) : null,
        state.formErrorBanner ? el('div', { className: 'st-banner is-danger', role: 'alert', text: state.formErrorBanner }) : null,
        el('form', { className: 'st-form', onSubmit: submitForm },
          el('div', { className: 'st-field' },
            el('span', { className: 'st-field-label', text: t('scheduledTasks.fieldActor') }),
            el('div', { className: 'st-seg' },
              el('button', {
                type: 'button',
                className: `st-chip-btn${!isWork ? ' is-active' : ''}`,
                disabled: isEdit,
                text: state.companionName,
                onClick: () => {
                  if (isEdit || form.actor === 'yueyue') return
                  form.actor = 'yueyue'
                  state.formErrors = {}
                  render()
                },
              }),
              el('button', {
                type: 'button',
                className: `st-chip-btn${isWork ? ' is-active' : ''}`,
                disabled: isEdit || !config.workActive,
                text: t('scheduledTasks.actorWork'),
                onClick: () => {
                  if (isEdit || form.actor === 'work' || !config.workActive) return
                  form.actor = 'work'
                  form.targetTouched = true
                  if (!form.projectId && state.projects[0]) form.projectId = state.projects[0].projectId
                  state.formErrors = {}
                  render()
                  if (!state.projectsLoaded && !state.projectsLoading) void loadProjects({ reset: true })
                },
              }),
            ),
            el('p', {
              className: 'st-hint',
              text: isEdit
                ? (form.source == null ? t('scheduledTasks.sourceLegacyNote') : t('scheduledTasks.actorLockedHint'))
                : (!config.workActive ? t('scheduledTasks.workPluginDisabled') : t('scheduledTasks.sourceReadonlyNote')),
            }),
          ),
          isWork ? el('div', { className: 'st-section' },
            isEdit && form.pauseReason ? el('div', { className: 'st-banner is-warn', role: 'alert' },
              t('scheduledTasks.reselectTargetBanner', { reason: describePauseReason(form.pauseReason, t) }),
            ) : null,
            isEdit && !form.pauseReason && !form.enabled ? el('div', { className: 'st-note is-warn', text: t('scheduledTasks.manualPauseTargetHint') }) : null,
            el('div', { className: 'st-field' },
              el('label', { for: 'st-project', text: t('scheduledTasks.fieldProject') }),
              el('div', { className: 'st-select-row' },
                el('select', {
                  id: 'st-project',
                  className: 'st-select',
                  'data-cf-native': true,
                  disabled: !config.workActive || state.projectsLoading,
                  onChange: event => {
                    form.projectId = event.target.value
                    form.threadId = ''
                    form.targetTouched = true
                    render()
                    if (form.targetMode === 'session' && form.projectId) {
                      void loadSessions(form.projectId, { reset: true })
                    }
                  },
                },
                el('option', { value: '', text: t('scheduledTasks.fieldProjectSelect'), selected: !form.projectId }),
                projectMissingOption ? el('option', { value: form.projectId, text: t('scheduledTasks.targetProjectMissing'), selected: true, disabled: true }) : null,
                ...state.projects.map(project => el('option', {
                  value: project.projectId,
                  text: project.name,
                  selected: form.projectId === project.projectId,
                }))),
                state.projectsNextOffset !== null ? el('button', {
                  type: 'button',
                  className: 'cf-btn is-ghost is-sm',
                  disabled: state.projectsLoading,
                  text: t('scheduledTasks.loadMoreProjects'),
                  onClick: () => { void loadProjects({ reset: false }) },
                }) : null,
              ),
              state.projectsLoading ? el('div', { className: 'st-hint', text: t('scheduledTasks.loadingProjects') }) : null,
              state.projectsError ? el('div', { className: 'st-note is-danger', text: state.projectsError }) : null,
              !state.projectsLoading && state.projectsLoaded && state.projects.length === 0 ? el('div', { className: 'st-hint', text: t('scheduledTasks.fieldProjectEmpty') }) : null,
              state.formErrors.projectId ? el('div', { className: 'st-note is-danger', text: errText(state.formErrors.projectId) }) : null,
            ),
            el('div', { className: 'st-field' },
              el('span', { className: 'st-field-label', text: t('scheduledTasks.fieldTargetMode') }),
              el('div', { className: 'st-seg' },
                el('button', {
                  type: 'button',
                  className: `st-chip-btn${form.targetMode !== 'session' ? ' is-active' : ''}`,
                  text: t('scheduledTasks.targetModeNew'),
                  onClick: () => {
                    form.targetMode = 'new'
                    form.threadId = ''
                    form.targetTouched = true
                    render()
                  },
                }),
                el('button', {
                  type: 'button',
                  className: `st-chip-btn${form.targetMode === 'session' ? ' is-active' : ''}`,
                  text: t('scheduledTasks.targetModeSession'),
                  onClick: () => {
                    form.targetMode = 'session'
                    form.targetTouched = true
                    render()
                    if (form.projectId) void loadSessions(form.projectId, { reset: true })
                  },
                }),
              ),
            ),
            form.targetMode === 'session' ? el('div', { className: 'st-field' },
              el('label', { for: 'st-session', text: t('scheduledTasks.fieldSession') }),
              el('div', { className: 'st-select-row' },
                el('select', {
                  id: 'st-session',
                  className: 'st-select',
                  'data-cf-native': true,
                  disabled: !config.workActive || !form.projectId || Boolean(sessionEntry?.loading),
                  onChange: event => {
                    form.threadId = event.target.value
                    form.targetTouched = true
                  },
                },
                el('option', { value: '', text: t('scheduledTasks.fieldSessionSelect'), selected: !form.threadId }),
                sessionMissingOption ? el('option', { value: form.threadId, text: t('scheduledTasks.targetSessionMissing'), selected: true, disabled: true }) : null,
                ...(sessionEntry?.sessions || []).map(session => el('option', {
                  value: session.threadId,
                  text: session.title,
                  selected: form.threadId === session.threadId,
                }))),
                sessionEntry?.nextOffset !== null && sessionEntry?.nextOffset !== undefined ? el('button', {
                  type: 'button',
                  className: 'cf-btn is-ghost is-sm',
                  disabled: Boolean(sessionEntry?.loading),
                  text: t('scheduledTasks.loadMoreSessions'),
                  onClick: () => { void loadSessions(form.projectId, { reset: false }) },
                }) : null,
              ),
              sessionEntry?.loading ? el('div', { className: 'st-hint', text: t('scheduledTasks.loadingSessions') }) : null,
              sessionEntry?.error ? el('div', { className: 'st-note is-danger', text: sessionEntry.error }) : null,
              form.projectId && sessionEntry?.loaded && !sessionEntry.loading && sessionEntry.sessions.length === 0
                ? el('div', { className: 'st-hint', text: t('scheduledTasks.fieldSessionEmpty') })
                : null,
              state.formErrors.threadId ? el('div', { className: 'st-note is-danger', text: errText(state.formErrors.threadId) }) : null,
            ) : null,
          ) : null,
          el('div', { className: 'st-field' },
            el('div', { className: 'st-field-head' },
              el('label', { for: 'st-title', text: t('scheduledTasks.fieldTitle') }),
              titleCounter,
            ),
            el('input', {
              id: 'st-title',
              type: 'text',
              className: 'st-input',
              maxlength: maxTitle,
              value: form.title,
              placeholder: t('scheduledTasks.fieldTitlePlaceholder'),
              onInput: event => {
                form.title = event.target.value
                titleCounter.textContent = t('scheduledTasks.charCount', { used: Array.from(form.title).length, max: maxTitle })
              },
            }),
            state.formErrors.title ? el('div', { className: 'st-note is-danger', text: errText(state.formErrors.title) }) : null,
          ),
          el('div', { className: 'st-field' },
            el('div', { className: 'st-field-head' },
              el('label', { for: 'st-prompt', text: t('scheduledTasks.fieldPrompt') }),
              promptCounter,
            ),
            el('textarea', {
              id: 'st-prompt',
              className: 'st-textarea',
              maxlength: maxPrompt,
              value: form.prompt,
              placeholder: isWork
                ? t('scheduledTasks.fieldWorkPromptPlaceholder')
                : t('scheduledTasks.fieldPromptPlaceholder', { name: state.companionName }),
              onInput: event => {
                form.prompt = event.target.value
                promptCounter.textContent = t('scheduledTasks.charCount', { used: Array.from(form.prompt).length, max: maxPrompt })
              },
            }),
            isWork ? el('p', { className: 'st-hint', text: t('scheduledTasks.workPromptHint') }) : null,
            state.formErrors.prompt ? el('div', { className: 'st-note is-danger', text: errText(state.formErrors.prompt) }) : null,
          ),
          el('div', { className: 'st-field' },
            el('span', { className: 'st-field-label', text: t('scheduledTasks.fieldRecurrence') }),
            el('div', { className: 'st-seg' },
              ...[
                ['once', t('scheduledTasks.recurrenceOnce')],
                ['daily', t('scheduledTasks.recurrenceDaily')],
                ['weekly', t('scheduledTasks.recurrenceWeekly')],
              ].map(([value, label]) => el('button', {
                type: 'button',
                className: `st-chip-btn${form.recurrence === value ? ' is-active' : ''}`,
                text: label,
                onClick: () => {
                  form.recurrence = value
                  render()
                },
              })),
            ),
          ),
          el('div', { className: 'st-form-row' },
            form.recurrence === 'once'
              ? el('div', { className: 'st-field' },
                el('label', { for: 'st-once-at', text: t('scheduledTasks.fieldOnceAt') }),
                el('input', {
                  id: 'st-once-at',
                  type: 'datetime-local',
                  className: 'st-input',
                  value: form.onceAt,
                  onInput: event => { form.onceAt = event.target.value },
                }),
                state.formErrors.at ? el('div', { className: 'st-note is-danger', text: errText(state.formErrors.at) }) : null,
              )
              : el('div', { className: 'st-field' },
                el('label', { for: 'st-clock-at', text: t('scheduledTasks.fieldTime') }),
                el('input', {
                  id: 'st-clock-at',
                  type: 'time',
                  className: 'st-input',
                  value: form.clockAt,
                  onInput: event => { form.clockAt = event.target.value },
                }),
                state.formErrors.at ? el('div', { className: 'st-note is-danger', text: errText(state.formErrors.at) }) : null,
              ),
            el('div', { className: 'st-field' },
              el('label', { for: 'st-misfire', text: t('scheduledTasks.fieldMisfire') }),
              el('select', {
                id: 'st-misfire',
                className: 'st-select',
                'data-cf-native': true,
                onChange: event => { form.misfirePolicy = event.target.value },
              },
              el('option', { value: 'skip', text: t('scheduledTasks.misfireSkip'), selected: form.misfirePolicy !== 'catchup_latest' }),
              el('option', { value: 'catchup_latest', text: t('scheduledTasks.misfireCatchup'), selected: form.misfirePolicy === 'catchup_latest' })),
            ),
          ),
          form.recurrence === 'weekly' ? el('div', { className: 'st-field' },
            el('span', { className: 'st-field-label', text: t('scheduledTasks.fieldWeekdays') }),
            el('div', { className: 'st-weekdays' },
              ...DISPLAY_WEEKDAYS.map(day => {
                const selected = form.daysOfWeek.includes(day)
                return el('button', {
                  type: 'button',
                  className: `st-weekday-btn${selected ? ' is-active' : ''}`,
                  'aria-pressed': selected ? 'true' : 'false',
                  dataset: { weekday: String(day) },
                  text: t(`scheduledTasks.weekday${day}`),
                  onClick: () => {
                    form.daysOfWeek = toggleWeekday(form.daysOfWeek, day)
                    render()
                  },
                })
              }),
            ),
            state.formErrors.daysOfWeek ? el('div', { className: 'st-note is-danger', text: errText(state.formErrors.daysOfWeek) }) : null,
          ) : null,
          el('div', { className: 'st-field' },
            el('span', { className: 'st-field-label', text: t('scheduledTasks.fieldTimezone') }),
            tzSelect,
            form.timezoneCustom ? el('input', {
              id: 'st-timezone-custom',
              type: 'text',
              className: 'st-input',
              value: form.timezone,
              placeholder: t('scheduledTasks.fieldTimezonePlaceholder'),
              onInput: event => { form.timezone = event.target.value },
            }) : null,
            state.formErrors.timezone ? el('div', { className: 'st-note is-danger', text: errText(state.formErrors.timezone) }) : null,
          ),
          el('div', { className: 'st-form-footer' },
            el('button', { type: 'button', className: 'cf-btn is-ghost is-sm', text: t('scheduledTasks.actionCancel'), onClick: cancelEdit }),
            el('button', {
              type: 'submit',
              className: 'cf-btn is-primary is-sm',
              disabled: Boolean(state.busyAction),
              text: isEdit ? t('scheduledTasks.actionSave') : t('scheduledTasks.actionCreate'),
            }),
          ),
        ),
      ),
    )
  }

  function renderRunsView() {
    const taskScope = state.returnTo?.viewMode === 'task' ? findTaskById(state.returnTo.taskId) : null
    const baseRuns = taskScope
      ? (state.taskRunsForId === taskScope.id ? state.taskRuns : state.runs.filter(run => run.taskId === taskScope.id))
      : state.runs
    const filtered = filterRuns(baseRuns, { actor: state.runsActorFilter, status: state.runsStatusFilter })
    const returnTo = { viewMode: 'runs', taskId: taskScope?.id || null }

    const statusOptions = [
      ['all', t('scheduledTasks.runsAllStatus')],
      ['running', t('scheduledTasks.runsStatusRunning')],
      ['queued', t('scheduledTasks.runsStatusQueued')],
      ['success', t('scheduledTasks.runsStatusSuccess')],
      ['failed', t('scheduledTasks.runsStatusFailed')],
      ['skipped', t('scheduledTasks.runsStatusSkipped')],
      ['unknown', t('scheduledTasks.runsStatusUnknown')],
    ]

    return el('section', { className: 'st-detail-pane' },
      renderDetailBar(
        taskScope ? t('scheduledTasks.taskRunsTitle', { title: taskScope.title }) : t('scheduledTasks.runsTitle'),
        [
          taskScope ? el('button', {
            type: 'button',
            className: 'cf-btn is-ghost is-sm',
            text: t('scheduledTasks.backToTask'),
            onClick: () => openTask(taskScope.id),
          }) : null,
          el('button', {
            type: 'button',
            className: 'cf-btn is-ghost is-sm',
            text: t('scheduledTasks.refresh'),
            onClick: () => {
              if (taskScope) void refreshTaskRuns(taskScope.id).then(() => { if (!disposed) render() })
              else void refreshData()
            },
          }),
        ],
      ),
      el('div', { className: 'st-detail-scroll' },
        renderNoticeBanner(),
        el('div', { className: 'st-filters' },
          el('select', {
            className: 'st-select',
            'data-cf-native': true,
            'aria-label': t('scheduledTasks.runsFilterActor'),
            onChange: event => { state.runsActorFilter = event.target.value; render() },
          },
          el('option', { value: 'all', text: t('scheduledTasks.scopeAll'), selected: state.runsActorFilter === 'all' }),
          el('option', { value: 'yueyue', text: state.companionName, selected: state.runsActorFilter === 'yueyue' }),
          el('option', { value: 'work', text: t('scheduledTasks.actorWork'), selected: state.runsActorFilter === 'work' })),
          el('select', {
            className: 'st-select',
            'data-cf-native': true,
            'aria-label': t('scheduledTasks.runsFilterStatus'),
            onChange: event => { state.runsStatusFilter = event.target.value; render() },
          },
          ...statusOptions.map(([value, label]) => el('option', { value, text: label, selected: state.runsStatusFilter === value }))),
          hasActiveRuns(baseRuns) ? el('span', { className: 'st-note is-info', text: t('scheduledTasks.runsRefreshing') }) : null,
        ),
        filtered.length === 0
          ? el('div', { className: 'st-empty' },
            el('strong', { text: t('scheduledTasks.emptyRuns') }),
            el('p', { text: t('scheduledTasks.emptyRunsHint') }),
          )
          : el('div', { className: 'st-run-list' }, ...filtered.map(run => renderRunRow(run, returnTo))),
      ),
    )
  }

  function renderRunDetail() {
    const run = findRunById(state.selectedRunId)
    const backAction = () => {
      if (state.returnTo?.viewMode === 'task' && state.returnTo.taskId) openTask(state.returnTo.taskId)
      else if (state.returnTo?.taskId) openTaskRuns(state.returnTo.taskId)
      else openGlobalRuns()
    }
    if (!run) {
      return el('section', { className: 'st-detail-pane' },
        renderDetailBar(t('scheduledTasks.runDetailTitle'), [
          el('button', { type: 'button', className: 'cf-btn is-ghost is-sm', text: t('scheduledTasks.backToRuns'), onClick: backAction }),
        ], backAction),
        el('div', { className: 'st-detail-scroll' }, el('div', { className: 'st-empty', text: t('scheduledTasks.emptyRuns') })),
      )
    }
    const statusInfo = describeRunStatus(run.status, t)
    const reasonText = describeRunReason(run.reason, t)
    const duration = formatDuration(run.startedAt, run.endedAt, t)
    const jumpState = state.jumpCheck.runId === run.id ? state.jumpCheck : { status: 'idle', result: null }

    let jumpNode
    if (jumpState.status === 'checking') {
      jumpNode = el('span', { className: 'st-note', text: t('scheduledTasks.sessionMatchChecking') })
    } else if (jumpState.result?.available && jumpState.result.kind === 'work') {
      jumpNode = el('div', { className: 'st-field' },
        el('div', { className: 'st-banner-actions' },
          el('span', { className: 'st-note is-ok', text: t('scheduledTasks.jumpWorkReady') }),
          el('button', {
            type: 'button',
            className: 'cf-btn is-primary is-sm',
            disabled: state.jumpingWork,
            text: t('scheduledTasks.jumpOpenWorkSession'),
            onClick: async () => {
              if (state.jumpingWork) return
              state.jumpingWork = true
              state.jumpErrorBanner = ''
              render()
              try {
                const res = await bridge.openWorkRun({
                  projectId: jumpState.result.projectId,
                  threadId: jumpState.result.threadId,
                  turnId: jumpState.result.turnId,
                })
                if (disposed) return
                if (!res?.ok) {
                  const reason = res?.reason || (res?.error?.code === 'NOT_FOUND' ? 'work_thread_missing' : (res?.error?.code === 'DISABLED' ? 'work_disabled' : 'work_unavailable'))
                  state.jumpErrorBanner = jumpReasonMessage(reason, t)
                }
              } finally {
                state.jumpingWork = false
                if (!disposed) render()
              }
            },
          }),
        ),
        state.jumpErrorBanner ? el('div', { className: 'st-note is-danger', role: 'alert', text: state.jumpErrorBanner }) : null,
      )
    } else if (jumpState.result?.available) {
      jumpNode = el('div', { className: 'st-banner-actions' },
        el('span', { className: 'st-note is-ok', text: t('scheduledTasks.sessionMatchReady') }),
        el('button', {
          type: 'button',
          className: 'cf-btn is-primary is-sm',
          text: t('scheduledTasks.jumpOpenTurn'),
          onClick: () => {
            try {
              win?.sessionStorage?.setItem(JUMP_STORAGE_KEY, JSON.stringify({
                ...jumpState.result,
                at: now(),
              }))
            } catch { /* ignore */ }
            if (win?.location) win.location.href = config.routes.chatPage
          },
        }),
      )
    } else {
      const reasonKey = jumpState.result?.reason || 'no_receipt'
      jumpNode = el('div', { className: 'st-note is-warn', text: jumpReasonMessage(reasonKey, t) })
    }

    const isWorkRun = actorOf(run) === 'work'
    return el('section', { className: 'st-detail-pane' },
      renderDetailBar(t('scheduledTasks.runDetailTitle'), [
        el('button', {
          type: 'button',
          className: 'cf-btn is-ghost is-sm',
          text: state.returnTo?.viewMode === 'task' ? t('scheduledTasks.backToTask') : t('scheduledTasks.backToRuns'),
          onClick: backAction,
        }),
      ], backAction),
      el('div', { className: 'st-detail-scroll' },
        renderNoticeBanner(),
        el('section', { className: 'st-section' },
          el('div', { className: 'st-section-head' },
            el('h2', { text: run.title }),
            statusPill(statusInfo.label, statusInfo.tone),
          ),
          el('div', { className: 'st-meta-grid' },
            metaItem(t('scheduledTasks.metaActor'), actorChip(actorOf(run), isWorkRun ? run.projectId : null)),
            metaItem(t('scheduledTasks.metaSource'), describeSource(run.source, state.companionName, t, actorOf(run))),
            isWorkRun ? metaItem(t('scheduledTasks.metaProject'), resolveProjectName(run.projectId) || t('scheduledTasks.targetProjectMissing')) : null,
            metaItem(t('scheduledTasks.runFieldTrigger'), describeRunTrigger(run.trigger, t)),
            metaItem(t('scheduledTasks.runFieldReceipt'), describeDeliveryReceipt(run.delivery, t)),
            metaItem(t('scheduledTasks.runFieldScheduledAt'), formatDateTimeInZone(run.scheduledAt, state.timezoneDefault, locale)),
            metaItem(t('scheduledTasks.runFieldStartedAt'), run.startedAt ? formatDateTimeInZone(run.startedAt, state.timezoneDefault, locale) : t('scheduledTasks.metaNone')),
            metaItem(t('scheduledTasks.runFieldEndedAt'), run.endedAt ? formatDateTimeInZone(run.endedAt, state.timezoneDefault, locale) : t('scheduledTasks.metaNone')),
            metaItem(t('scheduledTasks.runFieldDuration'), duration || t('scheduledTasks.metaNone')),
          ),
          reasonText ? el('div', { className: 'st-banner is-info' },
            el('div', { className: 'st-banner-title', text: t('scheduledTasks.runFieldReason') }),
            el('div', { text: reasonText }),
          ) : null,
        ),
        el('section', { className: 'st-section' },
          el('div', { className: 'st-section-head' }, el('h2', { text: t('scheduledTasks.runFieldSession') })),
          jumpNode,
        ),
      ),
    )
  }

  function render() {
    if (disposed) return
    if (!canManage()) {
      renderReadonlyView()
      return
    }
    delete root.dataset.readonlyOnly
    root.dataset.mobilePane = state.mobilePane
    const detail = state.viewMode === 'create' || state.viewMode === 'edit'
      ? renderForm()
      : state.viewMode === 'runs'
        ? renderRunsView()
        : state.viewMode === 'run'
          ? renderRunDetail()
          : renderTaskDetail()
    root.replaceChildren(renderListPane(), detail)
  }

  const onVisibilityChange = () => {
    if (doc.visibilityState === 'hidden') stopPolling()
    else schedulePoll()
  }
  const onPageHide = () => {
    stopPolling()
    bridge.dispose()
    dispose()
  }
  const onBeforeUnload = () => {
    stopPolling()
    bridge.dispose()
  }

  doc.addEventListener('visibilitychange', onVisibilityChange)
  win?.addEventListener?.('pagehide', onPageHide)
  win?.addEventListener?.('beforeunload', onBeforeUnload)

  function dispose() {
    if (disposed) return
    disposed = true
    stopPolling()
    clearTimer(toastTimer)
    doc.removeEventListener('visibilitychange', onVisibilityChange)
    win?.removeEventListener?.('pagehide', onPageHide)
    win?.removeEventListener?.('beforeunload', onBeforeUnload)
    bridge.dispose()
    if (dialogEl.parentNode) dialogEl.remove()
    if (toastEl.parentNode) toastEl.remove()
  }

  render()
  void hydrateCompanionName()
  void refreshData()

  return { state, bridge, refreshData, dispose }
}

if (typeof window !== 'undefined' && window.__CHONKYFISH_SCHEDULED_TASKS__) {
  window.__chonkyfishScheduledTasksPage = mountScheduledTasksPage(window.__CHONKYFISH_SCHEDULED_TASKS__)
}
