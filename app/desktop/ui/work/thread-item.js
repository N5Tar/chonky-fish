import { t } from '../i18n.js'
import { element, get, providerLabel, statusLabel } from './timeline.js'
import { projectIdentity, sidebarTime } from './algorithms/sidebar.js'
import { resolveThreadAvatar } from './algorithms/agent-persona.js'

const clone = id => get(id).content.cloneNode(true)
export function projectMark(project) {
  if (project.scratch) return clone('no-project-icon')
  const { text, color } = projectIdentity(project.name)
  const badge = element('span', text, 'project-mark')
  badge.dataset.color = color
  badge.setAttribute('aria-hidden', 'true')
  return badge
}

function threadAvatar(threadId) {
  const slot = element('span', '', 'thread-avatar')
  slot.dataset.character = resolveThreadAvatar(threadId)
  slot.setAttribute('aria-hidden', 'true')
  slot.append(element('span', '', 'agent-avatar-art'))
  return slot
}

export function updateClock(node, now) {
  const value = sidebarTime(node.dateTime, node.hasAttribute('data-duration'), now)
  if (node.textContent !== value) node.textContent = value
}

function timestamp({ item, section, time }) {
  const stamp = element('span', '', 'thread-stamp')
  const running = section === 'running'
  const waiting = item.status === 'waiting'
  let label = ''
  if (item.preparingWorktree) label = t('sidebar.preparingWorktree')
  else if (item.backgroundStopping) label = t('status.stopping')
  else if (item.backgroundWaiting && (!item.startedAt || item.backgroundHolding && item.status === 'running')) label = t('status.waitingBg')
  else if (running) label = item.status === 'cancelling' ? t('status.stopping') : t('sidebar.group.running')
  else if (waiting) label = item.approvals?.length > 1 ? t('sidebar.waitingApprovalsCount', { count: item.approvals.length }) : t('status.waiting')
  else if ((section === 'attention' || section === 'active') && item.status === 'completed' && item.unread) {
    stamp.append(clone('sidebar-completed'))
    stamp.title = t('sidebar.completedUnread')
    label = t('sidebar.completedBadge')
  } else if ((section === 'attention' || section === 'active') && ['failed', 'unknown', 'cancelled'].includes(item.status)) label = statusLabel[item.status]
  if (label) {
    stamp.append(element('span', label))
    stamp.dataset.tone = running ? 'running' : item.status
  }
  if (time && (!label || running)) {
    const node = element('time')
    node.dateTime = time
    if (running) node.dataset.duration = ''
    updateClock(node, Date.now())
    stamp.append(node)
  }
  return stamp
}

export function threadItem(entry, view, open, settle, issue) {
  const { item, project, section, pendingSettle } = entry
  const selected = view.thread?.id === item.id && get('issuePage').hidden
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
  button.title = [title, project.path, item.branch, item.worktreePath, view.state.providers?.[item.provider]?.name || providerLabel[item.provider] || item.provider, statusLabel[item.status]].filter(Boolean).join(' · ')
  const top = element('span', '', 'thread-meta')
  if (pending) {
    const pen = get('new').querySelector('svg').cloneNode(true)
    pen.classList.add('draft-mark')
    pen.setAttribute('aria-hidden', 'false')
    pen.setAttribute('aria-label', t('sidebar.hasDraft'))
    top.append(pen)
  }
  const name = element('span', title, 'thread-title truncate')
  top.append(projectMark(project), settled ? name : element('span', project.name, 'thread-project truncate'))
  if (issue) {
    const mark = element('span', '#' + issue.id, 'thread-issue')
    mark.title = issue.title
    top.append(mark)
  }
  top.append(timestamp(entry))
  button.append(threadAvatar(item.id), top)
  if (!settled) button.append(name)
  button.addEventListener('click', () => open(project.id, item.id))
  row.append(button)
  if (view.state.supportsSettlement && !item.background && !draft && ['completed','failed','cancelled','unknown'].includes(item.status)) {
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
