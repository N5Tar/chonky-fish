import { t } from '../i18n.ts'
import { element, get, providerLabel, statusLabel } from './timeline.ts'
import { projectIdentity, sidebarTime } from './algorithms/sidebar.ts'
import type { SidebarEntry, SidebarItem, SidebarProject } from './algorithms/sidebar.ts'
import { resolveThreadAvatar } from './algorithms/agent-persona.ts'

export interface ThreadItemData extends SidebarItem {
  readonly approvals?: readonly unknown[]
  readonly background?: readonly unknown[]
  readonly backgroundStopping?: boolean
  readonly backgroundHolding?: boolean
  readonly preparingWorktree?: boolean
}

export interface ThreadItemView {
  readonly ready: boolean
  readonly busy: boolean
  readonly thread?: { readonly id: string } | null
  readonly state: {
    readonly supportsSettlement?: boolean
    readonly providers?: Readonly<Record<string, { readonly name?: string } | undefined>>
  }
}

export interface ThreadIssueBadge {
  readonly id: number
  readonly title: string
}

const ATTENTION_STATUSES = new Set(['failed', 'unknown', 'cancelled'])
const SETTLEABLE_STATUSES = new Set(['completed', 'failed', 'cancelled', 'unknown'])

export const projectDisplayName = (project: SidebarProject | null | undefined): string =>
  !project ? '' : project.scratch ? t('sidebar.scratch') : (project.name || '')

function isCloneable(value: unknown): value is { cloneNode(deep?: boolean): Node } {
  return typeof value === 'object' && value !== null && 'cloneNode' in value && typeof value.cloneNode === 'function'
}

function isElementLike(value: unknown): value is Element {
  return typeof value === 'object' && value !== null && 'classList' in value && 'setAttribute' in value
}

function clone(id: string): Node {
  const node = get(id)
  if (!node || !('content' in node)) throw new Error('Missing template: ' + id)
  if (!isCloneable(node.content)) throw new Error('Invalid template content: ' + id)
  return node.content.cloneNode(true)
}

export function projectMark(project: SidebarProject): Node {
  if (project.scratch) return clone('no-project-icon')
  const { text, color } = projectIdentity(project.name || '')
  const badge = element('span', text, 'project-mark')
  badge.dataset.color = color
  badge.setAttribute('aria-hidden', 'true')
  return badge
}

function threadAvatar(threadId: string): HTMLSpanElement {
  const slot = element('span', '', 'thread-avatar')
  slot.dataset.character = resolveThreadAvatar(threadId)
  slot.setAttribute('aria-hidden', 'true')
  slot.append(element('span', '', 'agent-avatar-art'))
  return slot
}

export function updateClock(node: HTMLTimeElement, now: number): void {
  const value = sidebarTime(node.dateTime, node.hasAttribute('data-duration'), now)
  if (node.textContent !== value) node.textContent = value
}

function timestamp(entry: SidebarEntry<ThreadItemData, SidebarProject>, now: number): HTMLSpanElement {
  const { item, section, time } = entry
  const stamp = element('span', '', 'thread-stamp')
  const running = section === 'running'
  const status = item.status ?? ''
  const waiting = status === 'waiting'
  let label = ''
  if (item.preparingWorktree) label = t('sidebar.preparingWorktree')
  else if (item.backgroundStopping) label = t('status.stopping')
  else if (item.backgroundWaiting && (!item.startedAt || (item.backgroundHolding && status === 'running'))) label = t('status.waitingBg')
  else if (running) label = status === 'cancelling' ? t('status.stopping') : t('sidebar.group.running')
  else if (waiting) {
    const count = item.approvals?.length ?? 0
    label = count > 1 ? t('sidebar.waitingApprovalsCount', { count }) : t('status.waiting')
  } else if ((section === 'attention' || section === 'active') && status === 'completed' && item.unread) {
    stamp.append(clone('sidebar-completed'))
    stamp.title = t('sidebar.completedUnread')
    label = t('sidebar.completedBadge')
  } else if ((section === 'attention' || section === 'active') && ATTENTION_STATUSES.has(status)) {
    label = statusLabel[status] ?? ''
  }
  if (label) {
    stamp.append(element('span', label))
    stamp.dataset.tone = running ? 'running' : status
  }
  if (time && (!label || running)) {
    const node = element('time')
    node.dateTime = time
    if (running) node.dataset.duration = ''
    updateClock(node, now)
    stamp.append(node)
  }
  return stamp
}

export function threadItem(
  entry: SidebarEntry<ThreadItemData, SidebarProject>,
  view: ThreadItemView,
  open: (projectId: string, threadId: string) => void,
  settle: (threadId: string, settled: boolean) => void,
  issue?: ThreadIssueBadge,
  now = Date.now(),
  inConversation = get('issuePage')?.hidden !== false,
): HTMLDivElement {
  const { item, project, section, pendingSettle } = entry
  const selected = view.thread?.id === item.id && inConversation
  const draft = section === 'drafts'
  const settled = section === 'settled'
  const pending = draft
  const row = element('div', '', 'inbox-entry')
  const button = element('button', '', draft ? 'draft-row' : 'thread')
  button.dataset.threadId = item.id
  if (!draft) {
    button.setAttribute('aria-keyshortcuts', 'F2 Shift+F10')
    button.setAttribute('aria-description', t('sidebar.renameHint'))
  }
  row.dataset.section = section
  if (pendingSettle) {
    row.dataset.pending = pendingSettle
    row.setAttribute('aria-busy', 'true')
  }
  if (pending) row.classList.add('has-draft')
  if (selected) button.setAttribute('aria-current', 'page')
  const title = item.title || t('header.newSession')
  const provider = item.provider ?? ''
  const status = item.status ?? ''
  button.title = [
    title,
    project.path,
    item.branch,
    item.worktreePath,
    (provider && (view.state.providers?.[provider]?.name || providerLabel[provider] || provider)) || '',
    statusLabel[status],
  ].filter(Boolean).join(' · ')
  const top = element('span', '', 'thread-meta')
  if (pending) {
    const svg = get('new')?.querySelector('svg')
    if (svg) {
      const pen = svg.cloneNode(true)
      if (isElementLike(pen)) {
        pen.classList.add('draft-mark')
        pen.setAttribute('aria-hidden', 'false')
        pen.setAttribute('aria-label', t('sidebar.hasDraft'))
      }
      top.append(pen)
    }
  }
  const name = element('span', title, 'thread-title truncate')
  top.append(projectMark(project), settled ? name : element('span', projectDisplayName(project), 'thread-project truncate'))
  if (issue) {
    const mark = element('span', '#' + issue.id, 'thread-issue')
    mark.title = issue.title
    top.append(mark)
  }
  top.append(timestamp(entry, now))
  button.append(threadAvatar(item.id), top)
  if (!settled) button.append(name)
  button.addEventListener('click', () => open(project.id, item.id))
  row.append(button)
  if (view.state.supportsSettlement && !item.background && !draft && SETTLEABLE_STATUSES.has(status)) {
    const action = element('button', '', 'settle-thread tool-icon')
    const showRestore = pendingSettle ? pendingSettle === 'restoring' : settled
    action.title = showRestore ? t('sidebar.restore') : t('sidebar.settleShort')
    if (pendingSettle) {
      action.dataset.pending = pendingSettle
      action.setAttribute('aria-busy', 'true')
    }
    action.setAttribute('aria-label', t('sidebar.settleNamed', { action: action.title, title }))
    action.append(clone(showRestore ? 'sidebar-restore' : 'sidebar-settle'))
    action.disabled = !view.ready || view.busy || Boolean(pendingSettle)
    action.addEventListener('click', () => settle(item.id, !settled))
    row.append(action)
  }
  return row
}
