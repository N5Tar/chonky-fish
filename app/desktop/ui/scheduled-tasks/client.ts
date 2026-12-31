/**
 * Formal Desktop Scheduled Tasks UI (Step 2B: Yueyue execution management only).
 * Strict pure DOM rendering; writes go exclusively through the native parent-process bridge.
 */
import { syncLocale, t as rawT } from '../i18n.ts'
import type { InvalidTargetReason, MisfirePolicy, Recurrence, ScheduleActor, ScheduleSourceKind } from '../../../../core/modules/schedule/types.ts'
import { createScheduledTasksBridge, type BridgeResponse, type ScheduledTasksBridge, type ScheduledTasksBridgeConfig } from './bridge.ts'
import {
  ACTOR_REGISTRY,
  COMMON_TIMEZONES,
  DISPLAY_WEEKDAYS,
  actorOf,
  buildCreatePayload,
  buildUpdatePayload,
  codePointCount,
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
  type ChatSnapshotLike,
  type RunJumpTarget,
  type ScheduleRunView,
  type ScheduleTaskView,
  type TaskLimits,
  type TranslateFn,
  type ValidationErrors,
} from './algorithms/schedule-view.ts'

declare const __SCHEDULED_TASKS_CSS__: string

const t: TranslateFn = rawT

export interface ScheduledTasksRoutes {
  readonly plugins?: string
  readonly schedule?: string
  readonly chat?: string
  readonly chatPage?: string
  readonly state?: string
}

export interface ScheduledTasksPageConfig extends ScheduledTasksBridgeConfig {
  readonly locale?: string
  readonly limits?: TaskLimits & { readonly requestBytes?: number; readonly requestIdChars?: number }
  readonly manageActive?: boolean
  readonly managePendingRestart?: boolean
  readonly scheduleActive?: boolean
  readonly chatActive?: boolean
  readonly stateActive?: boolean
  readonly workActive?: boolean
  readonly avatarSrc?: string
  readonly routes?: ScheduledTasksRoutes
}

export interface ScheduledTasksHostEnv {
  readonly fetcher?: typeof globalThis.fetch
  readonly win?: Window | null
  readonly doc?: Document | null
  readonly now?: () => number
  readonly setTimer?: (callback: () => void, ms?: number) => ReturnType<typeof setTimeout>
  readonly clearTimer?: (id: ReturnType<typeof setTimeout> | null | undefined) => void
}

interface ProjectOption {
  projectId: string
  name: string
}

interface SessionOption {
  threadId: string
  title: string
}

interface SessionCacheEntry {
  sessions: SessionOption[]
  loaded: boolean
  nextOffset: number | null
  loading: boolean
  error: string
}

type ViewMode = 'empty' | 'task' | 'create' | 'edit' | 'runs' | 'run'
type MobilePane = 'list' | 'detail'

interface NoticeState {
  readonly kind?: 'trialSubmitted'
  readonly tone: string
  readonly text: string
}

interface ReturnTarget {
  readonly viewMode: 'runs' | 'task'
  readonly taskId: string | null
}

interface JumpCheckState {
  readonly runId: string | null
  readonly status: 'idle' | 'checking' | 'done'
  readonly result: RunJumpTarget | null
}

interface TaskFormDraft {
  id?: string
  version?: number
  source?: ScheduleSourceKind | string | null
  pauseReason?: InvalidTargetReason | string | null
  enabled?: boolean
  actor: ScheduleActor
  projectId: string
  targetMode: 'new' | 'session'
  threadId: string
  reselectTarget: boolean
  targetTouched: boolean
  title: string
  prompt: string
  recurrence: Recurrence
  at: string
  onceAt: string
  clockAt: string
  daysOfWeek: number[]
  timezone: string
  timezoneCustom: boolean
  misfirePolicy: MisfirePolicy
}

interface PanelTargetRef {
  readonly sessionId: string
  readonly epoch: string
}

export interface ScheduledTasksState {
  companionName: string
  revoked: boolean
  loading: boolean
  loadError: string
  timezoneDefault: string
  items: ScheduleTaskView[]
  target: PanelTargetRef | null
  runs: ScheduleRunView[]
  taskRuns: ScheduleRunView[]
  taskRunsForId: string | null
  searchQuery: string
  scopeFilter: string
  runsActorFilter: string
  runsStatusFilter: string
  viewMode: ViewMode
  mobilePane: MobilePane
  selectedTaskId: string | null
  selectedRunId: string | null
  returnTo: ReturnTarget
  form: TaskFormDraft | null
  formErrors: ValidationErrors
  formErrorBanner: string
  conflict: boolean
  busyAction: string
  notice: NoticeState | null
  jumpCheck: JumpCheckState
  postTrialPollUntil: number
  dialogTask: ScheduleTaskView | null
  projects: ProjectOption[]
  projectsLoaded: boolean
  projectsNextOffset: number | null
  projectsLoading: boolean
  projectsError: string
  projectNames: Record<string, string>
  sessionsByProject: Map<string, SessionCacheEntry>
  jumpErrorBanner: string
  jumpingWork: boolean
}

export interface ScheduledTasksPageHandle {
  readonly state?: ScheduledTasksState
  readonly bridge?: ScheduledTasksBridge
  readonly refreshData?: (options?: { readonly silent?: boolean }) => Promise<void>
  dispose(): void
}

declare global {
  interface Window {
    __CHONKYFISH_SCHEDULED_TASKS__?: ScheduledTasksPageConfig
    __chonkyfishScheduledTasksPage?: ScheduledTasksPageHandle
  }
  var __CHONKYFISH_SCHEDULED_TASKS__: ScheduledTasksPageConfig | undefined
}

const STYLE_ID = 'cf-scheduled-tasks-style'
const STYLE_TEXT = typeof __SCHEDULED_TASKS_CSS__ === 'string' ? __SCHEDULED_TASKS_CSS__ : ''
const POLL_INTERVAL_MS = 2500
const POST_TRIAL_POLL_MS = 30_000
const JUMP_STORAGE_KEY = 'cf.scheduledTasks.jumpTurn'
const SVG_NS = 'http://www.w3.org/2000/svg'

type ElChild = Node | string | number | null | undefined | false
type NestedElChild = ElChild | readonly ElChild[]

interface ElAttrs {
  className?: string
  text?: string | number
  dataset?: Record<string, string | number | undefined | null>
  value?: string | number
  disabled?: boolean
  hidden?: boolean
  required?: boolean
  checked?: boolean
  selected?: boolean
  onClick?: (event: Event) => void
  onInput?: (event: Event) => void
  onChange?: (event: Event) => void
  onSubmit?: (event: Event) => void
  [attr: string]: unknown
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function isTaskList(value: unknown): value is ScheduleTaskView[] {
  return Array.isArray(value)
}

function isRunList(value: unknown): value is ScheduleRunView[] {
  return Array.isArray(value)
}

function isChatSnapshot(value: unknown): value is ChatSnapshotLike {
  return isObject(value)
}

function isUnauthorizedDisabled(res: BridgeResponse | null | undefined): boolean {
  return res?.error?.code === 'DISABLED' && /未授权/.test(res.error.message || '')
}

function readControlValue(event: Event): string {
  const target = event.target
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
    return target.value
  }
  return ''
}

function readErrorText(data: unknown, status: number): string {
  if (isObject(data) && 'error' in data) {
    const err = data.error
    if (typeof err === 'string' && err) return err
    if (isObject(err)) {
      if (typeof err.message === 'string' && err.message) return err.message
      if (typeof err.code === 'string' && err.code) return err.code
    }
  }
  return `HTTP ${status}`
}

function readPanelTarget(value: unknown): PanelTargetRef | null {
  if (!isObject(value)) return null
  if (typeof value.sessionId !== 'string' || !value.sessionId) return null
  if (value.epoch === undefined || value.epoch === null || value.epoch === '') return null
  return { sessionId: value.sessionId, epoch: String(value.epoch) }
}

function readRecurrence(value: unknown): Recurrence {
  return value === 'once' || value === 'weekly' ? value : 'daily'
}

function injectStyles(): void {
  if (typeof document === 'undefined' || !STYLE_TEXT || document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = STYLE_TEXT
  document.head.appendChild(style)
}

function setBooleanProp(node: HTMLElement, key: 'disabled' | 'hidden' | 'required' | 'checked' | 'selected', val: boolean): void {
  if (key === 'hidden') {
    node.hidden = val
    return
  }
  if (key === 'disabled' && (node instanceof HTMLButtonElement || node instanceof HTMLInputElement || node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement)) {
    node.disabled = val
    return
  }
  if (key === 'required' && (node instanceof HTMLInputElement || node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement)) {
    node.required = val
    return
  }
  if (key === 'checked' && node instanceof HTMLInputElement) {
    node.checked = val
    return
  }
  if (key === 'selected' && node instanceof HTMLOptionElement) {
    node.selected = val
  }
}

function setValueProp(node: HTMLElement, value: string): void {
  if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement || node instanceof HTMLOptionElement) {
    node.value = value
  }
}

function appendChild(node: HTMLElement, child: ElChild): void {
  if (child === undefined || child === null || child === false) return
  node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: ElAttrs = {},
  ...children: NestedElChild[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue
    if (key === 'className' && typeof value === 'string') node.className = value
    else if (key === 'text') node.textContent = String(value)
    else if (key === 'dataset' && isObject(value)) {
      for (const [dk, dv] of Object.entries(value)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv)
      }
    } else if (typeof value === 'function' && (key === 'onClick' || key === 'onInput' || key === 'onChange' || key === 'onSubmit')) {
      const handler = attrs[key]
      if (typeof handler === 'function') node.addEventListener(key.slice(2).toLowerCase(), event => handler(event))
    } else if (key === 'value') {
      setValueProp(node, String(value))
    } else if (key === 'disabled' || key === 'hidden' || key === 'required' || key === 'checked' || key === 'selected') {
      setBooleanProp(node, key, Boolean(value))
    } else {
      node.setAttribute(key, value === true ? '' : String(value))
    }
  }
  for (const entry of children) {
    if (entry === undefined || entry === null || entry === false) continue
    if (typeof entry === 'string' || typeof entry === 'number' || entry instanceof Node) {
      appendChild(node, entry)
    } else {
      for (const child of entry) appendChild(node, child)
    }
  }
  return node
}

interface SvgShapeSpec {
  readonly tag?: string
  readonly [attr: string]: string | number | undefined
}

function makeSvg(paths: readonly SvgShapeSpec[], viewBox = '0 0 24 24'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', viewBox)
  svg.setAttribute('aria-hidden', 'true')
  for (const spec of paths) {
    const tag = spec.tag || 'path'
    const node = document.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(spec)) {
      if (k !== 'tag' && v !== undefined) node.setAttribute(k, String(v))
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

interface SelectOptionSpec {
  readonly value: string
  readonly label: string
  readonly selected?: boolean
  readonly disabled?: boolean
}

function actionBtn(
  label: string,
  onClick: ((event: Event) => void) | null,
  { variant = 'ghost', disabled = false, type = 'button' }: { readonly variant?: string; readonly disabled?: boolean; readonly type?: string } = {},
): HTMLButtonElement {
  return el('button', { type, className: `cf-btn is-${variant} is-sm`, text: label, disabled, onClick: onClick ?? undefined })
}

function iconBtn(
  label: string,
  icon: SVGSVGElement,
  onClick: (event: Event) => void,
  { primary = false, disabled = false }: { readonly primary?: boolean; readonly disabled?: boolean } = {},
): HTMLButtonElement {
  return el('button', {
    type: 'button',
    className: `st-icon-btn${primary ? ' is-primary' : ''}`,
    title: label,
    'aria-label': label,
    disabled,
    onClick,
  }, icon)
}

function nativeSelect({ id, ariaLabel, disabled = false, options, onChange }: {
  readonly id?: string
  readonly ariaLabel?: string
  readonly disabled?: boolean
  readonly options: readonly (SelectOptionSpec | null | undefined)[]
  readonly onChange: (event: Event) => void
}): HTMLSelectElement {
  const nodes: HTMLOptionElement[] = []
  for (const opt of options) {
    if (!opt) continue
    nodes.push(el('option', {
      value: opt.value,
      text: opt.label,
      selected: opt.selected,
      disabled: opt.disabled,
    }))
  }
  return el('select', {
    id,
    className: 'st-select',
    'data-cf-native': true,
    'aria-label': ariaLabel,
    disabled,
    onChange,
  }, nodes)
}

function banner(
  tone: string,
  title: string | null,
  body?: string | null,
  { tag = 'div', role, actions = [] }: {
    readonly tag?: 'div' | 'section'
    readonly role?: string
    readonly actions?: readonly ElChild[]
  } = {},
): HTMLElement {
  return el(tag, { className: `st-banner ${tone}`, role },
    title ? el('div', { className: 'st-banner-title', text: title }) : null,
    body !== undefined && body !== null ? el('div', { text: body }) : null,
    actions.length ? el('div', { className: 'st-banner-actions' }, actions) : null,
  )
}

function emptyBox(title: string, hint = ''): HTMLDivElement {
  return el('div', { className: 'st-empty' },
    el('strong', { text: title }),
    hint ? el('p', { text: hint }) : null,
  )
}

function sectionBox(heading: string, headExtra: ElChild, ...body: NestedElChild[]): HTMLElement {
  return el('section', { className: 'st-section' },
    el('div', { className: 'st-section-head' }, el('h2', { text: heading }), headExtra),
    ...body,
  )
}

function statusPill(label: string, tone = ''): HTMLSpanElement {
  return el('span', { className: `st-pill ${tone}`.trim() },
    el('span', { className: 'st-dot', 'aria-hidden': 'true' }),
    label,
  )
}

function metaItem(label: string, value: ElChild): HTMLDivElement {
  return el('div', { className: 'st-meta-item' },
    el('div', { className: 'st-meta-label', text: label }),
    el('div', { className: 'st-meta-value' }, value),
  )
}

export function mountScheduledTasksPage(
  config: ScheduledTasksPageConfig = globalThis.__CHONKYFISH_SCHEDULED_TASKS__ || {},
  {
    fetcher = (input, init) => globalThis.fetch(input, init),
    win = typeof window !== 'undefined' ? window : null,
    doc = typeof document !== 'undefined' ? document : null,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = id => { if (id != null) clearTimeout(id) },
  }: ScheduledTasksHostEnv = {},
): ScheduledTasksPageHandle {
  injectStyles()
  syncLocale({ resolvedLocale: config.locale || 'zh-CN' })

  const root = doc?.getElementById('scheduled-tasks-root')
  if (!root || !doc) return { dispose() {} }
  const hostDoc = doc
  const viewRoot = root

  const bridge = createScheduledTasksBridge(config, { win })
  const limits = config.limits || {}
  const locale = config.locale || 'zh-CN'

  const createInitialState = (companionName = t('companion.defaultName')): ScheduledTasksState => ({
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
    viewMode: 'empty',
    mobilePane: 'list',
    selectedTaskId: null,
    selectedRunId: null,
    returnTo: { viewMode: 'runs', taskId: null },
    form: null,
    formErrors: {},
    formErrorBanner: '',
    conflict: false,
    busyAction: '',
    notice: null,
    jumpCheck: { runId: null, status: 'idle', result: null },
    postTrialPollUntil: 0,
    dialogTask: null,
    projects: [],
    projectsLoaded: false,
    projectsNextOffset: null,
    projectsLoading: false,
    projectsError: '',
    projectNames: {},
    sessionsByProject: new Map<string, SessionCacheEntry>(),
    jumpErrorBanner: '',
    jumpingWork: false,
  })
  const state = createInitialState()

  let disposed = false
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  let refreshSeq = 0
  let taskRunsSeq = 0
  let jumpSeq = 0
  let lastFocusedBeforeDialog: Element | null = null

  const toastEl = el('div', { className: 'st-toast', role: 'status', 'aria-live': 'polite', hidden: true })
  const dialogTitleEl = el('h3', { text: t('scheduledTasks.deleteTitle') })
  const dialogBodyEl = el('p')
  const dialogCancelBtn = actionBtn(t('scheduledTasks.actionCancel'), () => closeDeleteDialog())
  const dialogConfirmBtn = actionBtn(t('scheduledTasks.deleteConfirm'), () => { void confirmDelete() }, { variant: 'danger' })
  const dialogEl = el('dialog', { className: 'st-dialog', 'aria-modal': 'true' },
    dialogTitleEl,
    dialogBodyEl,
    el('div', { className: 'st-dialog-actions' }, dialogCancelBtn, dialogConfirmBtn),
  )
  dialogEl.addEventListener('cancel', event => {
    event.preventDefault()
    closeDeleteDialog()
  })
  hostDoc.body?.append(toastEl, dialogEl)

  const canManage = (): boolean => Boolean(config.manageActive && bridge.available && !state.revoked)

  function showToast(text: string): void {
    if (!text || disposed) return
    toastEl.textContent = String(text)
    toastEl.hidden = false
    clearTimer(toastTimer)
    toastTimer = setTimer(() => { toastEl.hidden = true }, 2600)
  }

  function updateRailCompanionLabel(): void {
    const btn = hostDoc.querySelector('[data-rail-nav="companion"]')
    if (btn) {
      btn.setAttribute('title', state.companionName)
      btn.setAttribute('aria-label', state.companionName)
    }
  }

  function actorNames(): Record<string, string> {
    return {
      yueyue: state.companionName,
      work: t('scheduledTasks.actorWork'),
    }
  }

  function resolveProjectName(projectId: string | null | undefined): string {
    if (!projectId) return ''
    return Object.hasOwn(state.projectNames, projectId) ? state.projectNames[projectId] : ''
  }

  function resolveSessionTitle(projectId: string | null | undefined, threadId: string | null | undefined): string {
    if (!projectId || !threadId) return ''
    const entry = state.sessionsByProject.get(projectId)
    const found = entry?.sessions.find(row => row.threadId === threadId)
    return found?.title || ''
  }

  function actorChip(role: ScheduleActor, projectId: string | null | undefined = null): HTMLSpanElement {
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

  function mergeProjects(rows: unknown, reset: boolean): void {
    const list: ProjectOption[] = reset ? [] : state.projects.slice()
    const byId = new Map<string, ProjectOption>()
    for (const row of list) byId.set(row.projectId, row)
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (!isObject(row) || typeof row.projectId !== 'string' || !row.projectId) continue
        const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : row.projectId
        state.projectNames[row.projectId] = name
        const existing = byId.get(row.projectId)
        if (existing) {
          existing.name = name
        } else {
          const entry: ProjectOption = { projectId: row.projectId, name }
          byId.set(row.projectId, entry)
          list.push(entry)
        }
      }
    }
    state.projects = list
  }

  async function loadProjects({ reset = false, ensureIds = [], quiet = false }: {
    readonly reset?: boolean
    readonly ensureIds?: readonly string[]
    readonly quiet?: boolean
  } = {}): Promise<void> {
    if (!canManage() || !config.workActive || state.projectsLoading) return
    const offset = reset ? 0 : (state.projectsNextOffset ?? 0)
    if (!reset && state.projectsLoaded && state.projectsNextOffset === null) {
      if (!ensureIds.some(id => id && !Object.hasOwn(state.projectNames, id))) return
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
        if (!res.ok) {
          if (isUnauthorizedDisabled(res)) return handleRevoked()
          state.projectsError = mapErrorMessage(res.error, t)
          return
        }
        mergeProjects(res.projects, didReset)
        didReset = false
        state.projectsLoaded = true
        state.projectsNextOffset = typeof res.nextOffset === 'number' && Number.isSafeInteger(res.nextOffset) ? res.nextOffset : null
        state.projectsError = ''
        pagesFetched += 1
        const stillMissing = ensureIds.some(id => id && !Object.hasOwn(state.projectNames, id))
        if (!stillMissing || state.projectsNextOffset === null) break
        currentOffset = state.projectsNextOffset
      }
    } finally {
      state.projectsLoading = false
      if (!disposed) render()
    }
  }

  async function loadSessions(projectId: string, { reset = false }: { readonly reset?: boolean } = {}): Promise<void> {
    if (!canManage() || !config.workActive || !projectId) return
    const prev: SessionCacheEntry = state.sessionsByProject.get(projectId) || {
      sessions: [], loaded: false, nextOffset: null, loading: false, error: '',
    }
    if (prev.loading) return
    const offset = reset ? 0 : (prev.nextOffset ?? 0)
    if (!reset && prev.loaded && prev.nextOffset === null) return
    state.sessionsByProject.set(projectId, { ...prev, loading: true, error: '' })
    render()
    try {
      const res = await bridge.request({ action: 'sessions', projectId, ...(offset > 0 ? { offset } : {}) })
      if (disposed || state.revoked) return
      const cur = state.sessionsByProject.get(projectId) || prev
      if (!res.ok) {
        if (isUnauthorizedDisabled(res)) return handleRevoked()
        state.sessionsByProject.set(projectId, { ...cur, loading: false, error: mapErrorMessage(res.error, t) })
        return
      }
      const list = reset ? [] : cur.sessions.slice()
      const seen = new Set(list.map(row => row.threadId))
      if (Array.isArray(res.sessions)) {
        for (const row of res.sessions) {
          if (!isObject(row) || typeof row.threadId !== 'string' || !row.threadId) continue
          const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : row.threadId
          if (!seen.has(row.threadId)) {
            seen.add(row.threadId)
            list.push({ threadId: row.threadId, title })
          }
        }
      }
      state.sessionsByProject.set(projectId, {
        sessions: list,
        loaded: true,
        nextOffset: typeof res.nextOffset === 'number' && Number.isSafeInteger(res.nextOffset) ? res.nextOffset : null,
        loading: false,
        error: '',
      })
    } finally {
      if (!disposed) render()
    }
  }

  const formatMetaTime = (value: string | null | undefined, tz = state.timezoneDefault): string => (
    value ? formatDateTimeInZone(value, tz, locale) : t('scheduledTasks.metaNone')
  )
  const projectLabelOrMissing = (projectId: string | null | undefined): string =>
    resolveProjectName(projectId) || t('scheduledTasks.targetProjectMissing')
  const runsForTask = (taskId: string | undefined): ScheduleRunView[] => (
    taskId && state.taskRunsForId === taskId ? state.taskRuns : state.runs.filter(run => run.taskId === taskId)
  )
  const actorFilterOptions = (workKey = 'scheduledTasks.actorWork'): SelectOptionSpec[] => [
    { value: 'all', label: t('scheduledTasks.scopeAll') },
    { value: 'yueyue', label: state.companionName },
    { value: 'work', label: t(workKey) },
  ]
  const getFilteredTasks = (): ScheduleTaskView[] => filterTasks(state.items, {
    actor: state.scopeFilter,
    query: state.searchQuery,
    actorNames: actorNames(),
    projectNames: state.projectNames,
  })

  function taskStatusPill(item: ScheduleTaskView, checkPause = true): HTMLSpanElement {
    const needsTarget = checkPause && Boolean(item.pauseReason)
    const label = needsTarget
      ? t('scheduledTasks.statusNeedsTarget')
      : (item.enabled ? t('scheduledTasks.statusEnabled') : t('scheduledTasks.statusPaused'))
    const tone = needsTarget ? 'is-warn' : (item.enabled ? 'is-ok' : '')
    return statusPill(label, tone)
  }

  function stopPolling(): void {
    if (pollTimer !== null) {
      clearTimer(pollTimer)
      pollTimer = null
    }
  }

  function shouldPoll(): boolean {
    if (disposed || !canManage()) return false
    if (hostDoc.visibilityState === 'hidden') return false
    if (hasActiveRuns(state.runs)) return true
    return now() < state.postTrialPollUntil
  }

  function schedulePoll(): void {
    stopPolling()
    if (!shouldPoll()) return
    pollTimer = setTimer(() => {
      pollTimer = null
      if (!shouldPoll()) return
      void refreshData({ silent: true }).then(() => { schedulePoll() })
    }, POLL_INTERVAL_MS)
  }

  async function hydrateCompanionName(): Promise<void> {
    if (!config.stateActive || !config.routes?.state || typeof fetcher !== 'function') return
    try {
      const response = await fetcher(config.routes.state, { cache: 'no-store' })
      if (!response.ok) return
      const payload: unknown = await response.json().catch(() => null)
      const nested = isObject(payload) && isObject(payload.state) ? payload.state : null
      const name = nested?.name
      if (!disposed && typeof name === 'string' && name.trim()) {
        state.companionName = name.trim()
        updateRailCompanionLabel()
        render()
      }
    } catch { /* fallback to defaultName */ }
  }

  async function loadReadonlySchedule(): Promise<void> {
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
      const data: unknown = await response.json().catch(() => null)
      if (disposed || seq !== refreshSeq) return
      if (!response.ok || !isObject(data) || data.ok !== true) {
        state.loadError = readErrorText(data, response.status)
        state.items = []
      } else {
        state.items = isTaskList(data.items) ? data.items : []
        if (typeof data.timezoneDefault === 'string' && data.timezoneDefault) state.timezoneDefault = data.timezoneDefault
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

  async function refreshTaskRuns(taskId: string | undefined): Promise<void> {
    if (!canManage() || !taskId) {
      taskRunsSeq += 1
      state.taskRuns = []
      state.taskRunsForId = null
      return
    }
    const seq = ++taskRunsSeq
    const res = await bridge.request({ action: 'runs', id: taskId })
    if (disposed || state.revoked || seq !== taskRunsSeq) return
    if (res.ok && isRunList(res.runs)) {
      if (state.selectedTaskId === taskId) {
        state.taskRuns = res.runs
        state.taskRunsForId = taskId
      }
    } else if (res.error?.code === 'DISABLED') {
      handleRevoked()
    }
  }

  function handleRevoked(): void {
    if (state.revoked) return
    refreshSeq += 1
    taskRunsSeq += 1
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

  async function refreshData({ silent = false }: { readonly silent?: boolean } = {}): Promise<void> {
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
      if (!listRes.ok) {
        if (listRes.error?.code === 'DISABLED') return handleRevoked()
        if (!silent) state.loadError = mapErrorMessage(listRes.error, t)
        return
      }
      state.items = isTaskList(listRes.items) ? listRes.items : []
      if (typeof listRes.timezoneDefault === 'string' && listRes.timezoneDefault) state.timezoneDefault = listRes.timezoneDefault
      state.target = readPanelTarget(listRes.target)

      if (runsRes.ok && isRunList(runsRes.runs)) {
        state.runs = runsRes.runs
        if (!hasActiveRuns(state.runs) && state.notice?.kind === 'trialSubmitted') {
          state.notice = null
          state.postTrialPollUntil = 0
        }
      } else if (runsRes.error?.code === 'DISABLED') {
        return handleRevoked()
      }

      if (state.selectedTaskId && !state.items.some(item => item.id === state.selectedTaskId)) {
        if (state.viewMode === 'task' || state.viewMode === 'edit') {
          state.selectedTaskId = null
          state.viewMode = state.items.length ? 'task' : 'empty'
        }
      }
      if (!state.selectedTaskId && state.viewMode === 'empty' && state.items.length > 0) {
        state.selectedTaskId = state.items[0].id || null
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
        const neededProjectIds: string[] = []
        for (const item of state.items) {
          if (actorOf(item) === 'work' && item.target?.projectId) neededProjectIds.push(item.target.projectId)
        }
        for (const run of state.runs) {
          if (actorOf(run) === 'work' && run.projectId) neededProjectIds.push(run.projectId)
        }
        if (neededProjectIds.some(id => !Object.hasOwn(state.projectNames, id))) {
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

  function findTaskById(id: string | null | undefined): ScheduleTaskView | null {
    if (!id) return null
    return state.items.find(item => item.id === id) || null
  }

  function findRunById(id: string | null | undefined): ScheduleRunView | null {
    if (!id) return null
    return state.runs.find(run => run.id === id) || state.taskRuns.find(run => run.id === id) || null
  }

  async function verifyRunJumpTarget(run: ScheduleRunView | null): Promise<void> {
    const seq = ++jumpSeq
    state.jumpErrorBanner = ''
    if (!run) {
      state.jumpCheck = { runId: null, status: 'done', result: { available: false, reason: 'no_receipt' } }
      render()
      return
    }
    if (actorOf(run) === 'work') {
      const result = resolveRunJumpTarget(run, null, { chatActive: config.chatActive, workActive: config.workActive })
      state.jumpCheck = { runId: run.id || null, status: 'done', result }
      render()
      return
    }
    if (!config.chatActive) {
      state.jumpCheck = { runId: run.id || null, status: 'done', result: { available: false, reason: 'chat_disabled' } }
      render()
      return
    }
    if (!run.sessionId || !run.epoch || !run.messageId) {
      const result = resolveRunJumpTarget(run, null, { chatActive: true, workActive: config.workActive })
      state.jumpCheck = { runId: run.id || null, status: 'done', result }
      render()
      return
    }
    if (!config.routes?.chat) {
      state.jumpCheck = { runId: run.id || null, status: 'done', result: { available: false, reason: 'chat_unavailable' } }
      render()
      return
    }
    state.jumpCheck = { runId: run.id || null, status: 'checking', result: null }
    try {
      const response = await fetcher(config.routes.chat, { cache: 'no-store' })
      const snapshot: unknown = await response.json().catch(() => null)
      if (disposed || seq !== jumpSeq || state.revoked) return
      const result = resolveRunJumpTarget(run, isChatSnapshot(snapshot) ? snapshot : null, {
        chatActive: config.chatActive,
        workActive: config.workActive,
      })
      state.jumpCheck = { runId: run.id || null, status: 'done', result }
      render()
    } catch {
      if (disposed || seq !== jumpSeq || state.revoked) return
      state.jumpCheck = { runId: run.id || null, status: 'done', result: { available: false, reason: 'chat_unavailable' } }
      render()
    }
  }

  function resetFormFeedback(): void {
    state.conflict = false
    state.formErrors = {}
    state.formErrorBanner = ''
  }

  function setDetailMode(
    viewMode: ViewMode,
    { resetForm = false, clearNotice = false, clearTrial = false }: {
      readonly resetForm?: boolean
      readonly clearNotice?: boolean
      readonly clearTrial?: boolean
    } = {},
  ): void {
    if (viewMode !== 'run') jumpSeq += 1
    state.viewMode = viewMode
    state.mobilePane = 'detail'
    if (resetForm) resetFormFeedback()
    if (clearNotice) state.notice = null
    if (clearTrial) clearTrialNotice()
  }

  function buildFormDraft({ task = null, actor = 'yueyue', reselectTarget = false }: {
    readonly task?: ScheduleTaskView | null
    readonly actor?: ScheduleActor
    readonly reselectTarget?: boolean
  } = {}): TaskFormDraft {
    const tz = task?.timezone || state.timezoneDefault || 'Asia/Shanghai'
    const isOnce = task?.recurrence === 'once'
    const onceAt = isOnce ? formatDateTimeInputInZone(task.at, tz) : defaultOnceAtInZone(tz, now())
    const clockAt = task && !isOnce ? (task.at || '09:00') : '09:00'
    const role = task ? actorOf(task) : actor
    const projectId = task
      ? (role === 'work' ? (task.target?.projectId || '') : '')
      : (state.projects[0]?.projectId || '')
    const threadId = task && role === 'work' ? (task.target?.threadId || '') : ''
    return {
      ...(task ? {
        id: task.id,
        version: task.version,
        source: task.source ?? null,
        pauseReason: task.pauseReason || null,
        enabled: Boolean(task.enabled),
      } : {}),
      actor: role,
      projectId,
      targetMode: threadId ? 'session' : 'new',
      threadId,
      reselectTarget: Boolean(reselectTarget),
      targetTouched: !task,
      title: task ? (task.title || '') : '',
      prompt: task ? (task.prompt || '') : '',
      recurrence: task ? readRecurrence(task.recurrence) : 'daily',
      at: isOnce ? onceAt : clockAt,
      onceAt,
      clockAt,
      daysOfWeek: task ? normalizeDaysOfWeek(task.daysOfWeek) : [1, 2, 3, 4, 5],
      timezone: tz,
      timezoneCustom: !COMMON_TIMEZONES.includes(tz),
      misfirePolicy: task?.misfirePolicy === 'catchup_latest' ? 'catchup_latest' : 'skip',
    }
  }

  function openTask(taskId: string | undefined): void {
    state.selectedTaskId = taskId || null
    setDetailMode('task', { resetForm: true, clearNotice: true })
    state.jumpErrorBanner = ''
    state.taskRuns = taskId ? state.runs.filter(run => run.taskId === taskId) : []
    state.taskRunsForId = taskId || null
    const task = findTaskById(taskId)
    render()
    void refreshTaskRuns(taskId).then(() => { if (!disposed) render() })
    if (task && actorOf(task) === 'work' && config.workActive && task.target?.projectId) {
      if (!Object.hasOwn(state.projectNames, task.target.projectId)) {
        void loadProjects({ reset: !state.projectsLoaded, ensureIds: [task.target.projectId], quiet: true })
      }
      if (task.target.threadId) void loadSessions(task.target.projectId, { reset: true })
    }
  }

  function openCreateForm(initialActor: ScheduleActor | null = null): void {
    if (!canManage()) return
    const defaultActor: ScheduleActor = initialActor === 'work' && config.workActive
      ? 'work'
      : (state.scopeFilter === 'work' && config.workActive ? 'work' : 'yueyue')
    setDetailMode('create', { resetForm: true, clearNotice: true })
    state.form = buildFormDraft({ actor: defaultActor })
    render()
    if (defaultActor === 'work' && config.workActive) {
      void loadProjects({ reset: !state.projectsLoaded })
    }
  }

  function openEditForm(task: ScheduleTaskView | null, { reselectTarget = false }: { readonly reselectTarget?: boolean } = {}): void {
    if (!canManage() || !task) return
    state.selectedTaskId = task.id || null
    setDetailMode('edit', { resetForm: true, clearNotice: true })
    state.form = buildFormDraft({ task, reselectTarget })
    const { actor: role, projectId, threadId } = state.form
    render()
    if (role === 'work' && config.workActive) {
      void loadProjects({ reset: !state.projectsLoaded, ensureIds: projectId ? [projectId] : [] })
      if (projectId && threadId) void loadSessions(projectId, { reset: true })
    }
  }

  function clearTrialNotice(): void {
    if (state.notice?.kind === 'trialSubmitted') state.notice = null
  }

  function openGlobalRuns(): void {
    state.selectedRunId = null
    state.returnTo = { viewMode: 'runs', taskId: null }
    setDetailMode('runs', { clearTrial: true })
    render()
    void refreshData({ silent: true })
  }

  function openTaskRuns(taskId: string | undefined): void {
    state.selectedTaskId = taskId || null
    state.returnTo = { viewMode: 'task', taskId: taskId || null }
    setDetailMode('runs', { clearTrial: true })
    render()
    void refreshTaskRuns(taskId).then(() => { if (!disposed) render() })
  }

  function openRunDetail(runId: string | undefined, returnTo?: ReturnTarget): void {
    const run = findRunById(runId)
    if (!run) return
    state.selectedRunId = runId || null
    state.returnTo = returnTo || { viewMode: 'runs', taskId: null }
    setDetailMode('run', { clearTrial: true })
    render()
    void verifyRunJumpTarget(run)
  }

  function openDeleteDialog(task: ScheduleTaskView | null): void {
    if (!canManage() || !task) return
    state.dialogTask = task
    lastFocusedBeforeDialog = hostDoc.activeElement
    dialogBodyEl.textContent = t('scheduledTasks.deleteMessage', { title: task.title || '' })
    if (typeof dialogEl.showModal === 'function') dialogEl.showModal()
    else dialogEl.setAttribute('open', '')
    dialogCancelBtn.focus?.()
  }

  function closeDeleteDialog(restoreFocus = true): void {
    state.dialogTask = null
    dialogBodyEl.textContent = ''
    if (typeof dialogEl.close === 'function' && dialogEl.open) dialogEl.close()
    else dialogEl.removeAttribute('open')
    if (restoreFocus && lastFocusedBeforeDialog instanceof HTMLElement) lastFocusedBeforeDialog.focus?.()
    lastFocusedBeforeDialog = null
  }

  async function confirmDelete(): Promise<void> {
    const task = state.dialogTask
    if (!task || state.busyAction) return
    state.busyAction = 'delete'
    dialogConfirmBtn.disabled = true
    try {
      const res = await bridge.request({ action: 'delete', id: task.id, version: task.version })
      if (disposed || state.revoked) return
      if (!res.ok) {
        if (res.error?.code === 'DISABLED') {
          closeDeleteDialog()
          return handleRevoked()
        }
        closeDeleteDialog()
        state.notice = { tone: 'is-danger', text: mapErrorMessage(res.error, t) }
        if (res.error?.code === 'VERSION_CONFLICT') await refreshData({ silent: true })
        else render()
        return
      }
      closeDeleteDialog()
      state.selectedTaskId = null
      state.viewMode = 'empty'
      state.mobilePane = 'list'
      showToast(t('scheduledTasks.deleteSaved', { title: task.title || '' }))
      await refreshData({ silent: true })
    } finally {
      state.busyAction = ''
      dialogConfirmBtn.disabled = false
      if (!disposed) render()
    }
  }

  async function toggleTask(task: ScheduleTaskView): Promise<void> {
    if (!canManage() || !task || state.busyAction) return
    const action = task.enabled ? 'disable' : 'enable'
    state.busyAction = action
    render()
    try {
      const res = await bridge.request({ action, id: task.id, version: task.version })
      if (disposed || state.revoked) return
      if (!res.ok) {
        if (res.error?.code === 'DISABLED') return handleRevoked()
        state.notice = { tone: 'is-danger', text: mapErrorMessage(res.error, t) }
        if (res.error?.code === 'VERSION_CONFLICT') await refreshData({ silent: true })
        return
      }
      const actionLabel = action === 'disable' ? t('scheduledTasks.actionPause') : t('scheduledTasks.actionResume')
      showToast(t('scheduledTasks.toggleSaved', { action: actionLabel, title: task.title || '' }))
      state.notice = null
      await refreshData({ silent: true })
    } finally {
      state.busyAction = ''
      if (!disposed) render()
    }
  }

  async function runTrial(task: ScheduleTaskView): Promise<void> {
    if (!canManage() || !task || state.busyAction) return
    const isWork = actorOf(task) === 'work'
    if (isWork) {
      if (!config.workActive || !task.enabled || task.pauseReason || !task.target?.projectId || typeof task.target.generation !== 'number' || !Number.isSafeInteger(task.target.generation)) {
        return
      }
    } else if (!task.enabled || !state.target) {
      return
    }
    state.busyAction = 'trial'
    state.notice = null
    render()
    try {
      const target = isWork
        ? {
          projectId: task.target?.projectId,
          threadId: task.target?.threadId ?? null,
          generation: task.target?.generation,
        }
        : state.target
      const res = await bridge.request({
        action: 'trial',
        id: task.id,
        version: task.version,
        target,
      })
      if (disposed || state.revoked) return
      if (!res.ok) {
        if (isUnauthorizedDisabled(res)) return handleRevoked()
        state.notice = { tone: 'is-danger', text: t('scheduledTasks.trialFailed', { reason: mapErrorMessage(res.error, t) }) }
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

  async function submitForm(event?: Event): Promise<void> {
    event?.preventDefault?.()
    if (!canManage() || !state.form || state.busyAction) return
    const isEdit = state.viewMode === 'edit'
    const currentForm = state.form
    const original = isEdit ? findTaskById(currentForm.id) : null
    const draft = {
      ...currentForm,
      at: currentForm.recurrence === 'once' ? currentForm.onceAt : currentForm.clockAt,
    }
    const built = isEdit
      ? buildUpdatePayload(
        original
          ? { ...original, version: currentForm.version }
          : { id: currentForm.id, version: currentForm.version, actor: currentForm.actor },
        draft,
        limits,
        { reselectTarget: Boolean(currentForm.reselectTarget || currentForm.targetTouched) },
      )
      : buildCreatePayload(draft, limits)

    if (!built.ok) {
      state.formErrors = built.errors || {}
      state.formErrorBanner = ''
      render()
      return
    }
    if ('changed' in built && !built.changed) {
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
      if (!res.ok) {
        if (isUnauthorizedDisabled(res)) return handleRevoked()
        if (res.error?.code === 'VERSION_CONFLICT') {
          // Never overwrite the user's draft automatically.
          state.conflict = true
          state.formErrorBanner = ''
          return
        }
        state.formErrorBanner = mapErrorMessage(res.error, t)
        if (res.error?.code === 'INVALID_TARGET' && config.workActive) {
          void loadProjects({ reset: true })
          if (currentForm.projectId) void loadSessions(currentForm.projectId, { reset: true })
        }
        return
      }
      const saved = isObject(res.item) ? res.item : null
      state.conflict = false
      state.selectedTaskId = typeof saved?.id === 'string' && saved.id ? saved.id : state.selectedTaskId
      state.viewMode = 'task'
      state.mobilePane = 'detail'
      state.form = null
      const savedTitle = typeof saved?.title === 'string' && saved.title ? saved.title : draft.title
      showToast(t(isEdit ? 'scheduledTasks.updateSaved' : 'scheduledTasks.createSaved', { title: savedTitle }))
      await refreshData({ silent: true })
    } finally {
      state.busyAction = ''
      if (!disposed) render()
    }
  }

  function renderReadonlyView(): void {
    viewRoot.dataset.readonlyOnly = 'true'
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

    const cards: ElChild[] = []
    if (state.loading) {
      cards.push(el('div', { className: 'st-empty', text: t('scheduledTasks.loading') }))
    } else if (state.loadError) {
      cards.push(banner('is-danger', t('scheduledTasks.loadFailed', { reason: state.loadError })))
    } else if (config.scheduleActive) {
      if (state.items.length === 0) {
        cards.push(emptyBox(t('scheduledTasks.emptyTasks')))
      } else {
        for (const item of state.items) {
          const itemTz = item.timezone || tz
          cards.push(el('article', { className: 'st-readonly-card' },
            el('div', { className: 'st-readonly-head' },
              el('strong', { text: item.title || item.id || '' }),
              el('div', { className: 'st-run-row-meta' },
                taskStatusPill(item, false),
                item.backoffUntil ? statusPill(t('scheduledTasks.statusBackoff'), 'is-warn') : null,
              ),
            ),
            el('div', { className: 'st-run-row-meta' },
              actorChip('yueyue'),
              el('span', { text: formatScheduleSummary(item, t) }),
            ),
            el('div', { className: 'st-meta-grid' },
              metaItem(t('scheduledTasks.metaTimezone'), itemTz),
              metaItem(t('scheduledTasks.metaNextFire'), formatMetaTime(item.nextFireAt, itemTz)),
              metaItem(t('scheduledTasks.metaLastFired'), formatMetaTime(item.lastFiredAt, itemTz)),
              metaItem(t('scheduledTasks.metaBackoff'), formatMetaTime(item.backoffUntil, itemTz)),
            ),
            item.prompt ? el('p', { className: 'st-prompt-box', text: item.prompt }) : null,
          ))
        }
      }
    }

    viewRoot.replaceChildren(el('div', { className: 'st-readonly-wrap' },
      el('div', { className: 'st-detail-bar', style: 'border-radius:12px;border:1px solid var(--cf-ring);' },
        el('h1', { className: 'st-detail-bar-title', text: t('scheduledTasks.heading') }),
        config.scheduleActive ? actionBtn(t('scheduledTasks.refresh'), () => { void loadReadonlySchedule() }, { disabled: state.loading }) : null,
      ),
      banner(state.revoked ? 'is-danger' : 'is-warn', t('scheduledTasks.readonlyTitle'), reasonText, {
        tag: 'section',
        role: state.revoked ? 'alert' : 'status',
        actions: [el('a', { className: 'cf-btn is-primary is-sm', href: config.routes?.plugins || '', text: t('scheduledTasks.openPlugins') })],
      }),
      config.scheduleActive ? sectionBox(
        t('scheduledTasks.legacyReadonlyNote'),
        el('span', { className: 'st-pill', text: `${t('scheduledTasks.metaTimezone')} · ${tz}` }),
        el('div', { className: 'st-run-row-meta' },
          el('span', { className: 'st-counter', text: t('scheduledTasks.summaryTotal', { count: state.items.length }) }),
          el('span', { className: 'st-counter', text: t('scheduledTasks.summaryEnabled', { count: enabledCount }) }),
          el('span', { className: 'st-counter', text: `${t('scheduledTasks.statusBackoff')} · ${backoffCount}` }),
        ),
        ...cards,
      ) : null,
    ))
  }

  function renderListPane(): HTMLElement {
    const visible = getFilteredTasks()

    const searchInput = el('input', {
      type: 'search',
      value: state.searchQuery,
      placeholder: t('scheduledTasks.searchPlaceholder'),
      'aria-label': t('scheduledTasks.searchLabel'),
      onInput: event => {
        state.searchQuery = readControlValue(event)
        renderTaskListOnly()
      },
    })

    const taskScroll = el('div', { className: 'st-task-scroll', id: 'st-task-scroll' })

    function renderTaskListOnly(): void {
      const filtered = getFilteredTasks()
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
        taskScroll.replaceChildren(emptyBox(
          isSearching ? t('scheduledTasks.emptySearch') : (isWorkTab ? t('scheduledTasks.emptyWorkTasks') : t('scheduledTasks.emptyTasks')),
          isSearching ? t('scheduledTasks.emptySearchHint') : (isWorkTab ? t('scheduledTasks.emptyWorkTasksHint') : t('scheduledTasks.emptyTasksHint', { name: state.companionName })),
        ))
        return
      }
      taskScroll.replaceChildren(...filtered.map(item => {
        const selected = state.viewMode === 'task' && state.selectedTaskId === item.id
        const role = actorOf(item)
        const isDelegated = role === 'work' && item.source === 'yueyue'
        return el('button', {
          type: 'button',
          className: `st-task-card${selected ? ' is-selected' : ''}${item.enabled ? '' : ' is-paused'}`,
          dataset: { taskId: item.id },
          'aria-current': selected ? 'true' : undefined,
          onClick: () => openTask(item.id),
        },
        el('div', { className: 'st-task-card-top' },
          el('span', { className: 'st-task-card-title', text: item.title || '' }),
          taskStatusPill(item),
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

    return el('section', { className: 'st-list-pane', 'aria-label': t('scheduledTasks.heading') },
      el('div', { className: 'st-list-head' },
        el('div', { className: 'st-list-title-row' },
          el('h1', { text: t('scheduledTasks.heading') }),
          iconBtn(t('scheduledTasks.refresh'), ICONS.refresh(), () => { void refreshData() }, { disabled: state.loading }),
          iconBtn(t('scheduledTasks.globalRuns'), ICONS.list(), () => openGlobalRuns()),
          iconBtn(t('scheduledTasks.newTask'), ICONS.plus(), () => openCreateForm(), { primary: true }),
        ),
        el('label', { className: 'st-search' }, ICONS.search(), searchInput),
        el('div', { className: 'st-scope-tabs', role: 'tablist' },
          actorFilterOptions('scheduledTasks.scopeWork').map(({ value: id, label }) => el('button', {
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

  function renderDetailPane(
    title: string,
    actions: readonly ElChild[],
    body: readonly ElChild[],
    onBack: ((event: Event) => void) | null = null,
  ): HTMLElement {
    return el('section', { className: 'st-detail-pane' },
      el('header', { className: 'st-detail-bar' },
        el('button', {
          type: 'button',
          className: 'cf-btn is-ghost is-sm st-mobile-back',
          'aria-label': t('scheduledTasks.backToList'),
          onClick: onBack || (() => { state.mobilePane = 'list'; render() }),
        }, ICONS.back(), t('scheduledTasks.backToList')),
        el('h2', { className: 'st-detail-bar-title', text: title }),
        el('div', { className: 'st-detail-actions' }, actions),
      ),
      el('div', { className: 'st-detail-scroll' }, body),
    )
  }

  function renderNoticeBanner(): HTMLDivElement | null {
    if (!state.notice) return null
    return el('div', { className: `st-banner ${state.notice.tone || 'is-info'}`, role: 'status' },
      el('div', { text: state.notice.text }),
    )
  }

  function renderRunRow(run: ScheduleRunView, returnTo: ReturnTarget): HTMLButtonElement {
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
      el('span', { className: 'st-run-row-title', text: run.title || '' }),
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

  function renderTaskDetail(): HTMLElement {
    const task = findTaskById(state.selectedTaskId)
    if (!task) {
      return renderDetailPane(t('scheduledTasks.heading'), [
        actionBtn(t('scheduledTasks.newTask'), () => openCreateForm(), { variant: 'primary' }),
        actionBtn(t('scheduledTasks.globalRuns'), () => openGlobalRuns()),
      ], [
        renderNoticeBanner(),
        emptyBox(t('scheduledTasks.selectPrompt')),
      ])
    }
    const role = actorOf(task)
    const isWork = role === 'work'
    const tz = task.timezone || state.timezoneDefault
    const hasPauseReason = Boolean(task.pauseReason)
    const busy = Boolean(state.busyAction)
    const trialDisabled = isWork
      ? (!config.workActive || !task.enabled || hasPauseReason || !task.target?.projectId || typeof task.target.generation !== 'number' || !Number.isSafeInteger(task.target.generation) || busy)
      : (!task.enabled || !state.target || busy)
    const trialHint = hasPauseReason
      ? t('scheduledTasks.trialDisabledInvalidTarget')
      : !task.enabled
        ? t('scheduledTasks.trialDisabledPaused')
        : isWork
          ? (!config.workActive ? t('scheduledTasks.trialDisabledWorkOff') : t('scheduledTasks.trialWorkReady'))
          : (!state.target ? t('scheduledTasks.trialDisabledNoTarget', { name: state.companionName }) : t('scheduledTasks.targetReady'))
    const taskRuns = runsForTask(task.id).slice(0, 8)
    const returnTo: ReturnTarget = { viewMode: 'task', taskId: task.id || null }
    const sessionTitle = isWork && task.target?.threadId ? resolveSessionTitle(task.target.projectId, task.target.threadId) : ''
    const sessionLabel = isWork
      ? (task.target?.threadId
        ? (sessionTitle ? t('scheduledTasks.targetSessionLabel', { title: sessionTitle }) : t('scheduledTasks.targetSessionMissing'))
        : t('scheduledTasks.targetNewEachRun'))
      : ''

    return renderDetailPane(task.title || '', [
      actionBtn(t('scheduledTasks.actionEdit'), () => openEditForm(task), { disabled: busy }),
      actionBtn(task.enabled ? t('scheduledTasks.actionPause') : t('scheduledTasks.actionResume'), () => { void toggleTask(task) }, { disabled: busy || (!task.enabled && hasPauseReason) }),
      actionBtn(t('scheduledTasks.actionTrial'), () => { void runTrial(task) }, { variant: 'primary', disabled: trialDisabled }),
      actionBtn(t('scheduledTasks.actionDelete'), () => openDeleteDialog(task), { variant: 'danger', disabled: busy }),
    ], [
      renderNoticeBanner(),
      hasPauseReason ? banner('is-warn', t('scheduledTasks.statusNeedsTarget'), t('scheduledTasks.reselectTargetBanner', { reason: describePauseReason(task.pauseReason, t) }), {
        tag: 'section',
        role: 'alert',
        actions: [actionBtn(t('scheduledTasks.actionReselectTarget'), () => openEditForm(task, { reselectTarget: true }), { variant: 'primary' })],
      }) : null,
      !hasPauseReason ? el('div', { className: `st-note ${trialDisabled ? 'is-warn' : 'is-ok'}`.trim(), text: trialHint }) : null,
      el('section', { className: 'st-section' },
        el('div', { className: 'st-section-head' },
          el('div', { className: 'st-run-row-meta' },
            taskStatusPill(task),
            task.backoffUntil ? statusPill(t('scheduledTasks.statusBackoff'), 'is-warn') : null,
          ),
        ),
        el('div', { className: 'st-meta-grid' },
          metaItem(t('scheduledTasks.metaActor'), actorChip(role, isWork ? task.target?.projectId : null)),
          metaItem(t('scheduledTasks.metaSource'), describeSource(task.source, state.companionName, t, role)),
          isWork ? metaItem(t('scheduledTasks.metaProject'), projectLabelOrMissing(task.target?.projectId)) : null,
          isWork ? metaItem(t('scheduledTasks.metaTargetSession'), sessionLabel) : null,
          metaItem(t('scheduledTasks.metaRule'), formatScheduleSummary(task, t)),
          metaItem(t('scheduledTasks.metaTimezone'), tz),
          metaItem(t('scheduledTasks.metaMisfire'), task.misfirePolicy === 'catchup_latest' ? t('scheduledTasks.misfireCatchup') : t('scheduledTasks.misfireSkip')),
          metaItem(t('scheduledTasks.metaNextFire'), formatMetaTime(task.nextFireAt, tz)),
          metaItem(t('scheduledTasks.metaLastFired'), formatMetaTime(task.lastFiredAt, tz)),
          task.backoffUntil ? metaItem(t('scheduledTasks.metaBackoff'), formatMetaTime(task.backoffUntil, tz)) : null,
        ),
      ),
      sectionBox(t('scheduledTasks.metaPrompt'), null, el('p', { className: 'st-prompt-box', text: task.prompt || '' })),
      sectionBox(
        t('scheduledTasks.metaRecentRuns'),
        el('button', {
          type: 'button',
          className: 'st-link-btn',
          text: t('scheduledTasks.viewAllTaskRuns'),
          onClick: () => openTaskRuns(task.id),
        }),
        hasActiveRuns(taskRuns) ? el('div', { className: 'st-note is-info', text: t('scheduledTasks.runsRefreshing') }) : null,
        taskRuns.length === 0
          ? el('div', { className: 'st-note', text: t('scheduledTasks.emptyRuns') })
          : el('div', { className: 'st-run-list' }, taskRuns.map(run => renderRunRow(run, returnTo))),
      ),
    ])
  }

  function renderForm(form: TaskFormDraft): HTMLElement {
    const isEdit = state.viewMode === 'edit'
    const maxTitle = limits.maxTitleChars || 80
    const maxPrompt = limits.maxPromptChars || 2000
    const isWork = form.actor === 'work'
    const isOnce = form.recurrence === 'once'
    const fieldError = (key: string): HTMLDivElement | null => {
      const errKey = Object.hasOwn(state.formErrors, key) ? state.formErrors[key] : ''
      if (!errKey) return null
      const text = errKey === 'scheduledTasks.validationTitleTooLong'
        ? t(errKey, { max: maxTitle })
        : errKey === 'scheduledTasks.validationPromptTooLong'
          ? t(errKey, { max: maxPrompt })
          : t(errKey)
      return el('div', { className: 'st-note is-danger', text })
    }
    const segField = (
      label: string,
      options: readonly { readonly label: string; readonly active: boolean; readonly disabled?: boolean; readonly onClick: () => void }[],
      hint = '',
    ): HTMLDivElement => el('div', { className: 'st-field' },
      el('span', { className: 'st-field-label', text: label }),
      el('div', { className: 'st-seg' },
        options.map(({ label: text, active, disabled, onClick }) => el('button', {
          type: 'button',
          className: `st-chip-btn${active ? ' is-active' : ''}`,
          disabled,
          text,
          onClick,
        })),
      ),
      hint ? el('p', { className: 'st-hint', text: hint }) : null,
    )
    const renderPagedSelectField = ({
      id, label, value, disabled, placeholder, missingOption, items,
      hasMore, loading, loadMoreLabel, onLoadMore, loadingLabel, error, empty, emptyLabel,
      errorKey, onChange,
    }: {
      readonly id: string
      readonly label: string
      readonly value: string
      readonly disabled: boolean
      readonly placeholder: string
      readonly missingOption: string
      readonly items: readonly SelectOptionSpec[]
      readonly hasMore: boolean
      readonly loading: boolean
      readonly loadMoreLabel: string
      readonly onLoadMore: () => void
      readonly loadingLabel: string
      readonly error: string | undefined
      readonly empty: boolean
      readonly emptyLabel: string
      readonly errorKey: string
      readonly onChange: (event: Event) => void
    }): HTMLDivElement => el('div', { className: 'st-field' },
      el('label', { for: id, text: label }),
      el('div', { className: 'st-select-row' },
        nativeSelect({
          id,
          disabled,
          options: [
            { value: '', label: placeholder, selected: !value },
            missingOption ? { value, label: missingOption, selected: true, disabled: true } : null,
            ...items.map(opt => ({ ...opt, selected: value === opt.value })),
          ],
          onChange,
        }),
        hasMore ? actionBtn(loadMoreLabel, onLoadMore, { disabled: loading }) : null,
      ),
      loading ? el('div', { className: 'st-hint', text: loadingLabel }) : null,
      error ? el('div', { className: 'st-note is-danger', text: error }) : null,
      empty ? el('div', { className: 'st-hint', text: emptyLabel }) : null,
      fieldError(errorKey),
    )
    const countedField = ({ id, label, value, max, multiline = false, placeholder, hint = '', errorKey, onChange }: {
      readonly id: string
      readonly label: string
      readonly value: string
      readonly max: number
      readonly multiline?: boolean
      readonly placeholder: string
      readonly hint?: string
      readonly errorKey: string
      readonly onChange: (next: string) => void
    }): HTMLDivElement => {
      const counter = el('span', {
        className: 'st-counter',
        text: t('scheduledTasks.charCount', { used: codePointCount(value), max }),
      })
      const onInput = (event: Event): void => {
        const next = readControlValue(event)
        onChange(next)
        counter.textContent = t('scheduledTasks.charCount', { used: codePointCount(next), max })
      }
      const input = multiline
        ? el('textarea', { id, className: 'st-textarea', maxlength: max, value, placeholder, onInput })
        : el('input', { id, type: 'text', className: 'st-input', maxlength: max, value, placeholder, onInput })
      return el('div', { className: 'st-field' },
        el('div', { className: 'st-field-head' }, el('label', { for: id, text: label }), counter),
        input,
        hint ? el('p', { className: 'st-hint', text: hint }) : null,
        fieldError(errorKey),
      )
    }

    const sessionEntry = isWork && form.projectId
      ? (state.sessionsByProject.get(form.projectId) || { sessions: [], loaded: false, nextOffset: null, loading: false, error: '' })
      : null
    const projectMissingOption = isWork && Boolean(form.projectId) && state.projectsLoaded && !state.projects.some(p => p.projectId === form.projectId)
    const sessionMissingOption = isWork && form.targetMode === 'session' && Boolean(form.threadId) && Boolean(sessionEntry?.loaded) &&
      !(sessionEntry?.sessions.some(s => s.threadId === form.threadId))

    const cancelEdit = (): void => {
      state.form = null
      resetFormFeedback()
      state.viewMode = isEdit && state.selectedTaskId ? 'task' : (state.items.length ? 'task' : 'empty')
      if (!isEdit) state.mobilePane = 'list'
      render()
    }

    const recurrenceChoices: readonly [Recurrence, string][] = [
      ['once', t('scheduledTasks.recurrenceOnce')],
      ['daily', t('scheduledTasks.recurrenceDaily')],
      ['weekly', t('scheduledTasks.recurrenceWeekly')],
    ]

    return renderDetailPane(
      isEdit ? t('scheduledTasks.formEditTitle') : t('scheduledTasks.formCreateTitle'),
      [actionBtn(t('scheduledTasks.actionCancel'), cancelEdit)],
      [
        state.conflict ? banner('is-warn', t('scheduledTasks.conflictTitle'), t('scheduledTasks.conflictBody'), {
          role: 'alert',
          actions: [
            actionBtn(t('scheduledTasks.conflictReload'), () => {
              void (async () => {
                await refreshData({ silent: true })
                const latest = findTaskById(form.id)
                if (latest) openEditForm(latest)
                else {
                  state.viewMode = 'empty'
                  render()
                }
              })()
            }, { variant: 'primary' }),
            actionBtn(t('scheduledTasks.conflictKeep'), () => { state.conflict = false; render() }),
          ],
        }) : null,
        state.formErrorBanner ? el('div', { className: 'st-banner is-danger', role: 'alert', text: state.formErrorBanner }) : null,
        el('form', { className: 'st-form', onSubmit: event => { void submitForm(event) } },
          segField(t('scheduledTasks.fieldActor'), [
            {
              label: state.companionName,
              active: !isWork,
              disabled: isEdit,
              onClick: () => {
                if (isEdit || form.actor === 'yueyue') return
                form.actor = 'yueyue'
                state.formErrors = {}
                render()
              },
            },
            {
              label: t('scheduledTasks.actorWork'),
              active: isWork,
              disabled: isEdit || !config.workActive,
              onClick: () => {
                if (isEdit || form.actor === 'work' || !config.workActive) return
                form.actor = 'work'
                form.targetTouched = true
                if (!form.projectId && state.projects[0]) form.projectId = state.projects[0].projectId
                state.formErrors = {}
                render()
                if (!state.projectsLoaded && !state.projectsLoading) void loadProjects({ reset: true })
              },
            },
          ], isEdit
            ? (form.source == null ? t('scheduledTasks.sourceLegacyNote') : t('scheduledTasks.actorLockedHint'))
            : (!config.workActive ? t('scheduledTasks.workPluginDisabled') : t('scheduledTasks.sourceReadonlyNote'))),
          isWork ? el('div', { className: 'st-section' },
            isEdit && form.pauseReason ? el('div', { className: 'st-banner is-warn', role: 'alert' },
              t('scheduledTasks.reselectTargetBanner', { reason: describePauseReason(form.pauseReason, t) }),
            ) : null,
            isEdit && !form.pauseReason && !form.enabled ? el('div', { className: 'st-note is-warn', text: t('scheduledTasks.manualPauseTargetHint') }) : null,
            renderPagedSelectField({
              id: 'st-project',
              label: t('scheduledTasks.fieldProject'),
              value: form.projectId,
              disabled: !config.workActive || state.projectsLoading,
              placeholder: t('scheduledTasks.fieldProjectSelect'),
              missingOption: projectMissingOption ? t('scheduledTasks.targetProjectMissing') : '',
              items: state.projects.map(project => ({ value: project.projectId, label: project.name })),
              hasMore: state.projectsNextOffset !== null,
              loading: state.projectsLoading,
              loadMoreLabel: t('scheduledTasks.loadMoreProjects'),
              onLoadMore: () => { void loadProjects({ reset: false }) },
              loadingLabel: t('scheduledTasks.loadingProjects'),
              error: state.projectsError,
              empty: !state.projectsLoading && state.projectsLoaded && state.projects.length === 0,
              emptyLabel: t('scheduledTasks.fieldProjectEmpty'),
              errorKey: 'projectId',
              onChange: event => {
                form.projectId = readControlValue(event)
                form.threadId = ''
                form.targetTouched = true
                render()
                if (form.targetMode === 'session' && form.projectId) {
                  void loadSessions(form.projectId, { reset: true })
                }
              },
            }),
            segField(t('scheduledTasks.fieldTargetMode'), [
              {
                label: t('scheduledTasks.targetModeNew'),
                active: form.targetMode !== 'session',
                onClick: () => {
                  form.targetMode = 'new'
                  form.threadId = ''
                  form.targetTouched = true
                  render()
                },
              },
              {
                label: t('scheduledTasks.targetModeSession'),
                active: form.targetMode === 'session',
                onClick: () => {
                  form.targetMode = 'session'
                  form.targetTouched = true
                  render()
                  if (form.projectId) void loadSessions(form.projectId, { reset: true })
                },
              },
            ]),
            form.targetMode === 'session' ? renderPagedSelectField({
              id: 'st-session',
              label: t('scheduledTasks.fieldSession'),
              value: form.threadId,
              disabled: !config.workActive || !form.projectId || Boolean(sessionEntry?.loading),
              placeholder: t('scheduledTasks.fieldSessionSelect'),
              missingOption: sessionMissingOption ? t('scheduledTasks.targetSessionMissing') : '',
              items: (sessionEntry?.sessions || []).map(session => ({ value: session.threadId, label: session.title })),
              hasMore: sessionEntry?.nextOffset !== null && sessionEntry?.nextOffset !== undefined,
              loading: Boolean(sessionEntry?.loading),
              loadMoreLabel: t('scheduledTasks.loadMoreSessions'),
              onLoadMore: () => { void loadSessions(form.projectId, { reset: false }) },
              loadingLabel: t('scheduledTasks.loadingSessions'),
              error: sessionEntry?.error,
              empty: Boolean(form.projectId && sessionEntry?.loaded && !sessionEntry.loading && sessionEntry.sessions.length === 0),
              emptyLabel: t('scheduledTasks.fieldSessionEmpty'),
              errorKey: 'threadId',
              onChange: event => {
                form.threadId = readControlValue(event)
                form.targetTouched = true
              },
            }) : null,
          ) : null,
          countedField({
            id: 'st-title',
            label: t('scheduledTasks.fieldTitle'),
            value: form.title,
            max: maxTitle,
            placeholder: t('scheduledTasks.fieldTitlePlaceholder'),
            errorKey: 'title',
            onChange: value => { form.title = value },
          }),
          countedField({
            id: 'st-prompt',
            label: t('scheduledTasks.fieldPrompt'),
            value: form.prompt,
            max: maxPrompt,
            multiline: true,
            placeholder: isWork
              ? t('scheduledTasks.fieldWorkPromptPlaceholder')
              : t('scheduledTasks.fieldPromptPlaceholder', { name: state.companionName }),
            hint: isWork ? t('scheduledTasks.workPromptHint') : '',
            errorKey: 'prompt',
            onChange: value => { form.prompt = value },
          }),
          segField(t('scheduledTasks.fieldRecurrence'), recurrenceChoices.map(([value, label]) => ({
            label,
            active: form.recurrence === value,
            onClick: () => { form.recurrence = value; render() },
          }))),
          el('div', { className: 'st-form-row' },
            el('div', { className: 'st-field' },
              el('label', { for: isOnce ? 'st-once-at' : 'st-clock-at', text: t(isOnce ? 'scheduledTasks.fieldOnceAt' : 'scheduledTasks.fieldTime') }),
              el('input', {
                id: isOnce ? 'st-once-at' : 'st-clock-at',
                type: isOnce ? 'datetime-local' : 'time',
                className: 'st-input',
                value: isOnce ? form.onceAt : form.clockAt,
                onInput: event => {
                  const value = readControlValue(event)
                  if (isOnce) form.onceAt = value
                  else form.clockAt = value
                },
              }),
              fieldError('at'),
            ),
            el('div', { className: 'st-field' },
              el('label', { for: 'st-misfire', text: t('scheduledTasks.fieldMisfire') }),
              nativeSelect({
                id: 'st-misfire',
                options: [
                  { value: 'skip', label: t('scheduledTasks.misfireSkip'), selected: form.misfirePolicy !== 'catchup_latest' },
                  { value: 'catchup_latest', label: t('scheduledTasks.misfireCatchup'), selected: form.misfirePolicy === 'catchup_latest' },
                ],
                onChange: event => {
                  form.misfirePolicy = readControlValue(event) === 'catchup_latest' ? 'catchup_latest' : 'skip'
                },
              }),
            ),
          ),
          form.recurrence === 'weekly' ? el('div', { className: 'st-field' },
            el('span', { className: 'st-field-label', text: t('scheduledTasks.fieldWeekdays') }),
            el('div', { className: 'st-weekdays' },
              DISPLAY_WEEKDAYS.map(day => {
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
            fieldError('daysOfWeek'),
          ) : null,
          el('div', { className: 'st-field' },
            el('span', { className: 'st-field-label', text: t('scheduledTasks.fieldTimezone') }),
            nativeSelect({
              ariaLabel: t('scheduledTasks.fieldTimezone'),
              options: [
                ...COMMON_TIMEZONES.map(zone => ({ value: zone, label: zone, selected: !form.timezoneCustom && form.timezone === zone })),
                { value: '__custom__', label: t('scheduledTasks.fieldTimezoneCustom'), selected: form.timezoneCustom },
              ],
              onChange: event => {
                const value = readControlValue(event)
                form.timezoneCustom = value === '__custom__'
                if (!form.timezoneCustom) form.timezone = value
                render()
              },
            }),
            form.timezoneCustom ? el('input', {
              id: 'st-timezone-custom',
              type: 'text',
              className: 'st-input',
              value: form.timezone,
              placeholder: t('scheduledTasks.fieldTimezonePlaceholder'),
              onInput: event => { form.timezone = readControlValue(event) },
            }) : null,
            fieldError('timezone'),
          ),
          el('div', { className: 'st-form-footer' },
            actionBtn(t('scheduledTasks.actionCancel'), cancelEdit),
            actionBtn(isEdit ? t('scheduledTasks.actionSave') : t('scheduledTasks.actionCreate'), null, {
              type: 'submit',
              variant: 'primary',
              disabled: Boolean(state.busyAction),
            }),
          ),
        ),
      ],
      cancelEdit,
    )
  }

  function renderRunsView(): HTMLElement {
    const taskScope = state.returnTo.viewMode === 'task' ? findTaskById(state.returnTo.taskId) : null
    const baseRuns = taskScope ? runsForTask(taskScope.id) : state.runs
    const filtered = filterRuns(baseRuns, { actor: state.runsActorFilter, status: state.runsStatusFilter })
    const returnTo: ReturnTarget = { viewMode: 'runs', taskId: taskScope?.id || null }

    const statusOptions: readonly [string, string][] = [
      ['all', t('scheduledTasks.runsAllStatus')],
      ['running', t('scheduledTasks.runsStatusRunning')],
      ['queued', t('scheduledTasks.runsStatusQueued')],
      ['success', t('scheduledTasks.runsStatusSuccess')],
      ['failed', t('scheduledTasks.runsStatusFailed')],
      ['skipped', t('scheduledTasks.runsStatusSkipped')],
      ['unknown', t('scheduledTasks.runsStatusUnknown')],
    ]

    return renderDetailPane(
      taskScope ? t('scheduledTasks.taskRunsTitle', { title: taskScope.title || '' }) : t('scheduledTasks.runsTitle'),
      [
        taskScope ? actionBtn(t('scheduledTasks.backToTask'), () => openTask(taskScope.id)) : null,
        actionBtn(t('scheduledTasks.refresh'), () => {
          if (taskScope) void refreshTaskRuns(taskScope.id).then(() => { if (!disposed) render() })
          else void refreshData()
        }),
      ],
      [
        renderNoticeBanner(),
        el('div', { className: 'st-filters' },
          nativeSelect({
            ariaLabel: t('scheduledTasks.runsFilterActor'),
            options: actorFilterOptions().map(opt => ({ ...opt, selected: state.runsActorFilter === opt.value })),
            onChange: event => { state.runsActorFilter = readControlValue(event); render() },
          }),
          nativeSelect({
            ariaLabel: t('scheduledTasks.runsFilterStatus'),
            options: statusOptions.map(([value, label]) => ({ value, label, selected: state.runsStatusFilter === value })),
            onChange: event => { state.runsStatusFilter = readControlValue(event); render() },
          }),
          hasActiveRuns(baseRuns) ? el('span', { className: 'st-note is-info', text: t('scheduledTasks.runsRefreshing') }) : null,
        ),
        filtered.length === 0
          ? emptyBox(t('scheduledTasks.emptyRuns'), t('scheduledTasks.emptyRunsHint'))
          : el('div', { className: 'st-run-list' }, filtered.map(run => renderRunRow(run, returnTo))),
      ],
    )
  }

  function renderRunDetail(): HTMLElement {
    const run = findRunById(state.selectedRunId)
    const backAction = (): void => {
      if (state.returnTo.viewMode === 'task' && state.returnTo.taskId) openTask(state.returnTo.taskId)
      else if (state.returnTo.taskId) openTaskRuns(state.returnTo.taskId)
      else openGlobalRuns()
    }
    if (!run) {
      return renderDetailPane(
        t('scheduledTasks.runDetailTitle'),
        [actionBtn(t('scheduledTasks.backToRuns'), backAction)],
        [el('div', { className: 'st-empty', text: t('scheduledTasks.emptyRuns') })],
        backAction,
      )
    }
    const statusInfo = describeRunStatus(run.status, t)
    const reasonText = describeRunReason(run.reason, t)
    const duration = formatDuration(run.startedAt, run.endedAt, t)
    const jumpState: JumpCheckState = state.jumpCheck.runId === run.id
      ? state.jumpCheck
      : { runId: null, status: 'idle', result: null }

    let jumpNode: HTMLElement
    const jumpResult = jumpState.result
    if (jumpState.status === 'checking') {
      jumpNode = el('span', { className: 'st-note', text: t('scheduledTasks.sessionMatchChecking') })
    } else if (jumpResult?.available && jumpResult.kind === 'work') {
      jumpNode = el('div', { className: 'st-field' },
        el('div', { className: 'st-banner-actions' },
          el('span', { className: 'st-note is-ok', text: t('scheduledTasks.jumpWorkReady') }),
          actionBtn(t('scheduledTasks.jumpOpenWorkSession'), () => {
            if (state.jumpingWork) return
            state.jumpingWork = true
            state.jumpErrorBanner = ''
            render()
            void (async () => {
              try {
                const res = await bridge.openWorkRun({
                  projectId: jumpResult.projectId,
                  threadId: jumpResult.threadId,
                  turnId: jumpResult.turnId,
                })
                if (disposed) return
                if (!res.ok) {
                  const reason = res.reason || (res.error?.code === 'NOT_FOUND' ? 'work_thread_missing' : (res.error?.code === 'DISABLED' ? 'work_disabled' : 'work_unavailable'))
                  state.jumpErrorBanner = jumpReasonMessage(reason, t)
                }
              } finally {
                state.jumpingWork = false
                if (!disposed) render()
              }
            })()
          }, { variant: 'primary', disabled: state.jumpingWork }),
        ),
        state.jumpErrorBanner ? el('div', { className: 'st-note is-danger', role: 'alert', text: state.jumpErrorBanner }) : null,
      )
    } else if (jumpResult?.available) {
      jumpNode = el('div', { className: 'st-banner-actions' },
        el('span', { className: 'st-note is-ok', text: t('scheduledTasks.sessionMatchReady') }),
        actionBtn(t('scheduledTasks.jumpOpenTurn'), () => {
          try {
            win?.sessionStorage?.setItem(JUMP_STORAGE_KEY, JSON.stringify({
              ...jumpResult,
              at: now(),
            }))
          } catch { /* ignore */ }
          if (win?.location && config.routes?.chatPage) win.location.href = config.routes.chatPage
        }, { variant: 'primary' }),
      )
    } else {
      const reasonKey = jumpResult?.reason || 'no_receipt'
      jumpNode = el('div', { className: 'st-note is-warn', text: jumpReasonMessage(reasonKey, t) })
    }

    const isWorkRun = actorOf(run) === 'work'
    return renderDetailPane(
      t('scheduledTasks.runDetailTitle'),
      [actionBtn(state.returnTo.viewMode === 'task' ? t('scheduledTasks.backToTask') : t('scheduledTasks.backToRuns'), backAction)],
      [
        renderNoticeBanner(),
        sectionBox(
          run.title || '',
          statusPill(statusInfo.label, statusInfo.tone),
          el('div', { className: 'st-meta-grid' },
            metaItem(t('scheduledTasks.metaActor'), actorChip(actorOf(run), isWorkRun ? run.projectId : null)),
            metaItem(t('scheduledTasks.metaSource'), describeSource(run.source, state.companionName, t, actorOf(run))),
            isWorkRun ? metaItem(t('scheduledTasks.metaProject'), projectLabelOrMissing(run.projectId)) : null,
            metaItem(t('scheduledTasks.runFieldTrigger'), describeRunTrigger(run.trigger, t)),
            metaItem(t('scheduledTasks.runFieldReceipt'), describeDeliveryReceipt(run.delivery, t)),
            metaItem(t('scheduledTasks.runFieldScheduledAt'), formatDateTimeInZone(run.scheduledAt, state.timezoneDefault, locale)),
            metaItem(t('scheduledTasks.runFieldStartedAt'), formatMetaTime(run.startedAt)),
            metaItem(t('scheduledTasks.runFieldEndedAt'), formatMetaTime(run.endedAt)),
            metaItem(t('scheduledTasks.runFieldDuration'), duration || t('scheduledTasks.metaNone')),
          ),
          reasonText ? banner('is-info', t('scheduledTasks.runFieldReason'), reasonText) : null,
        ),
        sectionBox(t('scheduledTasks.runFieldSession'), null, jumpNode),
      ],
      backAction,
    )
  }

  function render(): void {
    if (disposed) return
    if (!canManage()) {
      renderReadonlyView()
      return
    }
    delete viewRoot.dataset.readonlyOnly
    viewRoot.dataset.mobilePane = state.mobilePane
    const detail = (state.viewMode === 'create' || state.viewMode === 'edit') && state.form
      ? renderForm(state.form)
      : state.viewMode === 'runs'
        ? renderRunsView()
        : state.viewMode === 'run'
          ? renderRunDetail()
          : renderTaskDetail()
    viewRoot.replaceChildren(renderListPane(), detail)
  }

  const onVisibilityChange = (): void => {
    if (hostDoc.visibilityState === 'hidden') stopPolling()
    else schedulePoll()
  }
  const onPageHide = (): void => {
    stopPolling()
    bridge.dispose()
    dispose()
  }
  const onBeforeUnload = (): void => {
    stopPolling()
    bridge.dispose()
  }

  hostDoc.addEventListener('visibilitychange', onVisibilityChange)
  win?.addEventListener?.('pagehide', onPageHide)
  win?.addEventListener?.('beforeunload', onBeforeUnload)

  function dispose(): void {
    if (disposed) return
    disposed = true
    refreshSeq += 1
    taskRunsSeq += 1
    jumpSeq += 1
    stopPolling()
    clearTimer(toastTimer)
    toastTimer = null
    hostDoc.removeEventListener('visibilitychange', onVisibilityChange)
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
