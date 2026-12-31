import { lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import {
  aggregateStorageReport,
  buildStoragePlan,
  diskBytes,
  isSafeCacheFilename,
  storageCacheScopes,
} from './algorithms/usage.ts'
import type { ScannedCategoryInput, StorageLimits, StoragePlan, StorageReport } from './algorithms/usage.ts'

const limits = DESKTOP.storage

export interface StorageWorkerData {
  readonly plan: StoragePlan
  readonly timeoutMs: number
  readonly maxEntriesPerCategory: number
  readonly topItems: number
}

export type StorageWorkerResponse =
  | {
      readonly ok: true
      readonly categories: ScannedCategoryInput[]
      readonly reclaimableBytes: number
      readonly reclaimableFiles: number
      readonly scannedAt: number
      readonly durationMs: number
    }
  | { readonly ok: false; readonly error?: string }

export interface StorageRoots {
  readonly attachmentsDir: string
  readonly cacheDirs: string[]
}

export interface StorageServiceOptions {
  readonly desktopDir?: string
  readonly homeRoot?: string
  readonly quickHome?: string
  readonly appearanceDir?: string
  readonly attachmentsDir?: string
  readonly cacheDirs?: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly onClearUsageCache?: () => void | Promise<void>
  readonly config?: StorageLimits
}

export interface StorageStatus {
  readonly scanning: boolean
  readonly report: StorageReport | null
}

export interface StorageCancelResult {
  readonly cancelled: boolean
  readonly report: StorageReport | null
}

export interface StorageClearCacheResult {
  readonly freedBytes: number
  readonly removedCount: number
  readonly report: StorageReport
}

export interface StorageService {
  readonly status: () => StorageStatus
  readonly scan: (options?: { readonly force?: boolean }) => Promise<StorageReport>
  readonly cancel: () => StorageCancelResult
  readonly clearCache: () => Promise<StorageClearCacheResult>
  readonly close: () => Promise<void>
}

export class StorageScanCancelledError extends Error {
  readonly cancelled = true
  constructor(message = '已停止扫描。') {
    super(message)
  }
}

interface ActiveScanJob {
  readonly promise: Promise<StorageReport>
  readonly cancel: () => void
}

function canonicalize(path: string): string {
  try { return realpathSync(path) } catch { return path }
}

function splitEnvPaths(value: string | undefined): string[] {
  if (typeof value !== 'string' || !value.trim()) return []
  return value.split(delimiter).map(s => s.trim()).filter(Boolean)
}

export function resolveStorageRootsFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): StorageRoots {
  const rawAttachments = env?.[limits.envAttachments]
  const attachmentsDir = typeof rawAttachments === 'string' ? rawAttachments.trim() : ''
  const cacheDirs = splitEnvPaths(env?.[limits.envCaches])
  return { attachmentsDir, cacheDirs }
}

export function createStorageService({
  desktopDir,
  homeRoot,
  quickHome,
  appearanceDir,
  attachmentsDir,
  cacheDirs,
  env = process.env,
  onClearUsageCache,
  config = limits,
}: StorageServiceOptions = {}): StorageService {
  const fromEnv = resolveStorageRootsFromEnv(env)
  const effectiveAttachments = attachmentsDir ?? fromEnv.attachmentsDir
  const effectiveCaches = cacheDirs ?? fromEnv.cacheDirs

  let cached: StorageReport | null = null
  let active: ActiveScanJob | null = null
  let closed = false

  function currentPlan(): StoragePlan {
    return buildStoragePlan({
      desktopDir,
      homeRoot,
      quickHome,
      appearanceDir,
      attachmentsDir: effectiveAttachments,
      cacheDirs: effectiveCaches,
      canonicalize,
    })
  }

  function status(): StorageStatus {
    return {
      scanning: Boolean(active),
      report: cached,
    }
  }

  function cancel(): StorageCancelResult {
    if (!active) return { cancelled: false, report: cached }
    const running = active
    active = null
    running.cancel()
    return { cancelled: true, report: cached }
  }

  function scan({ force = false }: { readonly force?: boolean } = {}): Promise<StorageReport> {
    if (closed) return Promise.reject(new Error('存储统计服务已关闭。'))
    const ttl = config.cacheTtlMs ?? limits.cacheTtlMs
    if (!force && cached && Date.now() - cached.scannedAt < ttl) {
      return Promise.resolve(cached)
    }
    if (active) {
      if (!force) return active.promise
      cancel()
    }

    const plan = currentPlan()
    let worker: Worker | null = null
    let settled = false
    const deferred = Promise.withResolvers<StorageReport>()

    const finish = (ok: true, value: StorageReport) => {
      if (settled) return
      settled = true
      if (active?.promise === deferred.promise) active = null
      deferred.resolve(value)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      if (active?.promise === deferred.promise) active = null
      deferred.reject(error)
    }

    const job: ActiveScanJob = {
      promise: deferred.promise,
      cancel() {
        const w = worker
        worker = null
        fail(new StorageScanCancelledError())
        void w?.terminate().catch(() => {})
      },
    }
    active = job

    const workerData: StorageWorkerData = {
      plan,
      timeoutMs: config.scanTimeoutMs ?? limits.scanTimeoutMs,
      maxEntriesPerCategory: config.maxEntriesPerCategory ?? limits.maxEntriesPerCategory,
      topItems: config.topItems ?? limits.topItems,
    }
    try {
      worker = new Worker(new URL('./worker.ts', import.meta.url), {
        execArgv: [],
        workerData,
      })
    } catch (error) {
      fail(error)
      return deferred.promise
    }

    worker.once('message', (msg: StorageWorkerResponse) => {
      worker = null
      if (!msg?.ok) {
        fail(new Error(msg?.error || '扫描磁盘占用失败。'))
        return
      }
      const report = aggregateStorageReport(msg.categories, {
        reclaimableBytes: msg.reclaimableBytes,
        reclaimableFiles: msg.reclaimableFiles,
        scannedAt: msg.scannedAt,
        durationMs: msg.durationMs,
        limits: config,
      })
      cached = report
      finish(true, report)
    })
    worker.once('error', error => {
      worker = null
      fail(error)
    })
    worker.once('exit', code => {
      worker = null
      if (!settled) {
        fail(new Error(code ? '磁盘扫描进程异常退出。' : '已停止扫描。'))
      }
    })

    return deferred.promise
  }

  async function clearCache(): Promise<StorageClearCacheResult> {
    if (closed) throw new Error('存储统计服务已关闭。')
    cancel()
    if (typeof onClearUsageCache === 'function') {
      await onClearUsageCache()
    }
    const plan = currentPlan()
    let freedBytes = 0
    let removedCount = 0
    for (const [dir, scope] of storageCacheScopes(plan)) {
      if (!dir) continue
      let items
      try { items = readdirSync(dir, { withFileTypes: true }) } catch { continue }
      for (const item of items) {
        if (!item.isFile() || item.isSymbolicLink()) continue
        if (!isSafeCacheFilename(item.name, scope)) continue
        const full = join(dir, item.name)
        try {
          const st = lstatSync(full)
          if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) continue
          const fileBytes = diskBytes(st)
          unlinkSync(full)
          freedBytes += fileBytes
          removedCount += 1
        } catch { /* locked or vanished */ }
      }
    }
    cached = null
    const report = await scan({ force: true })
    return { freedBytes, removedCount, report }
  }

  async function close(): Promise<void> {
    closed = true
    cancel()
  }

  return { status, scan, cancel, clearCache, close }
}
