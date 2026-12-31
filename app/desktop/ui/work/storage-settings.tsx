import { useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { currentLocale, t, useLocale } from '../i18n.ts'

export interface StorageTopItem {
  readonly name: string
  readonly bytes: number
}

export interface StorageSegment {
  readonly id: string
  readonly bytes: number
  readonly percent: number
  readonly color: string
}

export interface StorageReportCategory {
  readonly id: string
  readonly bytes: number
  readonly files: number
  readonly partial: boolean
  readonly manageSection?: string
  readonly color: string
  readonly percent: number
  readonly topItems?: readonly StorageTopItem[]
}

export interface StorageReport {
  readonly totalBytes: number
  readonly totalFiles: number
  readonly reclaimableBytes: number
  readonly partial: boolean
  readonly scannedAt: number
  readonly segments: readonly StorageSegment[]
  readonly categories: readonly StorageReportCategory[]
}

export type StorageRequest =
  | { readonly action: 'scan'; readonly force: boolean }
  | { readonly action: 'cancel' }
  | { readonly action: 'clearCache' }

export interface StorageResponse {
  readonly report?: StorageReport | null
  readonly removedCount?: number
  readonly freedBytes?: number
}

export interface StorageSettingsWorkspace {
  storage(input: StorageRequest): Promise<unknown>
}

export interface StorageSettingsHandle {
  show(visible: boolean): void
  dispose(): void
}

export interface StorageViewState {
  readonly report: StorageReport | null
  readonly scanning: boolean
  readonly cleaning: boolean
  readonly error: string
  readonly notice: string
  readonly expanded: ReadonlySet<string>
}

export interface StorageController {
  subscribe(listener: () => void): () => void
  getSnapshot(): StorageViewState
  scan(force?: boolean): Promise<void>
  cancel(): Promise<void>
  clearCache(): Promise<void>
  toggleCategory(id: string): void
  dispose(): void
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const
const EMPTY_EXPANDED: ReadonlySet<string> = new Set()

export function formatBytes(bytes = 0): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024
    unit++
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2
  return `${Number(value.toFixed(digits))} ${BYTE_UNITS[unit]}`
}

function timeLabel(timestamp: number | undefined): string {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString(currentLocale())
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStorageTopItem(value: unknown): value is StorageTopItem {
  return isRecord(value) && typeof value.name === 'string' && typeof value.bytes === 'number'
}

function isStorageSegment(value: unknown): value is StorageSegment {
  return isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.bytes === 'number' &&
    typeof value.percent === 'number' &&
    typeof value.color === 'string'
}

function isStorageReportCategory(value: unknown): value is StorageReportCategory {
  return isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.bytes === 'number' &&
    typeof value.files === 'number' &&
    typeof value.partial === 'boolean' &&
    (value.manageSection === undefined || typeof value.manageSection === 'string') &&
    typeof value.color === 'string' &&
    typeof value.percent === 'number' &&
    (value.topItems === undefined || (Array.isArray(value.topItems) && value.topItems.every(isStorageTopItem)))
}

function isStorageReport(value: unknown): value is StorageReport {
  return isRecord(value) &&
    typeof value.totalBytes === 'number' &&
    typeof value.totalFiles === 'number' &&
    typeof value.reclaimableBytes === 'number' &&
    typeof value.partial === 'boolean' &&
    typeof value.scannedAt === 'number' &&
    Array.isArray(value.segments) && value.segments.every(isStorageSegment) &&
    Array.isArray(value.categories) && value.categories.every(isStorageReportCategory)
}

export function parseStorageResponse(raw: unknown): StorageResponse | null {
  if (!isRecord(raw)) return null
  const report = isStorageReport(raw.report) ? raw.report : raw.report === null ? null : undefined
  return {
    ...(report !== undefined ? { report } : {}),
    ...(typeof raw.removedCount === 'number' ? { removedCount: raw.removedCount } : {}),
    ...(typeof raw.freedBytes === 'number' ? { freedBytes: raw.freedBytes } : {}),
  }
}

function errorMessage(cause: unknown): string {
  return typeof cause === 'object' && cause !== null && 'message' in cause && typeof cause.message === 'string'
    ? cause.message
    : ''
}

export function createStorageController(workspace: StorageSettingsWorkspace): StorageController {
  let state: StorageViewState = {
    report: null,
    scanning: false,
    cleaning: false,
    error: '',
    notice: '',
    expanded: EMPTY_EXPANDED,
  }
  let live = true
  let scanning = false
  let cleaning = false
  let scanId = 0
  const listeners = new Set<() => void>()

  function update(patch: Partial<StorageViewState>): void {
    if (!live) return
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => state,
    async scan(force = false) {
      if (!live || cleaning || (scanning && !force)) return
      const id = ++scanId
      scanning = true
      update(force ? { scanning: true, error: '', notice: '' } : { scanning: true, error: '' })
      try {
        const result = parseStorageResponse(await workspace.storage({ action: 'scan', force }))
        if (!live || id !== scanId) return
        scanning = false
        update(result?.report ? { report: result.report, scanning: false } : { scanning: false })
      } catch (cause) {
        if (!live || id !== scanId) return
        scanning = false
        update({ error: errorMessage(cause) || t('settings.storage.scanFailed'), scanning: false })
      }
    },
    async cancel() {
      if (!live || !scanning) return
      const id = ++scanId
      scanning = false
      update({ scanning: false })
      try {
        const result = parseStorageResponse(await workspace.storage({ action: 'cancel' }))
        if (live && id === scanId && result?.report) update({ report: result.report })
      } catch { /* ignore cancel failure */ }
    },
    async clearCache() {
      if (!live || cleaning || scanning) return
      cleaning = true
      update({ cleaning: true, error: '', notice: '' })
      try {
        const result = parseStorageResponse(await workspace.storage({ action: 'clearCache' }))
        if (!live) return
        const removedCount = typeof result?.removedCount === 'number' ? result.removedCount : 0
        const freedBytes = typeof result?.freedBytes === 'number' ? result.freedBytes : 0
        const notice = removedCount > 0
          ? t('settings.storage.cleaned', { size: formatBytes(freedBytes), count: removedCount })
          : t('settings.storage.nothingToClean')
        cleaning = false
        update(result?.report ? { report: result.report, notice, cleaning: false } : { notice, cleaning: false })
      } catch (cause) {
        if (!live) return
        cleaning = false
        update({ error: errorMessage(cause) || t('settings.storage.cleanFailed'), cleaning: false })
      }
    },
    toggleCategory(id) {
      if (!live) return
      const next = new Set(state.expanded)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      update({ expanded: next })
    },
    dispose() {
      live = false
      scanId++
      scanning = false
      cleaning = false
      listeners.clear()
    },
  }
}

interface StorageSettingsProps {
  readonly controller: StorageController
  readonly openSection?: (section: string) => void
  readonly canOpen?: (section: string) => boolean
}

function StorageSettings({ controller, openSection, canOpen }: StorageSettingsProps) {
  useLocale()
  const { report, scanning, cleaning, error, notice, expanded } = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  )
  const reclaimable = report?.reclaimableBytes || 0
  const categories = report?.categories ?? []
  const segments = report?.segments ?? []

  return <div className="prefs-group storage-settings">
    <div className="storage-head">
      <div>
        <h2>{t('settings.storage.title')}</h2>
        <p className="storage-intro">{t('settings.storage.description')}</p>
      </div>
      <div className="storage-head-actions">
        <button
          type="button"
          className="cf-btn is-ghost is-sm"
          disabled={cleaning}
          onClick={() => { void (scanning ? controller.cancel() : controller.scan(true)) }}
        >
          {t(scanning ? 'settings.storage.stop' : 'settings.storage.recalculate')}
        </button>
        <button
          type="button"
          className="cf-btn is-primary is-sm"
          disabled={scanning || cleaning || !report || reclaimable <= 0}
          onClick={() => { void controller.clearCache() }}
        >
          {cleaning
            ? t('settings.storage.cleaning')
            : reclaimable > 0
              ? t('settings.storage.cleanCacheWithSize', { size: formatBytes(reclaimable) })
              : t('settings.storage.cleanCache')}
        </button>
      </div>
    </div>

    {error && <div className="storage-feedback is-error" role="alert">{error}</div>}
    {notice && <div className="storage-feedback is-ok" role="status">{notice}</div>}

    <div className="storage-summary-card">
      <div className="storage-summary-row">
        <div>
          <strong className="storage-total-value">{report ? formatBytes(report.totalBytes) : '—'}</strong>
          <small className="storage-total-meta">
            {scanning && !report
              ? t('settings.storage.scanning')
              : report
                ? `${scanning ? `${t('settings.storage.scanning')} · ` : ''}${t('settings.storage.updatedAt', { time: timeLabel(report.scannedAt) })}${report.partial ? ` · ${t('settings.storage.partial')}` : ''}`
                : t('settings.storage.loading')}
          </small>
        </div>
        {report && <small className="storage-total-files">{t('settings.storage.filesCount', { count: report.totalFiles })}</small>}
      </div>
      <div className="storage-bar" role="img" aria-label={t('settings.storage.title')}>
        {segments.map(seg => (
          <div
            key={seg.id}
            className="storage-bar-seg"
            style={{ width: `${Math.max(seg.percent, 1)}%`, backgroundColor: seg.color }}
            title={`${t(`settings.storage.cat.${seg.id}.title`)} · ${formatBytes(seg.bytes)} (${seg.percent}%)`}
          />
        ))}
      </div>
    </div>

    <div className="storage-list" aria-busy={scanning}>
      {categories.map(item => {
        const hasChildren = Array.isArray(item.topItems) && item.topItems.length > 0
        const open = expanded.has(item.id)
        const manageSection = item.manageSection
        const manageLabel = manageSection ? t(`settings.storage.manage.${manageSection}`) : ''
        return <div key={item.id} className="storage-item">
          <div className="storage-item-head">
            <span className="storage-dot" style={{ backgroundColor: item.color }} aria-hidden="true" />
            <div className="storage-item-copy">
              <div className="storage-item-title">
                <strong>{t(`settings.storage.cat.${item.id}.title`)}</strong>
                {item.partial && <span className="cf-pill is-warn">{t('settings.storage.partial')}</span>}
              </div>
              <small>{t(`settings.storage.cat.${item.id}.desc`)}</small>
            </div>
            <div className="storage-item-right">
              {manageSection && openSection && (!canOpen || canOpen(manageSection)) && <button
                type="button"
                className="cf-btn is-ghost is-sm"
                onClick={() => openSection(manageSection)}
              >
                {manageLabel}
              </button>}
              {hasChildren && <button
                type="button"
                className="cf-btn is-ghost is-sm"
                aria-expanded={open}
                onClick={() => controller.toggleCategory(item.id)}
              >
                {t(open ? 'settings.storage.hideDetails' : 'settings.storage.details')}
              </button>}
              <div className="storage-item-size">
                <strong>{formatBytes(item.bytes)}</strong>
                <small>
                  {t('settings.storage.filesCount', { count: item.files })}
                  {item.percent > 0 ? ` · ${item.percent}%` : ''}
                </small>
              </div>
            </div>
          </div>
          {hasChildren && open && <div className="storage-children">
            {(item.topItems ?? []).map(child => (
              <div key={child.name} className="storage-child">
                <span className="storage-child-name" title={child.name}>{child.name}</span>
                <span className="storage-child-size">{formatBytes(child.bytes)}</span>
              </div>
            ))}
          </div>}
        </div>
      })}
    </div>
  </div>
}

export function mountStorageSettings(
  container: Element | DocumentFragment,
  workspace: StorageSettingsWorkspace,
  openSection?: (section: string) => void,
  canOpen?: (section: string) => boolean,
): StorageSettingsHandle {
  const root = createRoot(container)
  const controller = createStorageController(workspace)
  flushSync(() => {
    root.render(<StorageSettings controller={controller} openSection={openSection} canOpen={canOpen} />)
  })
  return {
    show(visible) {
      if (visible) void controller.scan(false)
      else void controller.cancel()
    },
    dispose() {
      controller.dispose()
      root.unmount()
    },
  }
}
