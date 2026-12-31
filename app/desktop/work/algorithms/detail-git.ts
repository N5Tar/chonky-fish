export interface QuickActionInput {
  repo?: boolean
  dirty?: number | boolean
  remote?: string
  branch?: string
  primary?: boolean
  behind?: number
  ahead?: number
  pr?: unknown
  outgoing?: boolean
  forge?: string
  upstream?: string
  conflicts?: boolean
  head?: string
}

export type QuickAction =
  | 'init'
  | 'conflict'
  | 'commit'
  | 'detached'
  | 'commitPushPR'
  | 'commitPush'
  | 'clean'
  | 'publish'
  | 'diverged'
  | 'pull'
  | 'pushPR'
  | 'push'
  | 'pr'

export interface GitFileStat {
  path: string
  added: number
  deleted: number
  binary: boolean
  truncated?: boolean
}

export interface GitStatusEntry {
  path: string
  status: string
}

export interface ParsedChanges {
  added: number
  deleted: number
  count: number
  files: GitFileStat[]
  dirty: number
  entries: GitStatusEntry[]
  conflicts: boolean
}

// Same priorities as ThreadDetailsPanel's GitActionsControl.
export function quickAction({ repo, dirty, remote, branch, primary, behind, ahead, pr, outgoing, forge, upstream, conflicts, head }: QuickActionInput): QuickAction {
  if (!repo) return 'init'
  if (conflicts) return 'conflict'
  if (!branch) return dirty ? 'commit' : 'detached'
  const propose = forge && !primary && !pr
  if (dirty) return behind || !remote ? 'commit' : propose ? 'commitPushPR' : 'commitPush'
  if (!head) return 'clean'
  if (!remote) return 'publish'
  if (behind) return ahead ? 'diverged' : 'pull'
  if (ahead || !upstream) return propose ? 'pushPR' : 'push'
  return propose && outgoing ? 'pr' : 'clean'
}

function parseCount(text: string, start: number, end: number): number {
  const len = end - start
  if (len === 1 && text.charCodeAt(start) === 45) return 0
  if (len <= 15) {
    let value = 0
    for (let i = start; i < end; i++) {
      const code = text.charCodeAt(i)
      if (code < 48 || code > 57) return Number(text.slice(start, end)) || 0
      value = value * 10 + (code - 48)
    }
    return value
  }
  return Number(text.slice(start, end)) || 0
}

export function parseChanges(status: string, stats: string, maxFiles?: number): ParsedChanges {
  let limit: number
  if (maxFiles === undefined) limit = Infinity
  else if (Number.isInteger(maxFiles) && maxFiles >= 0) limit = maxFiles
  else {
    const num = Number(maxFiles)
    limit = Number.isNaN(num) || num === -Infinity ? 0 : Math.trunc(num)
  }
  const keepAll = limit < 0
  const entries: GitStatusEntry[] = []
  let dirty = 0
  let conflicts = false
  for (let pos = 0; pos < status.length;) {
    let end = status.indexOf('\0', pos)
    if (end < 0) end = status.length
    if (end > pos) {
      const c0 = status.charCodeAt(pos)
      const c1 = end - pos > 1 ? status.charCodeAt(pos + 1) : 0
      if (c0 === 85 || c1 === 85 || (c0 === 65 && c1 === 65) || (c0 === 68 && c1 === 68)) conflicts = true
      if (keepAll || dirty < limit) {
        const stEnd = pos + 2 < end ? pos + 2 : end
        entries.push({ path: status.slice(pos + 3, end), status: status.slice(pos, stEnd) })
      }
      dirty++
    }
    pos = end + 1
  }
  const files: GitFileStat[] = []
  let added = 0
  let deleted = 0
  let count = 0
  for (let pos = 0; pos < stats.length;) {
    let end = stats.indexOf('\0', pos)
    if (end < 0) end = stats.length
    if (end > pos) {
      const t1 = stats.indexOf('\t', pos)
      if (t1 <= pos || t1 >= end) throw new TypeError('Invalid numstat row')
      const t2 = stats.indexOf('\t', t1 + 1)
      if (t2 <= t1 + 1 || t2 + 1 >= end) throw new TypeError('Invalid numstat row')
      const binary = t1 - pos === 1 && stats.charCodeAt(pos) === 45
      const add = binary ? 0 : parseCount(stats, pos, t1)
      const del = parseCount(stats, t1 + 1, t2)
      added += add
      deleted += del
      if (keepAll || count < limit) {
        files.push({ path: stats.slice(t2 + 1, end), added: add, deleted: del, binary })
      }
      count++
    }
    pos = end + 1
  }
  return {
    added,
    deleted,
    count,
    files: keepAll ? files.slice(0, limit) : files,
    dirty,
    entries: keepAll ? entries.slice(0, limit) : entries,
    conflicts,
  }
}
