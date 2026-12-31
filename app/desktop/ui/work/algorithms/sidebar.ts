// T3 Code projectIdentity / projectMonogram. Project case and Unicode width
// don't change the color. A CJK character fills the tile on its own.
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const glyphs = (word: string): string[] => Array.from(segmenter.segment(word), item => item.segment)
const initial = (glyph: string): string => glyphs(glyph.toUpperCase())[0] ?? ''
const HAS_NON_ASCII = /[^\x00-\x7f]/
const foldRaw = (text: string): string =>
  HAS_NON_ASCII.test(text) ? text.normalize('NFKC').toLocaleLowerCase('en-US') : text.toLowerCase()
const fold = (text: string): string => foldRaw(text).trim()
const COLORS = [
  'gray', 'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald', 'teal',
  'cyan', 'sky', 'blue', 'indigo', 'violet', 'purple', 'fuchsia', 'pink', 'rose',
] as const
const MAX_IDENTITY_CACHE = 256
const WORKING_STATUSES = new Set(['starting', 'running', 'cancelling'])
const ATTENTION_STATUSES = new Set(['failed', 'unknown'])

export type ProjectColor = (typeof COLORS)[number]

export interface ProjectIdentity {
  readonly color: ProjectColor
  readonly text: string
}

export type SidebarSectionKey = 'drafts' | 'attention' | 'running' | 'active' | 'settled'
export type PendingSettleState = 'settling' | 'restoring'

export interface SidebarProject {
  readonly id: string
  readonly name?: string
  readonly path?: string
  readonly scratch?: boolean
  readonly unavailable?: boolean
  readonly pinned?: boolean
}

export interface SidebarItem {
  readonly id: string
  readonly projectId: string
  readonly title?: string
  readonly isDraft?: boolean
  readonly status?: string
  readonly unread?: boolean | number
  readonly backgroundWaiting?: boolean
  readonly branch?: string
  readonly worktreePath?: string
  readonly provider?: string
  readonly startedAt?: string
  readonly updatedAt?: string
  readonly settledAt?: string | null
}

export interface SidebarPendingSettlement {
  readonly settled: boolean
  readonly startedAt?: string
}

export interface SidebarViewInput {
  readonly state: {
    readonly projects: readonly SidebarProject[]
    readonly threads: readonly SidebarItem[]
    readonly deviceName?: string
  }
  readonly drafts: readonly SidebarItem[]
  readonly pendingSettlements?: ReadonlyMap<string, SidebarPendingSettlement>
}

export interface SidebarEntry<TItem extends SidebarItem = SidebarItem, TProject extends SidebarProject = SidebarProject> {
  readonly item: TItem
  readonly project: TProject
  readonly time: string | null | undefined
  readonly section: SidebarSectionKey
  readonly pendingSettle?: PendingSettleState
}

export interface SidebarSections<TItem extends SidebarItem = SidebarItem, TProject extends SidebarProject = SidebarProject> {
  drafts: SidebarEntry<TItem, TProject>[]
  attention: SidebarEntry<TItem, TProject>[]
  running: SidebarEntry<TItem, TProject>[]
  active: SidebarEntry<TItem, TProject>[]
  settled: SidebarEntry<TItem, TProject>[]
}

export type SidebarFilterPart = string | null | undefined | false
export type SidebarMatcher = (parts: readonly SidebarFilterPart[]) => boolean

const identityCache = new Map<string, ProjectIdentity>()

export function projectIdentity(name: string): ProjectIdentity {
  const cached = identityCache.get(name)
  if (cached) return cached
  let index = 0
  for (const c of fold(name) || 'project') {
    index = (index * 31 + (c.codePointAt(0) ?? 0)) % COLORS.length
  }
  const color = COLORS[index] ?? 'gray'
  const words = name.normalize('NFKC').match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu)
  let text = 'PR'
  if (words) {
    const letters = glyphs(words[0] ?? '')
    const first = letters[0] ?? ''
    if (/^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u.test(first)) {
      text = first
    } else {
      const lastWord = words.at(-1)
      const second = letters.slice(1).find(c => /\p{N}/u.test(c)) ||
        (words.length > 1 && lastWord ? glyphs(lastWord)[0] : letters.at(-1)) || ''
      text = initial(first) + initial(second)
    }
  }
  const result: ProjectIdentity = Object.freeze({ color, text })
  if (identityCache.size >= MAX_IDENTITY_CACHE) {
    const oldest = identityCache.keys().next()
    if (!oldest.done) identityCache.delete(oldest.value)
  }
  identityCache.set(name, result)
  return result
}

export function sidebarTime(timestamp: string | null | undefined, running: boolean, now: number): string {
  if (!timestamp) return ''
  const seconds = Math.max(0, Math.floor((now - Date.parse(timestamp)) / 1000))
  if (!Number.isFinite(seconds)) return ''
  if (seconds < 60) return running ? seconds + ' 秒' : '刚刚'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return minutes + ' 分钟'
  const hours = Math.floor(minutes / 60)
  if (running) return hours + ' 小时' + (minutes % 60 ? ' ' + minutes % 60 + ' 分' : '')
  if (hours < 24) return hours + ' 小时'
  return Math.floor(hours / 24) + ' 天'
}

function queryTerms(query: string): string[] {
  return Array.from(fold(query).matchAll(/"([^"]+)"|(\S+)/g), match => match[1] ?? match[2] ?? '')
}

function matchesTermsJoined(parts: readonly SidebarFilterPart[], terms: readonly string[]): boolean {
  const folded: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (part) folded.push(foldRaw(part))
  }
  const haystack = folded.join('\n').trim()
  for (let i = 0; i < terms.length; i++) {
    if (!haystack.includes(terms[i] ?? '')) return false
  }
  return true
}

function matchesJoinedFolded(foldedParts: readonly string[], terms: readonly string[]): boolean {
  const haystack = foldedParts.join('\n').trim()
  for (let i = 0; i < terms.length; i++) {
    if (!haystack.includes(terms[i] ?? '')) return false
  }
  return true
}

const NEEDS_JOINED = /\n|^\s|\s$/

export function sidebarFilter(query: string): SidebarMatcher {
  const terms = queryTerms(query)
  if (!terms.length) return () => true
  if (terms.length === 1 && !NEEDS_JOINED.test(terms[0] ?? '')) {
    const term = terms[0] ?? ''
    return parts => {
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]
        if (part && foldRaw(part).includes(term)) return true
      }
      return false
    }
  }
  return parts => matchesTermsJoined(parts, terms)
}

function sortByTimestampDesc<TItem extends SidebarItem, TProject extends SidebarProject>(
  list: SidebarEntry<TItem, TProject>[],
): void {
  if (list.length < 2) return
  const keyed = list.map(entry => ({
    entry,
    ts: entry.time ? (Date.parse(entry.time) || 0) : 0,
  }))
  keyed.sort((a, b) => b.ts - a.ts)
  for (let i = 0; i < keyed.length; i++) {
    const item = keyed[i]
    if (item) list[i] = item.entry
  }
}

// Prioritize time-sensitive work above idle history:
// drafts -> attention (waiting / unread / failed / unknown) -> running -> active -> settled.
export function sidebarSections<TItem extends SidebarItem = SidebarItem, TProject extends SidebarProject = SidebarProject>(
  view: {
    readonly state: {
      readonly projects: readonly TProject[]
      readonly threads: readonly TItem[]
      readonly deviceName?: string
    }
    readonly drafts: readonly TItem[]
    readonly pendingSettlements?: ReadonlyMap<string, SidebarPendingSettlement>
  },
  scope: ReadonlySet<string>,
  query: string,
  scratchLabel = '无项目',
): SidebarSections<TItem, TProject> {
  const { state, drafts, pendingSettlements } = view
  const projects = new Map<string, TProject>()
  for (let i = 0; i < state.projects.length; i++) {
    const p = state.projects[i]
    if (p) projects.set(p.id, p)
  }
  const terms = queryTerms(query)
  const hasTerms = terms.length > 0
  const needsJoined = hasTerms && terms.some(term => NEEDS_JOINED.test(term))
  const hasScope = scope.size > 0
  const deviceFolded = hasTerms && state.deviceName ? foldRaw(state.deviceName) : ''
  const scratchFolded = hasTerms && scratchLabel ? foldRaw(scratchLabel) : ''
  const projectCache = hasTerms ? new Map<string, { readonly parts: readonly string[]; readonly missing: readonly string[] }>() : null
  const providerCache = hasTerms ? new Map<string, string>() : null

  const getProjectMatch = (project: TProject) => {
    const cached = projectCache?.get(project.id)
    if (cached) return cached
    const parts: string[] = []
    if (project.name) parts.push(foldRaw(project.name))
    if (project.scratch && scratchFolded && (needsJoined || scratchFolded !== parts[0])) parts.push(scratchFolded)
    if (project.path) parts.push(foldRaw(project.path))
    if (deviceFolded) parts.push(deviceFolded)
    const missing: string[] = []
    if (!needsJoined) {
      for (let i = 0; i < terms.length; i++) {
        const term = terms[i] ?? ''
        let hit = false
        for (let j = 0; j < parts.length; j++) {
          if ((parts[j] ?? '').includes(term)) {
            hit = true
            break
          }
        }
        if (!hit) missing.push(term)
      }
    }
    const info = { parts, missing }
    projectCache?.set(project.id, info)
    return info
  }

  const foldProvider = (provider: string): string => {
    const cached = providerCache?.get(provider)
    if (cached !== undefined) return cached
    const value = foldRaw(provider)
    providerCache?.set(provider, value)
    return value
  }

  const matchesItem = (item: TItem, project: TProject): boolean => {
    if (!hasTerms) return true
    const { parts: projectParts, missing } = getProjectMatch(project)
    if (needsJoined) {
      const allParts: string[] = []
      if (item.title) allParts.push(foldRaw(item.title))
      for (let i = 0; i < projectParts.length; i++) {
        const part = projectParts[i]
        if (part) allParts.push(part)
      }
      if (item.branch) allParts.push(foldRaw(item.branch))
      if (item.worktreePath) allParts.push(foldRaw(item.worktreePath))
      if (item.provider) allParts.push(foldProvider(item.provider))
      return matchesJoinedFolded(allParts, terms)
    }
    if (!missing.length) return true
    const providerFolded = item.provider ? foldProvider(item.provider) : ''
    let titleFolded: string | undefined
    let branchFolded: string | undefined
    let worktreeFolded: string | undefined
    for (let i = 0; i < missing.length; i++) {
      const term = missing[i] ?? ''
      if (providerFolded && providerFolded.includes(term)) continue
      if (item.title) {
        if (titleFolded === undefined) titleFolded = foldRaw(item.title)
        if (titleFolded.includes(term)) continue
      }
      if (item.branch) {
        if (branchFolded === undefined) branchFolded = foldRaw(item.branch)
        if (branchFolded.includes(term)) continue
      }
      if (item.worktreePath) {
        if (worktreeFolded === undefined) worktreeFolded = foldRaw(item.worktreePath)
        if (worktreeFolded.includes(term)) continue
      }
      return false
    }
    return true
  }

  const sections: SidebarSections<TItem, TProject> = {
    drafts: [], attention: [], running: [], active: [], settled: [],
  }
  const add = (
    item: TItem,
    section: SidebarSectionKey,
    timeOverride?: string,
    pendingSettle?: PendingSettleState,
  ): void => {
    const project = projects.get(item.projectId)
    if (!project || (hasScope && !scope.has(project.id))) return
    if (!matchesItem(item, project)) return
    const time = timeOverride ?? (section === 'running'
      ? (item.startedAt || item.updatedAt)
      : section === 'settled' ? item.settledAt : item.updatedAt)
    sections[section].push(pendingSettle ? { item, project, time, section, pendingSettle } : { item, project, time, section })
  }

  for (let i = 0; i < drafts.length; i++) {
    const draft = drafts[i]
    if (draft) add(draft, 'drafts')
  }
  const hasPending = Boolean(pendingSettlements?.size)
  for (let i = 0; i < state.threads.length; i++) {
    const thread = state.threads[i]
    if (!thread || thread.isDraft) continue
    const status = thread.status ?? ''
    const working = WORKING_STATUSES.has(status) || (status !== 'waiting' && Boolean(thread.backgroundWaiting))
    const needsAttention = status === 'waiting' || (status === 'completed' && Boolean(thread.unread)) || ATTENTION_STATUSES.has(status)
    const pending = pendingSettlements?.size ? pendingSettlements.get(thread.id) : undefined
    let section: SidebarSectionKey = working ? 'running' : thread.settledAt ? 'settled' : needsAttention ? 'attention' : 'active'
    let timeOverride: string | undefined
    let pendingSettle: PendingSettleState | undefined
    if (!working && pending) {
      pendingSettle = pending.settled ? 'settling' : 'restoring'
      if (pending.settled && !thread.settledAt) {
        section = 'settled'
        timeOverride = pending.startedAt || thread.updatedAt
      } else if (!pending.settled && thread.settledAt) {
        section = needsAttention ? 'attention' : 'active'
        timeOverride = thread.updatedAt
      }
    }
    add(thread, section, timeOverride, pendingSettle)
  }
  sortByTimestampDesc(sections.running)
  sortByTimestampDesc(sections.settled)
  return sections
}
