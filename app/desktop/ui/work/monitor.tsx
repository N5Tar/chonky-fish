import React from 'react'
import { createRoot } from 'react-dom/client'
import type {
  CallMonitorData,
  MonitorDays,
  MonitorQuery,
  MonitorStatus,
} from '../../work/call-monitor-types.ts'
import { t, useLocale } from '../i18n.ts'
import { formatChars, formatDuration } from './algorithms/monitor.ts'
import type {
  ContextMonitorSortKey,
  MonitorSortDirection,
} from './algorithms/monitor.ts'
import {
  MONITOR_DAYS_OPTIONS,
  buildProjectNameMap,
  normalizeProjectOptions,
} from './algorithms/monitor-dashboard.ts'
import type {
  DashboardProjectOption,
  DashboardSkillSortKey,
  DashboardToolSortKey,
  TaskSortKey,
} from './algorithms/monitor-dashboard.ts'
import { parseTaskAnalysisData } from './monitor-data.ts'
import { MonitorIcon } from './monitor-icons.tsx'
import type { MonitorIconName } from './monitor-icons.tsx'
import {
  ContextView,
  HealthView,
  OverviewView,
  SelectFilter,
  SkillsView,
  TaskAnalysisSection,
  TaskDetailView,
  TasksDashboardView,
  TokenView,
  ToolsView,
  label,
} from './monitor-views.tsx'
import type { DashboardTab, TaskStatusKey } from './monitor-views.tsx'

export interface MonitorProject {
  readonly id: string
  readonly name: string
}

export interface MonitorWorkspace {
  callMonitor(input?: MonitorQuery): Promise<CallMonitorData>
  view?(): { readonly state?: { readonly projects?: readonly MonitorProject[] | null } | null } | null | undefined
}

export interface MonitorHandle {
  show(visible: boolean): void
  sync?(): void
  backFromDetail?(): boolean
}

export interface MonitorOptions {
  readonly onBack?: () => void
  readonly onDrawer?: (open: boolean) => void
}

type LegacyTab = 'tools' | 'skills' | 'context' | 'tasks'

interface MonitorQueryState {
  days: MonitorDays
  projectId: string
  status: MonitorStatus | ''
  searchDraft: string
  searchCommitted: string
  sort: TaskSortKey
  direction: MonitorSortDirection
  page: number
  taskId: string | null
}

interface MonitorSnapshot {
  readonly data: CallMonitorData | null | false
  readonly scopeChanged: boolean
  readonly loading: boolean
  readonly refreshing: boolean
  readonly usageWaiting: boolean
  readonly usageWaitError: boolean
  readonly error: boolean
  readonly dashboardTab: DashboardTab
  readonly originTab: DashboardTab
  readonly legacyTab: LegacyTab
  readonly localSearch: string
  readonly toolSortKey: DashboardToolSortKey
  readonly toolSortDir: MonitorSortDirection
  readonly skillSortKey: DashboardSkillSortKey
  readonly skillSortDir: MonitorSortDirection
  readonly contextSortKey: ContextMonitorSortKey
  readonly contextSortDir: MonitorSortDirection
  readonly query: MonitorQueryState
  readonly detailLoading: boolean
  readonly detailError: boolean
}

interface MonitorActions {
  readonly refresh: () => void
  readonly switchDashboardTab: (tab: DashboardTab) => void
  readonly switchLegacyTab: (tab: LegacyTab) => void
  readonly setDays: (days: MonitorDays) => void
  readonly setProjectId: (projectId: string) => void
  readonly setStatus: (status: MonitorStatus | '') => void
  readonly setTaskSearchDraft: (value: string) => void
  readonly submitTaskSearch: () => void
  readonly setTaskComposition: (composing: boolean, value?: string) => void
  readonly setTaskSort: (key: TaskSortKey) => void
  readonly setTaskPage: (page: number) => void
  readonly openTask: (taskId: string) => void
  readonly backFromDetail: () => void
  readonly retryDetail: () => void
  readonly setLocalSearch: (value: string) => void
  readonly setToolSort: (key: DashboardToolSortKey, direction: MonitorSortDirection) => void
  readonly setSkillSort: (key: DashboardSkillSortKey, direction: MonitorSortDirection) => void
  readonly setContextSort: (key: ContextMonitorSortKey, direction: MonitorSortDirection) => void
}

const LEGACY_TABS: readonly LegacyTab[] = ['tools', 'skills', 'context', 'tasks']
const DASHBOARD_TABS: readonly { readonly id: DashboardTab; readonly icon: MonitorIconName; readonly key: string }[] = [
  { id: 'overview', icon: 'grid', key: 'nav.overview' },
  { id: 'tasks', icon: 'tasks', key: 'nav.tasks' },
  { id: 'tools', icon: 'tools', key: 'nav.tools' },
  { id: 'skills', icon: 'skills', key: 'nav.skills' },
  { id: 'token', icon: 'token', key: 'nav.token' },
  { id: 'context', icon: 'context', key: 'nav.context' },
  { id: 'health', icon: 'pulse', key: 'nav.health' },
]

const SEARCH_DEBOUNCE_MS = 250

function createDefaultQuery(): MonitorQueryState {
  return {
    days: 7,
    projectId: '',
    status: '',
    searchDraft: '',
    searchCommitted: '',
    sort: 'time',
    direction: -1,
    page: 0,
    taskId: null,
  }
}

function listQueryKey(q: MonitorQueryState): string {
  return JSON.stringify([
    q.days,
    q.projectId,
    q.status,
    q.searchCommitted.trim(),
    q.sort,
    q.direction,
    q.page,
  ])
}

function buildMonitorQuery(
  q: MonitorQueryState,
  options: { readonly taskId?: string | null; readonly refresh?: boolean; readonly minimal?: boolean } = {},
): MonitorQuery {
  if (options.minimal && !options.taskId && !options.refresh) {
    return { days: q.days }
  }
  const trimmedSearch = q.searchCommitted.trim()
  return {
    days: q.days,
    ...(q.projectId ? { projectId: q.projectId } : {}),
    ...(options.taskId ? { taskId: options.taskId } : {}),
    ...(trimmedSearch ? { search: trimmedSearch } : {}),
    ...(q.status ? { status: q.status } : {}),
    sort: q.sort,
    direction: q.direction,
    page: q.page,
    ...(options.refresh ? { refresh: true } : {}),
  }
}

function readProjects(workspace: MonitorWorkspace): readonly DashboardProjectOption[] {
  return normalizeProjectOptions(workspace.view?.()?.state?.projects)
}

function needsProjects(data: CallMonitorData | null | false | undefined, legacyTab: LegacyTab): boolean {
  const resolved = data || null
  return Boolean(resolved?.dashboard) || (resolved !== null && (legacyTab === 'context' || legacyTab === 'tasks'))
}

function projectsSignature(workspace: MonitorWorkspace): string {
  return readProjects(workspace).map(project => project.id + '\0' + project.name).join('\n')
}

function parseDaysValue(raw: string): MonitorDays {
  const num = Number(raw)
  return MONITOR_DAYS_OPTIONS.find(option => option === num) ?? 7
}

function dashboardTabLabel(tab: DashboardTab): string {
  if (tab === 'skills') return 'Skills'
  if (tab === 'token') return 'Token'
  const entry = DASHBOARD_TABS.find(item => item.id === tab)
  return entry ? label(entry.key) : tab
}

function scheduleTimer(fn: () => void, delayMs: number): ReturnType<typeof setTimeout> | null {
  if (typeof globalThis.setTimeout !== 'function') {
    fn()
    return null
  }
  return globalThis.setTimeout(fn, delayMs)
}

function clearTimer(timer: ReturnType<typeof setTimeout> | null): void {
  if (timer !== null && typeof globalThis.clearTimeout === 'function') {
    globalThis.clearTimeout(timer)
  }
}

function Monitor({
  workspace,
  snapshot,
  actions,
  onBack,
  onDrawer,
}: {
  readonly workspace: MonitorWorkspace
  readonly snapshot: MonitorSnapshot
  readonly actions: MonitorActions
  readonly onBack?: () => void
  readonly onDrawer?: (open: boolean) => void
}) {
  const locale = useLocale()
  const { data, loading, error, dashboardTab, originTab, legacyTab, localSearch, query } = snapshot
  const resolvedData = data || null
  const dashboard = resolvedData?.dashboard
  const isDashboard = Boolean(dashboard)

  // Only read workspace project snapshot in dashboard mode or legacy context/tasks views.
  const shouldReadProjects = needsProjects(data, legacyTab)
  const projects = shouldReadProjects ? readProjects(workspace) : []
  const projectNames = shouldReadProjects ? buildProjectNameMap(projects) : new Map<string, string>()

  const parsedTaskAnalysis = resolvedData ? parseTaskAnalysisData(resolvedData.taskAnalysis) : undefined
  const activeDetail = dashboard && query.taskId && dashboard.detail?.task.taskId === query.taskId
    ? dashboard.detail
    : null
  const usagePending = snapshot.usageWaiting || dashboard?.usagePending === true
  const scopeHasUsage = Boolean(dashboard?.usage && dashboard.usage.requests > 0)

  const currentProjectLabel = query.projectId
    ? (projectNames.get(query.projectId)?.trim() || query.projectId)
    : label('filters.allProjects')

  const refreshDisabled = loading || snapshot.refreshing

  // Legacy summary totals (kept exact for legacy 4-view compatibility).
  const legacyCalls = resolvedData ? resolvedData.tools.reduce((sum, row) => sum + row.count, 0) : 0
  const legacyUses = resolvedData ? resolvedData.skills.reduce((sum, row) => sum + row.count, 0) : 0
  const legacyTime = resolvedData && resolvedData.tools.some(row => row.timed)
    ? resolvedData.tools.reduce((sum, row) => sum + (row.total === null ? 0 : row.total), 0)
    : null
  const legacyTaskStatus: TaskStatusKey = parsedTaskAnalysis ? parsedTaskAnalysis.status : 'missing'
  const legacyContextProjects = resolvedData?.context?.projects ?? []
  const legacyTotalResident = legacyContextProjects.reduce((sum, item) => sum + item.residentChars, 0)

  const headerTitle = isDashboard ? label('dashboardTitle') : label('title')

  return (
    <div className={isDashboard ? 'call-monitor is-dashboard' : 'call-monitor'} aria-busy={loading || snapshot.detailLoading}>
      <header className="monitor-page-bar">
        {onDrawer && (
          <button
            type="button"
            className="tool-icon monitor-nav-btn"
            aria-controls="sidebar"
            aria-expanded={false}
            aria-label={t('nav.projectsAndThreads')}
            onClick={() => onDrawer(true)}
          >
            <MonitorIcon name="sidebar" size={16} />
          </button>
        )}
        <div className="monitor-title-group">
          {isDashboard && (
            <span className="mon-mark" aria-hidden="true">
              <MonitorIcon name="pulse" size={17} color="#fff" />
            </span>
          )}
          <h1 className="monitor-title truncate">{headerTitle}</h1>
          {!isDashboard && <span className="monitor-scope truncate">{label('scope')}</span>}
        </div>
        {isDashboard && (
          <div className="mon-header-filters">
            <SelectFilter
              ariaLabel={label('filters.project')}
              value={query.projectId}
              text={currentProjectLabel}
              icon="folder"
              options={[
                { value: '', label: label('filters.allProjects') },
                ...projects.map(project => ({ value: project.id, label: project.name.trim() || project.id })),
              ]}
              onChange={actions.setProjectId}
            />
            <SelectFilter
              ariaLabel={label('filters.days')}
              value={String(query.days)}
              text={label('days.' + query.days)}
              icon="date"
              options={MONITOR_DAYS_OPTIONS.map(days => ({ value: String(days), label: label('days.' + days) }))}
              onChange={raw => actions.setDays(parseDaysValue(raw))}
            />
          </div>
        )}
        <div className="monitor-bar-actions">
          <button
            type="button"
            className="cf-btn is-ghost is-sm monitor-refresh"
            disabled={refreshDisabled}
            onClick={actions.refresh}
          >
            <MonitorIcon name="refresh" size={14} />
            {label('refresh')}
          </button>
          {onBack && (
            <button
              type="button"
              className="cf-btn is-ghost is-sm monitor-back"
              aria-label={t('issues.backToWorkbench')}
              title={t('issues.backToWorkbench')}
              onClick={onBack}
            >
              <MonitorIcon name="arrowLeft" size={14} />
              <span>{t('issues.backToWorkbench')}</span>
            </button>
          )}
        </div>
      </header>

      <div className="monitor-scroll">
        <div className={isDashboard ? 'monitor-body is-dashboard' : 'monitor-body'}>
          {!resolvedData || snapshot.scopeChanged ? (
            <p className={error ? 'monitor-state is-error' : 'monitor-state'} role="status">
              {label(error ? 'error' : 'loading')}
            </p>
          ) : dashboard ? (
            <>
              <nav className="mon-nav" aria-label={label('navAria')}>
                {DASHBOARD_TABS.map(item => {
                  const active = dashboardTab === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={active ? 'is-active' : undefined}
                      aria-pressed={active}
                      onClick={() => actions.switchDashboardTab(item.id)}
                    >
                      <MonitorIcon name={item.icon} size={15} />
                      <span>{dashboardTabLabel(item.id)}</span>
                    </button>
                  )
                })}
              </nav>

              {error && !query.taskId && (
                <div className="monitor-state is-error mon-inline-error" role="status">
                  <span>{label('error')}</span>
                  <button type="button" className="mon-outline" onClick={actions.refresh}>
                    {label('refresh')}
                  </button>
                </div>
              )}

              {(snapshot.usageWaiting || snapshot.usageWaitError || dashboard.usagePending === true) && (
                <div
                  className={snapshot.usageWaitError
                    ? 'mon-usage-status is-warn'
                    : snapshot.usageWaiting
                      ? 'mon-usage-status is-updating'
                      : 'mon-usage-status is-pending'}
                  role="status"
                  aria-live="polite"
                >
                  <span className="mon-usage-status-main">
                    <i
                      className={snapshot.usageWaitError
                        ? 'mon-dot is-orange'
                        : snapshot.usageWaiting
                          ? 'mon-dot is-blue mon-pulse-dot'
                          : 'mon-dot is-muted'}
                      aria-hidden="true"
                    />
                    <span>
                      {snapshot.usageWaitError
                        ? label('usage.updateError')
                        : snapshot.usageWaiting
                          ? label('usage.updating')
                          : label('usage.stillPending')}
                    </span>
                  </span>
                  {!snapshot.usageWaiting && (
                    <button
                      type="button"
                      className="mon-outline mon-usage-retry"
                      disabled={refreshDisabled}
                      onClick={actions.refresh}
                    >
                      {label(snapshot.usageWaitError ? 'usage.retry' : 'refresh')}
                    </button>
                  )}
                </div>
              )}

              {query.taskId ? (
                <TaskDetailView
                  taskId={query.taskId}
                  detail={activeDetail}
                  loading={snapshot.detailLoading}
                  error={snapshot.detailError}
                  originLabel={dashboardTabLabel(originTab)}
                  locale={locale}
                  projectNames={projectNames}
                  usagePending={usagePending}
                  scopeHasUsage={scopeHasUsage}
                  onBack={actions.backFromDetail}
                  onRetry={actions.retryDetail}
                />
              ) : dashboardTab === 'overview' ? (
                <OverviewView
                  dashboard={dashboard}
                  days={query.days}
                  locale={locale}
                  projectNames={projectNames}
                  usagePending={usagePending}
                  usageWaiting={snapshot.usageWaiting}
                  onNavigate={actions.switchDashboardTab}
                  onOpenTask={actions.openTask}
                />
              ) : dashboardTab === 'tasks' ? (
                <TasksDashboardView
                  dashboard={dashboard}
                  taskAnalysis={parsedTaskAnalysis}
                  statusFilter={query.status}
                  searchDraft={query.searchDraft}
                  sort={query.sort}
                  direction={query.direction}
                  locale={locale}
                  projectNames={projectNames}
                  usagePending={usagePending}
                  scopeHasUsage={scopeHasUsage}
                  onOpenTask={actions.openTask}
                  onStatusChange={actions.setStatus}
                  onSearchInput={actions.setTaskSearchDraft}
                  onSearchSubmit={actions.submitTaskSearch}
                  onCompositionChange={actions.setTaskComposition}
                  onSortChange={actions.setTaskSort}
                  onPageChange={actions.setTaskPage}
                />
              ) : dashboardTab === 'tools' ? (
                <ToolsView
                  data={resolvedData}
                  search={localSearch}
                  sortKey={snapshot.toolSortKey}
                  direction={snapshot.toolSortDir}
                  locale={locale}
                  variant="dashboard"
                  onSearchChange={actions.setLocalSearch}
                  onSortChange={actions.setToolSort}
                />
              ) : dashboardTab === 'skills' ? (
                <SkillsView
                  data={resolvedData}
                  search={localSearch}
                  sortKey={snapshot.skillSortKey}
                  direction={snapshot.skillSortDir}
                  totalTurns={dashboard.summary.turns}
                  skillTurns={dashboard.summary.skillTurns}
                  locale={locale}
                  variant="dashboard"
                  onSearchChange={actions.setLocalSearch}
                  onSortChange={actions.setSkillSort}
                />
              ) : dashboardTab === 'token' ? (
                <TokenView
                  usage={dashboard.usage}
                  locale={locale}
                  usagePending={usagePending}
                  usageWaiting={snapshot.usageWaiting}
                />
              ) : dashboardTab === 'context' ? (
                <ContextView
                  context={resolvedData.context}
                  projectNames={projectNames}
                  search={localSearch}
                  sortKey={snapshot.contextSortKey}
                  direction={snapshot.contextSortDir}
                  locale={locale}
                  variant="dashboard"
                  onSearchChange={actions.setLocalSearch}
                  onSortChange={actions.setContextSort}
                />
              ) : (
                <HealthView
                  health={dashboard.health}
                  locale={locale}
                  projectNames={projectNames}
                  onOpenTask={actions.openTask}
                />
              )}
            </>
          ) : (
            <>
              {legacyTab === 'context' ? (
                <div className="monitor-totals">
                  <div>{label('context.residentTotal')}<strong>{formatChars(legacyTotalResident, label('charsUnit'), locale)}</strong></div>
                  <div>{label('context.averageInjected')}<strong>{formatChars(resolvedData.context?.averageInjectedChars, label('charsUnit'), locale)}</strong></div>
                  <div>{label('context.maxInjected')}<strong>{formatChars(resolvedData.context?.maxInjectedChars, label('charsUnit'), locale)}</strong></div>
                </div>
              ) : legacyTab === 'tasks' ? (
                <div className="monitor-totals">
                  <div>
                    {label('tasks.jevStatus')}
                    <strong className="task-status-value" data-status={legacyTaskStatus}>
                      {label('tasks.status.' + legacyTaskStatus)}
                    </strong>
                  </div>
                  <div>
                    {label('tasks.pending')}
                    <strong>{parsedTaskAnalysis ? parsedTaskAnalysis.pending.toLocaleString(locale) : '—'}</strong>
                  </div>
                </div>
              ) : (
                <div className="monitor-totals">
                  <div>{label('calls')}<strong>{legacyCalls}</strong></div>
                  <div>{label('time')}<strong>{formatDuration(legacyTime, label('min'), label('sec'))}</strong></div>
                  <div>{label('uses')}<strong>{legacyUses}</strong></div>
                </div>
              )}

              <div className="monitor-controls">
                <div className="monitor-tabs" role="group" aria-label={label('title')}>
                  {LEGACY_TABS.map(value => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={legacyTab === value}
                      onClick={() => actions.switchLegacyTab(value)}
                    >
                      {value === 'skills' ? 'Skills' : value === 'context' ? label('contextTab') : value === 'tasks' ? label('tasksTab') : label('tools')}
                    </button>
                  ))}
                </div>
                {legacyTab !== 'tasks' && (
                  <input
                    type="search"
                    aria-label={label('search')}
                    placeholder={label('search')}
                    value={localSearch}
                    onChange={event => actions.setLocalSearch(event.target.value)}
                  />
                )}
              </div>

              {legacyTab === 'tasks' ? (
                TaskAnalysisSection({
                  parsed: parsedTaskAnalysis,
                  locale,
                  projectNames,
                  variant: 'legacy',
                })
              ) : legacyTab === 'context' ? (
                ContextView({
                  context: resolvedData.context,
                  projectNames,
                  search: localSearch,
                  sortKey: snapshot.contextSortKey,
                  direction: snapshot.contextSortDir,
                  locale,
                  variant: 'legacy',
                  onSearchChange: actions.setLocalSearch,
                  onSortChange: actions.setContextSort,
                })
              ) : legacyTab === 'skills' ? (
                SkillsView({
                  data: resolvedData,
                  search: localSearch,
                  sortKey: 'count',
                  direction: snapshot.skillSortDir,
                  totalTurns: 0,
                  skillTurns: 0,
                  locale,
                  variant: 'legacy',
                  onSearchChange: actions.setLocalSearch,
                  onSortChange: actions.setSkillSort,
                })
              ) : (
                ToolsView({
                  data: resolvedData,
                  search: localSearch,
                  sortKey: snapshot.toolSortKey === 'failed' ? 'count' : snapshot.toolSortKey,
                  direction: snapshot.toolSortDir,
                  locale,
                  variant: 'legacy',
                  onSearchChange: actions.setLocalSearch,
                  onSortChange: actions.setToolSort,
                })
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

export function mountMonitor(
  pane: Element | DocumentFragment,
  workspace: MonitorWorkspace,
  options?: MonitorOptions,
): MonitorHandle {
  const root = createRoot(pane)
  let visible = false
  let session = 0
  let requestSeq = 0
  let usageWaitSeq = 0
  let activeWaitKey: string | null = null
  let activeWaitIsDetail = false
  let data: CallMonitorData | null | false | undefined
  let listData: CallMonitorData | null = null
  let listDataKey: string | null = null
  let loadedProject = ''
  let loadedDays: MonitorDays = 7
  let loading = false
  let refreshing = false
  let usageWaiting = false
  let usageWaitError = false
  let error = false
  let detailLoading = false
  let detailError = false
  let dashboardTab: DashboardTab = 'overview'
  let originTab: DashboardTab = 'overview'
  let legacyTab: LegacyTab = 'tools'
  let localSearch = ''
  let toolSortKey: DashboardToolSortKey = 'count'
  let toolSortDir: MonitorSortDirection = -1
  let skillSortKey: DashboardSkillSortKey = 'count'
  let skillSortDir: MonitorSortDirection = -1
  let contextSortKey: ContextMonitorSortKey = 'totalChars'
  let contextSortDir: MonitorSortDirection = -1
  let query: MonitorQueryState = createDefaultQuery()
  let searchTimer: ReturnType<typeof setTimeout> | null = null
  let composing = false
  let renderedProjectsSig: string | null = null

  function cancelSearchTimer() {
    clearTimer(searchTimer)
    searchTimer = null
  }

  function cancelUsageWait() {
    usageWaitSeq++
    usageWaiting = false
    usageWaitError = false
    activeWaitKey = null
    activeWaitIsDetail = false
  }

  function resetLocalFilters() {
    localSearch = ''
    toolSortKey = 'count'
    toolSortDir = -1
    skillSortKey = 'count'
    skillSortDir = -1
    contextSortKey = 'totalChars'
    contextSortDir = -1
  }

  function render() {
    if (!visible || data === undefined) {
      renderedProjectsSig = null
      root.render(null)
      return
    }
    renderedProjectsSig = needsProjects(data, legacyTab) ? projectsSignature(workspace) : null
    const snapshot: MonitorSnapshot = {
      data,
      scopeChanged: loadedProject !== query.projectId || loadedDays !== query.days,
      loading,
      refreshing,
      usageWaiting,
      usageWaitError,
      error,
      dashboardTab,
      originTab,
      legacyTab,
      localSearch,
      toolSortKey,
      toolSortDir,
      skillSortKey,
      skillSortDir,
      contextSortKey,
      contextSortDir,
      query: { ...query },
      detailLoading,
      detailError,
    }
    root.render(
      <Monitor
        key={session}
        workspace={workspace}
        snapshot={snapshot}
        actions={actions}
        onBack={options?.onBack}
        onDrawer={options?.onDrawer}
      />,
    )
  }

  function executeUsageWait(
    input: MonitorQuery,
    isDetail: boolean,
    targetKey: string,
  ) {
    const id = session
    const waitSeq = ++usageWaitSeq
    usageWaiting = true
    usageWaitError = false
    activeWaitKey = isDetail ? null : targetKey
    activeWaitIsDetail = isDetail
    const waitInput: MonitorQuery = {
      ...input,
      refresh: false,
      waitForUsage: true,
    }
    void (async () => {
      let result: CallMonitorData | false
      try {
        result = await workspace.callMonitor(waitInput)
      } catch {
        result = false
      }
      if (id !== session || waitSeq !== usageWaitSeq || !visible) return
      if (isDetail && query.taskId !== input.taskId) return
      if (!isDetail && (query.taskId !== null || listQueryKey(query) !== targetKey)) return

      usageWaiting = false
      activeWaitKey = null
      activeWaitIsDetail = false

      if (result === false || !result.dashboard || (isDetail && !result.dashboard.detail)) {
        usageWaitError = true
        render()
        return
      }

      usageWaitError = false
      loadedProject = waitInput.projectId ?? ''
      loadedDays = waitInput.days
      data = result
      if (!isDetail) {
        listData = result
        listDataKey = targetKey
      }
      render()
    })()
  }

  async function executeQuery(
    input: MonitorQuery,
    mode: 'initial' | 'list' | 'detail' | 'refresh',
    targetKey: string,
  ) {
    const id = session
    const seq = ++requestSeq
    const isDetail = mode === 'detail' || Boolean(input.taskId)
    cancelUsageWait()

    loading = true
    refreshing = mode === 'refresh'
    if (isDetail) {
      detailLoading = true
      detailError = false
    } else {
      error = false
      if (mode === 'initial' || (mode === 'refresh' && !(data && data.dashboard))) {
        data = null
      }
    }
    render()

    let result: CallMonitorData | false
    try {
      result = await workspace.callMonitor(input)
    } catch {
      result = false
    }

    if (id !== session || seq !== requestSeq || !visible) return

    if (result) {
      loadedProject = input.projectId ?? ''
      loadedDays = input.days
    }

    loading = false
    refreshing = false
    if (isDetail) {
      detailLoading = false
      if (result === false) {
        detailError = true
        render()
        return
      }
      detailError = false
      data = result
      if (result.dashboard && (mode === 'refresh' || !listData || listDataKey !== targetKey)) {
        listData = result
        listDataKey = targetKey
      }
      if (result.dashboard?.usagePending === true && result.dashboard.detail) {
        executeUsageWait(input, true, targetKey)
      }
      render()
      return
    }

    if (result === false) {
      error = true
      if (!data || !data.dashboard) {
        data = false
      }
      render()
      return
    }
    error = false
    data = result
    if (result.dashboard) {
      listData = result
      listDataKey = targetKey
      if (result.dashboard.usagePending === true) {
        executeUsageWait(input, false, targetKey)
      }
    } else {
      listData = null
      listDataKey = null
    }
    render()
  }

  function flushDraftSearch(): boolean {
    cancelSearchTimer()
    if (query.searchDraft === query.searchCommitted) return false
    query.searchCommitted = query.searchDraft
    query.page = 0
    return true
  }

  function backFromDetail(): boolean {
    if (!visible || !query.taskId) return false
    cancelSearchTimer()
    cancelUsageWait()
    // Cancel any in-flight detail fetch so a late reply cannot reopen or corrupt list state.
    requestSeq++
    loading = false
    refreshing = false
    detailLoading = false
    detailError = false
    error = false
    query.taskId = null
    dashboardTab = originTab

    const currentKey = listQueryKey(query)
    if (listData && listDataKey === currentKey) {
      data = listData
      render()
      return true
    }
    void executeQuery(buildMonitorQuery(query), 'list', currentKey)
    return true
  }

  const actions: MonitorActions = {
    refresh() {
      if (!visible || loading || refreshing) return
      if (data && data.dashboard) {
        if (!query.taskId) flushDraftSearch()
        const key = listQueryKey(query)
        void executeQuery(buildMonitorQuery(query, { taskId: query.taskId, refresh: true }), 'refresh', key)
        return
      }
      const key = listQueryKey(query)
      void executeQuery({ days: query.days, refresh: true }, 'refresh', key)
    },

    switchDashboardTab(next) {
      if (!visible) return
      cancelSearchTimer()
      const leavingDetail = query.taskId !== null
      if (next === dashboardTab && !leavingDetail) return

      dashboardTab = next
      originTab = next
      query.taskId = null
      detailLoading = false
      detailError = false
      error = false
      resetLocalFilters()

      // Clear task-list specific filters when switching views while keeping project & days.
      query.status = ''
      query.searchDraft = ''
      query.searchCommitted = ''
      query.sort = 'time'
      query.direction = -1
      query.page = 0

      const cleanKey = listQueryKey(query)
      if (listData && listDataKey === cleanKey) {
        // Preserve a single in-flight list usage wait only when staying on the same query key.
        if (leavingDetail || activeWaitIsDetail || activeWaitKey !== cleanKey) {
          cancelUsageWait()
        }
        // Cancel any superseded request so it cannot overwrite the clean cached snapshot.
        requestSeq++
        loading = false
        refreshing = false
        data = listData
        render()
        return
      }
      void executeQuery(buildMonitorQuery(query), 'list', cleanKey)
    },

    switchLegacyTab(next) {
      if (!visible || next === legacyTab) return
      legacyTab = next
      localSearch = ''
      toolSortKey = next === 'tools' ? 'count' : toolSortKey
      toolSortDir = -1
      skillSortKey = 'count'
      skillSortDir = -1
      contextSortKey = next === 'context' ? 'totalChars' : contextSortKey
      contextSortDir = -1
      render()
    },

    setDays(days) {
      if (!visible || days === query.days) return
      if (!query.taskId) flushDraftSearch()
      else cancelSearchTimer()
      query.days = days
      query.taskId = null
      query.page = 0
      detailLoading = false
      detailError = false
      const key = listQueryKey(query)
      void executeQuery(buildMonitorQuery(query), 'list', key)
    },

    setProjectId(projectId) {
      if (!visible || projectId === query.projectId) return
      if (!query.taskId) flushDraftSearch()
      else cancelSearchTimer()
      query.projectId = projectId
      query.taskId = null
      query.page = 0
      detailLoading = false
      detailError = false
      const key = listQueryKey(query)
      void executeQuery(buildMonitorQuery(query), 'list', key)
    },

    setStatus(status) {
      if (!visible || status === query.status) return
      flushDraftSearch()
      query.status = status
      query.page = 0
      const key = listQueryKey(query)
      void executeQuery(buildMonitorQuery(query), 'list', key)
    },

    setTaskSearchDraft(value) {
      if (!visible) return
      query.searchDraft = value
      cancelSearchTimer()
      if (composing) {
        render()
        return
      }
      if (value.trim() === '') {
        if (query.searchCommitted.trim() !== '') {
          query.searchCommitted = ''
          query.page = 0
          const key = listQueryKey(query)
          void executeQuery(buildMonitorQuery(query), 'list', key)
          return
        }
        query.searchCommitted = value
        render()
        return
      }
      render()
      searchTimer = scheduleTimer(() => {
        searchTimer = null
        if (!visible || query.taskId || dashboardTab !== 'tasks') return
        if (query.searchDraft.trim() === query.searchCommitted.trim()) {
          query.searchCommitted = query.searchDraft
          return
        }
        query.searchCommitted = query.searchDraft
        query.page = 0
        const key = listQueryKey(query)
        void executeQuery(buildMonitorQuery(query), 'list', key)
      }, SEARCH_DEBOUNCE_MS)
    },

    submitTaskSearch() {
      if (!visible || query.taskId) return
      const changed = flushDraftSearch()
      if (!changed && !error) return
      query.page = 0
      const key = listQueryKey(query)
      void executeQuery(buildMonitorQuery(query), 'list', key)
    },

    setTaskComposition(active, value) {
      composing = active
      if (!active && typeof value === 'string') {
        actions.setTaskSearchDraft(value)
      }
    },

    setTaskSort(key) {
      if (!visible) return
      flushDraftSearch()
      if (query.sort === key) {
        query.direction = query.direction === 1 ? -1 : 1
      } else {
        query.sort = key
        query.direction = -1
      }
      query.page = 0
      const targetKey = listQueryKey(query)
      void executeQuery(buildMonitorQuery(query), 'list', targetKey)
    },

    setTaskPage(nextPage) {
      if (!visible) return
      const safePage = Math.max(0, Math.floor(nextPage))
      flushDraftSearch()
      if (safePage === query.page) return
      query.page = safePage
      const key = listQueryKey(query)
      void executeQuery(buildMonitorQuery(query), 'list', key)
    },

    openTask(taskId) {
      if (!visible || !taskId) return
      cancelSearchTimer()
      // Keep displayed search text aligned with the list snapshot we return to.
      query.searchDraft = query.searchCommitted
      if (!query.taskId) originTab = dashboardTab
      query.taskId = taskId
      const key = listQueryKey(query)
      void executeQuery(buildMonitorQuery(query, { taskId }), 'detail', key)
    },

    backFromDetail() {
      backFromDetail()
    },

    retryDetail() {
      if (!visible || !query.taskId) return
      const key = listQueryKey(query)
      void executeQuery(buildMonitorQuery(query, { taskId: query.taskId, refresh: true }), 'detail', key)
    },

    setLocalSearch(value) {
      if (!visible) return
      localSearch = value
      render()
    },

    setToolSort(key, direction) {
      if (!visible) return
      toolSortKey = key
      toolSortDir = direction
      render()
    },

    setSkillSort(key, direction) {
      if (!visible) return
      skillSortKey = key
      skillSortDir = direction
      render()
    },

    setContextSort(key, direction) {
      if (!visible) return
      contextSortKey = key
      contextSortDir = direction
      render()
    },
  }

  return {
    show(nextVisible) {
      if (nextVisible) {
        if (visible) return
        visible = true
        session++
        cancelSearchTimer()
        cancelUsageWait()
        composing = false
        data = null
        listData = null
        listDataKey = null
        renderedProjectsSig = null
        loading = true
        refreshing = false
        error = false
        detailLoading = false
        detailError = false
        dashboardTab = 'overview'
        originTab = 'overview'
        legacyTab = 'tools'
        resetLocalFilters()
        query = createDefaultQuery()
        const key = listQueryKey(query)
        void executeQuery(buildMonitorQuery(query, { minimal: true }), 'initial', key)
        return
      }
      if (!visible && data === undefined) return
      visible = false
      session++
      requestSeq++
      cancelSearchTimer()
      cancelUsageWait()
      composing = false
      data = undefined
      listData = null
      listDataKey = null
      loading = false
      refreshing = false
      error = false
      detailLoading = false
      detailError = false
      render()
    },
    sync() {
      if (!visible || !needsProjects(data, legacyTab)) return
      if (projectsSignature(workspace) !== renderedProjectsSig) render()
    },
    backFromDetail,
  }
}
