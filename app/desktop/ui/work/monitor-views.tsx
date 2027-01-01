import React from 'react'
import type {
  CallMonitorCallsData,
  CallMonitorContextBlockName,
  CallMonitorContextData,
  MonitorDashboard,
  MonitorDays,
  MonitorHealth,
  MonitorStatus,
  MonitorTask,
  MonitorTaskDetail,
  MonitorTokens,
  MonitorUsage,
  TaskAnalysisData,
  TaskAnalysisItem,
  TaskAnalysisStatus,
} from '../../work/call-monitor-types.ts'
import { t } from '../i18n.ts'
import {
  contextMonitorView,
  formatChars,
  formatDuration,
  monitorView,
} from './algorithms/monitor.ts'
import type {
  ContextMonitorSortKey,
  MonitorSkillSortKey,
  MonitorSortDirection,
  MonitorToolSortKey,
} from './algorithms/monitor.ts'
import {
  MONITOR_STATUS_OPTIONS,
  computeSkillDashboardView,
  computeSuccessRate,
  computeTokenBreakdown,
  computeToolDashboardMetrics,
  computeTrendRangeLabel,
  formatCompactNumber,
  formatHitRate,
  formatInteger,
  formatRelativeOffset,
  formatTaskDuration,
  formatTimelineOffsetMs,
  queueUsagePercent,
  recentTasksSlice,
  resolveCoverageMissingReason,
  resolveMonitorProjectLabel,
  resolveSummaryDurationReason,
  resolveSummaryRateReason,
  resolveTaskDisplayInfo,
  resolveTaskTokenMissingReason,
  resolveTokenCacheReadState,
  resolveTokenHitRateReason,
  resolveUsageMissingReason,
  shortMonitorId,
  sortDashboardTools,
  totalTaskPages,
} from './algorithms/monitor-dashboard.ts'
import type {
  DashboardSkillSortKey,
  DashboardToolSortKey,
  MonitorMissingReason,
  MonitorValueMissingReason,
  TaskSortKey,
} from './algorithms/monitor-dashboard.ts'
import { Sparkline, TokenRing, TrendChart } from './monitor-charts.tsx'
import { MonitorIcon } from './monitor-icons.tsx'
import type { MonitorIconName } from './monitor-icons.tsx'

export type DashboardTab = 'overview' | 'tasks' | 'tools' | 'skills' | 'token' | 'context' | 'health'
export type TaskStatusKey = TaskAnalysisStatus | 'missing'

export const label = (key: string, params?: Record<string, string | number>): string =>
  t('settings.monitor.' + key, params)

const KNOWN_BLOCKS: ReadonlySet<string> = new Set<CallMonitorContextBlockName>([
  'residentMemory',
  'memoryTools',
  'workbenchInstructions',
  'otherTools',
])

const LEGACY_TOOL_COLUMNS: readonly MonitorToolSortKey[] = ['count', 'total', 'average']
const DASHBOARD_TOOL_COLUMNS: readonly DashboardToolSortKey[] = ['count', 'total', 'average', 'failed']
const LEGACY_SKILL_COLUMNS: readonly MonitorSkillSortKey[] = ['count']
const DASHBOARD_SKILL_COLUMNS: readonly DashboardSkillSortKey[] = ['count', 'share']
const CONTEXT_COLUMNS: readonly ContextMonitorSortKey[] = ['count', 'totalChars', 'averageChars', 'maxChars']

export function blockLabel(name: string): string {
  return KNOWN_BLOCKS.has(name) ? label('context.block.' + name) : name
}

export function nextSortDirection(current: MonitorSortDirection): MonitorSortDirection {
  return current === 1 ? -1 : 1
}

const TIMESTAMP_CACHE_LIMIT = 16
const timestampFormatCache = new Map<string, Intl.DateTimeFormat>()
const clockFormatCache = new Map<string, Intl.DateTimeFormat>()

function cachedDateFormatter(
  cache: Map<string, Intl.DateTimeFormat>,
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat | null {
  const key = locale || 'en-US'
  const cached = cache.get(key)
  if (cached) return cached
  if (cache.size >= TIMESTAMP_CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  try {
    const formatter = new Intl.DateTimeFormat(key, options)
    cache.set(key, formatter)
    return formatter
  } catch {
    try {
      const fallback = new Intl.DateTimeFormat('en-US', options)
      cache.set(key, fallback)
      return fallback
    } catch {
      return null
    }
  }
}

export function formatTimestamp(raw: string | undefined, locale: string): string {
  if (!raw) return '—'
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) return '—'
  const formatter = cachedDateFormatter(timestampFormatCache, locale, {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })
  return formatter ? formatter.format(new Date(parsed)) : '—'
}

export function formatClockTime(raw: string, locale: string): string {
  const parsed = raw ? Date.parse(raw) : Number.NaN
  if (!Number.isFinite(parsed)) return '—'
  const formatter = cachedDateFormatter(clockFormatCache, locale, {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
  return formatter ? formatter.format(new Date(parsed)) : '—'
}

function statusTone(status: MonitorStatus): string {
  if (status === 'completed') return 'is-green'
  if (status === 'failed') return 'is-red'
  if (status === 'running') return 'is-blue'
  if (status === 'cancelled') return 'is-muted'
  return 'is-orange'
}

function gapTone(reason: MonitorHealth['gaps'][number]['reason']): string {
  if (reason === 'write-failed') return 'is-red'
  if (reason === 'overflow' || reason === 'close-timeout') return 'is-orange'
  return 'is-muted'
}

function eventTone(event: MonitorTaskDetail['events'][number]): string {
  if (event.kind === 'context' || event.kind === 'child') return 'is-purple'
  if (event.kind === 'wait' || event.kind === 'retry') return 'is-orange'
  if (event.kind === 'tool') return event.status === 'failed' ? 'is-red' : 'is-green'
  if (event.kind === 'finish') return statusTone(event.status ?? 'unknown')
  return 'is-blue'
}

export function StatusBadge({ status }: { readonly status: MonitorStatus }) {
  const tone = statusTone(status)
  return (
    <span className={`mon-status ${tone}`}>
      <i className={`mon-dot ${tone}`} />
      {label('status.' + status)}
    </span>
  )
}

function ToneBadge({ tone, text }: { readonly tone: string; readonly text: string }) {
  return (
    <span className={`mon-status ${tone}`}>
      <i className={`mon-dot ${tone}`} />
      {text}
    </span>
  )
}

function renderSortHeaders<Key extends string>(
  fields: readonly Key[],
  activeKey: Key,
  direction: MonitorSortDirection,
  text: (field: Key) => string,
  onSelect: (field: Key, nextDirection: MonitorSortDirection) => void,
) {
  return fields.map(field => (
    <th key={field} aria-sort={activeKey !== field ? 'none' : direction === 1 ? 'ascending' : 'descending'}>
      <button type="button" onClick={() => onSelect(field, field === activeKey ? nextSortDirection(direction) : -1)}>
        {text(field)}{field === activeKey && (direction === 1 ? ' ↑' : ' ↓')}
      </button>
    </th>
  ))
}

export function SelectFilter({
  ariaLabel,
  value,
  text,
  icon,
  options,
  onChange,
}: {
  readonly ariaLabel: string
  readonly value: string
  readonly text: string
  readonly icon?: MonitorIconName
  readonly options: readonly { readonly value: string; readonly label: string }[]
  readonly onChange: (value: string) => void
}) {
  return (
    <label className="mon-sel">
      {icon && <MonitorIcon name={icon} size={14} />}
      <span>{text}</span>
      <MonitorIcon name="down" size={12} />
      <select aria-label={ariaLabel} value={value} onChange={event => onChange(event.target.value)}>
        {options.map(option => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    </label>
  )
}

function SearchBox({
  placeholder,
  value,
  onChange,
  onCompositionStart,
  onCompositionEnd,
  onKeyDown,
}: {
  readonly placeholder: string
  readonly value: string
  readonly onChange: (value: string) => void
  readonly onCompositionStart?: () => void
  readonly onCompositionEnd?: (value: string) => void
  readonly onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>
}) {
  return (
    <label className="mon-search mon-row">
      <MonitorIcon name="search" size={14} />
      <input
        type="search"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={event => onChange(event.target.value)}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd ? event => onCompositionEnd(event.currentTarget.value) : undefined}
        onKeyDown={onKeyDown}
      />
    </label>
  )
}

function UsageRow({ name, value, title, isReason }: {
  readonly name: string
  readonly value: string
  readonly title?: string
  readonly isReason?: boolean
}) {
  return (
    <div className="mon-bt mon-item">
      <span className="mon-muted">{name}</span>
      <b className={isReason ? 'is-reason' : undefined} title={title}>{value}</b>
    </div>
  )
}

function missingText(reason: MonitorValueMissingReason): string {
  if (reason === 'invalid-denominator') return '—'
  if (reason === 'no-data') return label('reason.noData')
  if (reason === 'unreported') return label('reason.unreported')
  if (reason === 'unlinked') return label('reason.unlinked')
  if (reason === 'unsupported') return label('reason.unsupported')
  if (reason === 'pending') return label('reason.pending')
  return label('unknown')
}

function missingTitle(reason: MonitorValueMissingReason): string {
  if (reason === 'invalid-denominator') return label('reason.invalidDenominator')
  if (reason === 'no-data') return label('reason.detail.noData')
  if (reason === 'unreported') return label('reason.detail.unreported')
  if (reason === 'unlinked') return label('reason.detail.unlinked')
  if (reason === 'unsupported') return label('reason.detail.unsupported')
  if (reason === 'pending') return label('reason.detail.pending')
  return label('reason.detail.unknown')
}

function reasonBadgeTone(reason: MonitorMissingReason): string {
  if (reason === 'pending') return 'is-blue'
  if (reason === 'unreported') return 'is-orange'
  return 'is-muted'
}

function tokenReasonLabels() {
  return {
    noData: label('reason.noData'),
    unreported: label('reason.unreported'),
    pending: label('reason.pending'),
  }
}

function detailUsageEmptyText(reason: MonitorMissingReason): string {
  if (reason === 'pending') return label('detail.usagePending')
  if (reason === 'no-data') return label('detail.usageNoData')
  if (reason === 'unlinked') return label('detail.usageUnlinked')
  if (reason === 'unreported') return label('detail.usageUnreported')
  return label('detail.usageUnknown')
}

function fmtExact(value: number | null | undefined, locale: string, fallback = label('unknown')): string {
  return value === null || value === undefined || !Number.isFinite(value)
    ? fallback
    : formatInteger(value, locale)
}

function tokenCacheReadMeta(
  tokens: MonitorTokens,
  locale: string,
  usagePending: boolean,
): { readonly text: string; readonly title?: string; readonly isReason?: boolean } {
  if (tokens.validRequests > 0) {
    const readVal = tokens.validRead ?? tokens.read
    if (readVal !== null && readVal !== undefined && Number.isFinite(readVal)) {
      return { text: formatInteger(readVal, locale) }
    }
  }
  const state = resolveTokenCacheReadState(tokens, usagePending)
  if ('explicitZero' in state) return { text: formatInteger(state.explicitZero, locale) }
  return {
    text: missingText(state.reason),
    title: missingTitle(state.reason),
    isReason: true,
  }
}

function tokenWriteMeta(
  tokens: MonitorTokens,
  locale: string,
  usagePending: boolean,
): { readonly text: string; readonly title?: string; readonly isReason?: boolean } {
  if (tokens.writeRequests > 0) {
    if (tokens.write !== null && Number.isFinite(tokens.write)) {
      return { text: formatInteger(tokens.write, locale) }
    }
    const reason: MonitorMissingReason = usagePending ? 'pending' : 'unreported'
    return { text: missingText(reason), title: missingTitle(reason), isReason: true }
  }
  if (!Number.isFinite(tokens.requests) || tokens.requests <= 0) {
    const reason: MonitorMissingReason = usagePending ? 'pending' : 'no-data'
    return { text: missingText(reason), title: missingTitle(reason), isReason: true }
  }
  return { text: label('token.notReported'), isReason: true }
}

function fmtDisplayCount(value: number, locale: string): { readonly text: string; readonly exact: string } {
  const exact = formatInteger(value, locale)
  if (Math.abs(value) >= 10_000_000) {
    return { text: formatCompactNumber(value, locale) ?? exact, exact }
  }
  return { text: exact, exact }
}

function SummaryStats({ entries }: {
  readonly entries: readonly (readonly [string, string | number, string?, boolean?])[]
}) {
  return (
    <div className="mon-stats">
      {entries.map(([name, value, exact, isReason]) => (
        <div key={name}>
          <small title={name}>{name}</small>
          <b className={isReason ? 'is-reason' : undefined} title={exact ?? String(value)}>{value}</b>
        </div>
      ))}
    </div>
  )
}

function ringLabels(emptyText?: string) {
  return {
    title: label('token.composition'),
    detailLink: label('overview.details'),
    totalLabel: label('token.total'),
    totalAria: (labelText: string, valueText: string, isPartial: boolean) =>
      label(isPartial ? 'token.totalPartialAria' : 'token.totalAria', { label: labelText, value: valueText }),
    exactValue: (valueText: string) => label('token.exactValue', { value: valueText }),
    cacheRead: label('token.cacheRead'),
    otherKnown: label('token.otherKnown'),
    unknownInput: label('token.unknownInput'),
    unsplitInput: label('token.unsplitInput'),
    output: label('token.output'),
    empty: emptyText ?? label('token.empty'),
  }
}

function taskDurationText(ms: number | null | undefined, compact = false, fallback = label('unknown')): string {
  return formatTaskDuration(ms, label('min'), label('sec'), compact) ?? fallback
}

function formatLegacyDuration(ms: number | null | undefined): string {
  return formatDuration(ms, label('min'), label('sec'))
}

function formatToolDurationText(ms: number | null | undefined, dashboard: boolean, fallback = label('unknown')): string {
  if (!dashboard) return formatLegacyDuration(ms)
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return fallback
  return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : Math.round(ms) + ' ms'
}

export function TaskTable({
  rows,
  mode,
  matched,
  page,
  pageSize,
  statusFilter,
  searchDraft,
  sort,
  direction,
  locale,
  projectNames,
  usagePending,
  scopeHasUsage,
  onOpenTask,
  onViewAll,
  onStatusChange,
  onSearchInput,
  onSearchSubmit,
  onCompositionChange,
  onSortChange,
  onPageChange,
}: {
  readonly rows: readonly MonitorTask[]
  readonly mode: 'recent' | 'list'
  readonly matched: number
  readonly page: number
  readonly pageSize: number
  readonly statusFilter: MonitorStatus | ''
  readonly searchDraft: string
  readonly sort: TaskSortKey
  readonly direction: MonitorSortDirection
  readonly locale: string
  readonly projectNames: ReadonlyMap<string, string>
  readonly usagePending?: boolean
  readonly scopeHasUsage?: boolean
  readonly onOpenTask: (taskId: string) => void
  readonly onViewAll?: () => void
  readonly onStatusChange?: (status: MonitorStatus | '') => void
  readonly onSearchInput?: (value: string) => void
  readonly onSearchSubmit?: () => void
  readonly onCompositionChange?: (composing: boolean, value?: string) => void
  readonly onSortChange?: (key: TaskSortKey) => void
  readonly onPageChange?: (nextPage: number) => void
}) {
  const isRecent = mode === 'recent'
  const visibleRows = isRecent ? recentTasksSlice(rows) : rows
  const totalPages = totalTaskPages(matched, pageSize)
  const safePage = Math.max(0, Math.min(page, totalPages - 1))
  const tokenCell = (task: MonitorTask): { readonly text: string; readonly title?: string; readonly isReason?: boolean } => {
    const compact = formatCompactNumber(task.tokens, locale)
    if (compact !== null) return { text: compact, title: fmtExact(task.tokens, locale) }
    const reason = resolveTaskTokenMissingReason(task, { usagePending, scopeHasUsage })
    return { text: missingText(reason), title: missingTitle(reason), isReason: true }
  }
  const rowDurationCell = (task: MonitorTask): { readonly text: string; readonly title?: string; readonly isReason?: boolean } => {
    const formatted = formatTaskDuration(task.durationMs, label('min'), label('sec'))
    if (formatted !== null) return { text: formatted }
    if (task.status === 'running') return { text: '—', title: label('detail.durationRunning'), isReason: true }
    if (task.status === 'unknown') return { text: label('unknown'), title: missingTitle('unknown'), isReason: true }
    return { text: missingText('unreported'), title: missingTitle('unreported'), isReason: true }
  }
  const sortButton = (field: TaskSortKey, text: string) => (
    <button type="button" onClick={() => onSortChange?.(field)}>
      {text}{sort === field ? (direction === 1 ? ' ↑' : ' ↓') : ''}
    </button>
  )
  const sortAria = (field: TaskSortKey): 'none' | 'ascending' | 'descending' =>
    sort !== field ? 'none' : direction === 1 ? 'ascending' : 'descending'

  return (
    <section className="mon-box">
      <div className="mon-bt mon-head">
        <h2>{isRecent ? label('overview.recentTasks') : label('tasks.listTitle', { count: formatInteger(matched, locale) })}</h2>
        {isRecent ? (
          onViewAll && (
            <button type="button" className="mon-link" onClick={onViewAll}>
              {label('overview.viewAll')}
              <MonitorIcon name="next" size={13} />
            </button>
          )
        ) : (
          <div className="mon-row mon-wrap">
            <SelectFilter
              ariaLabel={label('tasks.statusFilter')}
              value={statusFilter}
              text={statusFilter ? label('status.' + statusFilter) : label('tasks.allStatuses')}
              options={[
                { value: '', label: label('tasks.allStatuses') },
                ...MONITOR_STATUS_OPTIONS.map(option => ({ value: option, label: label('status.' + option) })),
              ]}
              onChange={raw => {
                const valid = MONITOR_STATUS_OPTIONS.find(option => option === raw)
                onStatusChange?.(valid ?? '')
              }}
            />
            <SearchBox
              placeholder={label('tasks.searchPlaceholder')}
              value={searchDraft}
              onChange={value => onSearchInput?.(value)}
              onCompositionStart={() => onCompositionChange?.(true)}
              onCompositionEnd={value => onCompositionChange?.(false, value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  onSearchSubmit?.()
                }
              }}
            />
          </div>
        )}
      </div>
      <div className="mon-table-scroll">
        <table className="mon-table mon-tasks-table">
          <thead>
            <tr>
              <th className="mon-col-task" aria-sort={isRecent ? undefined : sortAria('time')}>
                {isRecent ? label('tasks.colName') : sortButton('time', label('tasks.colNameTime'))}
              </th>
              <th className="mon-col-status">{label('tasks.colStatus')}</th>
              <th className="mon-col-dur" aria-sort={isRecent ? undefined : sortAria('duration')}>
                {isRecent ? label('tasks.colDuration') : sortButton('duration', label('tasks.colDuration'))}
              </th>
              <th className="mon-col-tools mon-xs" aria-sort={isRecent ? undefined : sortAria('tools')}>
                {isRecent ? label('tasks.colToolsLong') : sortButton('tools', label('tasks.colTools'))}
              </th>
              <th className="mon-col-tokens mon-xs" aria-sort={isRecent ? undefined : sortAria('tokens')}>
                {isRecent ? 'Token' : sortButton('tokens', 'Token')}
              </th>
              <th className="mon-col-arrow" aria-hidden="true" />
            </tr>
          </thead>
          <tbody>
            {visibleRows.map(task => {
              const dur = rowDurationCell(task)
              const tok = tokenCell(task)
              const timeText = formatTimestamp(task.startedAt || task.updatedAt, locale)
              const display = resolveTaskDisplayInfo({
                taskId: task.taskId,
                title: task.title,
                timestamp: timeText,
                fallbackLabel: label('taskName.generic'),
                includeShortIdInTooltip: true,
              })
              return (
                <tr key={task.taskId} className="mon-click" onClick={() => onOpenTask(task.taskId)}>
                  <td>
                    <button
                      type="button"
                      className="mon-task-btn"
                      title={display.tooltip}
                      onClick={event => {
                        event.stopPropagation()
                        onOpenTask(task.taskId)
                      }}
                    >
                      {display.title}
                    </button>
                    <small>
                      {resolveMonitorProjectLabel(projectNames, task.projectId)} · {timeText}
                      {task.gap && <span className="mon-gap-flag"> · {label('tasks.hasGap')}</span>}
                    </small>
                  </td>
                  <td className="mon-col-status"><StatusBadge status={task.status} /></td>
                  <td className={dur.isReason ? 'is-reason' : undefined} title={dur.title}>{dur.text}</td>
                  <td className="mon-xs" title={formatInteger(task.tools, locale)}>{formatCompactNumber(task.tools, locale) ?? '0'}</td>
                  <td className={tok.isReason ? 'mon-xs is-reason' : 'mon-xs'} title={tok.title}>{tok.text}</td>
                  <td className="mon-arrow"><MonitorIcon name="next" size={14} /></td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {visibleRows.length === 0 && <div className="mon-empty" role="status">{label('tasks.listEmpty')}</div>}
      {!isRecent && matched > pageSize && (
        <div className="mon-bt mon-page">
          <span>{label('tasks.pageIndicator', { page: safePage + 1, total: totalPages })}</span>
          <div className="mon-row">
            <button
              type="button"
              className="mon-outline"
              aria-label={label('tasks.prevPage')}
              disabled={safePage <= 0}
              onClick={() => onPageChange?.(Math.max(0, safePage - 1))}
            >
              <MonitorIcon name="back" size={14} />
            </button>
            <button
              type="button"
              className="mon-outline"
              aria-label={label('tasks.nextPage')}
              disabled={safePage + 1 >= totalPages}
              onClick={() => onPageChange?.(Math.min(totalPages - 1, safePage + 1))}
            >
              <MonitorIcon name="next" size={14} />
            </button>
          </div>
        </div>
      )}
    </section>
  )
}

export function OverviewView({
  dashboard,
  days,
  locale,
  projectNames,
  usagePending = false,
  usageWaiting = false,
  onNavigate,
  onOpenTask,
}: {
  readonly dashboard: MonitorDashboard
  readonly days: MonitorDays
  readonly locale: string
  readonly projectNames: ReadonlyMap<string, string>
  readonly usagePending?: boolean
  readonly usageWaiting?: boolean
  readonly onNavigate: (tab: DashboardTab) => void
  readonly onOpenTask: (taskId: string) => void
}) {
  const { summary, trend, usage, health, recent } = dashboard
  const success = computeSuccessRate(summary.completed, summary.failed)
  const successReason = success.label === null
    ? resolveSummaryRateReason(summary.completed, summary.failed, summary.total)
    : null
  const medianFormatted = formatTaskDuration(summary.medianMs, label('min'), label('sec'))
  const p95Formatted = formatTaskDuration(summary.p95Ms, label('min'), label('sec'), true)
  const durationReason = resolveSummaryDurationReason(summary.completed, summary.failed, summary.total)
  const durationFallback = missingText(durationReason)
  const hitRate = usage ? formatHitRate(usage.validRead ?? usage.read, usage.validInput) : null
  const hitRateReason = hitRate === null ? resolveTokenHitRateReason(usage, usagePending) : null
  const scopeHasUsage = usage !== null && usage.requests > 0
  const range = computeTrendRangeLabel(trend)
  const rangeText = range
    ? days === 0
      ? label('overview.rangeAll', { start: range.start, end: range.end })
      : label('overview.rangeDays', { start: range.start, end: range.end })
    : days === 0
      ? label('days.0')
      : label('days.' + days)

  const totalDisplay = fmtDisplayCount(summary.total, locale)
  const failedDisplay = fmtDisplayCount(summary.failed, locale)
  const completedDisplay = fmtDisplayCount(summary.completed, locale)
  const cards: readonly {
    readonly id: string
    readonly title: string
    readonly value: string
    readonly exact?: string
    readonly isReason?: boolean
    readonly sub: string
    readonly color: string
    readonly icon: MonitorIconName
    readonly dest: DashboardTab
    readonly values: readonly (number | null)[]
  }[] = [
    {
      id: 'total',
      title: label('overview.cardTotal'),
      value: totalDisplay.text,
      exact: totalDisplay.exact,
      sub: label('overview.cardFailedSub', { count: failedDisplay.text }),
      color: 'var(--mon-b)',
      icon: 'tasks',
      dest: 'tasks',
      values: trend.map(point => point.total),
    },
    {
      id: 'success',
      title: label('overview.cardSuccessRate'),
      value: success.label ?? (successReason ? missingText(successReason) : label('unknown')),
      exact: successReason === 'invalid-denominator'
        ? label('overview.noFinishedTasks')
        : successReason
          ? missingTitle(successReason)
          : undefined,
      isReason: successReason !== null,
      sub: label('overview.cardCompletedSub', { count: completedDisplay.text }),
      color: 'var(--mon-g)',
      icon: 'check',
      dest: 'tasks',
      values: trend.map(point => point.completed + point.failed > 0 ? (100 * point.completed) / (point.completed + point.failed) : null),
    },
    {
      id: 'median',
      title: label('overview.cardMedianMs'),
      value: medianFormatted ?? durationFallback,
      exact: medianFormatted === null
        ? durationReason === 'invalid-denominator'
          ? label('overview.noFinishedTasks')
          : missingTitle(durationReason)
        : undefined,
      isReason: medianFormatted === null,
      sub: label('overview.cardP95Sub', { value: p95Formatted ?? durationFallback }),
      color: 'var(--mon-p)',
      icon: 'clock',
      dest: 'tasks',
      values: trend.map(point => point.medianMs),
    },
    {
      id: 'hit',
      title: label('overview.cardHitRate'),
      value: hitRate ?? (hitRateReason ? missingText(hitRateReason) : label('unknown')),
      exact: hitRateReason ? missingTitle(hitRateReason) : undefined,
      isReason: hitRateReason !== null,
      sub: usage
        ? usage.requests === 0
          ? usagePending
            ? label('overview.cardUsagePending')
            : label('overview.cardNoUsage')
          : label('overview.cardRequestsSub', {
              valid: fmtDisplayCount(usage.validRequests, locale).text,
              total: fmtDisplayCount(usage.requests, locale).text,
            })
        : usagePending
          ? label('overview.cardUsagePending')
          : label('overview.cardNoUsage'),
      color: 'var(--mon-o)',
      icon: 'cache',
      dest: 'token',
      values: trend.map(point => point.hitRate === null ? null : point.hitRate * 100),
    },
  ]

  const hasTaskGaps = health.affectedTasks > 0
  const hasAnyGaps = hasTaskGaps || health.gapCount > 0
  const ringEmptyText = usagePending
    ? label(usageWaiting ? 'usage.updating' : 'usage.stillPending')
    : label('token.empty')

  return (
    <div className="mon-view">
      <div className="mon-cards">
        {cards.map(card => (
          <button key={card.id} type="button" className="mon-box mon-card" onClick={() => onNavigate(card.dest)}>
            <div className="mon-row mon-cap">
              <MonitorIcon name={card.icon} size={15} color={card.color} />
              <span title={card.title}>{card.title}</span>
            </div>
            <div className={card.isReason ? 'mon-big is-reason' : 'mon-big'} title={card.exact ?? card.value}>{card.value}</div>
            <div className="mon-bt mon-trend">
              <span title={card.sub}>{card.sub}</span>
              <Sparkline values={card.values} color={card.color} id={card.id} />
            </div>
          </button>
        ))}
      </div>
      <div className="mon-charts">
        <section className="mon-box mon-pad mon-chart-card">
          <div className="mon-bt mon-wrap mon-card-head">
            <h2>{label('overview.trendTitle')}</h2>
            <div className="mon-row mon-legend">
              <span className="mon-key"><i className="mon-dot is-blue" />{label('overview.trendTotal')}</span>
              <span className="mon-key"><i className="mon-dot is-orange" />{label('overview.trendFailed')}</span>
            </div>
          </div>
          <TrendChart
            trend={trend}
            locale={locale}
            label={{
              aria: label('overview.trendAria'),
              total: label('overview.trendTotal'),
              failed: label('overview.trendFailed'),
            }}
            formatTip={(shortDate, total, failed) => label('overview.trendTip', { date: shortDate, total, failed })}
            emptyText={label('overview.trendEmpty')}
          />
        </section>
        <TokenRing
          tokens={usage}
          locale={locale}
          unknownText={label('unknown')}
          usagePending={usagePending}
          reasonLabels={tokenReasonLabels()}
          partial={usage?.partial}
          partialLabel={label('token.partialBadge')}
          showLink={true}
          onOpenToken={() => onNavigate('token')}
          labels={ringLabels(ringEmptyText)}
        />
      </div>
      <TaskTable
        rows={recent}
        mode="recent"
        matched={recent.length}
        page={0}
        pageSize={4}
        statusFilter=""
        searchDraft=""
        sort="time"
        direction={-1}
        locale={locale}
        projectNames={projectNames}
        usagePending={usagePending}
        scopeHasUsage={scopeHasUsage}
        onOpenTask={onOpenTask}
        onViewAll={() => onNavigate('tasks')}
      />
      <div className="mon-bt mon-foot">
        <button type="button" onClick={() => onNavigate('health')}>
          <i className={`mon-dot ${hasAnyGaps ? 'is-orange' : 'is-green'}`} />
          <span>
            {hasTaskGaps
              ? label('overview.healthGaps', { count: formatInteger(health.affectedTasks, locale) })
              : hasAnyGaps
                ? label('overview.healthGapEvents', { count: formatInteger(health.gapCount, locale) })
                : label('overview.healthClean')}
          </span>
          <MonitorIcon name="next" size={12} />
        </button>
        <span>{rangeText}</span>
      </div>
    </div>
  )
}

export function TaskAnalysisSection({
  parsed,
  locale,
  projectNames,
  variant,
}: {
  readonly parsed: TaskAnalysisData | undefined
  readonly locale: string
  readonly projectNames: ReadonlyMap<string, string>
  readonly variant: 'legacy' | 'embedded'
}) {
  const statusKey: TaskStatusKey = parsed ? parsed.status : 'missing'
  const ready = parsed?.status === 'ready'
  const pending = parsed ? parsed.pending : null
  const fallbackLabel = label('taskName.generic')
  const rows = ready && parsed
    ? parsed.tasks.map(item => {
        const timeText = formatTimestamp(item.updatedAt, locale)
        return {
          ...item,
          display: resolveTaskDisplayInfo({
            taskId: item.taskId,
            title: item.title,
            timestamp: timeText,
            fallbackLabel,
            includeShortIdInTooltip: true,
          }),
          projectName: resolveMonitorProjectLabel(projectNames, item.projectId),
          relationLabel: label('tasks.relation.' + item.relation),
          timeText,
          updatedMs: item.updatedAt && Number.isFinite(Date.parse(item.updatedAt)) ? Date.parse(item.updatedAt) : null,
        }
      })
    : []
  const hasAnyReadableTitle = rows.some(row => row.display.hasReadableTitle)

  const content = (
    <>
      {!ready ? (
        <section className="task-status-banner" data-status={statusKey} role="status">
          <h3>{label(`tasks.banner.${statusKey}.title`)}</h3>
          <p>{label(`tasks.banner.${statusKey}.body`)}</p>
        </section>
      ) : (
        <>
          <div className={variant === 'embedded' ? 'mon-table-scroll' : 'monitor-table-wrap'}>
            <table className={hasAnyReadableTitle ? (variant === 'embedded' ? 'mon-table is-tasks has-titles' : 'is-tasks has-titles') : (variant === 'embedded' ? 'mon-table is-tasks' : 'is-tasks')}>
              <thead>
                <tr>
                  <th>{label('tasks.project')}</th>
                  <th>{label(hasAnyReadableTitle ? 'tasks.colName' : 'tasks.taskId')}</th>
                  <th>{label('tasks.relation')}</th>
                  <th>{label('tasks.turns')}</th>
                  <th>{label('tasks.updatedAt')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => (
                  <tr key={`${row.taskId}:${row.projectId}:${index}`}>
                    <td title={row.projectId || undefined}>{row.projectName}</td>
                    {hasAnyReadableTitle ? (
                      <td className="task-name-cell">
                        <span className="mon-jev-task-title" title={row.display.tooltip}>{row.display.title}</span>
                      </td>
                    ) : (
                      <td className="task-id-cell" title={row.taskId !== row.display.shortId ? row.taskId : undefined}>
                        {row.display.shortId}
                      </td>
                    )}
                    <td><span className="task-relation-badge" data-relation={row.relation}>{row.relationLabel}</span></td>
                    <td>{formatInteger(row.turns, locale)}</td>
                    <td title={row.updatedMs !== null ? row.updatedAt : undefined}>{row.timeText}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!rows.length && <p className={variant === 'embedded' ? 'mon-empty' : 'monitor-empty'} role="status">{label('tasks.empty')}</p>}
        </>
      )}
      <p className={variant === 'embedded' ? 'mon-note' : 'monitor-note'}>{label('tasks.note')}</p>
    </>
  )

  if (variant === 'legacy') {
    return <div className="monitor-tasks">{content}</div>
  }

  return (
    <section className="mon-box">
      <div className="mon-bt mon-head mon-wrap">
        <div className="mon-row">
          <h2>{label('tasks.jevSectionTitle')}</h2>
          <ToneBadge
            tone={statusKey === 'ready' ? 'is-green' : statusKey === 'unavailable' ? 'is-red' : statusKey === 'missing' ? 'is-muted' : 'is-orange'}
            text={label('tasks.status.' + statusKey)}
          />
        </div>
        <small>
          {label('tasks.pending')}: {pending === null ? '—' : formatInteger(pending, locale)}
        </small>
      </div>
      <div className="mon-jev-body">{content}</div>
    </section>
  )
}

export function TasksDashboardView({
  dashboard,
  taskAnalysis,
  statusFilter,
  searchDraft,
  sort,
  direction,
  locale,
  projectNames,
  usagePending,
  scopeHasUsage,
  onOpenTask,
  onStatusChange,
  onSearchInput,
  onSearchSubmit,
  onCompositionChange,
  onSortChange,
  onPageChange,
}: {
  readonly dashboard: MonitorDashboard
  readonly taskAnalysis: TaskAnalysisData | undefined
  readonly statusFilter: MonitorStatus | ''
  readonly searchDraft: string
  readonly sort: TaskSortKey
  readonly direction: MonitorSortDirection
  readonly locale: string
  readonly projectNames: ReadonlyMap<string, string>
  readonly usagePending?: boolean
  readonly scopeHasUsage?: boolean
  readonly onOpenTask: (taskId: string) => void
  readonly onStatusChange: (status: MonitorStatus | '') => void
  readonly onSearchInput: (value: string) => void
  readonly onSearchSubmit: () => void
  readonly onCompositionChange: (composing: boolean, value?: string) => void
  readonly onSortChange: (key: TaskSortKey) => void
  readonly onPageChange: (nextPage: number) => void
}) {
  const { summary, tasks, matched, page, pageSize } = dashboard
  const completed = fmtDisplayCount(summary.completed, locale)
  const failed = fmtDisplayCount(summary.failed, locale)
  const retried = summary.retried === null ? null : fmtDisplayCount(summary.retried, locale)
  const verified = summary.verified === null ? null : fmtDisplayCount(summary.verified, locale)
  return (
    <div className="mon-view">
      <section className="mon-box mon-pad">
        <h2>{label('tasks.executionTitle')}</h2>
        <SummaryStats entries={[
          [label('status.completed'), completed.text, completed.exact],
          [label('status.failed'), failed.text, failed.exact],
          [label('tasks.retried'), retried ? retried.text : label('unknown'), retried ? retried.exact : missingTitle('unknown'), retried === null],
          [label('tasks.verified'), verified ? verified.text : missingText('unsupported'), verified ? verified.exact : missingTitle('unsupported'), verified === null],
        ]} />
        <small className="mon-muted">{label('tasks.executionNote')}</small>
      </section>
      <TaskTable
        rows={tasks}
        mode="list"
        matched={matched}
        page={page}
        pageSize={pageSize}
        statusFilter={statusFilter}
        searchDraft={searchDraft}
        sort={sort}
        direction={direction}
        locale={locale}
        projectNames={projectNames}
        usagePending={usagePending}
        scopeHasUsage={scopeHasUsage}
        onOpenTask={onOpenTask}
        onStatusChange={onStatusChange}
        onSearchInput={onSearchInput}
        onSearchSubmit={onSearchSubmit}
        onCompositionChange={onCompositionChange}
        onSortChange={onSortChange}
        onPageChange={onPageChange}
      />
      <TaskAnalysisSection
        parsed={taskAnalysis}
        locale={locale}
        projectNames={projectNames}
        variant="embedded"
      />
    </div>
  )
}

export function ToolsView({
  data,
  search,
  sortKey,
  direction,
  locale,
  variant,
  onSearchChange,
  onSortChange,
}: {
  readonly data: CallMonitorCallsData
  readonly search: string
  readonly sortKey: DashboardToolSortKey
  readonly direction: MonitorSortDirection
  readonly locale: string
  readonly variant: 'legacy' | 'dashboard'
  readonly onSearchChange: (value: string) => void
  readonly onSortChange: (key: DashboardToolSortKey, nextDirection: MonitorSortDirection) => void
}) {
  if (variant === 'legacy') {
    const legacyKey: MonitorToolSortKey = sortKey === 'failed' ? 'count' : sortKey
    const toolView = monitorView(data, false, search, legacyKey, direction)
    return (
      <>
        <div className="monitor-table-wrap">
          <table>
            <thead>
              <tr>
                <th>{label('tool')}</th>
                {renderSortHeaders(
                  LEGACY_TOOL_COLUMNS,
                  legacyKey,
                  direction,
                  label,
                  (field, dir) => onSortChange(field, dir),
                )}
              </tr>
            </thead>
            <tbody>
              {toolView.rows.map(row => (
                <tr key={row.name}>
                  <td>{row.name}<i style={{ width: row.width }} /></td>
                  <td>{row.count}</td>
                  <td>{formatLegacyDuration(row.total)}</td>
                  <td>{formatLegacyDuration(row.average)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!toolView.rows.length && <p className="monitor-empty" role="status">{label('empty')}</p>}
        <p className="monitor-note">{label('toolNote')}</p>
      </>
    )
  }

  const metrics = computeToolDashboardMetrics(data.tools)
  const rows = sortDashboardTools(data.tools, search, sortKey, direction)
  const callsDisplay = fmtDisplayCount(metrics.calls, locale)
  const failedDisplay = metrics.failedTotal === null ? null : fmtDisplayCount(metrics.failedTotal, locale)
  const toolMissingReason: MonitorMissingReason = data.tools.length === 0 ? 'no-data' : 'unreported'
  const toolMissingText = missingText(toolMissingReason)
  const toolMissingTitle = missingTitle(toolMissingReason)

  return (
    <div className="mon-view">
      <section className="mon-box mon-pad">
        <h2>{label('toolsView.title')}</h2>
        <SummaryStats entries={[
          [label('toolsView.calls'), callsDisplay.text, callsDisplay.exact],
          [
            label('total'),
            formatToolDurationText(metrics.totalMs, true, toolMissingText),
            metrics.totalMs === null ? toolMissingTitle : undefined,
            metrics.totalMs === null,
          ],
          [
            label('average'),
            metrics.averageMs === null ? toolMissingText : `${formatInteger(metrics.averageMs, locale)} ms`,
            metrics.averageMs === null ? toolMissingTitle : undefined,
            metrics.averageMs === null,
          ],
          [
            label('toolsView.failed'),
            failedDisplay ? failedDisplay.text : missingText('unreported'),
            failedDisplay ? failedDisplay.exact : missingTitle('unreported'),
            failedDisplay === null,
          ],
        ]} />
      </section>
      <section className="mon-box">
        <div className="mon-bt mon-head mon-wrap">
          <h2>{label('toolsView.rankingTitle')}</h2>
          <SearchBox placeholder={label('toolsView.searchPlaceholder')} value={search} onChange={onSearchChange} />
        </div>
        <div className="mon-table-scroll">
          <table className="mon-table mon-rank-table">
            <thead>
              <tr>
                <th className="mon-col-rank-name">{label('toolsView.colName')}</th>
                {renderSortHeaders(
                  DASHBOARD_TOOL_COLUMNS,
                  sortKey,
                  direction,
                  field => field === 'failed' ? label('toolsView.failedCol') : field === 'average' ? label('toolsView.avgCol') : label(field),
                  onSortChange,
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map(row => {
                const rowMissingReason: MonitorMissingReason = row.count === 0 ? 'no-data' : 'unreported'
                const rowMissingText = missingText(rowMissingReason)
                const rowMissingTitle = missingTitle(rowMissingReason)
                return (
                  <tr key={row.name}>
                    <td>
                      <b className="mon-mono">{row.name}</b>
                      <div className="mon-bar"><i className="is-blue" style={{ width: row.width }} /></div>
                    </td>
                    <td title={formatInteger(row.count, locale)}>{fmtDisplayCount(row.count, locale).text}</td>
                    <td className={row.total === null ? 'is-reason' : undefined} title={row.total === null ? rowMissingTitle : undefined}>
                      {formatToolDurationText(row.total, true, rowMissingText)}
                    </td>
                    <td className={row.average === null ? 'is-reason' : undefined} title={row.average === null ? rowMissingTitle : undefined}>
                      {formatToolDurationText(row.average, true, rowMissingText)}
                    </td>
                    <td
                      className={row.failedValue === null ? 'is-reason' : row.failedValue > 0 ? 'mon-text-danger' : undefined}
                      title={row.failedValue === null ? rowMissingTitle : formatInteger(row.failedValue, locale)}
                    >
                      {row.failedValue === null ? rowMissingText : fmtDisplayCount(row.failedValue, locale).text}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        {!rows.length && <div className="mon-empty" role="status">{label('empty')}</div>}
        <div className="mon-note">{label('toolsView.note')}</div>
      </section>
    </div>
  )
}

export function SkillsView({
  data,
  search,
  sortKey,
  direction,
  totalTurns,
  skillTurns,
  locale,
  variant,
  onSearchChange,
  onSortChange,
}: {
  readonly data: CallMonitorCallsData
  readonly search: string
  readonly sortKey: DashboardSkillSortKey
  readonly direction: MonitorSortDirection
  readonly totalTurns: number
  readonly skillTurns: number
  readonly locale: string
  readonly variant: 'legacy' | 'dashboard'
  readonly onSearchChange: (value: string) => void
  readonly onSortChange: (key: DashboardSkillSortKey, nextDirection: MonitorSortDirection) => void
}) {
  if (variant === 'legacy') {
    const skillView = monitorView(data, true, search, 'count', direction)
    return (
      <>
        <div className="monitor-table-wrap">
          <table className="is-skills">
            <thead>
              <tr>
                <th>{label('skill')}</th>
                {renderSortHeaders(
                  LEGACY_SKILL_COLUMNS,
                  'count',
                  direction,
                  label,
                  (field, dir) => onSortChange(field, dir),
                )}
              </tr>
            </thead>
            <tbody>
              {skillView.rows.map(row => (
                <tr key={row.name}>
                  <td>{row.name}<i style={{ width: row.width }} /></td>
                  <td>{row.count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!skillView.rows.length && <p className="monitor-empty" role="status">{label('empty')}</p>}
        <p className="monitor-note">{label('skillNote')}</p>
      </>
    )
  }

  const skillView = computeSkillDashboardView(data.skills, totalTurns, search, sortKey, direction)
  const kindsDisplay = fmtDisplayCount(skillView.kinds, locale)
  const usesDisplay = fmtDisplayCount(skillView.totalUses, locale)
  const skillTurnsDisplay = fmtDisplayCount(skillTurns, locale)
  const allTurnsDisplay = fmtDisplayCount(totalTurns, locale)
  return (
    <div className="mon-view">
      <section className="mon-box mon-pad">
        <h2>{label('skillsView.title')}</h2>
        <SummaryStats entries={[
          [label('skillsView.kinds'), kindsDisplay.text, kindsDisplay.exact],
          [label('skillsView.uses'), usesDisplay.text, usesDisplay.exact],
          [label('skillsView.involvedTurns'), skillTurnsDisplay.text, skillTurnsDisplay.exact],
          [label('skillsView.allTurns'), allTurnsDisplay.text, allTurnsDisplay.exact],
        ]} />
      </section>
      <section className="mon-box">
        <div className="mon-bt mon-head mon-wrap">
          <h2>{label('skillsView.rankingTitle')}</h2>
          <SearchBox placeholder={label('skillsView.searchPlaceholder')} value={search} onChange={onSearchChange} />
        </div>
        <div className="mon-table-scroll">
          <table className="mon-table mon-skills-table">
            <thead>
              <tr>
                <th className="mon-col-skill-name">{label('toolsView.colName')}</th>
                {renderSortHeaders(
                  DASHBOARD_SKILL_COLUMNS,
                  sortKey,
                  direction,
                  field => field === 'count' ? label('skillsView.turnsCol') : label('skillsView.shareCol'),
                  onSortChange,
                )}
              </tr>
            </thead>
            <tbody>
              {skillView.rows.map(row => (
                <tr key={row.name}>
                  <td>
                    <b className="mon-mono">{row.name}</b>
                    <div className="mon-bar"><i className="is-green" style={{ width: row.width }} /></div>
                  </td>
                  <td title={formatInteger(row.count, locale)}>{fmtDisplayCount(row.count, locale).text}</td>
                  <td
                    className={row.share === null ? 'is-reason' : undefined}
                    title={row.share === null ? missingTitle(row.count === 0 && totalTurns === 0 ? 'no-data' : 'invalid-denominator') : undefined}
                  >
                    {row.share === null ? missingText(row.count === 0 && totalTurns === 0 ? 'no-data' : 'invalid-denominator') : `${row.share.toFixed(1)}%`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!skillView.rows.length && <div className="mon-empty" role="status">{label('empty')}</div>}
        <div className="mon-note">{label('skillNote')}</div>
      </section>
    </div>
  )
}

export function ContextView({
  context,
  projectNames,
  search,
  sortKey,
  direction,
  locale,
  variant,
  onSearchChange,
  onSortChange,
}: {
  readonly context: CallMonitorContextData | undefined
  readonly projectNames: ReadonlyMap<string, string>
  readonly search: string
  readonly sortKey: ContextMonitorSortKey
  readonly direction: MonitorSortDirection
  readonly locale: string
  readonly variant: 'legacy' | 'dashboard'
  readonly onSearchChange: (value: string) => void
  readonly onSortChange: (key: ContextMonitorSortKey, nextDirection: MonitorSortDirection) => void
}) {
  const chars = (value: number | null | undefined) => formatChars(value, label('charsUnit'), locale)
  const charsShort = (value: number | null | undefined, reason: MonitorMissingReason) =>
    formatCompactNumber(value, locale) ?? missingText(reason)
  const contextView = contextMonitorView({
    ...context,
    blocks: Array.isArray(context?.blocks)
      ? context.blocks.map(block => ({ ...block, label: blockLabel(block.name) }))
      : [],
  }, projectNames, search, sortKey, direction)

  const blocksSection = (
    <div className={variant === 'dashboard' ? 'mon-table-scroll' : 'monitor-table-wrap'}>
      <table className={variant === 'dashboard' ? 'mon-table mon-rank-table' : 'is-context'}>
        <thead>
          <tr>
            <th className={variant === 'dashboard' ? 'mon-col-rank-name' : undefined}>
              {label('context.block')}
            </th>
            {renderSortHeaders(
              CONTEXT_COLUMNS,
              sortKey,
              direction,
              field => variant === 'dashboard'
                ? label('context.short.' + field)
                : label('context.' + field),
              onSortChange,
            )}
          </tr>
        </thead>
        <tbody>
          {contextView.blocks.map(row => (
            <tr key={row.name}>
              <td>
                {variant === 'dashboard' ? (
                  <>
                    <b>{blockLabel(row.name)}</b>
                    <div className="mon-bar"><i className="is-purple" style={{ width: row.width }} /></div>
                  </>
                ) : (
                  <>
                    {blockLabel(row.name)}
                    <i style={{ width: row.width }} />
                  </>
                )}
              </td>
              <td>{formatInteger(row.count, locale)}</td>
              <td>{variant === 'dashboard' ? formatChars(row.totalChars, '', locale) : chars(row.totalChars)}</td>
              <td
                className={variant === 'dashboard' && row.averageChars === null ? 'is-reason' : undefined}
                title={variant === 'dashboard' && row.averageChars === null ? missingTitle(row.count === 0 ? 'no-data' : 'unreported') : undefined}
              >
                {variant === 'dashboard'
                  ? (row.averageChars === null ? missingText(row.count === 0 ? 'no-data' : 'unreported') : formatChars(row.averageChars, '', locale))
                  : chars(row.averageChars)}
              </td>
              <td>{variant === 'dashboard' ? formatChars(row.maxChars, '', locale) : chars(row.maxChars)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )

  if (variant === 'legacy') {
    return (
      <div className="monitor-context">
        <section className="monitor-section">
          <h3>{label('context.projectsTitle')}</h3>
          {contextView.projects.length ? (
            <ul className="context-projects">
              {contextView.projects.map(project => (
                <li key={project.projectId || project.name} className="context-project">
                  <div className="context-project-head">
                    <strong title={project.projectId}>{project.name}</strong>
                    <div className="context-project-meta">
                      {project.overBudget && (
                        <span className="context-warn-badge">
                          {label(project.truncated ? 'context.truncated' : 'context.overBudget')}
                        </span>
                      )}
                      <span className="context-budget-text">
                        {label('context.budgetUsage', { used: chars(project.residentChars), budget: chars(project.budgetChars) })}
                      </span>
                      <span className="context-ratio" data-warn={String(project.overBudget)}>{project.ratio}%</span>
                    </div>
                  </div>
                  <div
                    className="context-bar"
                    role="progressbar"
                    aria-label={project.name}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={project.ratio}
                  >
                    <span
                      className="context-bar-fill"
                      data-warn={String(project.overBudget)}
                      style={{ width: project.ratio + '%' }}
                    />
                  </div>
                  <div className="context-zones">
                    <span data-zone="preferences">
                      {label('context.zonePreferences', { count: project.zones.preferences.count, chars: chars(project.zones.preferences.chars) })}
                    </span>
                    <span data-zone="pitfalls">
                      {label('context.zonePitfalls', { count: project.zones.pitfalls.count, chars: chars(project.zones.pitfalls.chars) })}
                    </span>
                    <span data-zone="workflows">
                      {label('context.zoneWorkflows', { count: project.zones.workflows.count, chars: chars(project.zones.workflows.chars) })}
                    </span>
                    <span data-zone="episodes">
                      {label('context.zoneEpisodes', { count: project.zones.episodes.count })}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="monitor-empty" role="status">{label('context.projectsEmpty')}</p>
          )}
        </section>
        <section className="monitor-section">
          <h3>{label('context.blocksTitle')}</h3>
          {blocksSection}
          {!contextView.blocks.length && <p className="monitor-empty" role="status">{label('empty')}</p>}
        </section>
        <p className="monitor-note">{label('context.note')}</p>
      </div>
    )
  }

  const injectedTurnsDisplay = fmtDisplayCount(contextView.injectedTurns, locale)
  const avgMissingReason: MonitorMissingReason = contextView.injectedTurns === 0 ? 'no-data' : 'unreported'
  const totalInjectedReason: MonitorMissingReason = !context ? 'no-data' : 'unreported'
  const avgInjectedExact = contextView.averageInjectedChars === null ? missingTitle(avgMissingReason) : formatChars(contextView.averageInjectedChars, '', locale)
  const maxInjectedExact = formatChars(contextView.maxInjectedChars, '', locale)
  return (
    <div className="mon-view">
      <section className="mon-box mon-pad">
        <h2>{label('context.dashboardTitle')}</h2>
        <SummaryStats entries={[
          [label('context.count'), injectedTurnsDisplay.text, injectedTurnsDisplay.exact],
          [label('context.short.totalInjected'), charsShort(contextView.totalInjectedChars, totalInjectedReason), formatChars(contextView.totalInjectedChars, '', locale)],
          [
            label('context.short.averageInjected'),
            contextView.averageInjectedChars === null ? missingText(avgMissingReason) : fmtDisplayCount(contextView.averageInjectedChars, locale).text,
            avgInjectedExact,
            contextView.averageInjectedChars === null,
          ],
          [label('context.short.maxInjected'), fmtDisplayCount(contextView.maxInjectedChars, locale).text, maxInjectedExact],
        ]} />
      </section>
      <section className="mon-box">
        <div className="mon-bt mon-head mon-wrap">
          <h2>{label('context.blocksDashboardTitle')}</h2>
          <SearchBox placeholder={label('context.searchPlaceholder')} value={search} onChange={onSearchChange} />
        </div>
        {blocksSection}
        {!contextView.blocks.length && <div className="mon-empty" role="status">{label('empty')}</div>}
        <div className="mon-note">{label('context.dashboardNote')}</div>
      </section>
      <section className="mon-box">
        <div className="mon-bt mon-head mon-wrap">
          <h2>{label('context.residentTitle')}</h2>
          <small>{label('context.capacityUnit')}</small>
        </div>
        {contextView.projects.length ? contextView.projects.map(project => {
          const sumZones = project.zones.preferences.chars + project.zones.pitfalls.chars + project.zones.workflows.chars
          const denom = Math.max(project.residentChars, project.budgetChars, sumZones, 1)
          const prefW = Math.min(100, (100 * project.zones.preferences.chars) / denom)
          const pitW = Math.min(100, (100 * project.zones.pitfalls.chars) / denom)
          const wfW = Math.min(100, (100 * project.zones.workflows.chars) / denom)
          return (
            <div key={project.projectId || project.name} className="mon-pad mon-proj-budget">
              <div className="mon-bt mon-wrap context-project-head">
                <strong title={project.projectId}>{project.name}</strong>
                <div className="mon-row mon-wrap">
                  {project.overBudget && (
                    <ToneBadge
                      tone="is-orange"
                      text={label(project.truncated ? 'context.truncated' : 'context.overBudget')}
                    />
                  )}
                  <small>
                    {label('context.budgetUsage', {
                      used: formatChars(project.residentChars, '', locale),
                      budget: formatChars(project.budgetChars, '', locale),
                    })}
                  </small>
                </div>
              </div>
              <div
                className="mon-segment"
                role="progressbar"
                aria-label={project.name}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={project.ratio}
              >
                <i className="is-blue" style={{ width: prefW + '%' }} />
                <i className="is-green" style={{ width: pitW + '%' }} />
                <i className="is-purple" style={{ width: wfW + '%' }} />
                <i className="mon-seg-rest" />
              </div>
              <div className="mon-row mon-legend">
                <span className="mon-key">
                  <i className="mon-dot is-blue" />
                  {label('context.zonePrefLong', { chars: formatChars(project.zones.preferences.chars, '', locale) })}
                </span>
                <span className="mon-key">
                  <i className="mon-dot is-green" />
                  {label('context.zonePitLong', { chars: formatChars(project.zones.pitfalls.chars, '', locale) })}
                </span>
                <span className="mon-key">
                  <i className="mon-dot is-purple" />
                  {label('context.zoneWfLong', { chars: formatChars(project.zones.workflows.chars, '', locale) })}
                </span>
                <span className="mon-key mon-muted">
                  {label('context.zoneEpisodes', { count: project.zones.episodes.count })}
                </span>
              </div>
            </div>
          )
        }) : <div className="mon-empty" role="status">{label('context.projectsEmpty')}</div>}
        <div className="mon-note">{label('context.residentNote')}</div>
      </section>
    </div>
  )
}

export function TokenView({
  usage,
  locale,
  usagePending = false,
  usageWaiting = false,
}: {
  readonly usage: MonitorUsage | null
  readonly locale: string
  readonly usagePending?: boolean
  readonly usageWaiting?: boolean
}) {
  if (!usage) {
    const reason: MonitorMissingReason = usagePending ? 'pending' : 'no-data'
    return (
      <section className="mon-box mon-pad">
        <h2>{label('token.hitRateTitle')}</h2>
        <div className="mon-big is-reason" title={missingTitle(reason)}>{missingText(reason)}</div>
        <div className="mon-empty" role="status">
          {usagePending
            ? label(usageWaiting ? 'usage.updating' : 'usage.stillPending')
            : label('token.unavailable')}
        </div>
      </section>
    )
  }

  const breakdown = computeTokenBreakdown(usage)
  const usageReason = resolveUsageMissingReason(usage, usagePending)
  const hitRateReason = breakdown?.hitRate ? null : resolveTokenHitRateReason(usage, usagePending)
  const coverageReason = breakdown?.coverage ? null : resolveCoverageMissingReason(usage, usagePending)
  const cacheRead = tokenCacheReadMeta(usage, locale, usagePending)
  const cacheWrite = tokenWriteMeta(usage, locale, usagePending)
  const fmtFull = (value: number | null | undefined, reason = usageReason): string =>
    fmtExact(value, locale, missingText(reason))
  const fmtShort = (value: number | null | undefined, reason = usageReason): string =>
    formatCompactNumber(value, locale) ?? missingText(reason)

  const missingCount = breakdown?.missingRequests ?? 0
  const ringEmptyText = usagePending
    ? label(usageWaiting ? 'usage.updating' : 'usage.stillPending')
    : label('token.empty')

  return (
    <div className="mon-view">
      <div className="mon-charts">
        <section className="mon-box mon-pad mon-chart-card">
          <div className="mon-bt mon-wrap mon-card-head">
            <h2>{label('token.hitRateTitle')}</h2>
            {usage.partial && <ToneBadge tone="is-orange" text={label('token.partialBadge')} />}
          </div>
          <div
            className={hitRateReason ? 'mon-big is-reason' : 'mon-big'}
            title={hitRateReason ? missingTitle(hitRateReason) : undefined}
          >
            {breakdown?.hitRate ?? (hitRateReason ? missingText(hitRateReason) : label('unknown'))}
          </div>
          <small className="mon-muted">
            {label('token.coverageLine', {
              valid: formatInteger(usage.validRequests, locale),
              total: formatInteger(usage.requests, locale),
              rate: breakdown?.coverage ?? (coverageReason ? missingText(coverageReason) : label('unknown')),
            })}
          </small>
          <div className="mon-segment" aria-hidden="true">
            {breakdown?.barSplit ? (
              <>
                <i className="is-blue" style={{ width: `${breakdown.barSplit.readPercent}%` }} />
                <i className="is-green mon-seg-fill" />
              </>
            ) : (
              <i className="mon-seg-rest" />
            )}
          </div>
          <UsageRow name={label('token.validInput')} value={formatInteger(usage.validInput, locale)} />
          <UsageRow name={label('token.cacheRead')} value={cacheRead.text} title={cacheRead.title} isReason={cacheRead.isReason} />
          <UsageRow
            name={label('token.cacheWriteCount', { count: formatInteger(usage.writeRequests, locale) })}
            value={cacheWrite.text}
            title={cacheWrite.title}
            isReason={cacheWrite.isReason}
          />
          <UsageRow
            name={label('token.unknownInput')}
            value={fmtFull(usage.unknownInput)}
            title={usage.unknownInput === null ? missingTitle(usageReason) : undefined}
            isReason={usage.unknownInput === null}
          />
          {usage.unassigned > 0 && (
            <UsageRow name={label('token.unassigned')} value={formatInteger(usage.unassigned, locale)} />
          )}
        </section>
        <TokenRing
          tokens={usage}
          locale={locale}
          unknownText={label('unknown')}
          usagePending={usagePending}
          reasonLabels={tokenReasonLabels()}
          partial={usage.partial}
          partialLabel={label('token.partialBadge')}
          showLink={false}
          labels={ringLabels(ringEmptyText)}
        />
      </div>
      <section className="mon-box">
        <div className="mon-bt mon-head">
          <h2>{label('token.byProvider')}</h2>
        </div>
        <div className="mon-table-scroll">
          <table className="mon-table mon-provider-table">
            <thead>
              <tr>
                <th className="mon-col-provider">{label('token.provider')}</th>
                <th>{label('token.input')}</th>
                <th>{label('token.output')}</th>
                <th>{label('token.validRequests')}</th>
                <th>{label('token.hitRateCol')}</th>
              </tr>
            </thead>
            <tbody>
              {usage.providers.map(provider => {
                const providerHit = formatHitRate(provider.validRead ?? provider.read, provider.validInput)
                const providerReason = resolveUsageMissingReason(provider, usagePending)
                const providerHitReason = providerHit === null ? resolveTokenHitRateReason(provider, usagePending) : null
                return (
                  <tr key={provider.name}>
                    <td title={provider.name}><b>{provider.name}</b></td>
                    <td
                      className={provider.input === null ? 'is-reason' : undefined}
                      title={provider.input === null ? missingTitle(providerReason) : fmtFull(provider.input, providerReason)}
                    >
                      {fmtShort(provider.input, providerReason)}
                    </td>
                    <td
                      className={provider.output === null ? 'is-reason' : undefined}
                      title={provider.output === null ? missingTitle(providerReason) : fmtFull(provider.output, providerReason)}
                    >
                      {fmtShort(provider.output, providerReason)}
                    </td>
                    <td>{`${fmtShort(provider.validRequests, providerReason)} / ${fmtShort(provider.requests, providerReason)}`}</td>
                    <td
                      className={providerHitReason ? 'is-reason' : undefined}
                      title={providerHitReason ? missingTitle(providerHitReason) : undefined}
                    >
                      {providerHit ?? (providerHitReason ? missingText(providerHitReason) : label('unknown'))}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        {!usage.providers.length && <div className="mon-empty" role="status">{label('token.providersEmpty')}</div>}
        <div className="mon-note">
          {label('token.note', { missing: formatInteger(missingCount, locale) })}
          {usage.unassigned > 0 && ` ${label('token.unassignedNote', { count: formatInteger(usage.unassigned, locale) })}`}
          {usage.partial && ` ${label('token.partialNote')}`}
        </div>
      </section>
    </div>
  )
}

export function HealthView({
  health,
  locale,
  projectNames,
  onOpenTask,
}: {
  readonly health: MonitorHealth
  readonly locale: string
  readonly projectNames: ReadonlyMap<string, string>
  readonly onOpenTask: (taskId: string) => void
}) {
  const pct = queueUsagePercent(health.queued, health.capacity)
  const queueFull = health.capacity > 0 && health.queued >= health.capacity
  const statusToneClass = queueFull ? 'is-red' : health.gapCount > 0 ? 'is-orange' : 'is-green'
  const statusText = queueFull
    ? label('health.statusFull')
    : health.gapCount > 0
      ? label('health.statusGaps')
      : label('health.statusRunning')
  const barTone = queueFull ? 'is-red' : pct >= 80 ? 'is-orange' : 'is-blue'

  const queued = fmtDisplayCount(health.queued, locale)
  const capacity = fmtDisplayCount(health.capacity, locale)
  const batch = fmtDisplayCount(health.batchSize, locale)
  const affected = fmtDisplayCount(health.affectedTasks, locale)
  return (
    <div className="mon-view">
      <section className="mon-box mon-pad">
        <div className="mon-bt mon-wrap">
          <h2>{label('health.collectionTitle')}</h2>
          <ToneBadge tone={statusToneClass} text={statusText} />
        </div>
        <SummaryStats entries={[
          [label('health.queued'), `${queued.text} / ${capacity.text}`, `${queued.exact} / ${capacity.exact}`],
          [label('health.batchSize'), label('health.countUnit', { count: batch.text }), batch.exact],
          [label('health.flushInterval'), `${formatInteger(health.flushIntervalMs, locale)} ms`],
          [label('health.affectedTasks'), affected.text, affected.exact],
        ]} />
        <div
          className="mon-bar"
          role="progressbar"
          aria-label={label('health.queued')}
          aria-valuemin={0}
          aria-valuemax={health.capacity > 0 ? health.capacity : 1}
          aria-valuenow={health.queued}
        >
          <i className={barTone} style={{ width: `${pct}%` }} />
        </div>
      </section>
      <section className="mon-box">
        <div className="mon-bt mon-head mon-wrap">
          <h2>{label('health.gapsTitle')}</h2>
          <small>{label('health.gapTotal', { count: formatInteger(health.gapCount, locale) })}</small>
        </div>
        {health.gaps.length ? (
          <div className="mon-gap-list">
            {health.gaps.map((gap, index) => {
              const timeText = formatTimestamp(gap.at, locale)
              const display = resolveTaskDisplayInfo({
                taskId: gap.taskId,
                title: gap.title,
                timestamp: timeText,
                fallbackLabel: label('taskName.generic'),
                unattributedLabel: label('health.unattributed'),
                includeShortIdInTooltip: true,
              })
              const metaParts = [
                timeText,
                gap.projectId ? resolveMonitorProjectLabel(projectNames, gap.projectId) : label('health.unattributedProject'),
                gap.count === null
                  ? label('health.lostUnknown')
                  : label('health.lostCount', { count: formatInteger(gap.count, locale) }),
              ]
              const badge = <ToneBadge tone={gapTone(gap.reason)} text={label('health.reason.' + gap.reason)} />
              const key = `${gap.at}:${gap.reason}:${gap.taskId ?? 'none'}:${index}`
              const gapTaskId = gap.taskId
              const gapMain = (
                <span className="mon-gap-main">
                  <b title={display.tooltip}>{display.title}</b>
                  <small>{metaParts.join(' · ')}</small>
                </span>
              )
              if (gapTaskId) {
                return (
                  <button
                    key={key}
                    type="button"
                    className="mon-bt mon-gap-row is-clickable"
                    onClick={() => onOpenTask(gapTaskId)}
                  >
                    {gapMain}
                    <span className="mon-row mon-gap-tail">
                      {badge}
                      <MonitorIcon name="next" size={14} />
                    </span>
                  </button>
                )
              }
              return (
                <div key={key} className="mon-bt mon-gap-row">
                  {gapMain}
                  <span className="mon-row mon-gap-tail">
                    {badge}
                  </span>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="mon-empty" role="status">{label('health.gapsEmpty')}</div>
        )}
        <div className="mon-note">
          {label('health.note')}
          {health.gapCount > health.gaps.length && ` ${label('health.truncatedNote', { shown: formatInteger(health.gaps.length, locale), total: formatInteger(health.gapCount, locale) })}`}
        </div>
      </section>
    </div>
  )
}

export function TaskDetailView({
  taskId,
  detail,
  loading,
  error,
  originLabel,
  locale,
  projectNames,
  usagePending,
  scopeHasUsage,
  onBack,
  onRetry,
}: {
  readonly taskId: string
  readonly detail: MonitorTaskDetail | null
  readonly loading: boolean
  readonly error: boolean
  readonly originLabel: string
  readonly locale: string
  readonly projectNames: ReadonlyMap<string, string>
  readonly usagePending?: boolean
  readonly scopeHasUsage?: boolean
  readonly onBack: () => void
  readonly onRetry: () => void
}) {
  const taskShortId = shortMonitorId(taskId)
  const header = (
    <div className="mon-bt mon-subhead">
      <button type="button" className="mon-link mon-detail-back" onClick={onBack}>
        <MonitorIcon name="back" size={15} />
        <span>{label('detail.backTo', { view: originLabel })}</span>
      </button>
      <small className="mon-mono mon-detail-ref">
        {label('detail.taskRef', { id: taskShortId })}
      </small>
    </div>
  )

  if (loading) {
    return (
      <>
        {header}
        <p className="monitor-state" role="status">{label('loading')}</p>
      </>
    )
  }

  if (error || !detail) {
    return (
      <>
        {header}
        <section className={error ? 'monitor-state is-error mon-detail-state' : 'monitor-state mon-detail-state'} role="status">
          <span>{label(error ? 'detail.loadError' : 'detail.notFound')}</span>
          <button type="button" className="mon-outline" onClick={onRetry}>
            {label('refresh')}
          </button>
        </section>
      </>
    )
  }

  const { task, waitMs, children, events, calls, usage, truncated } = detail
  const verificationText = task.verified === true
    ? label('detail.verifiedPassed')
    : task.verified === false
      ? task.status === 'completed'
        ? label('detail.verifiedPending')
        : label('detail.verifiedNone')
      : label('detail.verifiedUnsupported')

  const totalDurFormatted = formatTaskDuration(task.durationMs, label('min'), label('sec'))
  const totalDurEntry: readonly [string, string | number, string?, boolean?] = totalDurFormatted !== null
    ? [label('detail.totalDuration'), totalDurFormatted]
    : task.status === 'running'
      ? [label('detail.totalDuration'), '—', label('detail.durationRunning'), true]
      : task.status === 'unknown'
        ? [label('detail.totalDuration'), label('unknown'), missingTitle('unknown'), true]
        : [label('detail.totalDuration'), missingText('unreported'), missingTitle('unreported'), true]
  const waitFormatted = formatTaskDuration(waitMs, label('min'), label('sec'))
  const waitEntry: readonly [string, string | number, string?, boolean?] = waitFormatted !== null
    ? [label('detail.waitMs'), waitFormatted]
    : task.status === 'running'
      ? [label('detail.waitMs'), '—', label('detail.durationRunning'), true]
      : [label('detail.waitMs'), label('unknown'), missingTitle('unknown'), true]
  const childrenEntry: readonly [string, string | number, string?, boolean?] = children !== null
    ? [label('detail.children'), formatInteger(children, locale)]
    : task.turns === 0
      ? [label('detail.children'), missingText('no-data'), missingTitle('no-data'), true]
      : [label('detail.children'), label('unknown'), missingTitle('unknown'), true]
  const retriesEntry: readonly [string, string | number, string?, boolean?] = task.retries !== null
    ? [label('detail.retries'), formatInteger(task.retries, locale)]
    : [label('detail.retries'), label('unknown'), missingTitle('unknown'), true]

  const missingUsageReason = resolveTaskTokenMissingReason(task, { usagePending, scopeHasUsage })
  const usageFieldReason = resolveUsageMissingReason(usage, Boolean(usagePending))
  const fmtFull = (value: number | null | undefined): string => fmtExact(value, locale, missingText(usageFieldReason))
  const detailHitRate = usage ? formatHitRate(usage.validRead ?? usage.read, usage.validInput) : null
  const detailHitRateReason = usage && detailHitRate === null ? resolveTokenHitRateReason(usage, Boolean(usagePending)) : null
  const detailCacheRead = usage ? tokenCacheReadMeta(usage, locale, Boolean(usagePending)) : null
  const detailCacheWrite = usage ? tokenWriteMeta(usage, locale, Boolean(usagePending)) : null

  const timeText = formatTimestamp(task.startedAt || task.updatedAt, locale)
  const display = resolveTaskDisplayInfo({
    taskId: task.taskId,
    title: task.title,
    timestamp: timeText,
    fallbackLabel: label('taskName.generic'),
  })

  return (
    <div className="mon-view">
      {header}
      <section className="mon-box">
        <div className="mon-pad">
          <div className="mon-bt mon-detail-title-row">
            <h2 className="mon-detail-title" title={display.tooltip}>{display.title}</h2>
            <StatusBadge status={task.status} />
          </div>
          <small className="mon-muted">
            {`${resolveMonitorProjectLabel(projectNames, task.projectId)} · ${timeText} · ${verificationText}`}
          </small>
          <SummaryStats entries={[totalDurEntry, waitEntry, childrenEntry, retriesEntry]} />
        </div>
        {task.gap && <div className="mon-note">{label('detail.gapNote')}</div>}
        {truncated && <div className="mon-note">{label('detail.truncatedNote')}</div>}
      </section>

      <section className="mon-box mon-pad">
        <h2>{label('detail.timelineTitle')}</h2>
        {events.length ? (
          <ol className="mon-timeline">
            {events.map((event, index) => {
              const offsetMs = formatTimelineOffsetMs(event.at, task.startedAt)
              const timeText = offsetMs !== null
                ? formatRelativeOffset(offsetMs, label('min'), label('sec'))
                : formatClockTime(event.at, locale)
              const meta: string[] = []
              if (event.label) meta.push(event.label)
              if (event.status) meta.push(label('status.' + event.status))
              if (typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)) {
                meta.push(formatToolDurationText(event.durationMs, true))
              }
              if (typeof event.chars === 'number' && Number.isFinite(event.chars)) {
                meta.push(formatChars(event.chars, label('charsUnit'), locale))
              }
              if (typeof event.tokens === 'number' && Number.isFinite(event.tokens)) {
                const tok = formatCompactNumber(event.tokens, locale)
                if (tok) meta.push(`${tok} Token`)
              }
              const tone = eventTone(event)
              return (
                <li key={`${event.at}:${event.kind}:${index}`} className={tone}>
                  <span className="mon-muted">{timeText}</span>
                  <b>{label('detail.event.' + event.kind)}</b>
                  <span className="mon-muted">{meta.join(' · ') || '—'}</span>
                </li>
              )
            })}
          </ol>
        ) : (
          <div className="mon-empty">{label('detail.timelineEmpty')}</div>
        )}
      </section>

      <div className="mon-grid">
        <section className="mon-box mon-pad">
          <h2>{label('detail.callsTitle')}</h2>
          {calls.tools.length ? (
            calls.tools.map(tool => (
              <div className="mon-bt mon-item" key={tool.name}>
                <span className="mon-muted mon-mono">{tool.name}</span>
                <b>
                  {label('detail.toolCount', { count: formatInteger(tool.count, locale) })}
                  {typeof tool.failed === 'number' && tool.failed > 0 && (
                    <span className="mon-text-danger"> · {label('detail.toolFailed', { count: formatInteger(tool.failed, locale) })}</span>
                  )}
                </b>
              </div>
            ))
          ) : (
            <div className="mon-item mon-muted">{label('detail.noTools')}</div>
          )}
          <small className="mon-skills-footnote">
            {calls.skills.length
              ? calls.skills.map(skill => skill.count > 1 ? `${skill.name} (${skill.count})` : skill.name).join(' · ')
              : label('detail.noSkills')}
          </small>
        </section>

        <section className="mon-box mon-pad">
          <h2>{label('detail.usageTitle')}</h2>
          {!usage ? (
            <div className="mon-empty mon-usage-empty" role="status">
              <ToneBadge tone={reasonBadgeTone(missingUsageReason)} text={missingText(missingUsageReason)} />
              <span>{detailUsageEmptyText(missingUsageReason)}</span>
            </div>
          ) : (
            <>
              <UsageRow
                name={label('token.input')}
                value={fmtFull(usage.input)}
                title={usage.input === null ? missingTitle(usageFieldReason) : undefined}
                isReason={usage.input === null}
              />
              <UsageRow
                name={label('token.output')}
                value={fmtFull(usage.output)}
                title={usage.output === null ? missingTitle(usageFieldReason) : undefined}
                isReason={usage.output === null}
              />
              <UsageRow
                name={label('token.cacheRead')}
                value={detailCacheRead ? detailCacheRead.text : missingText(usageFieldReason)}
                title={detailCacheRead ? detailCacheRead.title : missingTitle(usageFieldReason)}
                isReason={detailCacheRead ? detailCacheRead.isReason : true}
              />
              <UsageRow
                name={label('token.cacheWrite')}
                value={detailCacheWrite ? detailCacheWrite.text : missingText(usageFieldReason)}
                title={detailCacheWrite ? detailCacheWrite.title : missingTitle(usageFieldReason)}
                isReason={detailCacheWrite ? detailCacheWrite.isReason : true}
              />
              <UsageRow
                name={label('token.unknownInput')}
                value={fmtFull(usage.unknownInput)}
                title={usage.unknownInput === null ? missingTitle(usageFieldReason) : undefined}
                isReason={usage.unknownInput === null}
              />
              <UsageRow name={label('token.validRequests')} value={`${formatInteger(usage.validRequests, locale)} / ${formatInteger(usage.requests, locale)}`} />
              <UsageRow
                name={label('token.hitRateCol')}
                value={detailHitRate ?? (detailHitRateReason ? missingText(detailHitRateReason) : label('unknown'))}
                title={detailHitRateReason ? missingTitle(detailHitRateReason) : undefined}
                isReason={detailHitRateReason !== null}
              />
            </>
          )}
        </section>
      </div>
    </div>
  )
}
