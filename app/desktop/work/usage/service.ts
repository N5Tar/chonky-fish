import { Worker } from 'node:worker_threads'
import { homedir } from 'node:os'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { providerNames } from '../algorithms/provider-settings.ts'
import { validPrices } from '../algorithms/usage-settings.ts'
import { usageStart } from './algorithms/history.ts'
import type { SummarySource, UsageSummary } from './algorithms/history.ts'
import type { PriceOverride } from './algorithms/pricing.ts'
import { cursorHistory, hasCursorAccess } from './cursor.ts'
import type { UsageRuntime } from './cursor.ts'
import { readLimits } from './limits.ts'
import { home } from '../provider-credentials.ts'
import { usedPercent } from './algorithms/limits.ts'
import type { PrepaidBalance, QuotaResult, QuotaWindow } from './algorithms/limits.ts'
import type { ScanEntry, UsageDriver } from './reader.ts'

export type UsageQueryMode = 'index' | 'limits' | 'history'
export interface MonitorCacheRequest {
  action: 'read' | 'scan' | 'write' | 'clear'
  scope: string
  sourceFingerprint?: string
  maxIncludedTimestamp?: number | null
  nextTimestamp?: number | null
  data?: unknown
}
export interface UsageQueryInput {
  mode: UsageQueryMode; days: number; prices?: Record<string, PriceOverride>
  refresh?: boolean; instance?: string; provisional?: boolean
  // Internal monitor query. Never accepted from providerSettings input.
  monitor?: { now: number; cache?: MonitorCacheRequest }
}
export interface UsageProviderConfig {
  id: string; driver: string; name?: string; color?: string; usageAccess?: boolean
  plugin?: boolean; generation?: string | number; available?: boolean; reason?: string
}
interface UsageProviderInfo {
  id: string; driver: string; name: string | undefined; color: string | undefined
  access: boolean | undefined; plugin: boolean | undefined; notice?: string; pending?: boolean
  windows?: QuotaWindow[]; checked?: number
}
interface QuotaValue { windows?: QuotaWindow[]; available?: boolean; balances?: PrepaidBalance[]; notice?: string; checked?: number }
interface QuotaCacheEntry { abort: AbortController; value?: QuotaValue; pending?: Promise<QuotaValue> | null; next?: number }
interface WorkerSummaryData extends UsageSummary { warnings: string[]; refreshing?: boolean }
export interface MonitorHistoryRecord {
  id: string; driver: string; timestampMs: number; requestDigest: string; turnDigest?: string
  input: number | null; read: number | null; write: number | null; output: number | null
  inputReported: boolean; readReported: boolean; writeReported: boolean; outputReported: boolean
}
interface WorkerMonitorData {
  monitorRecords: MonitorHistoryRecord[]; warnings: string[]; sourceFingerprint?: string
  maxIncludedTimestamp?: number | null; nextTimestamp?: number | null; cachedSnapshot?: unknown
}
type WorkerHistoryData = WorkerSummaryData | WorkerMonitorData | { miss: true }
export interface WorkerHistoryOptions {
  days: number; now: number; prices: Record<string, PriceOverride>; scope: string
  saved?: boolean; remote?: SummarySource[]; partial?: boolean; monitor?: boolean; monitorCache?: MonitorCacheRequest
}
interface HistoryRecord { scope: string; saved?: Promise<WorkerHistoryData>; data?: WorkerSummaryData; task?: Promise<WorkerSummaryData> | null; time?: number }
interface UsageServiceOptions { readQuota?: (driver: string, runtime: UsageRuntime, signal: AbortSignal) => Promise<QuotaResult>; clock?: () => number }

const { files, work } = DESKTOP
const config = work.usage
const names: Readonly<Record<string, string | undefined>> = providerNames
const periods: readonly number[] = config.periods
const isUsageDriver = (d: string): d is UsageDriver => d === 'agy' || d === 'codex' || d === 'grok' || d === 'dsh'
const isSummary = (data: WorkerHistoryData): data is WorkerSummaryData => 'rows' in data && Array.isArray(data.rows)

function directories(driver: UsageDriver, runtime: UsageRuntime): string[] {
  const paths = files.usageSources
  if (driver === 'agy') {
    const configured = runtime.env?.ANTIGRAVITY_DATA_DIR ?? process.env.ANTIGRAVITY_DATA_DIR
    const roots = configured?.split(',').map(s => s.trim().replace(/^~\//, homedir() + '/')).filter(isAbsolute)
    return (roots?.length ? roots : paths.agy.map(d => join(homedir(), d))).map(dir => {
      const child = join(dir, paths.conversations)
      return existsSync(child) ? child : dir
    })
  }
  if (driver === 'codex') {
    const dir = runtime.homePath || home(runtime, 'CODEX_HOME', files.codexHome)
    return [join(dir, paths.sessions), join(dir, paths.archived)]
  }
  const dir = driver === 'dsh' ? home(runtime, 'DSH_HOME', files.dshHome) : home(runtime, 'GROK_HOME', files.grokHome)
  return [join(dir, paths.sessions)]
}

export function usageService(directory?: string | null, { readQuota = readLimits, clock = Date.now }: UsageServiceOptions = {}) {
  let worker: Worker | null = null, serial = 0, closed = false, epoch = 0
  const jobs = new Map<number, { resolve: (d: WorkerHistoryData) => void; reject: (e: Error) => void }>()
  const cached = new Map<string, QuotaCacheEntry>(), summaries = new Map<number, HistoryRecord>()
  const controller = new AbortController()
  function history(entries: ScanEntry[], options: WorkerHistoryOptions): Promise<WorkerHistoryData> {
    if (!worker) {
      const active = worker = new Worker(new URL('./worker.ts', import.meta.url), {
        execArgv: [], workerData: directory && join(directory, files.workDirectory, files.workUsageCache),
      })
      active.on('message', ({ token, data }: { token: number; data?: WorkerHistoryData }) => {
        const job = jobs.get(token)
        if (data) job?.resolve(data)
        else job?.reject(new Error())
        jobs.delete(token)
      })
      active.on('error', () => {})
      active.once('exit', () => {
        if (worker !== active) return
        worker = null
        for (const job of jobs.values()) job.reject(new Error())
        jobs.clear()
      })
    }
    const token = ++serial
    return new Promise((resolve, reject) => {
      jobs.set(token, { resolve, reject })
      worker?.postMessage({ entries, options, token })
    })
  }
  function quota(id: string, driver: string, runtime: (id: string) => UsageRuntime, force?: boolean): Promise<QuotaValue> | QuotaValue {
    const previous = cached.get(id)
    if (previous?.pending) return previous.pending
    if (!force && previous?.value !== undefined && previous.next !== undefined && clock() < previous.next) return previous.value
    const abort = new AbortController()
    const signal = AbortSignal.any([controller.signal, abort.signal, AbortSignal.timeout(config.timeoutMs)])
    const entry: QuotaCacheEntry = { abort, value: previous?.value }
    cached.set(id, entry)
    entry.pending = Promise.resolve().then(() => readQuota(driver, runtime(id), signal))
      .then(data => ({ ...data, checked: clock() }))
      .catch((): QuotaValue => ({ ...entry.value, notice: entry.value?.checked ? '更新失败，仍显示上次查询结果。' : '查询失败，请检查登录和网络后重试。' }))
      .then(value => { entry.value = value; entry.next = clock() + config.limitsRefreshMs; entry.pending = null; return value })
    return entry.pending
  }

  async function query(
    { mode, days, prices = {}, refresh, instance, provisional, monitor }: UsageQueryInput,
    configs: readonly UsageProviderConfig[], runtime: (id: string) => UsageRuntime,
  ): Promise<{ providers: UsageProviderInfo[]; now: number } |
    (WorkerSummaryData & { providers: UsageProviderInfo[] }) | (WorkerMonitorData & { providers: UsageProviderInfo[] })> {
    const validPeriod = periods.includes(days) || (monitor !== undefined && [0, 7, 14, 30].includes(days))
    if (closed || !['index', 'limits', 'history'].includes(mode) || !validPeriod ||
        !validPrices(prices, work.maxModelNameChars) || (monitor && (!Number.isFinite(monitor.now) || mode !== 'history'))) throw new Error()
    const now = monitor?.now ?? clock(), entries: (ScanEntry & { generation: string | number | undefined })[] = []
    const pendingLimits: Promise<UsageProviderInfo>[] = [], providers: UsageProviderInfo[] = []
    const remote: { id: string; driver: string; generation: string | number | undefined }[] = []
    for (const c of configs) {
      const { id, driver } = c
      if (instance && instance !== id) continue
      const info: UsageProviderInfo = { id, driver, name: c.name || names[driver], color: c.color, access: c.usageAccess, plugin: c.plugin }
      providers.push(info)
      if (!info.access || !info.plugin) continue
      if (mode === 'history') {
        const options = runtime(id)
        if (driver === 'cursor' && !monitor) {
          if (hasCursorAccess(options)) remote.push({ id, driver, generation: c.generation })
          else info.notice = 'Cursor 历史用量需要在提供方环境变量中配置 CURSOR_API_KEY。'
        } else if (driver !== 'cursor' && isUsageDriver(driver)) entries.push({ id, driver, generation: c.generation, dirs: directories(driver, options) })
        continue
      }
      const prior = cached.get(id)
      if (mode === 'index') {
        Object.assign(info, prior?.value, { pending: !prior || !!prior.pending || prior.next === undefined || now >= prior.next })
        continue
      }
      if (!c.available && driver !== 'dsh' && driver !== 'cursor') { info.notice = c.reason || '执行器暂不可用'; continue }
      pendingLimits.push(Promise.resolve(quota(id, driver, runtime, refresh)).then(result => Object.assign(info, result)))
    }
    if (mode !== 'history') { await Promise.all(pendingLimits); return { providers, now } }
    if (monitor) {
      const monitorEpoch = epoch
      const data = await history(entries, { days, now, prices: {},
        scope: JSON.stringify([entries, usageStart(now, days), 'monitor', monitor.cache?.scope ?? null]),
        monitor: true, monitorCache: monitor.cache })
      if ('miss' in data || !('monitorRecords' in data)) throw new Error()
      if (monitorEpoch !== epoch || closed) throw new Error()
      return { providers, ...data }
    }
    // A period is shared by the cost and token tabs. Coalesce work even when
    // the original dialog closes, and keep the last answer during refresh.
    const scope = JSON.stringify([entries, remote, prices, usageStart(now, days)])
    let record = summaries.get(days)
    if (!record || record.scope !== scope) summaries.set(days, record = { scope })
    const current = epoch, opts = { days, now, prices, scope }
    if (provisional && !record.data && !record.task && directory && !remote.length) {
      record.saved ??= history([], { ...opts, saved: true }).catch(() => ({ miss: true as const }))
      const data = await record.saved
      if (!('miss' in data) && isSummary(data)) record.data ??= data
    }
    if (current !== epoch || closed) throw new Error()
    if (provisional && record.data && !refresh) {
      const refreshing = !!record.task || !!record.data.refreshing || (record.time !== undefined && now - record.time >= config.refreshMs)
      return { providers, ...record.data, refreshing }
    }
    const read = async (partial = false): Promise<WorkerSummaryData> => {
      const warnings: string[] = []
      const sources: SummarySource[] = partial ? [] : await Promise.all(remote.map(async ({ id, driver }) => {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(config.timeoutMs)])
        try { return { id, driver, records: await cursorHistory(runtime(id), usageStart(now, days), now, signal) } }
        catch { warnings.push(id); return { id, driver, records: [] } }
      }))
      if (current !== epoch || closed) throw new Error()
      const data = await history(entries, { ...opts, remote: sources, partial: partial || !!remote.length })
      if ('miss' in data || !isSummary(data)) throw new Error()
      return { ...data, warnings: [...data.warnings, ...warnings], refreshing: partial }
    }
    if (!record.task && (!record.data || record.data.refreshing || refresh || (record.time !== undefined && now - record.time >= config.refreshMs))) {
      const partial = !!(provisional && remote.length && entries.length && !record.data && !refresh)
      record.task = read(partial).then(data => { record.time = clock(); return record.data = data }).finally(() => { record.task = null })
    }
    const data = await (record.task ?? record.data)
    if (!data || current !== epoch || closed) throw new Error()
    if (!provisional && data.refreshing) return query({ mode, days, prices, instance }, configs, runtime)
    return { providers, ...data }
  }
  return {
    query,
    usedPercent: (id: string) => usedPercent(cached.get(id)?.value?.windows),
    invalidate(id?: string) {
      epoch++; summaries.clear()
      for (const [key, entry] of cached) if (!id || id === key) { entry.abort.abort(); cached.delete(key) }
      worker?.postMessage({ clear: true })
    },
    async resetCache() {
      epoch++; summaries.clear()
      const active = worker; worker = null
      for (const job of jobs.values()) job.reject(new Error())
      jobs.clear()
      await active?.terminate()
    },
    async close() { closed = true; controller.abort(); await worker?.terminate() },
  }
}
