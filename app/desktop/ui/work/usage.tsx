// T3 UsagePage, UsageProviderChart, UsageLimits and UsageModelDialog adapted
// to the local work window. Only normalized counters cross the native bridge.
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import {
  AlertTriangle, Check, ChevronDown, ChevronLeft, Gauge, Laptop,
  RefreshCw, RotateCw, TrendingDown, TrendingUp, X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { dismissOnBackdrop, showDialog } from '../dialog.ts'
import { currentLocale, onLocaleChange, t } from '../i18n.ts'
import { defaults } from '../../work/algorithms/provider-settings.ts'
import {
  chartData, grouped, percent, quotaBar, quotaStripItem, resetText, sum, visibleQuotaProviders,
} from './algorithms/usage.ts'
import type {
  QuotaBalance, QuotaStripProvider, QuotaWindow, UsageGroupedRow, UsageMetric, UsageRow, UsageTotals,
} from './algorithms/usage.ts'

declare const __USAGE_PERIODS__: readonly number[]
declare const __USAGE_LIMITS_REFRESH_MS__: number

export type UsageViewMetric = 'cost' | 'tokens' | 'limits'
export type UsagePrices = Readonly<{
  inputCostPerMillionTokens: number
  cacheReadCostPerMillionTokens: number
  cacheWriteCostPerMillionTokens: number
  outputCostPerMillionTokens: number
}>
export type UsagePreferences = Readonly<{
  metric: UsageViewMetric
  days: number
  hidden: readonly string[]
  prices: Readonly<Record<string, UsagePrices>>
}>
export interface UsageProvider extends QuotaStripProvider {
  readonly id: string
  readonly driver: string
  readonly name: string
  readonly color?: string
  readonly access?: boolean
  readonly plugin?: boolean
  readonly checked?: number
}
export interface UsageHistoryRow extends UsageRow {
  readonly cost: number
  readonly total: number
}
export type UsagePriceList = readonly (number | null | undefined)[] | null
export type UsagePageData =
  | { readonly limits: true; readonly days: number; readonly providers: readonly UsageProvider[] }
  | {
      readonly limits: false
      readonly days: number
      readonly providers: readonly UsageProvider[]
      readonly rows: readonly UsageHistoryRow[]
      readonly prices: Readonly<Record<string, UsagePriceList>>
      readonly warnings: readonly string[]
      readonly since: number
      readonly now: number
      readonly refreshing: boolean
    }
export interface UsageProviderSummary {
  readonly enabled?: boolean
  readonly available?: boolean
  readonly checking?: boolean
  readonly name?: string
  readonly usageEnabled?: boolean
}
export interface UsageWorkspace {
  view(): { readonly state: { readonly deviceName?: string; readonly usage?: boolean; readonly providers?: Readonly<Record<string, UsageProviderSummary>> } }
  providers(input: Record<string, unknown>): Promise<unknown>
}
export interface UsageDialogLike {
  readonly open: boolean
  close(): void
  showModal(): void
  querySelector(selector: string): Element | null
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void
}
export interface UsageStripSignal {
  readonly enabled: boolean
  readonly ready: boolean
  readonly version: number
  readonly providerSig: string
}
export interface UsageSyncPayload {
  readonly state: { readonly usage?: boolean; readonly providers?: Readonly<Record<string, UsageProviderSummary>> }
  readonly ready: boolean
}
export interface UsageController {
  sync(payload: UsageSyncPayload): void
  dispose(): void
}
export interface ClockStore {
  getSnapshot(): number
  subscribe(listener: () => void): () => void
  dispose(): void
}
export interface UsagePageSnapshot {
  readonly prefs: UsagePreferences | null
  readonly viewMetric: UsageViewMetric | null
  readonly data: UsagePageData | null
  readonly busy: boolean
  readonly error: string
  readonly detail: UsageGroupedRow | null
  readonly device: boolean
}
export interface UsageQuotaBarSnapshot {
  readonly signal: UsageStripSignal
  readonly providers: readonly UsageProvider[]
  readonly hidden: readonly string[]
  readonly busy: boolean
  readonly locale: string
  readonly show: boolean
}

const daysList: readonly number[] = __USAGE_PERIODS__
const limitsRefreshMs: number = __USAGE_LIMITS_REFRESH_MS__
const modes: readonly (readonly [UsageViewMetric, string])[] = [['cost', '费用'], ['tokens', 'token'], ['limits', '限制']]
const colors: Readonly<Record<string, string>> = {
  codex: 'var(--cf-ink)', agy: '#9077df', dsh: '#3880ef', grok: '#ca8830', cursor: '#319b87',
}
const priceFields = [
  'inputCostPerMillionTokens', 'cacheReadCostPerMillionTokens',
  'cacheWriteCostPerMillionTokens', 'outputCostPerMillionTokens',
] as const
const initialPrefs: UsagePreferences = { metric: 'limits', days: 30, hidden: [], prices: {} }
const metricKeys: Readonly<Record<string, UsageViewMetric>> = { c: 'cost', t: 'tokens', l: 'limits' }
const paces: Readonly<Record<'ahead' | 'under' | 'on', readonly [LucideIcon, string]>> = {
  ahead: [TrendingUp, '额度消耗快于时间进度'],
  under: [TrendingDown, '额度消耗慢于时间进度'],
  on: [Gauge, '额度消耗与时间进度一致'],
}
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 })
const money = (value: number): string => 'US$' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const tokens = (v: number): string => compact.format(v)
const costOf = (r: { readonly requests: number; readonly unpriced: number; readonly cost: number }): string =>
  !r.requests || r.unpriced === r.requests ? '—' : money(r.cost)
const display = (r: UsageTotals, metric: UsageMetric): string =>
  metric === 'cost' ? costOf(r) : r.requests ? tokens(r.total) : '—'
const when = (ts: number, days: number): string =>
  new Date(ts).toLocaleString('zh-CN', days === 1 ? { hour: 'numeric', hour12: true } : { month: 'short', day: 'numeric' })
const tr = (key: string, params?: Record<string, string | number>): string => String(t(key, params))

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isViewMetric = (v: unknown): v is UsageViewMetric => v === 'cost' || v === 'tokens' || v === 'limits'
const isValidWindow = (w: QuotaWindow | null | undefined): w is QuotaWindow & { readonly remaining: number } =>
  Boolean(w && typeof w.remaining === 'number' && Number.isFinite(w.remaining))
const hasCloneableContent = (el: Element | null): el is Element & { readonly content: Node } => {
  if (!el || !('content' in el)) return false
  const content = el.content
  return typeof content === 'object' && content !== null && 'cloneNode' in content && typeof content.cloneNode === 'function'
}
const hasClosest = (target: EventTarget | null): target is EventTarget & { closest(selector: string): Element | null } =>
  typeof target === 'object' && target !== null && 'closest' in target && typeof target.closest === 'function'
const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : isRecord(err) && typeof err.message === 'string' ? err.message : String(err)
const finiteNumber = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined
const stringList = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
const effectiveMetric = (prefs: UsagePreferences | null, viewMetric: UsageViewMetric | null): UsageViewMetric =>
  viewMetric || (prefs || initialPrefs).metric

function parsePrices(raw: unknown): UsagePrices | null {
  if (!isRecord(raw)) return null
  const input = finiteNumber(raw.inputCostPerMillionTokens)
  const read = finiteNumber(raw.cacheReadCostPerMillionTokens)
  const write = finiteNumber(raw.cacheWriteCostPerMillionTokens)
  const output = finiteNumber(raw.outputCostPerMillionTokens)
  if (input === undefined || read === undefined || write === undefined || output === undefined) return null
  if (input < 0 || read < 0 || write < 0 || output < 0) return null
  if (input > 1e9 || read > 1e9 || write > 1e9 || output > 1e9) return null
  return {
    inputCostPerMillionTokens: input,
    cacheReadCostPerMillionTokens: read,
    cacheWriteCostPerMillionTokens: write,
    outputCostPerMillionTokens: output,
  }
}

export function parsePreferences(raw: unknown): UsagePreferences {
  if (!isRecord(raw)) return initialPrefs
  const metric = isViewMetric(raw.metric) ? raw.metric : initialPrefs.metric
  const days = typeof raw.days === 'number' && Number.isFinite(raw.days) ? raw.days : initialPrefs.days
  const hidden = stringList(raw.hidden)
  const prices: Record<string, UsagePrices> = {}
  if (isRecord(raw.prices)) {
    for (const [model, entry] of Object.entries(raw.prices)) {
      const parsed = parsePrices(entry)
      if (parsed) prices[model] = parsed
    }
  }
  return { metric, days, hidden, prices }
}

const extractHidden = (raw: unknown): string[] => isRecord(raw) ? stringList(raw.hidden) : []

const HISTORY_NUMERIC_FIELDS = [
  'input', 'cached', 'writes', 'output', 'reasoning', 'savings', 'requests',
  'unpriced', 'inputCost', 'readCost', 'writeCost', 'outputCost', 'premium', 'reported',
] as const

function parseWindow(raw: unknown): QuotaWindow | null {
  if (!isRecord(raw)) return null
  const out: { label?: string; remaining?: number; resetsAt?: number; minutes?: number } = {}
  if (typeof raw.label === 'string') out.label = raw.label
  const remaining = finiteNumber(raw.remaining)
  if (remaining !== undefined) out.remaining = remaining
  const resetsAt = finiteNumber(raw.resetsAt)
  if (resetsAt !== undefined) out.resetsAt = resetsAt
  const minutes = finiteNumber(raw.minutes)
  if (minutes !== undefined) out.minutes = minutes
  return out
}

function parseBalance(raw: unknown): QuotaBalance | null {
  if (!isRecord(raw)) return null
  const out: { currency?: string; remaining?: string | number | null; gift?: string | number; paid?: string | number } = {}
  const amount = (v: unknown): string | number | undefined =>
    typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) ? v : undefined
  if (typeof raw.currency === 'string') out.currency = raw.currency
  const remaining = amount(raw.remaining)
  if (remaining !== undefined) out.remaining = remaining
  else if (raw.remaining === null) out.remaining = null
  const gift = amount(raw.gift)
  if (gift !== undefined) out.gift = gift
  const paid = amount(raw.paid)
  if (paid !== undefined) out.paid = paid
  return out
}

function parseProvider(raw: unknown): UsageProvider | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.driver !== 'string') return null
  const out: {
    id: string
    driver: string
    name: string
    color?: string
    access?: boolean
    plugin?: boolean
    available?: boolean
    pending?: boolean
    notice?: string | null
    checked?: number
    windows?: QuotaWindow[]
    balances?: QuotaBalance[]
  } = { id: raw.id, driver: raw.driver, name: typeof raw.name === 'string' ? raw.name : raw.id }
  if (typeof raw.color === 'string') out.color = raw.color
  if (typeof raw.access === 'boolean') out.access = raw.access
  if (typeof raw.plugin === 'boolean') out.plugin = raw.plugin
  if (typeof raw.available === 'boolean') out.available = raw.available
  if (typeof raw.pending === 'boolean') out.pending = raw.pending
  if (typeof raw.notice === 'string' || raw.notice === null) out.notice = raw.notice
  const checked = finiteNumber(raw.checked)
  if (checked !== undefined) out.checked = checked
  if (Array.isArray(raw.windows)) out.windows = raw.windows.map(parseWindow).filter((w): w is QuotaWindow => w !== null)
  if (Array.isArray(raw.balances)) out.balances = raw.balances.map(parseBalance).filter((b): b is QuotaBalance => b !== null)
  return out
}

export function parseProvidersResponse(raw: unknown, allowMissing = false): UsageProvider[] {
  if (!isRecord(raw) || !Array.isArray(raw.providers)) {
    if (allowMissing) return []
    throw new Error('用量数据格式无效。')
  }
  return raw.providers.map(parseProvider).filter((p): p is UsageProvider => p !== null)
}

function parseHistoryRow(raw: unknown): UsageHistoryRow | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.model !== 'string') return null
  const time = finiteNumber(raw.time)
  if (time === undefined || !Array.isArray(raw.sessions)) return null
  const sessions = raw.sessions.filter((s): s is string | number => typeof s === 'string' || typeof s === 'number')
  const out: { [K in (typeof HISTORY_NUMERIC_FIELDS)[number]]?: number } & {
    id: string; model: string; time: number; sessions: (string | number)[]; cost: number; total: number
  } = { id: raw.id, model: raw.model, time, sessions, cost: finiteNumber(raw.cost) ?? 0, total: finiteNumber(raw.total) ?? 0 }
  for (const key of HISTORY_NUMERIC_FIELDS) {
    const value = finiteNumber(raw[key])
    if (value !== undefined) out[key] = value
  }
  return out
}

export function parseHistoryResponse(
  raw: unknown,
  days: number,
): Extract<UsagePageData, { readonly limits: false }> {
  if (!isRecord(raw)) throw new Error('用量历史数据格式无效。')
  const providers = Array.isArray(raw.providers)
    ? raw.providers.map(parseProvider).filter((p): p is UsageProvider => p !== null)
    : []
  const rows = Array.isArray(raw.rows)
    ? raw.rows.map(parseHistoryRow).filter((r): r is UsageHistoryRow => r !== null)
    : []
  const prices: Record<string, UsagePriceList> = {}
  if (isRecord(raw.prices)) {
    for (const [model, value] of Object.entries(raw.prices)) {
      if (value === null) prices[model] = null
      else if (Array.isArray(value)) {
        prices[model] = value.map(item => item === null || item === undefined ? item : finiteNumber(item))
      }
    }
  }
  const now = finiteNumber(raw.now) ?? Date.now()
  const since = finiteNumber(raw.since) ?? now
  return {
    limits: false,
    days,
    providers,
    rows,
    prices,
    warnings: stringList(raw.warnings),
    since,
    now,
    refreshing: raw.refreshing === true,
  }
}

function markPending(providers: readonly UsageProvider[], force: boolean): UsageProvider[] {
  return providers.map(p => ({ ...p, pending: Boolean(p.access && p.plugin && (force || p.pending !== false)) }))
}

async function resolvePendingLimits(params: {
  readonly query: (input: Record<string, unknown>) => Promise<unknown>
  readonly days: number
  readonly force: boolean
  readonly targets: readonly UsageProvider[]
  readonly isLive: () => boolean
  readonly onResolved: (id: string, resolved: UsageProvider | undefined) => void
}): Promise<void> {
  const { query, days, force, targets, isLive, onResolved } = params
  await Promise.all(targets.map(async p => {
    let resolved: UsageProvider | undefined
    try {
      const response = await query({ mode: 'limits', days, instance: p.id, refresh: force })
      resolved = parseProvidersResponse(response).find(entry => entry.id === p.id)
    } catch { /* Keep independent results if this account failed. */ }
    if (isLive()) onResolved(p.id, resolved)
  }))
}

export function providerSignature(providers: unknown): string {
  if (!isRecord(providers)) return ''
  const keys = Object.keys(providers).sort()
  const rows: (readonly [string, number, string])[] = new Array(keys.length)
  for (let i = 0; i < keys.length; i++) {
    const id = keys[i]
    const raw = providers[id]
    const info = isRecord(raw) ? raw : undefined
    const flags = (info?.enabled ? 1 : 0) | (info?.available ? 2 : 0) | (info?.checking ? 4 : 0) | (info?.usageEnabled ? 8 : 0)
    rows[i] = [id, flags, typeof info?.name === 'string' ? info.name : '']
  }
  return JSON.stringify(rows)
}

export function createClockStore(intervalMs: number, nowFn: () => number = Date.now): ClockStore {
  let value = nowFn()
  let timer: ReturnType<typeof setInterval> | null = null
  const listeners = new Set<() => void>()
  const stop = () => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      if (listeners.size === 0) {
        value = nowFn()
        timer = setInterval(() => {
          value = nowFn()
          for (const fn of listeners) fn()
        }, intervalMs)
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) stop()
      }
    },
    dispose() {
      listeners.clear()
      stop()
    },
  }
}

export interface PageControllerOptions {
  readonly workspace: UsageWorkspace
  readonly dialog: UsageDialogLike
  readonly initialMetric?: UsageViewMetric | null
  readonly onUpdated?: () => void
  readonly clockMs?: number
  readonly nowFn?: () => number
  readonly periods?: readonly number[]
}

export function createPageController(options: PageControllerOptions) {
  const { workspace, dialog, onUpdated, periods = daysList } = options
  const limitsClock = createClockStore(options.clockMs ?? 30_000, options.nowFn)
  let prefs: UsagePreferences | null = null
  let viewMetric: UsageViewMetric | null = options.initialMetric ?? null
  let data: UsagePageData | null = null
  let busy = true
  let error = ''
  let refresh = 0
  let applied = 0
  let detail: UsageGroupedRow | null = null
  let device = false
  let loadSeq = 0
  let started = false
  let disposed = false
  let scrollEl: HTMLElement | null = null
  let lastQueryKey: readonly [boolean, boolean, number, number, Readonly<Record<string, UsagePrices>>] | null = null
  const listeners = new Set<() => void>()
  let snapshot: UsagePageSnapshot = { prefs, viewMetric, data, busy, error, detail, device }

  const query = (input: Record<string, unknown>) => workspace.providers({ action: 'usage', ...input })
  const emit = () => {
    if (disposed) return
    snapshot = { prefs, viewMetric, data, busy, error, detail, device }
    for (const fn of listeners) fn()
  }
  const select = (value: UsageGroupedRow | null) => {
    if (disposed) return
    detail = value
    scrollEl?.scrollTo(0, 0)
    emit()
  }
  const setDevice = (value: boolean) => {
    if (disposed) return
    device = value
    emit()
  }
  const setScrollElement = (node: HTMLElement | null) => {
    scrollEl = node
  }

  function syncLoad() {
    if (disposed || !prefs) return
    const currentPrefs = prefs
    const limits = effectiveMetric(currentPrefs, viewMetric) === 'limits'
    const key: readonly [boolean, boolean, number, number, Readonly<Record<string, UsagePrices>>] = [
      true, limits, currentPrefs.days, refresh, currentPrefs.prices,
    ]
    if (lastQueryKey && key.every((v, i) => Object.is(v, lastQueryKey?.[i]))) return
    lastQueryKey = key
    const seq = ++loadSeq
    const isLive = () => !disposed && seq === loadSeq
    const force = applied !== refresh
    applied = refresh
    busy = true
    error = ''
    emit()

    const run = async () => {
      if (!limits) {
        const args = { mode: 'history', days: currentPrefs.days, prices: currentPrefs.prices }
        const first = parseHistoryResponse(await query({ ...args, provisional: !force, refresh: force }), currentPrefs.days)
        if (!isLive()) return
        data = first
        emit()
        if (first.refreshing) {
          const updated = parseHistoryResponse(await query(args), currentPrefs.days)
          if (!isLive()) return
          data = updated
          emit()
        }
        return
      }
      const pending = markPending(parseProvidersResponse(await query({ mode: 'index', days: currentPrefs.days })), force)
      if (!isLive()) return
      data = { providers: pending, days: currentPrefs.days, limits: true }
      emit()
      await resolvePendingLimits({
        query,
        days: currentPrefs.days,
        force,
        targets: pending.filter(p => p.pending),
        isLive,
        onResolved(id, resolved) {
          if (!data) return
          data = {
            ...data,
            providers: data.providers.map(entry =>
              entry.id !== id ? entry : resolved || { ...entry, pending: false, notice: '查询失败，请刷新后重试。' }),
          }
          emit()
        },
      })
      if (isLive()) onUpdated?.()
    }

    run()
      .catch(err => {
        if (isLive()) {
          error = errorMessage(err)
          emit()
        }
      })
      .finally(() => {
        if (isLive()) {
          busy = false
          emit()
        }
      })
  }

  function change(changes: Partial<UsagePreferences>) {
    if (disposed || !prefs) return
    if (changes.metric) viewMetric = null
    const next: UsagePreferences = { ...prefs, ...changes }
    if (!changes.prices) {
      detail = null
      scrollEl?.scrollTo(0, 0)
    }
    prefs = next
    emit()
    syncLoad()
    query({ mode: 'preferences', value: next })
      .then(() => { if (!disposed) onUpdated?.() })
      .catch(err => {
        if (!disposed) {
          error = errorMessage(err)
          emit()
        }
      })
  }

  function requestRefresh() {
    if (disposed) return
    if (prefs) {
      refresh++
      syncLoad()
    } else {
      prefs = initialPrefs
      emit()
      syncLoad()
    }
  }

  async function enable(id: string) {
    if (disposed) return
    busy = true
    emit()
    try {
      const rows = await workspace.providers({ action: 'read' })
      if (disposed) return
      const list = Array.isArray(rows) ? rows : []
      const row = list.find((entry): entry is Record<string, unknown> => isRecord(entry) && entry.id === id)
      if (!row) throw new Error('未找到对应的提供方配置。')
      const config = Object.fromEntries(Object.keys(defaults(id)).map(k => [k, row[k]]))
      await workspace.providers({ action: 'save', id, config: { ...config, usageAccess: true } })
      if (disposed) return
      refresh++
      syncLoad()
    } catch (err) {
      if (!disposed) {
        error = errorMessage(err)
        busy = false
        emit()
      }
    }
  }

  function handleKeyDown(rawEvent: Event) {
    if (disposed || !dialog.open || !(rawEvent instanceof KeyboardEvent) || rawEvent.isComposing) return
    const limits = effectiveMetric(prefs, viewMetric) === 'limits'
    if (rawEvent.key === 'Escape') {
      const filter = dialog.querySelector('details[open]')
      if (filter && 'open' in filter) filter.open = false
      else if (detail) select(null)
      else dialog.close()
    } else if (hasClosest(rawEvent.target) && rawEvent.target.closest('input,textarea,select,details[open]')) {
      return
    } else if ((rawEvent.metaKey || rawEvent.ctrlKey) && rawEvent.shiftKey && /^Digit[1-4]$/.test(rawEvent.code) && !limits) {
      const period = periods[Number(rawEvent.code.at(-1)) - 1]
      if (period === undefined) return
      change({ days: period })
    } else if (!rawEvent.ctrlKey && !rawEvent.metaKey && !rawEvent.altKey && Object.hasOwn(metricKeys, rawEvent.key)) {
      change({ metric: metricKeys[rawEvent.key] })
    } else {
      return
    }
    rawEvent.preventDefault()
    rawEvent.stopImmediatePropagation()
  }

  function start() {
    if (started || disposed) return
    started = true
    window.addEventListener('keydown', handleKeyDown, true)
    query({ mode: 'preferences' })
      .then(raw => {
        if (disposed || prefs) return
        prefs = raw ? parsePreferences(raw) : initialPrefs
        emit()
        syncLoad()
      })
      .catch(err => {
        if (!disposed && !prefs) {
          error = errorMessage(err)
          busy = false
          emit()
        }
      })
  }

  function dispose() {
    if (disposed) return
    disposed = true
    loadSeq++
    window.removeEventListener('keydown', handleKeyDown, true)
    limitsClock.dispose()
    listeners.clear()
  }

  return {
    workspace,
    limitsClock,
    start,
    dispose,
    change,
    select,
    setDevice,
    setScrollElement,
    requestRefresh,
    enable,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export type PageController = ReturnType<typeof createPageController>

export interface QuotaBarControllerOptions {
  readonly workspace: UsageWorkspace
  readonly bar: { hidden: boolean | string }
  readonly refreshIntervalMs?: number
  readonly defaultDays?: number
}

export function createQuotaBarController(options: QuotaBarControllerOptions) {
  const { workspace, bar, refreshIntervalMs = limitsRefreshMs, defaultDays = daysList[0] ?? 1 } = options
  let signal: UsageStripSignal = { enabled: false, ready: false, version: 0, providerSig: '' }
  let providers: UsageProvider[] = []
  let hidden: string[] = []
  let busy = false
  let locale = currentLocale()
  let loadSeq = 0
  let loaded = false
  let disposed = false
  let timer: ReturnType<typeof setInterval> | null = null
  let localeUnsub: (() => void) | null = null
  const listeners = new Set<() => void>()

  const computeShow = () => Boolean(signal.enabled && signal.ready && visibleQuotaProviders(providers, hidden).length)
  const buildSnapshot = (): UsageQuotaBarSnapshot => {
    const show = computeShow()
    bar.hidden = !show
    return { signal, providers, hidden, busy, locale, show }
  }
  let snapshot: UsageQuotaBarSnapshot = buildSnapshot()

  const emit = () => {
    snapshot = buildSnapshot()
    for (const fn of listeners) fn()
  }
  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
  const syncTimer = () => {
    const active = !disposed && listeners.size > 0 && signal.enabled && signal.ready
    if (!active) {
      stopTimer()
      return
    }
    if (timer === null) {
      timer = setInterval(() => {
        if (!document.hidden) void load(false)
      }, refreshIntervalMs)
    }
  }

  async function load(force: boolean) {
    if (disposed || !signal.enabled || !signal.ready) return
    const seq = ++loadSeq
    const isLive = () => !disposed && seq === loadSeq
    const query = (input: Record<string, unknown>) => workspace.providers({ action: 'usage', ...input })
    busy = true
    emit()
    try {
      const [prefRes, indexRes] = await Promise.all([
        query({ mode: 'preferences' }).catch(() => null),
        query({ mode: 'index', days: defaultDays }),
      ])
      if (!isLive()) return
      const nextHidden = extractHidden(prefRes)
      const pending = markPending(parseProvidersResponse(indexRes, true), force)
      hidden = nextHidden
      providers = pending
      emit()
      const targets = visibleQuotaProviders(pending, nextHidden).filter(p => p.pending)
      await resolvePendingLimits({
        query,
        days: defaultDays,
        force,
        targets,
        isLive,
        onResolved(id, resolved) {
          providers = providers.map(entry =>
            entry.id !== id ? entry : resolved || { ...entry, pending: false, notice: entry.notice || tr('usage.bar.warning') })
          emit()
        },
      })
    } catch {
      /* Preserve prior readings if index lookup fails. */
    } finally {
      if (isLive()) {
        busy = false
        emit()
      }
    }
  }

  function deactivate() {
    loadSeq++
    stopTimer()
    localeUnsub?.()
    localeUnsub = null
    loaded = false
  }

  function updateSignal(next: UsageStripSignal) {
    if (disposed) return
    const changed = signal.enabled !== next.enabled || signal.ready !== next.ready ||
      signal.version !== next.version || signal.providerSig !== next.providerSig
    if (!changed) return
    signal = next
    if (!signal.enabled || !signal.ready) {
      loadSeq++
      providers = []
      busy = false
      loaded = false
      stopTimer()
      emit()
      return
    }
    syncTimer()
    if (listeners.size > 0) {
      loaded = true
      void load(false)
    } else {
      emit()
    }
  }

  function refresh() {
    if (disposed || !signal.enabled || !signal.ready) return
    loaded = true
    void load(true)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    deactivate()
    listeners.clear()
  }

  return {
    updateSignal,
    refresh,
    dispose,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      const wasEmpty = listeners.size === 0
      if (wasEmpty && !disposed) {
        localeUnsub = onLocaleChange(() => {
          locale = currentLocale()
          emit()
        })
        locale = currentLocale()
        snapshot = buildSnapshot()
        if (signal.enabled && signal.ready && !loaded) {
          loaded = true
          // Mark busy synchronously before registering the listener to avoid re-entrant notifications.
          const loadPromise = load(false)
          listeners.add(listener)
          syncTimer()
          void loadPromise
          return () => {
            listeners.delete(listener)
            if (listeners.size === 0) deactivate()
          }
        }
      }
      listeners.add(listener)
      if (wasEmpty && !disposed) syncTimer()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) deactivate()
      }
    },
  }
}

export type QuotaBarController = ReturnType<typeof createQuotaBarController>

export function Logo({ p }: { readonly p: { readonly driver: string } }) {
  const { driver } = p
  const ref = useCallback((node: HTMLSpanElement | null) => {
    if (!node) return
    const icon = document.getElementById('sidebar-' + driver)
    if (hasCloneableContent(icon)) node.replaceChildren(icon.content.cloneNode(true))
    return () => { node.replaceChildren() }
  }, [driver])
  return <span className="u-logo" ref={ref} aria-hidden="true" />
}

function Options<V extends string | number>({ items, value, change, label }: {
  readonly items: readonly (readonly [V, string])[]
  readonly value: V
  readonly change: (next: V) => void
  readonly label: string
}) {
  return <div role="group" aria-label={label} className="u-select">
    {items.map(([v, name]) => <button key={v} aria-pressed={v === value} onClick={() => change(v)}>{name}</button>)}
  </div>
}

export function Filter({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  const ref = useCallback((node: HTMLDetailsElement | null) => {
    if (!node) return
    const close = (event: PointerEvent) => {
      if (typeof Node !== 'undefined' && event.target instanceof Node && !node.contains(event.target)) {
        node.open = false
      }
    }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [])
  return <details ref={ref} className="u-filter">
    <summary><span>{title}</span><ChevronDown /></summary>
    <div role="menu">{children}</div>
  </details>
}

export function Chart({ rows, providers, metric, data, days }: {
  readonly rows: readonly UsageHistoryRow[]
  readonly providers: readonly UsageProvider[]
  readonly metric: UsageMetric
  readonly data: { readonly since: number }
  readonly days: number
}) {
  const [hover, highlight] = useState<number | null>(null)
  const { times, labels, series } = useMemo(
    () => chartData(rows, providers, data.since, days, metric),
    [rows, providers, data.since, days, metric],
  )
  const format = metric === 'cost' ? money : tokens
  const index = hover === null ? null : Math.min(hover, times.length - 1)
  const left = (i: number) => i / Math.max(1, times.length - 1) * 100 + '%'
  return <div className="u-trend">
    <h3>{days === 1 ? '每小时' : '每日'}{metric === 'cost' ? '费用' : '处理的 token'}</h3>
    <div className="u-chart" role="img" aria-label="各提供方用量趋势" tabIndex={0}
      onPointerLeave={() => highlight(null)} onBlur={() => highlight(null)}
      onKeyDown={e => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault()
          highlight(Math.max(0, Math.min(times.length - 1, (index ?? times.length) + (e.key === 'ArrowLeft' ? -1 : 1))))
        }
      }}
      onPointerMove={e => {
        const box = e.currentTarget.getBoundingClientRect()
        if (box.width > 0) highlight(Math.max(0, Math.min(times.length - 1, Math.round((e.clientX - box.left) / box.width * (times.length - 1)))))
      }}>
      {labels.map((v, i) => <div key={i} className="u-grid" style={{ top: i * 100 / 3 + '%' }}><span>{v ? format(v) : '0'}</span></div>)}
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        {series.filter(p => p.values.some(Boolean)).map(p => <g key={p.id}>
          <path fill={p.color} opacity=".115" d={p.path + ' L100 100 H0Z'} />
          <path fill="none" vectorEffect="non-scaling-stroke" strokeWidth="1.8" stroke={p.color} d={p.path} />
        </g>)}
      </svg>
      {[0, Math.floor(times.length / 2), times.length - 1].map((i, j) =>
        <small key={i} style={{ left: left(i), transform: 'translateX(-' + j * 50 + '%)' }}>{when(times[i], days)}</small>)}
      {index !== null && <div className="u-marker" style={{ left: left(index) }}>
        <div style={index >= times.length / 2 ? { right: 8 } : { left: 8 }}>
          <strong>{when(times[index], days)}</strong>
          {series.map(p => <div className="u-flex" key={p.id}><i style={{ background: p.color }} />{p.name}<b>{format(p.values[index])}</b></div>)}
        </div>
      </div>}
    </div>
  </div>
}

function Mix({ total, metric }: { readonly total: UsageTotals; readonly metric: UsageMetric }) {
  const cost = metric === 'cost'
  const values = cost ? [total.inputCost, total.readCost, total.writeCost, total.outputCost]
    : [total.input, total.cached, total.writes, total.output]
  const names = ['输入', '缓存读取', '缓存写入', '输出']
  if (!values.reduce((a, b) => a + b, 0)) return null
  return <div className="u-mix">
    <h3>按类型统计的{cost ? '费用' : ' token'}</h3>
    <div className="u-stripe">{values.map((v, i) => v > 0 && <span key={i} style={{ flex: v }} className={'u-c' + i} />)}</div>
    <div className="u-legend">{values.map((v, i) => v > 0 && <span key={i}><i className={'u-c' + i} />{names[i]} {(cost ? money : tokens)(v)}</span>)}</div>
    {!!total.premium && cost && <small>其中加速溢价 {money(total.premium)}</small>}
  </div>
}

function Totals({ total, metric }: { readonly total: UsageTotals; readonly metric: UsageMetric }) {
  const rows: readonly (readonly [string, number])[] = [
    ['处理的 token', total.total], ['缓存的输入', total.cached], ['未缓存的输入', total.input],
    ['输出', total.output], ['缓存节省', total.savings],
  ]
  return <section className="u-totals">
    <h3>总计</h3>
    <div>{rows.map(([label, n], i) => <div key={label} title={n.toLocaleString()}>
      <small>{label}</small><strong>{i === 4 ? (total.unpriced === total.requests ? '—' : money(n)) : tokens(n)}</strong>
    </div>)}</div>
    <Mix total={total} metric={metric} />
  </section>
}

function Prices({ model, list, custom, save }: {
  readonly model: string
  readonly list: UsagePriceList | undefined
  readonly custom: Readonly<Record<string, UsagePrices>>
  readonly save: (next: Record<string, UsagePrices>) => void
}) {
  const [issue, set] = useState('')
  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const rawNumber = (key: string, fallback: number): number => {
      const value = form.get(key)
      if (typeof value !== 'string') return Number.NaN
      return value === '' ? fallback : Number(value)
    }
    const input = rawNumber(priceFields[0], 0)
    const item: UsagePrices = {
      inputCostPerMillionTokens: input,
      cacheReadCostPerMillionTokens: rawNumber(priceFields[1], input),
      cacheWriteCostPerMillionTokens: rawNumber(priceFields[2], input),
      outputCostPerMillionTokens: rawNumber(priceFields[3], input),
    }
    if (!Object.values(item).every(v => Number.isFinite(v) && v >= 0 && v <= 1e9)) return set('请检查单价。')
    set('')
    save({ ...custom, [model]: item })
  }
  const reset = () => {
    const next: Record<string, UsagePrices> = {}
    for (const [k, v] of Object.entries(custom)) {
      if (k !== model) next[k] = v
    }
    save(next)
  }
  return <form className="u-prices" onSubmit={handleSubmit}>
    <h3>模型单价 <small>每百万 token 的美元价格 · 适用于所有同名模型</small></h3>
    <div className="u-flex">{priceFields.map((key, i) => <label key={key}>{['输入', '缓存读取', '缓存写入', '输出'][i]}
      <input type="number" min="0" step="any" name={key} required={i === 0 || i === 3}
        placeholder={list?.[i] != null ? String(list[i]) : (i === 1 || i === 2 ? '沿用输入' : '未定价')}
        defaultValue={custom[model]?.[key] ?? list?.[i] ?? ''} />
    </label>)}</div>
    <button type="submit">保存单价</button>
    {custom[model] && <button type="button" onClick={reset}>恢复默认</button>}
    <small>{issue}</small>
  </form>
}

function Breakdown({ rows, providers, total, days, metric, detail, select }: {
  readonly rows: readonly UsageHistoryRow[]
  readonly providers: readonly UsageProvider[]
  readonly total: UsageTotals
  readonly days: number
  readonly metric: UsageMetric
  readonly detail: UsageGroupedRow | null
  readonly select: (row: UsageGroupedRow | null) => void
}) {
  const [tab, setTab] = useState<'model' | 'time'>('model')
  const [sort, setSort] = useState<{ readonly key: 'name' | UsageMetric; readonly order: 1 | -1 } | null>(null)
  const by = detail ? 'time' : tab
  const other: UsageMetric = metric === 'cost' ? 'total' : 'cost'
  const providerById = useMemo(() => new Map(providers.map(p => [p.id, p])), [providers])
  const data: UsageGroupedRow[] = useMemo(() => {
    const list: UsageGroupedRow[] = grouped(rows, by, metric)
    if (sort) {
      list.sort((a, b) => sort.order * (sort.key === 'name'
        ? (by === 'model' ? a.model.localeCompare(b.model) : Number(a.key) - Number(b.key))
        : a[sort.key] - b[sort.key]))
    }
    return list
  }, [rows, by, metric, sort])
  const label = days === 1 ? '小时' : '天'
  const order = (key: 'name' | UsageMetric) => setSort({ key, order: sort?.key === key ? (sort.order === 1 ? -1 : 1) : -1 })
  const headers: readonly (readonly ['name' | UsageMetric | 'share', string])[] = [
    ['name', by === 'model' ? '模型' : label], [metric, metric === 'cost' ? '费用' : 'token'],
    ['share', '占比'], [other, other === 'cost' ? '费用' : 'token'],
  ]
  return <section className="u-break">
    <div className="u-flex"><h3>明细</h3>
      {!detail && <Options items={[['model', '模型'], ['time', label]]} value={by} label="明细维度" change={v => { setTab(v); setSort(null) }} />}
    </div>
    <table><thead><tr><th>#</th>
      {headers.map(([k, v]) => <th key={k}>
        <button onClick={() => order(k === 'share' ? metric : k)}>{v}{sort?.key === k ? (sort.order === 1 ? ' ↑' : ' ↓') : ''}</button>
      </th>)}
    </tr></thead><tbody>
      {data.map((r, i) => {
        const p = providerById.get(r.id)
        if (!p) return null
        const share = percent(r[metric], total[metric])
        return <tr key={r.key} onClick={by === 'model' ? () => select(r) : undefined}>
          <td>{i + 1}</td>
          <td>{by === 'model' ? <button className="u-flex" title={p.name + ' · ' + r.model}><Logo p={p} /><span>{r.model}</span></button> : when(Number(r.key), days)}
            <div className="u-share" style={{ width: share / 2 + '%', background: by === 'model' ? p.color : 'var(--cf-accent)' }} /></td>
          <td>{display(r, metric)}</td><td>{total[metric] && display(r, metric) !== '—' ? share.toFixed(1) + '%' : '—'}</td>
          <td>{display(r, other)}</td>
        </tr>
      })}
    </tbody></table>
  </section>
}

function WindowBar({ slot, now }: { readonly slot: QuotaWindow & { readonly remaining: number }; readonly now: number }) {
  const { remaining, tick, pace } = quotaBar(slot, now)
  const paceEntry = pace ? paces[pace] : undefined
  const Icon = paceEntry?.[0]
  const title = paceEntry?.[1]
  const reset = resetText(slot.resetsAt, now)
  return <div className="u-window">
    <div>{slot.label && <div className="u-window-label">{slot.label}</div>}
      <div className="u-number"><strong>{remaining}%</strong>剩余
        {Icon && title && <span title={title}><Icon aria-label={title} /></span>}</div>
    </div>
    <div className="u-meter" role="meter" aria-label={(slot.label || '额度') + '剩余'} aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={remaining} title={slot.resetsAt ? '重置时间 ' + new Date(slot.resetsAt).toLocaleString() : undefined}>
      <div className="u-fill" style={{ width: remaining + '%' }} />
      {tick !== null && <i style={{ left: tick + '%' }} title={'周期剩余 ' + tick + '%'} />}
      {reset && <span><RotateCw />{reset}</span>}
    </div>
  </div>
}

export function Limits({ providers, clock }: { readonly providers: readonly UsageProvider[]; readonly clock: ClockStore }) {
  const now = useSyncExternalStore(clock.subscribe, clock.getSnapshot)
  return <div className="u-cards">{providers.map(p =>
    <section className="u-quota" key={p.id}>
      <h3 className="u-flex" title={p.checked ? '检查于 ' + new Date(p.checked).toLocaleString() : undefined}>
        <Logo p={p} />{p.name}{p.driver === 'dsh' && <small>预充值余额</small>}</h3>
      {p.balances?.map((b, i) => b && <div key={b.currency ?? i} className="u-balance">
        <small>可用余额 · {b.currency}</small>
        <strong>{b.currency === 'CNY' ? '¥' : 'US$'}{b.remaining}</strong>
        <div className="u-flex"><span>充值余额 {b.paid}</span><span>赠送余额 {b.gift}</span></div>
        {!p.available && <small>当前账户不可用</small>}
      </div>)}
      {p.windows?.filter(isValidWindow).map((w, i) => <WindowBar key={i} slot={w} now={now} />)}
      {!p.balances?.length && !p.windows?.length && <p>{p.pending ? '正在查询…' : p.notice || '当前账户未返回额度信息。'}</p>}
      {p.notice && (p.windows?.length || p.balances?.length) ? <small>{p.notice}</small> : null}
    </section>,
  )}</div>
}

export function Overview({ data, providers, prefs, detail, select, change }: {
  readonly data: Extract<UsagePageData, { readonly limits: false }>
  readonly providers: readonly UsageProvider[]
  readonly prefs: UsagePreferences
  readonly detail: UsageGroupedRow | null
  readonly select: (row: UsageGroupedRow | null) => void
  readonly change: (changes: Partial<UsagePreferences>) => void
}) {
  const { days, prices } = prefs
  const metric: UsageMetric = prefs.metric === 'tokens' ? 'total' : 'cost'
  const { rows, summary, items, hasWarnings } = useMemo(() => {
    const providerIds = new Set(providers.map(p => p.id))
    const byProvider = new Map<string, UsageHistoryRow[]>()
    const filtered: UsageHistoryRow[] = []
    for (const r of data.rows) {
      if (!providerIds.has(r.id)) continue
      if (detail && (r.id !== detail.id || r.model !== detail.model)) continue
      filtered.push(r)
      const bucket = byProvider.get(r.id)
      if (bucket) bucket.push(r)
      else byProvider.set(r.id, [r])
    }
    const itemsList = providers
      .filter(p => !detail || p.id === detail.id)
      .map(p => ({ ...p, stats: sum(byProvider.get(p.id) || []) }))
      .sort((a, b) => b.stats[metric] - a.stats[metric])
    return {
      rows: filtered,
      summary: sum(filtered),
      items: itemsList,
      hasWarnings: data.warnings.some(id => providerIds.has(id)),
    }
  }, [data.rows, data.warnings, providers, detail, metric])
  const model = detail?.model
  return <>
    {detail && <button className="u-back u-flex" onClick={() => select(null)}><ChevronLeft />所有模型 / {model}</button>}
    <div className="u-summary">
      <div className="u-highlights">
        <div className="u-big">{display(summary, metric)}</div>
        <small>{summary.sessions} 个会话{metric === 'cost' && (summary.reported === summary.requests && summary.requests ? ' · 提供方报告' :
          summary.reported ? ' · 提供方报告和 API 估算' : ' · API 估算')}</small>
        {items.map(p => <div key={p.id} className="u-item">
          <div className="u-flex"><i style={{ background: p.color }} /><Logo p={p} /><span>{p.name}</span>
            {!!p.stats.sessions && <small>{p.stats.sessions} 个会话</small>}<strong>{display(p.stats, metric)}</strong></div>
          {!!p.stats.requests && <small>占{metric === 'cost' ? '费用' : ' token '}的 {summary[metric] && display(p.stats, metric) !== '—' ?
            percent(p.stats[metric], summary[metric]).toFixed(1) + '%' : '—'} · {metric === 'cost' ? tokens(p.stats.total) + ' token' : costOf(p.stats)}</small>}
        </div>)}
      </div>
      <Chart rows={rows} providers={items} metric={metric} data={data} days={days} />
    </div>
    {providers.map(p => p.notice && <p key={p.id}>{p.notice}</p>)}
    {hasWarnings && <p>部分本机历史暂时无法读取，统计可能不完整。</p>}
    {!!summary.unpriced && <p>{summary.unpriced} 次请求缺少单价，已计入 token，未计入费用。点击模型可补充单价。</p>}
    {rows.length ? <>
      <Totals total={summary} metric={metric} />
      {detail && model !== undefined && <Prices key={model + JSON.stringify(prices[model])} model={model} custom={prices} list={data.prices[model]} save={next => change({ prices: next })} />}
      <Breakdown key={detail?.key || metric} rows={rows} providers={providers} total={summary} days={days} metric={metric} detail={detail} select={select} />
    </> : <p>此时间段没有可用的本机用量记录。</p>}
    <small>统计本机 CLI 历史。同一目录只计一次。API 估算不代表订阅账单或充值扣款。</small>
  </>
}

export function Page({ controller, dialog }: { readonly controller: PageController; readonly dialog: UsageDialogLike }) {
  const { prefs, viewMetric, data, busy, error, detail, device } = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const { days, hidden } = prefs || initialPrefs
  const metric = effectiveMetric(prefs, viewMetric)
  const limits = metric === 'limits'
  const host = controller.workspace.view().state.deviceName || '本机'
  const providers = (data?.providers || []).map(p => ({ ...p, color: p.color || colors[p.driver] }))
  const hiddenSet = new Set(hidden)
  const visible = providers.filter(p => !hiddenSet.has(p.id))
  const active = visible.filter(p => p.access && p.plugin)
  const readyData = data && data.limits === limits && data.days === days ? data : null

  return <>
    <div className="u-bar u-flex">
      <b>用量</b><span>/</span>
      <Filter title={device ? host : '所有环境'}>
        {[false, true].map(v => <button role="menuitemradio" aria-checked={v === device} key={String(v)}
          onClick={e => {
            controller.setDevice(v)
            const menu = e.currentTarget.closest('details')
            if (menu) menu.open = false
          }}>
          {v && <Laptop />}{v ? host : '所有环境'}{device === v && <Check />}</button>)}
      </Filter>
      <span>/</span>
      <Filter title={visible.length === providers.length ? '所有提供方' : visible.length === 1 ? visible[0].name : visible.length + ' 个提供方'}>
        <button role="menuitemcheckbox" aria-checked={!hidden.length} onClick={() => controller.change({ hidden: [] })}>所有提供方{!hidden.length && <Check />}</button>
        {providers.map(p => <button key={p.id} role="menuitemcheckbox" aria-checked={!hiddenSet.has(p.id)}
          onClick={() => controller.change({ hidden: hiddenSet.has(p.id) ? hidden.filter(id => id !== p.id) : [...hidden, p.id] })}>
          <Logo p={p} />{p.name}{!hiddenSet.has(p.id) && <Check />}</button>)}
      </Filter>
      <div className="u-controls u-flex">
        {!limits && <Options label="时间范围" value={days} change={nextDays => controller.change({ days: nextDays })}
          items={daysList.map(d => [d, d === 1 ? '过去 24 小时' : d + ' 天'] as const)} />}
        <Options label="用量类型" value={metric} change={nextMetric => controller.change({ metric: nextMetric })} items={modes} />
        <button className="u-tool" title="刷新" aria-label="刷新" disabled={busy} onClick={() => controller.requestRefresh()}><RefreshCw className={busy ? 'u-spin' : ''} /></button>
        <button className="u-tool" aria-label="关闭" title="关闭（Esc）" onClick={() => dialog.close()}><X /></button>
      </div>
    </div>
    <div className="u-scroll" ref={controller.setScrollElement} aria-busy={busy}>
      <div className="u-main">
        {error && <p role="alert">{error}</p>}
        {readyData ? <>
          {!visible.length && <button className="u-link" onClick={() => controller.change({ hidden: [] })}>显示所有提供方</button>}
          {!!active.length && (readyData.limits
            ? <Limits providers={active} clock={controller.limitsClock} />
            : prefs && <Overview data={readyData} providers={active} prefs={prefs} detail={detail} select={controller.select} change={controller.change} />)}
          {visible.some(p => !p.access || !p.plugin) && <section className="u-permissions">
            <h3>用量访问</h3>
            <small>{tr('models.usageNotice')}</small>
            {visible.filter(p => !p.access || !p.plugin).map(p => <div key={p.id} className="u-flex"><Logo p={p} />{p.name}
              {p.plugin ? <button className="u-link" onClick={() => void controller.enable(p.id)}>启用用量访问</button> : <small>请先在插件中启用执行器并重启</small>}
            </div>)}
          </section>}
        </> : busy && <p role="status">正在读取用量…</p>}
      </div>
    </div>
  </>
}

function quotaTooltip(provider: UsageProvider, item: ReturnType<typeof quotaStripItem>, now: number): string {
  const lines = [provider.name]
  if (item.kind === 'percent') {
    for (const w of item.windows) {
      const base = tr('usage.bar.window', { label: w.label ? w.label + ' · ' : '', used: w.used, remaining: w.remaining })
      const reset = w.resetsAt ? resetText(w.resetsAt, now) : ''
      lines.push(reset ? base + ' · ' + tr('usage.bar.resetAt', { time: reset }) : base)
    }
    if (item.notice) lines.push(item.notice)
  } else if (item.kind === 'balance') {
    for (const b of item.balances) {
      lines.push(tr('usage.bar.balance', { currency: b.currency ?? '', amount: b.remaining }))
    }
    if (item.unavailable) lines.push(tr('usage.bar.unavailable'))
    if (item.notice) lines.push(item.notice)
  } else if (item.kind === 'pending') {
    lines.push(tr('usage.bar.loading'))
  } else {
    lines.push(item.notice || tr('usage.bar.warning'))
  }
  if (provider.checked) {
    lines.push(tr('usage.bar.checkedAt', { time: new Date(provider.checked).toLocaleTimeString() }))
  }
  lines.push(tr('usage.bar.openDetails'))
  return lines.join('\n')
}

export function QuotaBar({ controller, openLimits }: {
  readonly controller: QuotaBarController
  readonly openLimits: (trigger: HTMLButtonElement) => void
}) {
  const { providers, hidden, busy, show } = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  if (!show) return null
  const items = visibleQuotaProviders(providers, hidden)
  const now = Date.now()
  return <div className="u-strip">
    <span className="u-strip-label">{tr('usage.bar.used')}</span>
    <div className="u-strip-list" role="group" aria-label={tr('usage.bar.label')}>
      {items.map(p => {
        const item = quotaStripItem(p)
        const title = quotaTooltip(p, item, now)
        const summary = item.kind === 'percent' ? item.used + '%'
          : item.kind === 'balance' ? item.text
          : item.kind === 'pending' ? tr('usage.bar.loading')
          : tr('usage.bar.warning')
        const tone = item.kind === 'percent' ? item.tone
          : item.kind === 'balance' && item.unavailable ? 'warn'
          : 'normal'
        return <button key={p.id} type="button" className="u-strip-item"
          data-kind={item.kind} data-tone={tone}
          title={title} aria-label={`${p.name} ${summary}`}
          onClick={e => openLimits(e.currentTarget)}>
          <Logo p={p} />
          {item.kind === 'percent' ? <span className="u-strip-val">{item.used}<small>%</small></span>
            : item.kind === 'balance' ? <span className="u-strip-val u-strip-bal">{item.text}</span>
            : item.kind === 'pending' ? <span className="u-strip-pending">…</span>
            : <AlertTriangle className="u-strip-warn" aria-hidden="true" />}
        </button>
      })}
    </div>
    <button type="button" className="u-strip-refresh" disabled={busy}
      title={tr('usage.bar.refresh')} aria-label={tr('usage.bar.refresh')}
      onClick={() => controller.refresh()}>
      <RefreshCw className={busy ? 'u-spin' : ''} aria-hidden="true" />
    </button>
  </div>
}

export function createUsage(workspace: UsageWorkspace, beforeOpen: () => void): UsageController {
  const dialog = document.getElementById('workUsage')
  if (!(dialog instanceof HTMLDialogElement)) {
    return { sync() {}, dispose() {} }
  }
  const bar = document.getElementById('quotaBar')
  const root: Root = createRoot(dialog)
  const barRoot: Root | null = bar ? createRoot(bar) : null
  const barController = bar ? createQuotaBarController({ workspace, bar }) : null
  let pageController: PageController | null = null
  let returnFocus: HTMLElement | undefined
  let barMounted = false
  let stripSignal: UsageStripSignal = { enabled: false, ready: false, version: 0, providerSig: '' }

  const ensureBarMounted = () => {
    if (!barRoot || !barController || barMounted) return
    barMounted = true
    barRoot.render(<QuotaBar controller={barController} openLimits={trigger => openDialog('limits', trigger)} />)
  }
  const bumpBar = () => {
    if (!barController) return
    stripSignal = { ...stripSignal, version: stripSignal.version + 1 }
    barController.updateSignal(stripSignal)
    ensureBarMounted()
  }
  const disposePage = () => {
    pageController?.dispose()
    pageController = null
  }
  const openDialog = (initialMetric: UsageViewMetric | null = null, trigger?: HTMLElement) => {
    if (document.querySelector('dialog:modal')) return
    beforeOpen()
    returnFocus = trigger
    showDialog(dialog, returnFocus)
    disposePage()
    pageController = createPageController({ workspace, dialog, initialMetric, onUpdated: bumpBar })
    pageController.start()
    root.render(<Page controller={pageController} dialog={dialog} />)
  }
  const onDialogClose = () => {
    disposePage()
    root.render(null)
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true })
    bumpBar()
  }
  const settingsDialog = document.getElementById('workSettings')
  const onSettingsClose = () => {
    if (stripSignal.enabled && stripSignal.ready) bumpBar()
  }

  dialog.addEventListener('close', onDialogClose)
  settingsDialog?.addEventListener('close', onSettingsClose)
  const unbindBackdrop = dismissOnBackdrop(dialog)

  return {
    sync({ state, ready }) {
      const nextEnabled = Boolean(state.usage)
      const nextReady = Boolean(ready)
      const nextSig = providerSignature(state.providers)
      if (stripSignal.enabled !== nextEnabled || stripSignal.ready !== nextReady || stripSignal.providerSig !== nextSig) {
        stripSignal = { ...stripSignal, enabled: nextEnabled, ready: nextReady, providerSig: nextSig }
        barController?.updateSignal(stripSignal)
        ensureBarMounted()
      }
      if (dialog.open && (!nextEnabled || !nextReady)) dialog.close()
    },
    dispose() {
      dialog.removeEventListener('close', onDialogClose)
      settingsDialog?.removeEventListener('close', onSettingsClose)
      unbindBackdrop()
      disposePage()
      barController?.dispose()
      root.render(null)
      barRoot?.render(null)
    },
  }
}
