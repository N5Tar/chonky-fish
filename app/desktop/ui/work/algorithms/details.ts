export interface DetailsLayoutLimits {
  readonly cardWidth: number
  readonly cardGap: number
  readonly clearance: number
  readonly minChatWidth: number
  readonly minCardHeight: number
}

export interface CardLayout {
  readonly inline: boolean
  readonly inset: number
}

export type GitActionOp =
  | 'commit'
  | 'commitPush'
  | 'commitPushPR'
  | 'push'
  | 'pushPR'
  | 'pr'
  | 'pull'
  | 'init'
  | 'publish'

export type GitStatusOption = 'clean' | 'conflict' | 'diverged' | 'detached'
export type GitOptionKey = GitActionOp | GitStatusOption

export interface GitOptionsInput {
  readonly repo?: boolean
  readonly dirty?: number | boolean
  readonly conflicts?: boolean
  readonly remote?: string | boolean | null
  readonly branch?: string | null
  readonly behind?: number | boolean
  readonly ahead?: number | boolean
  readonly forge?: string | boolean | null
  readonly pr?: unknown
  readonly head?: string | boolean | null
  readonly upstream?: string | boolean | null
  readonly primary?: boolean
  readonly outgoing?: number | boolean
}

export interface KeyChordEvent {
  readonly metaKey?: boolean
  readonly ctrlKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly key: string
}

export interface AgentMessageItem {
  readonly role?: string
  readonly status?: string
}

export interface GroupedAgents<T extends AgentMessageItem = AgentMessageItem> {
  readonly running: T[]
  readonly finished: T[]
}

export function cardLayout(width: number, height: number, limits: DetailsLayoutLimits): CardLayout {
  const { cardWidth, cardGap, clearance, minChatWidth, minCardHeight } = limits
  const space = cardWidth + cardGap + clearance
  const inline = width - space - 23 >= minChatWidth && height - 2 * cardGap >= minCardHeight
  // The gap to the chat column includes its own trailing gutter.
  return { inline, inset: inline ? space - 23 : 0 }
}

export function gitOptions(git: GitOptionsInput): GitActionOp[] {
  if (!git.repo) return ['init']
  const options: GitActionOp[] = []
  if (git.dirty && !git.conflicts) {
    options.push('commit')
    if (git.remote && git.branch && !git.behind) {
      options.push('commitPush')
      if (git.forge && !git.pr) options.push('commitPushPR')
    }
  }
  if (!git.remote && git.head) options.push('publish')
  if (git.behind && !git.ahead) options.push('pull')
  if (git.remote && git.branch && git.head && !git.behind && (git.ahead || !git.upstream)) {
    options.push('push')
    if (git.forge && !git.primary && !git.pr) options.push('pushPR')
  }
  if (git.forge && !git.primary && !git.pr && git.outgoing && git.upstream && !git.ahead) options.push('pr')
  return options
}

export function keyChord(event: KeyChordEvent): string {
  let chord = ''
  if (event.metaKey) chord += 'cmd+'
  if (event.ctrlKey) chord += 'ctrl+'
  if (event.altKey) chord += 'alt+'
  if (event.shiftKey) chord += 'shift+'
  const key = event.key.toLowerCase()
  return key ? chord + key : chord.slice(0, -1)
}

export function groupAgents<T extends AgentMessageItem>(messages?: readonly T[] | null): GroupedAgents<T> {
  const running: T[] = []
  const finished: T[] = []
  if (!messages) return { running, finished }
  for (let i = 0; i < messages.length; i++) {
    const item = messages[i]
    if (!item || item.role !== 'agent') continue
    if (item.status === 'running') running.push(item)
    else finished.push(item)
  }
  finished.reverse()
  return { running, finished }
}
