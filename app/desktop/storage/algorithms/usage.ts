import { dirname, join, resolve } from 'node:path'
import { DESKTOP, HOME_DIR } from '../../../../core/contracts/spec.ts'

const { files, work, storage: defaults } = DESKTOP

export const STORAGE_CATEGORY_ORDER = Object.freeze([
  'worktrees',
  'companion',
  'jevModel',
  'scratch',
  'workData',
  'browserCache',
  'attachments',
  'appearance',
  'other',
] as const)

export type StorageCategoryId = (typeof STORAGE_CATEGORY_ORDER)[number]
export type StorageCacheScope = 'work' | 'memories' | 'desktop'

export interface StorageStatLike {
  readonly blocks?: number
  readonly size?: number
}

export interface StorageLimits {
  readonly cacheTtlMs?: number
  readonly scanTimeoutMs?: number
  readonly maxEntriesPerCategory?: number
  readonly topItems?: number
  readonly barMinPercent?: number
  readonly barMaxSegments?: number
  readonly envAttachments?: string
  readonly envCaches?: string
}

export interface StorageTopItem {
  readonly name: string
  readonly bytes: number
  readonly files: number
  readonly isDirectory: boolean
}

export interface StorageCategoryPlan {
  readonly id: StorageCategoryId
  roots: string[]
  excludeRoots?: string[]
  readonly topChildren: boolean
  readonly manageSection?: string
  readonly cleanable?: boolean
  readonly color: string
}

export interface StoragePlan {
  readonly desktopDir: string
  readonly workDataDir: string
  readonly memoriesDir: string
  readonly categories: StorageCategoryPlan[]
}

export interface StoragePlanInput {
  readonly desktopDir?: string
  readonly homeRoot?: string
  readonly quickHome?: string
  readonly appearanceDir?: string
  readonly attachmentsDir?: string
  readonly cacheDirs?: readonly string[]
  readonly canonicalize?: (path: string) => string
}

export interface ScannedCategoryInput {
  readonly id: string
  readonly bytes?: number
  readonly files?: number
  readonly exists?: boolean
  readonly partial?: boolean
  readonly manageSection?: string
  readonly cleanable?: boolean
  readonly color?: string
  readonly topItems?: readonly StorageTopItem[]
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
  readonly exists: boolean
  readonly partial: boolean
  readonly manageSection: string
  readonly cleanable: boolean
  readonly color: string
  readonly topItems: StorageTopItem[]
  percent: number
}

export interface StorageReportOptions {
  readonly reclaimableBytes?: number
  readonly reclaimableFiles?: number
  readonly scannedAt?: number
  readonly durationMs?: number
  readonly limits?: StorageLimits
}

export interface StorageReport {
  readonly totalBytes: number
  readonly totalFiles: number
  readonly reclaimableBytes: number
  readonly reclaimableFiles: number
  readonly partial: boolean
  readonly scannedAt: number
  readonly durationMs: number
  readonly segments: StorageSegment[]
  readonly categories: StorageReportCategory[]
}

const categoryPalette = Object.freeze({
  worktrees: '#3b82f6',
  companion: '#8b5cf6',
  jevModel: '#10b981',
  scratch: '#f59e0b',
  workData: '#06b6d4',
  browserCache: '#ec4899',
  attachments: '#6366f1',
  appearance: '#14b8a6',
  other: '#94a3b8',
} satisfies Record<StorageCategoryId, string>)

const paletteById = new Map<string, string>(Object.entries(categoryPalette))
const categoryRank = new Map<string, number>(STORAGE_CATEGORY_ORDER.map((id, index) => [id, index]))

function paletteColor(id: string): string {
  return paletteById.get(id) ?? categoryPalette.other
}

// Prefer actual allocated disk blocks on POSIX (matches du / sparse files); fall back to logical size.
export function diskBytes(stat: StorageStatLike): number {
  if (typeof stat.blocks === 'number' && Number.isFinite(stat.blocks) && stat.blocks >= 0) {
    if (stat.blocks > 0 || stat.size === 0) return stat.blocks * 512
  }
  return Math.max(0, stat.size || 0)
}

export function storageCacheScopes(plan: Pick<StoragePlan, 'workDataDir' | 'memoriesDir' | 'desktopDir'>): readonly (readonly [string, StorageCacheScope])[] {
  return [
    [plan.workDataDir, 'work'],
    [plan.memoriesDir, 'memories'],
    [plan.desktopDir, 'desktop'],
  ]
}

export function formatBytes(bytes = 0): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2
  return `${Number(value.toFixed(digits))} ${units[unit]}`
}

function normalizePath(value: unknown, canonicalize?: (path: string) => string): string {
  if (typeof value !== 'string' || !value.trim()) return ''
  const resolved = resolve(value.trim())
  if (typeof canonicalize === 'function') {
    try { return canonicalize(resolved) || resolved } catch { return resolved }
  }
  return resolved
}

function uniquePaths(values: readonly string[] | undefined, canonicalize?: (path: string) => string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of values || []) {
    const p = normalizePath(raw, canonicalize)
    if (!p || seen.has(p)) continue
    seen.add(p)
    out.push(p)
  }
  return out
}

function isNestedNormalized(parent: string, child: string, normChild: string): boolean {
  if (!parent || !child || parent === child) return false
  const prefix = parent.endsWith('/') || parent.endsWith('\\') ? parent : parent + '/'
  return normChild.startsWith(prefix.replaceAll('\\', '/'))
}

// Strict allowlist for safe, 100% rebuildable ChonkyFish cache/temporary files.
// Never matches workspace.sqlite, chat-session.json, memories/*.md, worktrees, or user data.
export function isSafeCacheFilename(name: unknown, scope: string = 'work'): boolean {
  if (typeof name !== 'string' || !name) return false
  if (scope === 'work') {
    if (name === files.workUsageCache ||
      name === `${files.workUsageCache}-wal` ||
      name === `${files.workUsageCache}-shm`) return true
    if (name.endsWith(files.workModelCacheSuffix) || name.includes(`${files.workModelCacheSuffix}.`)) return true
    return name.endsWith('.tmp')
  }
  if (scope === 'memories') {
    return name.startsWith(files.workMemoryFiles.temporaryPrefix) || name.endsWith('.tmp')
  }
  if (scope === 'desktop') {
    return name.endsWith('.tmp')
  }
  return false
}

// Build canonical, non-overlapping storage scan targets covering ONLY ChonkyFish's own data.
export function buildStoragePlan({
  desktopDir,
  homeRoot,
  quickHome,
  appearanceDir,
  attachmentsDir,
  cacheDirs = [],
  canonicalize,
}: StoragePlanInput = {}): StoragePlan {
  const desktop = normalizePath(desktopDir, canonicalize)
  const container = desktop ? dirname(desktop) : ''
  const companionPath = homeRoot ? normalizePath(join(homeRoot, HOME_DIR), canonicalize) : ''
  const worktreesPath = container ? normalizePath(join(container, files.worktrees), canonicalize) : ''
  const scratchPath = container ? normalizePath(join(container, files.workScratch), canonicalize) : ''
  const workDataPath = desktop ? normalizePath(join(desktop, files.workDirectory), canonicalize) : ''
  const jevBase = quickHome ? normalizePath(quickHome, canonicalize) : desktop
  const jevModelPath = jevBase ? normalizePath(join(jevBase, work.jevModel.directory), canonicalize) : ''
  const appearancePath = appearanceDir
    ? normalizePath(appearanceDir, canonicalize)
    : container ? normalizePath(join(container, DESKTOP.appearance.directory), canonicalize) : ''
  const attachmentsPaths = uniquePaths(attachmentsDir ? [attachmentsDir] : [], canonicalize)
  const browserCachePaths = uniquePaths(cacheDirs, canonicalize)

  const definitions: StorageCategoryPlan[] = [
    {
      id: 'worktrees',
      roots: worktreesPath ? [worktreesPath] : [],
      topChildren: true,
      manageSection: 'worktrees',
      color: categoryPalette.worktrees,
    },
    {
      id: 'companion',
      roots: companionPath ? [companionPath] : [],
      topChildren: true,
      color: categoryPalette.companion,
    },
    {
      id: 'jevModel',
      roots: jevModelPath ? [jevModelPath] : [],
      topChildren: false,
      manageSection: 'quickDecision',
      color: categoryPalette.jevModel,
    },
    {
      id: 'scratch',
      roots: scratchPath ? [scratchPath] : [],
      topChildren: true,
      color: categoryPalette.scratch,
    },
    {
      id: 'workData',
      roots: workDataPath ? [workDataPath] : [],
      topChildren: true,
      manageSection: 'memories',
      cleanable: true,
      color: categoryPalette.workData,
    },
    {
      id: 'browserCache',
      roots: browserCachePaths,
      topChildren: false,
      color: categoryPalette.browserCache,
    },
    {
      id: 'attachments',
      roots: attachmentsPaths,
      topChildren: false,
      color: categoryPalette.attachments,
    },
    {
      id: 'appearance',
      roots: appearancePath ? [appearancePath] : [],
      topChildren: false,
      manageSection: 'appearance',
      color: categoryPalette.appearance,
    },
    {
      id: 'other',
      roots: desktop ? [desktop] : [],
      topChildren: false,
      color: categoryPalette.other,
    },
  ]

  // Deduplicate exact roots across categories (first category wins) and compute
  // excludeRoots so parent directories (like `other` = desktopDir) never double-count nested categories.
  const claimed = new Set<string>()
  for (const cat of definitions) {
    cat.roots = cat.roots.filter(r => {
      if (claimed.has(r)) return false
      claimed.add(r)
      return true
    })
  }
  const allClaimed = [...claimed].map(path => [path, path.replaceAll('\\', '/')] as const)
  for (const cat of definitions) {
    const exclude = new Set<string>()
    for (const root of cat.roots) {
      for (const [candidate, normCandidate] of allClaimed) {
        if (isNestedNormalized(root, candidate, normCandidate)) exclude.add(candidate)
      }
    }
    cat.excludeRoots = [...exclude]
  }

  return {
    desktopDir: desktop,
    workDataDir: workDataPath,
    memoriesDir: workDataPath ? join(workDataPath, files.workMemories) : '',
    categories: definitions,
  }
}

export function buildSegmentedBar(categories: readonly { readonly id: string; readonly bytes: number; readonly color?: string }[], totalBytes: number, limits: StorageLimits = defaults): StorageSegment[] {
  if (!totalBytes || totalBytes <= 0) return []
  const minPct = limits.barMinPercent ?? defaults.barMinPercent
  const maxSeg = limits.barMaxSegments ?? defaults.barMaxSegments
  const segments: StorageSegment[] = []
  let otherBytes = 0
  for (const item of categories) {
    if (!(item.bytes > 0)) continue
    const pct = (item.bytes / totalBytes) * 100
    if (segments.length < maxSeg && pct >= minPct && item.id !== 'other') {
      segments.push({
        id: item.id,
        bytes: item.bytes,
        percent: Number(pct.toFixed(1)),
        color: item.color || paletteColor(item.id),
      })
    } else {
      otherBytes += item.bytes
    }
  }
  if (otherBytes > 0) {
    segments.push({
      id: 'other',
      bytes: otherBytes,
      percent: Number(((otherBytes / totalBytes) * 100).toFixed(1)),
      color: categoryPalette.other,
    })
  }
  return segments
}

export function aggregateStorageReport(scannedCategories: readonly ScannedCategoryInput[] | undefined, {
  reclaimableBytes = 0,
  reclaimableFiles = 0,
  scannedAt = Date.now(),
  durationMs = 0,
  limits = defaults,
}: StorageReportOptions = {}): StorageReport {
  const list: StorageReportCategory[] = (scannedCategories || []).map(item => ({
    id: item.id,
    bytes: Math.max(0, Number(item.bytes) || 0),
    files: Math.max(0, Number(item.files) || 0),
    exists: Boolean(item.exists),
    partial: Boolean(item.partial),
    manageSection: item.manageSection || '',
    cleanable: Boolean(item.cleanable),
    color: item.color || paletteColor(item.id),
    topItems: Array.isArray(item.topItems) ? [...item.topItems] : [],
    percent: 0,
  }))
  const totalBytes = list.reduce((sum, item) => sum + item.bytes, 0)
  const totalFiles = list.reduce((sum, item) => sum + item.files, 0)
  list.sort((a, b) => b.bytes - a.bytes || (categoryRank.get(a.id) ?? -1) - (categoryRank.get(b.id) ?? -1))
  for (const item of list) {
    item.percent = totalBytes > 0 ? Number(((item.bytes / totalBytes) * 100).toFixed(1)) : 0
  }
  return {
    totalBytes,
    totalFiles,
    reclaimableBytes: Math.max(0, Number(reclaimableBytes) || 0),
    reclaimableFiles: Math.max(0, Number(reclaimableFiles) || 0),
    partial: list.some(item => item.partial),
    scannedAt,
    durationMs: Math.max(0, Math.round(durationMs)),
    segments: buildSegmentedBar(list, totalBytes, limits),
    categories: list,
  }
}
