import type { Dirent, Stats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { diskBytes, isSafeCacheFilename, storageCacheScopes } from './algorithms/usage.ts'
import type { ScannedCategoryInput, StorageCategoryPlan, StoragePlan, StorageTopItem } from './algorithms/usage.ts'
import type { StorageWorkerData, StorageWorkerResponse } from './service.ts'

const limits = DESKTOP.storage
const LSTAT_CONCURRENCY = 16
const SCAN_PRIORITY = new Map<string, number>(
  ['other', 'appearance', 'attachments', 'browserCache', 'workData', 'jevModel', 'scratch', 'companion', 'worktrees']
    .map((id, index) => [id, index]),
)

interface StorageWorkerIo {
  readonly lstat: (path: string) => Promise<Stats>
  readonly readdir: (path: string, options: { readonly withFileTypes: true }) => Promise<Dirent[]>
  readonly now: () => number
}

const defaultIo: StorageWorkerIo = {
  lstat,
  readdir: (path, options) => readdir(path, options),
  now: Date.now,
}

interface TreeScanResult {
  readonly bytes: number
  readonly files: number
  readonly exists: boolean
  readonly partial: boolean
  readonly entries: number
}

interface TreeScanOptions {
  readonly excludeSet: ReadonlySet<string>
  readonly seenInodes: Set<string>
  readonly deadline: number
  readonly maxEntries: number
  readonly io: StorageWorkerIo
}

function safeLstat(path: string, io: StorageWorkerIo): Promise<Stats | null> {
  return io.lstat(path).catch(() => null)
}

function statBatch(paths: readonly string[], io: StorageWorkerIo): Promise<(Stats | null)[]> {
  return Promise.all(paths.map(path => safeLstat(path, io)))
}

function recordFileStat(st: Stats, seenInodes: Set<string>): number | null {
  if (!st.isFile() || st.isSymbolicLink()) return null
  if (st.nlink > 1) {
    const key = `${st.dev}:${st.ino}`
    if (seenInodes.has(key)) return null
    seenInodes.add(key)
  }
  return diskBytes(st)
}

async function scanTree(root: string, { excludeSet, seenInodes, deadline, maxEntries, io }: TreeScanOptions): Promise<TreeScanResult> {
  let bytes = 0
  let files = 0
  let entries = 0
  let partial = false

  const rootStat = await safeLstat(root, io)
  if (!rootStat) return { bytes: 0, files: 0, exists: false, partial: false, entries: 0 }
  if (rootStat.isSymbolicLink()) return { bytes: 0, files: 0, exists: true, partial: false, entries: 1 }
  if (rootStat.isFile()) {
    const added = recordFileStat(rootStat, seenInodes)
    if (added !== null) {
      bytes += added
      files += 1
    }
    return { bytes, files, exists: true, partial: false, entries: 1 }
  }
  if (!rootStat.isDirectory()) return { bytes: 0, files: 0, exists: true, partial: false, entries: 1 }

  const batch: string[] = []
  const flushBatch = async (): Promise<boolean> => {
    if (!batch.length) return true
    if (io.now() >= deadline) {
      batch.length = 0
      partial = true
      return false
    }
    const stats = await statBatch(batch.splice(0, batch.length), io)
    for (const st of stats) {
      if (!st) continue
      const added = recordFileStat(st, seenInodes)
      if (added !== null) {
        bytes += added
        files += 1
      }
    }
    return true
  }

  const stack = [root]
  while (stack.length) {
    if (io.now() >= deadline || entries >= maxEntries) {
      partial = true
      break
    }
    const current = stack.pop()
    if (current === undefined || excludeSet.has(current)) continue
    let items: Dirent[]
    try {
      items = await io.readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    let timedOut = false
    for (const dirent of items) {
      if (io.now() >= deadline) {
        partial = true
        timedOut = true
        break
      }
      if (entries >= maxEntries) {
        partial = true
        break
      }
      entries++
      const full = join(current, dirent.name)
      if (excludeSet.has(full) || dirent.isSymbolicLink()) continue
      if (dirent.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!dirent.isFile()) continue
      batch.push(full)
      if (batch.length >= LSTAT_CONCURRENCY && !(await flushBatch())) {
        timedOut = true
        break
      }
    }
    if (!timedOut && batch.length && !(await flushBatch())) timedOut = true
    batch.length = 0
    if (timedOut) break
  }
  return { bytes, files, exists: true, partial, entries }
}

async function scanCategory(
  category: StorageCategoryPlan,
  seenInodes: Set<string>,
  deadline: number,
  maxEntries: number,
  topLimit: number,
  io: StorageWorkerIo,
): Promise<ScannedCategoryInput> {
  const excludeSet = new Set(category.excludeRoots || [])
  let totalBytes = 0
  let totalFiles = 0
  let anyExists = false
  let partial = false
  const topCandidates: StorageTopItem[] = []

  for (const root of category.roots || []) {
    if (io.now() >= deadline) { partial = true; break }
    const rootStat = await safeLstat(root, io)
    if (!rootStat) continue
    anyExists = true
    if (rootStat.isSymbolicLink()) continue

    if (category.topChildren && rootStat.isDirectory()) {
      let children: Dirent[]
      try { children = await io.readdir(root, { withFileTypes: true }) } catch { continue }
      let remaining = maxEntries
      for (const child of children) {
        if (io.now() >= deadline || remaining <= 0) { partial = true; break }
        const childPath = join(root, child.name)
        if (excludeSet.has(childPath) || child.isSymbolicLink()) continue
        const sub = await scanTree(childPath, { excludeSet, seenInodes, deadline, maxEntries: remaining, io })
        remaining = Math.max(0, remaining - sub.entries)
        totalBytes += sub.bytes
        totalFiles += sub.files
        if (sub.partial) partial = true
        if (sub.bytes > 0) {
          topCandidates.push({ name: child.name, bytes: sub.bytes, files: sub.files, isDirectory: child.isDirectory() })
        }
      }
    } else {
      const res = await scanTree(root, { excludeSet, seenInodes, deadline, maxEntries, io })
      totalBytes += res.bytes
      totalFiles += res.files
      if (res.partial) partial = true
    }
  }

  topCandidates.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
  return {
    id: category.id,
    bytes: totalBytes,
    files: totalFiles,
    exists: anyExists,
    partial,
    manageSection: category.manageSection || '',
    cleanable: Boolean(category.cleanable),
    color: category.color,
    topItems: topCandidates.slice(0, topLimit),
  }
}

async function measureReclaimable(
  plan: StoragePlan,
  io: StorageWorkerIo,
): Promise<{ readonly reclaimableBytes: number; readonly reclaimableFiles: number }> {
  let bytes = 0
  let files = 0
  const batch: string[] = []
  const flushBatch = async (): Promise<void> => {
    if (!batch.length) return
    const stats = await statBatch(batch.splice(0, batch.length), io)
    for (const st of stats) {
      if (!st || !st.isFile() || st.isSymbolicLink() || st.nlink !== 1) continue
      bytes += diskBytes(st)
      files += 1
    }
  }
  for (const [dir, scope] of storageCacheScopes(plan)) {
    if (!dir) continue
    let items: Dirent[]
    try { items = await io.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const item of items) {
      if (!item.isFile() || item.isSymbolicLink() || !isSafeCacheFilename(item.name, scope)) continue
      batch.push(join(dir, item.name))
      if (batch.length >= LSTAT_CONCURRENCY) await flushBatch()
    }
  }
  await flushBatch()
  return { reclaimableBytes: bytes, reclaimableFiles: files }
}

export async function scanStorage(
  input: StorageWorkerData,
  io: StorageWorkerIo = defaultIo,
): Promise<Extract<StorageWorkerResponse, { readonly ok: true }>> {
  const { plan, timeoutMs, maxEntriesPerCategory, topItems } = input
  const started = io.now()
  const deadline = started + Math.max(1000, timeoutMs || limits.scanTimeoutMs)
  const maxEntries = Math.max(1000, maxEntriesPerCategory || limits.maxEntriesPerCategory)
  const topLimit = Math.max(1, topItems || limits.topItems)
  const seenInodes = new Set<string>()
  const categories: ScannedCategoryInput[] = []
  // Scan lighter categories before large trees (e.g. worktrees) so a huge repo tree
  // never starves smaller categories of the shared scan deadline budget.
  const ordered = [...(plan.categories || [])].sort((a, b) =>
    (SCAN_PRIORITY.get(a.id) ?? 99) - (SCAN_PRIORITY.get(b.id) ?? 99),
  )
  for (const category of ordered) {
    categories.push(await scanCategory(category, seenInodes, deadline, maxEntries, topLimit, io))
  }
  const reclaimable = await measureReclaimable(plan, io)
  const scannedAt = io.now()
  return {
    ok: true,
    categories,
    ...reclaimable,
    scannedAt,
    durationMs: scannedAt - started,
  }
}

const port = parentPort
if (port) {
  scanStorage(workerData as StorageWorkerData).then(
    response => port.postMessage(response),
    (error: unknown) => {
      const message = error instanceof Error && error.message ? error.message : 'storage scan failed'
      const response: StorageWorkerResponse = { ok: false, error: message }
      port.postMessage(response)
    },
  )
}
