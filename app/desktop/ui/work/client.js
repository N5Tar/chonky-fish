import '../components.js'
import { currentLocale, onLocaleChange, syncLocale, t } from '../i18n.js'
import { shortcutLabel } from './algorithms/shortcut.js'
import { createBackgroundView } from './background.js'
import { pruneQuestions, questionCard } from './questions.js'
import { createThreadDetails } from './details/panel.jsx'
import { createIssues } from './issues.jsx'
import { bindComposerInteractions, fitTextarea, observeTextareaWidth } from '../conversation/composer.js'
import { createComposer } from './composer.js'
import { isSpellDraft } from './composer-menu.js'
import { createNewThreadPicker } from './new-thread.js'
import { workspacePath } from './workspace-path.js'
import { createSidebar } from './sidebar.js'
import { createModelPicker } from './model-picker.js'
import { createPermissionPicker } from './permission-picker.js'
import { createBranchToolbar } from './branch-toolbar.js'
import { createUsage } from './usage.jsx'
import { createWorkSettings } from './settings.js'
import { createFollowUpControls } from './follow-ups.js'
import { createWorkspace } from './workspace.js'
import { createBloodlustEffect } from './bloodlust.js'
import { isSendStartLayoutOnly } from './algorithms/send-start-render.js'
import { workLaunchState } from '../welcome/algorithms/choreography.js'
import { createInspector } from './inspector.jsx'
import { installLinkTooltip } from './link-tooltip.js'
import { createTimeline, element, get, patch, providerLabel, statusLabel } from './timeline.js'

const bridge = window.webkit?.messageHandlers?.work
installLinkTooltip()
document.addEventListener('pointerdown', () => document.documentElement.classList.remove('tab-navigation'), true)
document.addEventListener('keydown', event => {
  if (event.key === 'Tab') document.documentElement.classList.add('tab-navigation')
}, true)
const inspector = createInspector()
const tones = { starting: 'is-accent', running: 'is-accent', waiting: 'is-warn', completed: 'is-ok', failed: 'is-danger', unknown: 'is-warn' }
let lastSelection = window.initialWorkSelection
let lastThread = null, lastApprovals = '', lastTimeline = null, composing = false
const settledRetention = globalThis.__SETTLED_RETENTION__
const bloodlust = createBloodlustEffect()
const workspace = createWorkspace({
  post: message => bridge.postMessage(message),
  initialSelection: lastSelection,
  prefix: Array.from(crypto.getRandomValues(new Uint32Array(2))).join('-'),
  maxDraftChars: get('draft').maxLength,
  maxTitleChars: __WORK_TITLE_CHARS__,
  settledRetention,
  changed: reason => render(reason, true),
  onBloodlust: event => bloodlust.trigger(event.threadId),
})
const timeline = createTimeline(render, workspace.readStep, workspace.readAgent, inspector.close, workspace.history, {
  fork: id => workspace.action('forkThread', id),
  correct: id => workspace.action('correctMessage', id),
  retry(turnId) {
    const { thread, canRetry } = workspace.view()
    if (canRetry && thread.turnId === turnId) workspace.action('retryTurn', { threadId: thread.id, turnId })
  },
  openThread: workspace.openRelatedThread,
  reply: (message, body) => composer.reply(message, body),
  cite: (citation, anchor) => composer.cite(citation, anchor),
  publish: (...args) => issues.publish(...args),
})

const background = createBackgroundView(workspace, timeline)
const followUps = createFollowUpControls(workspace, () => composing, renderControls, () => composer.selection())
const composer = createComposer(workspace, {
  refresh: () => renderControls(workspace.view()), fit: fitDraft, submit: followUps.submit, newSession, reveal: timeline.reveal,
  openSpell: focus => settings.openSpell?.(focus) ?? false,
})
const modelPicker = createModelPicker(workspace)
const branchToolbar = createBranchToolbar(workspace, modelPicker)
const permissionPicker = createPermissionPicker(workspace, () => {
  modelPicker.close()
  branchToolbar.close()
})
const details = createThreadDetails(workspace, branchToolbar, timeline)
const sidebar = createSidebar(workspace, { select, newSession, drawer })
const beforePanel = () => {
  sidebar.close()
  modelPicker.close()
  branchToolbar.close()
  permissionPicker.close()
  if (document.body.classList.contains('show-nav')) drawer(false)
}
const newThreadPicker = createNewThreadPicker(workspace, beforePanel, newSession)
const settings = createWorkSettings(workspace, beforePanel, settledRetention)
const usage = createUsage(workspace, beforePanel)
const issues = createIssues(workspace, {
  render, drawer, jump: sidebar.reveal,
  beforePage() {
    beforePanel()
    timeline.dismissSelection()
  },
})

window.ChonkyFishUI.enhanceAllSelects(document)
// Keep the bell and project heading as the visible, focusable menu buttons.
for (const host of [get('reminder'), document.querySelector('.project-picker')]) {
  host.querySelector('.cf-dropdown-trigger').replaceChildren(...host.querySelectorAll(':scope > span, :scope > svg'))
}

function syncShortcutLabels() {
  const newTip = t('sidebar.newThreadTooltip', {
    newKey: shortcutLabel('⌘N'),
    currentKey: shortcutLabel('⇧⌘N'),
    scratchKey: shortcutLabel('⌥⌘N'),
  })
  get('new').title = newTip
  get('quickNew').title = newTip
  get('toggleDetails').title = t('header.detailsTitle', { key: shortcutLabel('⌘⇧B') })
  get('draftScratch').title = t('draft.startWithoutProjectTitle', { key: shortcutLabel('⌥⌘N') })
  const hint = get('followUpHint')
  if (hint) hint.textContent = t('settings.chat.enterHint', { mod: shortcutLabel('⌘Enter').replace('Enter', '') })
}
onLocaleChange(syncShortcutLabels)

// 定位只交给原生面板，无需工作进程回执。空白草稿落盘后才有可恢复的会话 ID。
function rememberSelection({ ready, project, thread, persisted }) {
  if (!ready || !bridge) return
  const projectId = project?.id ?? null
  const threadId = persisted ? thread.id : null
  if (lastSelection?.projectId === projectId && lastSelection?.threadId === threadId) return
  try {
    bridge.postMessage({ type: 'rememberSelection', projectId, threadId })
    lastSelection = { projectId, threadId }
  } catch { /* 原生面板已关闭时，不影响当前工作记录的显示和保存。 */ }
}

function markVisibleRead() {
  if (document.hidden || !document.hasFocus() || !get('issuePage').hidden ||
      get('conversation').hidden || document.body.classList.contains('show-nav')) return
  workspace.markRead()
}
window.addEventListener('focus', markVisibleRead)
document.addEventListener('visibilitychange', markVisibleRead)

function drawer(open) {
  sidebar.close()
  if (open) { modelPicker.close(); branchToolbar.close() }
  document.body.classList.toggle('show-nav', open)
  get('menu').setAttribute('aria-expanded', String(open))
  document.querySelector('main').inert = open
  if (open) get('findThread').focus()
  else if (get('menu').offsetWidth) get('menu').focus()
  if (!open) queueMicrotask(markVisibleRead)
}

function select(projectId, threadId) {
  issues.close()
  if (document.body.classList.contains('show-nav')) drawer(false)
  workspace.select(projectId, threadId)
}

function requestNew(event, fromSidebar = false) {
  const view = workspace.view()
  if (!view.ready || document.querySelector('dialog:modal')) return
  if (event.altKey) return newSession('scratch')
  const scoped = fromSidebar && sidebar.singleScope && !event.shiftKey
  const target = scoped ? sidebar.target(view) : view.project
  if (target && !target.unavailable && (scoped || event.shiftKey || view.state.projects.length === 1)) {
    return newSession(target.id)
  }
  newThreadPicker.show()
}

function newSession(id) {
  issues.close()
  sidebar.close()
  sidebar.resetSearch()
  if (document.body.classList.contains('show-nav')) drawer(false)
  if (id === 'scratch') workspace.action('openScratch')
  else if (id === 'add') workspace.action('chooseProject')
  else workspace.action('newSession', id)
}

function renderDraft(view) {
  const { thread, project, state, ready, busy, pendingMessage } = view
  const draft = !!thread?.isDraft && !pendingMessage
  document.body.classList.toggle('draft-mode', draft)
  get('draftHeading').hidden = !draft
  get('draftScratch').hidden = !draft || !!project?.scratch
  if (!draft) return
  get('draftScratch').disabled = busy || !ready || !!state.projects.find(p => p.scratch)?.unavailable
  get('scratchHeading').hidden = !project.scratch
  const select = get('draftProject')
  get('projectName').textContent = project.name
  get('draftHeading').classList.toggle('scratch-draft', !!project.scratch)
  select.parentElement.title = project.scratch ? t('draft.scratchTooltip') : project.path
  select.disabled = !ready || busy
  const signature = JSON.stringify([currentLocale(), !!project.scratch, state.projects])
  if (select.dataset.projects !== signature) {
    select.dataset.projects = signature
    const names = new Set(), repeated = new Set()
    for (const item of state.projects) {
      if (names.has(item.name)) repeated.add(item.name)
      names.add(item.name)
    }
    const choices = state.projects.filter(item => !item.scratch || project.scratch).map(item => {
      const option = new Option(repeated.has(item.name) ? item.path : item.name, item.id)
      option.disabled = !!item.unavailable
      option.title = item.path
      return option
    })
    select.replaceChildren(...choices, new Option(t('draft.addProjectOption'), 'add'))
  }
  select.value = project.id
}

function renderHealth({ state, ready, busy, thread, project, running }) {
  const provider = thread?.provider || 'codex'
  const health = state.providers?.[provider]
  const displayName = health?.displayName || health?.name || providerLabel[provider] || provider
  const available = health?.available === true
  get('directory').textContent = project?.name || ''
  get('directory').title = workspacePath(project, thread) || ''
  const handoff = !running && thread?.lastProvider && thread.lastProvider !== provider
  const hints = []
  if (!running && thread?.worktreeCleaned) hints.push(t('health.worktreeCleaned'))
  if (handoff) hints.push(t('health.handoff', { provider: displayName }))
  get('handoff').hidden = !hints.length
  get('handoff').textContent = hints.join(' ')
  const { ask, title: permissionTitle } = permissionPicker.sync({ ready, busy, thread, running })
  const api = provider.startsWith('api.')
  get('privacy').dataset.i18n = api ? 'models.apiPrivacy' : 'composer.privacy'
  get('privacy').textContent = t(get('privacy').dataset.i18n)
  const ownPermissions = provider.split('.')[0] === 'dsh'
  get('permission').textContent = (available || health?.checking) && ready
    ? api ? t('models.textOnly') : ownPermissions ? t('health.permDsh') : t(ask ? 'health.permAsk' : 'health.permFull')
    : t('health.permDraftOnly')
  get('permission').title = api ? t('models.textOnlyHelp') : ownPermissions ? t('health.permDshTitle') : permissionTitle
  let reason = ''
  if (project?.scratch && (project.unavailable || thread?.worktreeUnavailable)) reason = t('health.scratchUnavailable')
  else if (project?.unavailable) reason = t('health.projectUnavailable')
  else if (thread?.worktreeUnavailable) reason = t('health.worktreeUnavailable')
  else if (thread?.reconfirm || (thread?.modelGeneration !== undefined && thread.modelGeneration !== health?.generation)) reason = t('models.reconfirm')
  else if (health?.removed?.includes(thread?.model) || (api && (!available || !health.models?.some(item => item.id === thread.model)))) reason = t('models.choose')
  else if (health?.checking) reason = t('health.verifying', { provider: displayName })
  else if (!available) reason = health?.reason || t('health.enableExecutor', { provider: displayName })
  get('readiness').hidden = !reason || !ready
  get('reason').textContent = reason
  get('retry').disabled = busy
  get('retry').textContent = project?.unavailable && !project.scratch ? t('composer.rechooseFolder') : t('composer.retry')
  get('retry').hidden = !!health?.checking && !project?.unavailable
  get('reminder').hidden = !state.noticeEnabled
  get('notice').disabled = !ready || busy
  get('notice').value = state.noticeLevel || 'off'
  get('reminder').title = t('notice.tooltip', { label: get('notice').selectedOptions[0]?.textContent || '' })
  get('reminder').classList.toggle('muted', get('notice').value === 'off')
}

function renderAttention({ state, thread, project, ready, busy, canRetry }) {
  pruneQuestions(state.threads)
  const approvals = ready && thread?.status === 'waiting' ? thread.approvals || [] : []
  const identity = { threadId: thread?.id, turnId: thread?.turnId }
  const error = thread?.error || (thread?.canRetry ? (thread.retrySuggested ? t('composer.retrySuggested') : t('composer.turnFailed')) : '')
  get('attention').hidden = !approvals.length && !error
  get('turnFailure').hidden = !error
  const retry = get('retryTurn')
  retry.hidden = !thread?.canRetry
  retry.disabled = !canRetry
  retry.onclick = () => workspace.action('retryTurn', identity)
  if (get('turnError').textContent !== error) get('turnError').textContent = error
  const cwd = workspacePath(project, thread)
  const key = JSON.stringify([currentLocale(), identity, approvals, cwd])
  const list = get('approvals')
  if (key !== lastApprovals) {
    lastApprovals = key
    list.replaceChildren()
    for (const request of approvals) {
      if (request.questions?.length) {
        list.append(questionCard(request, get('draft').maxLength, answers => workspace.action('answerQuestions', {
          ...identity, approvalId: request.id, answers,
        })))
        continue
      }
      const card = element('section', '', 'approval')
      card.append(element('strong', request.title || t('composer.waitingApproval')))
      if (request.detail) card.append(request.detail.startsWith('--- ') ? patch(request.detail, cwd) : element('pre', request.detail))
      const actions = element('div', '', 'options')
      for (const option of request.options) {
        const button = element('button', option.label, 'cf-btn is-ghost is-sm')
        button.addEventListener('click', () => workspace.action('answer', {
          ...identity, approvalId: request.id, optionId: option.id,
        }))
        actions.append(button)
      }
      card.append(actions)
      list.append(card)
    }
  }
  for (const control of list.querySelectorAll('button, input')) control.disabled = busy
}

function renderControls(view) {
  const { ready, busy, thread, running, sending } = view
  const status = composer.invalid ? t('composer.commentUnsaved') : sending ? t('composer.sending') : ''
  if (get('saveStatus').textContent !== status) get('saveStatus').textContent = status
  get('saveStatus').classList.toggle('problem', composer.invalid)
  const controls = view.editorDraft === view.draft ? view : { ...view, draft: view.editorDraft }
  followUps.render(controls)
  composer.render(controls)
  get('cancel').hidden = !running || !get('send').hidden
  get('cancel').disabled = !ready || busy || thread?.status === 'cancelling'
  get('cancel').onclick = () => workspace.action('cancel', { threadId: thread?.id, turnId: thread?.turnId })
}

function render(reason, fromWorkspace = false) {
  const view = workspace.view()
  syncLocale(view.state)
  const { ready, busy, project, thread, editorDraft, disconnected } = view
  if (reason === 'status') { renderControls(view); return }
  rememberSelection(view)
  timeline.capture()
  renderDraft(view)
  renderAttention(view)
  renderHealth(view)
  renderControls(view)
  modelPicker.sync(view)
  branchToolbar.sync(view)
  issues.sync(view)
  sidebar.sync(view)
  newThreadPicker.sync(view)
  settings.sync(view)
  usage.sync(view)
  get('feedback').hidden = !view.error && !disconnected
  get('error').textContent = view.error || (disconnected ? t('composer.reconnecting') : '')
  get('reconnect').hidden = !disconnected || !bridge
  get('reconnect').disabled = busy
  get('earlier').hidden = !thread?.historyTruncated
  get('earlier').disabled = !ready || busy
  get('title').textContent = thread?.isDraft ? t('header.newSession') : thread?.title || project?.name || t('header.work')
  get('location').textContent = project?.unavailable ? t('header.folderUnavailable') : ''
  const cwd = workspacePath(project, thread)
  get('title').title = [get('title').textContent, cwd].filter(Boolean).join(' · ')
  get('location').title = cwd || ''
  get('location').classList.toggle('unavailable', !!project?.unavailable)
  const status = thread?.status
  get('status').hidden = !status || status === 'idle'
  get('status').className = 'cf-pill ' + (tones[status] || '')
  const statusText = thread?.backgroundStopping ? t('status.stopping') :
    thread?.backgroundWaiting && (!view.running || thread.backgroundHolding && status === 'running') ? t('status.waitingBg') :
    thread?.preparingWorktree ? t('status.preparingWorktree') : statusLabel[status] || ''
  get('status').title = statusText
  if (get('status').textContent !== statusText) get('status').textContent = statusText
  get('quickNew').hidden = !project
  get('quickNew').disabled = get('new').disabled
  get('remove').hidden = !view.persisted
  get('remove').disabled = !view.canRemove
  const removal = thread?.isDraft ? t('header.discardDraft') : t('header.deleteThread')
  get('remove').title = view.canRemove ? removal : t('header.cannotRemoveRunning')
  get('remove').setAttribute('aria-label', removal)
  get('start').hidden = !!project || busy || !bridge || disconnected
  get('start').textContent = ready ? t('empty.addProject') : t('empty.reload')
  get('startScratch').hidden = !ready || get('start').hidden
  if (!ready && !project) {
    get('heading').textContent = view.error ? t('empty.readFailed') : t('empty.reading')
    get('hint').textContent = bridge ? '' : t('empty.openFromApp')
  } else if (!project) {
    get('heading').textContent = t('empty.whereToStart')
    get('hint').textContent = t('empty.whereToStartHint')
  } else if (!thread && project.unavailable) {
    get('heading').textContent = t('empty.projectUnavailable')
    get('hint').textContent = t('empty.projectUnavailableHint')
  } else {
    get('heading').textContent = view.running ? statusText : t('empty.whatToDo')
    get('hint').textContent = view.running ? t('empty.runningHint') : t('empty.idleHint')
  }
  get('composer').hidden = !thread
  get('draftBox').hidden = !thread
  const editor = get('draft')
  const text = composer.text(editorDraft)
  if (lastThread !== thread?.id || (!composing && editor.value !== text)) {
    if (lastThread && lastThread !== thread?.id) bloodlust.clear(lastThread)
    lastThread = thread?.id
    editor.value = text
    editor.scrollTop = 0
    fitDraft()
  }
  // Restore the thread's panel width before measuring wrapped messages.
  inspector.sync(view, cwd, issues.pageId)
  background.sync(view)
  const nextTimeline = {
    fromWorkspace,
    reason,
    ready,
    disconnected,
    sending: view.sending,
    thread,
    threads: view.state.threads,
    messages: thread?.messages,
    pendingMessage: view.pendingMessage,
    status: thread?.status,
    turnId: thread?.turnId,
    issues: view.state.issues,
    providers: view.state.providers,
    cwd,
    locale: currentLocale(),
    forking: view.forking,
    canRetry: view.canRetry,
  }
  const layoutOnly = isSendStartLayoutOnly(lastTimeline, nextTimeline)
  timeline.show(thread, view.state, cwd, view.forking, view.canRetry, layoutOnly, view.pendingMessage)
  lastTimeline = nextTimeline
  if (thread?.unread) markVisibleRead()
  const inIssue = !get('issuePage').hidden
  details.sync(inIssue ? { ...view, ready: false } : view)
  if (!inIssue && reason === 'focus' && thread && !get('conversation').hidden && !composing) composer.focus()
  // The welcome script runs in an isolated world on macOS. Publish only the
  // render result, after restoring the selection, sidebar, timeline and editor.
  const root = document.documentElement
  const launch = workLaunchState(view)
  if (root.dataset.workLaunch !== launch) root.dataset.workLaunch = launch
}

get('menu').addEventListener('click', () => drawer(!document.body.classList.contains('show-nav')))
get('scrim').addEventListener('click', () => drawer(false))
document.addEventListener('keydown', event => {
  if (event.metaKey && !event.ctrlKey && (event.code === 'KeyN' || event.key.toLowerCase() === 'n') &&
      !event.defaultPrevented && !event.repeat && !event.isComposing && !composing && !document.querySelector('dialog:modal')) {
    event.preventDefault()
    requestNew(event)
  }
  if (event.key === 'Escape' && document.body.classList.contains('show-nav')) drawer(false)
})
window.matchMedia('(max-width: 720px)').addEventListener('change', () => drawer(false))
get('start').addEventListener('click', () => workspace.action(workspace.view().ready ? 'chooseProject' : 'snapshot'))
get('draftScratch').addEventListener('click', () => workspace.action('openScratch', 'move'))
get('startScratch').addEventListener('click', () => newSession('scratch'))
for (const id of ['new', 'quickNew']) get(id).addEventListener('click', event => requestNew(event, true))
get('remove').addEventListener('click', () => workspace.action('deleteThread'))
get('draftProject').addEventListener('change', event => {
  const target = event.target.value
  event.target.value = workspace.view().project.id
  if (target === 'add') workspace.action('chooseProject', 'move')
  else workspace.action('moveSessionDraft', target)
})
get('companion').addEventListener('click', () => workspace.action('openCompanion'))
get('scheduledTasks').addEventListener('click', () => workspace.action('openScheduledTasks'))
get('earlier').addEventListener('click', () => workspace.action('history'))
get('notice').addEventListener('change', event => workspace.action('setNotice', event.currentTarget.value))
get('reconnect').addEventListener('click', () => workspace.action('snapshot'))
get('retry').addEventListener('click', () => {
  const { project } = workspace.view()
  workspace.action(project?.unavailable && !project.scratch ? 'chooseProject' : 'snapshot')
})
function fitDraft() {
  fitTextarea(get('draft'))
}
observeTextareaWidth(get('draftBox'), get('draft'))
bindComposerInteractions(get('draft'), {
  onInput: event => composer.input(event),
  onCompositionChange(next) { composing = next; renderControls(workspace.view()) },
  onPasteOverflow(max) {
    get('feedback').hidden = false
    get('error').textContent = t('composer.pasteOverflow', { max })
  },
  onSubmit: alternate => composer.submit(alternate),
  shouldPreventEnter() {
    const view = workspace.view()
    if (view.sending || view.canSend || view.editing) return true
    return Boolean(view.ready && !view.busy && isSpellDraft(view.editorDraft))
  },
})
get('send').addEventListener('click', event => composer.submit(event.metaKey))
window.addEventListener('pagehide', event => {
  if (!event.persisted) {
    bloodlust.dispose()
    inspector.dispose()
  }
})
window.receiveWork = reply => workspace.receive(reply)
window.flushWorkDrafts = () => Promise.resolve(true)
window.openScheduledWorkRun = async ({ projectId, threadId, turnId } = {}) => {
  if (!projectId || !threadId) return { ok: false, reason: 'work_thread_missing' }
  if (!workspace.view().ready) {
    const deadline = Date.now() + 5000
    while (!workspace.view().ready && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    if (!workspace.view().ready) return { ok: false, reason: 'work_unavailable' }
  }
  const result = workspace.openScheduledRun({ projectId, threadId })
  if (!result.ok) return result
  beforePanel()
  get('issuePage').hidden = true
  issues.close?.()
  sidebar.reveal(result.thread)
  if (turnId && typeof timeline.revealTurn === 'function') {
    void timeline.revealTurn(turnId)
  }
  return { ok: true }
}
get('work-surf').addEventListener('retry', workspace.retryInitialSnapshot)
workspace.action('snapshot')
