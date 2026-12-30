import { drivers } from '../../work/drivers.js'
import { currentLocale, t } from '../i18n.js'
import { applyMessageAvatar as applySharedMessageAvatar, createStandardMessageRow } from '../conversation/row.js'
import { createScrollController, defaultShouldUpdateRow, reconcileRows, syncContainerAvatarLayout, trackTimelineSelection } from '../conversation/timeline.js'
import { mountMessage } from './markdown/message.jsx'
import { element, patch } from './elements.js'
import { createTimelineMinimap } from './timeline-minimap.js'
import { createAgentView } from './agents.js'
import { responseRows, responseOpening, responseOpacity } from './algorithms/response.js'
import { resolveAssistantCitationRange } from './algorithms/assistant-selection.ts'
import { selectionToolbar } from './selection-toolbar.js'
import { activityRows } from './algorithms/activity.js'
import { minimapViewport } from './algorithms/timeline-minimap.ts'
import { foldTurns } from './algorithms/turn-fold.js'
import { forkRows } from './algorithms/fork-rows.js'
import { resolveThreadAvatar } from './algorithms/agent-persona.js'
import { resolveMessageSpeakers } from './algorithms/message-speaker.js'
import { forkDivider } from './fork-divider.jsx'
import { createActivity, compactionRow, diffHeading, turnFoldRow, workingRow, thinkingRow } from './activity.js'
export { element, patch } from './elements.js'

// 审批、工具和差异保持独立的原生数据通道，Markdown 仅用于对话正文。
export const get = id => document.getElementById(id)
export const providerLabel = Object.fromEntries(Object.entries(drivers).map(([id, d]) => [id, d.label || d.name]))
const STATUS_KEYS = new Set([
  'idle', 'starting', 'running', 'waiting', 'cancelling',
  'background', 'completed', 'failed', 'cancelled', 'unknown',
])
export const statusLabel = new Proxy({}, {
  get(_target, prop) {
    return typeof prop === 'string' && STATUS_KEYS.has(prop) ? t('status.' + prop) : undefined
  },
})

function ownerAvatarSrc() {
  return get('companion')?.querySelector('img')?.getAttribute('src') || ''
}

function applyMessageAvatar(row, slot, speaker) {
  applySharedMessageAvatar(row, slot, speaker, { getOwnerAvatarSrc: ownerAvatarSrc })
}

function createRow(message, position, review, speaker) {
  if (message.role === 'fork' || message.role === 'fork-handoff') return forkDivider(position.responses.openThread)
  if (message.role === 'turn-fold') {
    const fold = turnFoldRow(message.id, position.toggleFold)
    applyMessageAvatar(fold.row, fold.avatarSlot, speaker)
    return {
      row: fold.row,
      hasAvatar: true,
      updateAvatar: next => applyMessageAvatar(fold.row, fold.avatarSlot, next),
      update: fold.update,
    }
  }
  if (message.role === 'agents') return position.agentCard(position)
  if (message.role === 'activity') return createActivity(position)
  if (message.role === 'compaction') return compactionRow()
  if (message.role === 'working') {
    const working = workingRow()
    applyMessageAvatar(working.row, working.avatarSlot, speaker)
    return {
      row: working.row,
      hasAvatar: true,
      updateAvatar: next => applyMessageAvatar(working.row, working.avatarSlot, next),
      update: working.update,
      dispose: working.dispose,
    }
  }
  if (message.role === 'thinking') return thinkingRow()

  if (message.role === 'diff') {
    const row = element('article', '', 'message')
    const details = element('details', '', 'change')
    const key = (review ? 'review:' : 'chat:') + message.id
    details.open = position.open.get(key) ?? (review || !message.compact)
    details.addEventListener('toggle', () => position.open.set(key, details.open))
    const summary = element('summary')
    const body = element('div')
    details.append(summary, body)
    row.append(details)
    return { row, update(item, _streaming, cwd) {
      diffHeading(summary, item, cwd)
      const previous = body.firstElementChild
      const top = previous?.scrollTop, left = previous?.scrollLeft
      const next = patch(item.text, cwd)
      body.replaceChildren(next)
      if (previous) {
        next.scrollTop = top
        next.scrollLeft = left
      }
    } }
  }
  const isPendingUser = message.role === 'user' && Boolean(message.pending)
  const created = createStandardMessageRow(message, {
    speaker,
    actions: isPendingUser ? { ...position.responses, correct: undefined } : position.responses,
    mount: mountMessage,
    getOwnerAvatarSrc: ownerAvatarSrc,
    getUserLabel: () => position.item ? t('timeline.delegatedTask') : t('timeline.me'),
    getAssistantLabel: () => position.item ? t('timeline.subagentReply') : t('timeline.assistantReply'),
    getSystemLabel: () => t('timeline.systemNotice'),
  })
  if (isPendingUser) {
    created.pending = true
    created.row.classList.add('is-pending')
    created.row.dataset.pending = 'true'
    created.row.dataset.pendingLabel = t('composer.sending')
    created.row.setAttribute('aria-busy', 'true')
    const baseUpdate = created.update
    created.update = (item, streaming, context) => {
      created.row.dataset.pendingLabel = t('composer.sending')
      baseUpdate(item, streaming, context)
    }
  }
  return created
}

// 只更新变化的行。工作进程回放完整快照时，阅读位置、文本选区和折叠状态保持不变。
function reconcile(container, entries, thread, messages, position, review, cwd, threadId = thread?.id) {
  const locale = currentLocale()
  const live = ['starting', 'running', 'cancelling'].includes(thread?.status)
  const threadAvatar = threadId ? resolveThreadAvatar(threadId) : ''
  const speakerContext = position?.persona ? { persona: position.persona, threadAvatar } : { threadAvatar }
  const speakers = resolveMessageSpeakers(messages, speakerContext)
  reconcileRows(container, entries, messages, {
    speakers,
    live,
    context: cwd,
    locale,
    createRow: (item, speaker) => createRow(item, position, review, speaker),
    shouldRecreate: (entry, item, speaker) =>
      Boolean(entry.pending) !== Boolean(item.pending) ||
      Boolean(entry.hasAvatar) !== (item.role === 'turn-fold' || item.role === 'working' || Boolean(speaker)),
    shouldUpdate: (entry, item, info) => defaultShouldUpdateRow(entry, item, info) ||
      Boolean(item.pending) !== Boolean(info.last?.pending) ||
      item.role === 'activity' || item.role === 'agents' ||
      item.issue?.id !== info.last?.issue?.id || item.issue?.title !== info.last?.issue?.title ||
      (item.role === 'fork-handoff' && (item.from.label !== info.last?.from?.label || item.to.label !== info.last?.to?.label ||
        item.from.name !== info.last?.from?.name || item.to.name !== info.last?.to?.name)),
    beforeUpdate: entryRow => position.toolbar?.beforeUpdate(entryRow),
  })
}

export function createTimeline(render, readStep, readAgent, closeInspector, history, actions) {
  const feed = get('feed'), messages = get('messages'), changes = get('changes')
  trackTimelineSelection([feed, get('agentFeed'), changes, get('attention')])
  const toolbar = selectionToolbar(feed, actions.cite, actions.publish)
  const minimap = createTimelineMinimap(get('timelineMinimap'), feed, messages, history)
  const rows = new Map(), reviewRows = new Map(), positions = new Map()
  const narrow = window.matchMedia('(max-width: 1040px)')
  const buttons = Array.from(get('layouts').querySelectorAll('button'))
  const latest = get('latest')
  const scroll = createScrollController({
    feed,
    messages,
    latestButton: latest,
    isSelecting: () => toolbar.selecting,
    getVisibleIndex: (count, rect, viewport) => minimapViewport(count, rect, viewport).start,
  })
  let current, position, cwd, visible = []
  let lastLayout = 'inline', lastFull = false, lastNarrow = false, lastPendingId = null

  const agents = createAgentView(readAgent, (feed, view, items) => {
    reconcile(feed, view.entries, view.item, activityRows(items), view, false, cwd, current)
  }, providerLabel, () => {
    closeInspector()
    if (position.layout !== 'inline') { position.layout = 'inline'; render() }
  })

  function remember() { scroll.remember() }
  function trackScroll() { scroll.trackScroll() }
  function capture() {
    if (!position) return
    if (changes.clientHeight) position.reviewTop = changes.scrollTop
    scroll.capture(visible)
  }
  function restore() {
    if (!position || !feed.clientHeight) return
    scroll.restore(rows, { navigating: minimap.navigating() })
  }

  function toggleFold(id, button) {
    const top = button.getBoundingClientRect().top
    position.open.set(id, !position.open.get(id))
    render()
    feed.scrollTop += button.getBoundingClientRect().top - top
    remember()
  }

  function choose(layout) {
    if (!position || get('layouts').hidden) return
    closeInspector()
    agents.close(false)
    position.layout = layout
    render()
  }

  let citation, clearHighlight, conversation
  async function reveal(reference) {
    const { messageId } = reference
    citation?.abort()
    clearHighlight?.()
    citation = new AbortController()
    const { signal } = citation
    if (!rows.has(messageId) && conversation?.historyTruncated &&
        !conversation.messages.some(m => m.id === messageId)) {
      if (!await history.loadThrough(messageId, signal) || signal.aborted) return
    }
    if (!rows.has(messageId)) {
      // An older version may have kept a different reply outside the fold.
      const item = conversation?.messages.find(m => m.id === messageId)
      if (!item || item.role !== 'assistant') return
      for (const row of visible) {
        if (row.role === 'turn-fold' && row.id.split('/')[1] === item.turnId) position.open.set(row.id, true)
      }
      render()
    }
    const row = rows.get(messageId)?.row
    const body = row?.querySelector('.chat-markdown')
    if (!body) return
    const range = reference.version === 1 ? resolveAssistantCitationRange(body, reference) : responseOpening(body).range
    // A long answer can span many screens. Scroll nested code/table panes too.
    if (reference.version === 1 && range) {
      const start = range.startContainer
      for (let node = start.parentElement; node && node !== feed; node = node.parentElement) {
        if (node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight) continue
        const target = range.getClientRects()[0], bounds = node.getBoundingClientRect()
        if (!target) break
        if (target.left < bounds.left || target.left >= bounds.right) node.scrollLeft += target.left - bounds.left
        if (target.top < bounds.top || target.bottom > bounds.bottom) node.scrollTop += target.top - bounds.top
      }
    }
    minimap.revealRow(reference.version === 1 && range ? range : row)
    if (CSS.highlights && window.Highlight && range && !range.collapsed) CSS.highlights.set('fish-response', new Highlight(range))
    else body.classList.add('revealed-response')
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const start = performance.now()
    let frame
    function pulse(now) {
      const opacity = responseOpacity(now - start, reduced)
      if (!opacity || !body.isConnected) return clearHighlight()
      body.style.setProperty('--reply-opacity', opacity)
      frame = requestAnimationFrame(pulse)
    }
    clearHighlight = () => {
      cancelAnimationFrame(frame)
      CSS.highlights?.delete('fish-response')
      body.classList.remove('revealed-response')
      body.style.removeProperty('--reply-opacity')
      clearHighlight = null
    }
    frame = requestAnimationFrame(pulse)
  }

  async function revealTurn(turnId) {
    if (!turnId || !conversation) return false
    citation?.abort()
    clearHighlight?.()
    citation = new AbortController()
    const { signal } = citation
    const findTarget = () => {
      const list = Array.isArray(conversation?.messages) ? conversation.messages : []
      return list.findLast(m => m && m.turnId === turnId && m.role === 'assistant')
        || list.find(m => m && m.turnId === turnId && m.role === 'user')
        || list.find(m => m && m.turnId === turnId)
        || null
    }
    let item = findTarget()
    if (!item && conversation.historyTruncated && typeof history.loadThroughTurn === 'function') {
      await history.loadThroughTurn(turnId, signal)
      if (signal.aborted) return false
      item = findTarget()
    }
    if (!item) return false
    if (!rows.has(item.id)) {
      for (const row of visible) {
        if (row.role === 'turn-fold' && row.id.split('/')[1] === turnId) position.open.set(row.id, true)
      }
      render()
    }
    const row = rows.get(item.id)?.row || [...rows.values()].find(entry => entry.row?.dataset?.turnId === turnId)?.row
    if (!row) return false
    minimap.revealRow(row)
    row.classList.add('is-jump-highlight')
    let timer = setTimeout(() => {
      row.classList.remove('is-jump-highlight')
      clearHighlight = null
    }, 2200)
    clearHighlight = () => {
      clearTimeout(timer)
      row.classList.remove('is-jump-highlight')
      clearHighlight = null
    }
    return true
  }

  function syncAvatarLayout() {
    return syncContainerAvatarLayout(feed, messages, { edgePadding: 8 })
  }

  function resetMessages() {
    visible = []
    for (const entry of rows.values()) entry.dispose?.()
    rows.clear()
    messages.replaceChildren()
  }

  function show(thread, state, directory, forking, canRetry, layoutOnly = false, pendingMessage = null) {
    if (layoutOnly && position && thread?.id === current && narrow.matches === lastNarrow) {
      conversation = thread
      cwd = directory
      agents.sync(thread)
      scroll.setRestored(false)
      if (!thread?.isDraft && !lastFull) {
        if (syncAvatarLayout()) minimap.refresh()
        restore()
      }
      if (lastLayout !== 'inline') changes.scrollTop = position.reviewTop
      return
    }
    const { threads } = state
    conversation = thread
    scroll.setRestored(false)
    cwd = directory
    agents.sync(thread)
    const next = thread?.id
    if (next !== current) {
      if (current) toolbar.dismiss()
      citation?.abort()
      clearHighlight?.()
      if (position) position.previousTail = visible.at(-1)?.id
      lastPendingId = null
      minimap.update([])
      current = next
      resetMessages()
      reviewRows.clear()
      changes.replaceChildren()
      if (current && !positions.has(current)) {
        positions.set(current, { layout: 'inline', bottom: true, scrollTop: 0, reviewTop: 0, open: new Map(), toggleFold, readStep, toolbar, agentCard: agents.card, responses: { ...actions, reveal } })
      }
      position = positions.get(current)
      scroll.bind(position)
    }
    for (const id of positions.keys()) if (id !== current && !threads.some(t => t.id === id)) positions.delete(id)
    const baseItems = thread?.messages || []
    const items = pendingMessage ? [...baseItems, pendingMessage] : baseItems
    const diffs = baseItems.filter(item => item.role === 'diff')
    // 审批前也可以并排查看拟议改动。它们仅来自当前待决请求，不混入历史记录。
    if (thread?.status === 'waiting') {
      for (const request of thread.approvals || []) {
        if (request.detail?.startsWith('--- ')) diffs.push({
          id: 'pending/' + request.id, role: 'diff', title: t('review.pendingPrefix', { title: request.title }), text: request.detail,
        })
      }
    }
    const isNarrow = narrow.matches
    const layout = diffs.length ? position.layout : 'inline'
    const full = layout === 'full' || (layout === 'split' && isNarrow)
    const newPending = Boolean(pendingMessage && pendingMessage.id !== lastPendingId)
    lastPendingId = pendingMessage?.id ?? null
    if (!full && newPending && position) {
      position.bottom = true
      position.anchor = null
    }
    lastLayout = layout
    lastFull = full
    lastNarrow = isNarrow
    get('layouts').hidden = !diffs.length
    for (const button of buttons) {
      const active = button.dataset.layout === (full ? 'full' : layout)
      button.hidden = isNarrow && button.dataset.layout === 'split'
      button.classList.toggle('is-active', active)
      button.setAttribute('aria-pressed', String(active))
    }
    get('review').hidden = layout === 'inline'
    get('conversation').hidden = full
    if (full) toolbar.dismiss()
    get('return').textContent = full ? (thread?.status === 'waiting' ? t('review.returnConfirm') : t('review.returnChat')) : t('review.collapse')
    get('empty').hidden = !!items.length || !!thread?.historyTruncated
    messages.hidden = !items.length
    if (full || (thread?.isDraft && !items.length)) minimap.update([])
    if (thread?.isDraft && !items.length) {
      latest.hidden = true
      if (rows.size) resetMessages()
    } else if (!full) {
      const folded = foldTurns(responseRows(activityRows(items, thread, t('composer.sending')), thread, forking, canRetry).filter(item => layout === 'inline' || item.role !== 'diff'),
        thread?.completedTurns, position?.open)
      const issue = state.issues?.find(issue => issue.threadIds.includes(next))
      visible = forkRows(folded, thread, state).map(item => issue && item.role === 'assistant' &&
        (item.forkable || (item.status !== 'continuation' && thread.completedTurns?.[item.turnId]))
        ? { ...item, issue } : item)
      reconcile(messages, rows, thread, visible, position, false, cwd)
      toolbar.syncPublication()
      const layoutChanged = syncAvatarLayout()
      restore()
      minimap.update(visible, thread)
      if (layoutChanged) minimap.refresh()
    }
    if (layout !== 'inline') {
      reconcile(changes, reviewRows, thread, diffs, position, true)
      changes.scrollTop = position.reviewTop
    }
  }

  for (const button of buttons) button.addEventListener('click', () => choose(button.dataset.layout))
  get('return').addEventListener('click', () => choose('inline'))
  function toEnd() { scroll.toEnd() }
  latest.addEventListener('click', toEnd)
  feed.addEventListener('scroll', trackScroll)
  function followLayout() {
    const layoutChanged = syncAvatarLayout()
    trackScroll()
    restore()
    if (layoutChanged) minimap.refresh()
  }
  const resize = new ResizeObserver(followLayout)
  resize.observe(feed)
  resize.observe(messages)
  feed.addEventListener('visualresize', event => {
    if (!scroll.restored || !feed.clientHeight) return
    if (position.previousTail === visible.at(-1)?.id || event.target.closest('.message') !== messages.lastElementChild) return followLayout()
    trackScroll()
    // Keep a newly published dashboard's header and controls visible, even for a tall page.
    if (position.bottom) {
      const delta = event.target.getBoundingClientRect().top - feed.getBoundingClientRect().top
      if (delta > 0) feed.scrollTop += delta
    }
    remember()
  })
  // Local images and diagrams may finish laying out after the last text event.
  feed.addEventListener('load', event => {
    if (event.target.matches('.chat-markdown img, .viewed-images img')) followLayout()
  }, true)
  narrow.addEventListener('change', () => render())
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
        event.target.matches('input, textarea, select, [contenteditable]') || document.body.classList.contains('show-nav')) return
    if (document.querySelector('dialog[open]') || !get('issuePage').hidden) return
    if (/^[123]$/.test(event.key)) choose(buttons[Number(event.key) - 1].dataset.layout)
    if (event.key === 'Escape' && !get('agentPane').hidden) return agents.close()
    if (event.key === 'Escape' && !get('review').hidden) choose('inline')
  })
  return { capture, show, reveal, revealTurn, openAgent: agents.open, dismissSelection: toolbar.dismiss }
}
