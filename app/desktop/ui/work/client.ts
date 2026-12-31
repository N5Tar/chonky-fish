import '../components.ts'
import { currentLocale, onLocaleChange, syncLocale, t } from '../i18n.ts'
import { shortcutLabel } from './algorithms/shortcut.ts'
import { createBackgroundView } from './background.ts'
import { pruneQuestions, questionCard } from './questions.ts'
import { createThreadDetails } from './details/panel.tsx'
import type { DetailsJob, DetailsRepository, DetailsResponse, DetailsScript, DetailsScriptIcon, DetailsServer, DetailsUsage, GitDiffFile, GitInfo } from './details/types.ts'
import type { GitOptionKey } from './algorithms/details.ts'
import { createIssues } from './issues.tsx'
import { createMonitorPage } from './monitor-page.ts'
import { bindComposerInteractions, fitTextarea, observeTextareaWidth } from '../conversation/composer.ts'
import { createComposer } from './composer.ts'
import { isSpellDraft } from './composer-menu.ts'
import { createNewThreadPicker } from './new-thread.ts'
import { workspacePath } from './workspace-path.ts'
import { createSidebar } from './sidebar.ts'
import { projectDisplayName } from './thread-item.ts'
import { createModelPicker } from './model-picker.ts'
import { createBranchToolbar } from './branch-toolbar.ts'
import { createUsage } from './usage.tsx'
import { createWorkSettings } from './settings.ts'
import { createFollowUpControls } from './follow-ups.ts'
import type { FollowUpsView } from './follow-ups.ts'
import { createInlineSpellForge } from './spell-forge-inline.ts'
import type { ForgeCandidateInput } from './algorithms/spell-forge-inline.ts'
import { createWorkspace } from './workspace.ts'
import type { SettledRetentionUiPolicy } from './algorithms/settled-retention.ts'
import type { InitialSelection, WorkspaceView } from './workspace.ts'
import { createBloodlustEffect } from './bloodlust.ts'
import { isSendStartLayoutOnly } from './algorithms/send-start-render.ts'
import type { SendStartSnapshot } from './algorithms/send-start-render.ts'
import { workLaunchState } from '../welcome/algorithms/choreography.ts'
import { createInspector } from './inspector.tsx'
import { installLinkTooltip } from './link-tooltip.ts'
import { createTimeline, element, get, patch, providerLabel, statusLabel } from './timeline.ts'

type WorkModule = 'monitor' | 'sessions'

declare const __WORK_TITLE_CHARS__: number
// esbuild replaces this exact globalThis property in the desktop bundle.
declare const globalThis: {
  readonly __SETTLED_RETENTION__?: SettledRetentionUiPolicy
  openWorkModule?: (module: WorkModule) => boolean
}
declare global {
  interface Window {
    receiveWork?: (reply: unknown) => void
    flushWorkDrafts?: () => Promise<boolean>
    openWorkModule?: (module: WorkModule) => boolean
    openScheduledWorkRun?: (target?: {
      readonly projectId?: string
      readonly threadId?: string
      readonly turnId?: string
    }) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>
  }
}

const CLI_UNAVAILABLE_REASON = '未找到可用的官方签名 CLI，请检查本机安装。'
const TONES: Readonly<Record<string, string>> = {
  starting: 'is-accent',
  running: 'is-accent',
  waiting: 'is-warn',
  completed: 'is-ok',
  failed: 'is-danger',
  unknown: 'is-warn',
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'

function localizeHealthReason(reason: string): string {
  return reason === CLI_UNAVAILABLE_REASON ? t('health.cliUnavailable') : reason
}

function reqEl(id: string): HTMLElement {
  const node = get(id)
  if (!node) throw new Error('Missing element: #' + id)
  return node
}

function reqButton(id: string): HTMLButtonElement {
  const node = reqEl(id)
  if (!(node instanceof HTMLButtonElement)) throw new Error('Expected button: #' + id)
  return node
}

function reqSelect(id: string): HTMLSelectElement {
  const node = reqEl(id)
  if (!(node instanceof HTMLSelectElement)) throw new Error('Expected select: #' + id)
  return node
}

function reqTextArea(id: string): HTMLTextAreaElement {
  const node = reqEl(id)
  if (!(node instanceof HTMLTextAreaElement)) throw new Error('Expected textarea: #' + id)
  return node
}

function workBridge(): { postMessage(message: unknown): unknown } | null {
  const webkit: unknown = Reflect.get(window, 'webkit')
  const handlers = isRecord(webkit) ? webkit.messageHandlers : undefined
  const port = isRecord(handlers) ? handlers.work : undefined
  if (!isRecord(port) || typeof port.postMessage !== 'function') return null
  const post = port.postMessage
  return { postMessage: message => post.call(port, message) }
}

function readInitialSelection(): InitialSelection | null {
  const raw: unknown = Reflect.get(window, 'initialWorkSelection')
  if (!isRecord(raw)) return null
  const projectId = typeof raw.projectId === 'string' ? raw.projectId : null
  const threadId = typeof raw.threadId === 'string' ? raw.threadId : null
  return projectId || threadId ? { projectId, threadId } : null
}

function readSettledRetention(raw: unknown): SettledRetentionUiPolicy | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.defaultDays === 'number' && typeof raw.disabledValue === 'number' && typeof raw.minDays === 'number' && typeof raw.maxDays === 'number') {
    return { defaultDays: raw.defaultDays, disabledValue: raw.disabledValue, minDays: raw.minDays, maxDays: raw.maxDays }
  }
  return undefined
}

function enhanceSelects(): void {
  const ui: unknown = Reflect.get(window, 'ChonkyFishUI')
  if (isRecord(ui) && typeof ui.enhanceAllSelects === 'function') {
    ui.enhanceAllSelects.call(ui, document)
  }
}

const bridge = workBridge()
installLinkTooltip()
document.addEventListener('pointerdown', () => document.documentElement.classList.remove('tab-navigation'), true)
document.addEventListener('keydown', event => {
  if (event.key === 'Tab') document.documentElement.classList.add('tab-navigation')
}, true)
const inspector = createInspector()
let lastSelection: InitialSelection | null = readInitialSelection()
let lastThread: string | undefined
let lastApprovals = ''
let lastTimeline: SendStartSnapshot | null = null
let composing = false
const settledRetention = readSettledRetention(globalThis.__SETTLED_RETENTION__)
const draftEl = reqTextArea('draft')
const bloodlust = createBloodlustEffect()
const workspace = createWorkspace({
  post: message => { bridge?.postMessage(message) },
  initialSelection: lastSelection,
  prefix: Array.from(crypto.getRandomValues(new Uint32Array(2))).join('-'),
  maxDraftChars: draftEl.maxLength,
  maxTitleChars: __WORK_TITLE_CHARS__,
  settledRetention,
  changed: reason => render(reason, true),
  onBloodlust: event => { bloodlust.trigger(event.threadId) },
})
const timeline = createTimeline(render, workspace.readStep, workspace.readAgent, inspector.close, workspace.history, {
  fork: id => workspace.action('forkThread', id),
  correct: id => workspace.action('correctMessage', id),
  retry(turnId) {
    const { thread, canRetry } = workspace.view()
    if (canRetry && thread?.turnId === turnId) workspace.action('retryTurn', { threadId: thread.id, turnId })
  },
  openThread: workspace.openRelatedThread,
  reply: (message, body) => composer.reply(message, body),
  cite: (citation, anchor) => composer.cite(citation, anchor),
  publish: (...args) => issues.publish(...args),
})

const background = createBackgroundView(workspace, timeline)
const followUps = createFollowUpControls(workspace, () => composing, renderControls, () => composer.selection())
function parseProvidersTextReply(raw: unknown): { readonly text?: string } {
  return isRecord(raw) && typeof raw.text === 'string' ? { text: raw.text } : {}
}

const GIT_OPTION_KEYS = new Set<string>([
  'commit', 'commitPush', 'commitPushPR', 'push', 'pushPR', 'pr', 'pull', 'init', 'publish',
  'clean', 'conflict', 'diverged', 'detached',
])
const SCRIPT_ICONS = new Set<string>(['play', 'test', 'build', 'debug', 'configure', 'lint'])
const isGitOptionKey = (value: unknown): value is GitOptionKey => typeof value === 'string' && GIT_OPTION_KEYS.has(value)
const isScriptIcon = (value: unknown): value is DetailsScriptIcon => typeof value === 'string' && SCRIPT_ICONS.has(value)
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

function isDetailsEntry(value: unknown): value is { readonly path: string; readonly status: string } {
  return isRecord(value) && typeof value.path === 'string' && typeof value.status === 'string'
}

function isDetailsDiffFile(value: unknown): value is GitDiffFile {
  return isRecord(value) && typeof value.path === 'string' && typeof value.added === 'number' && typeof value.deleted === 'number'
}

function parseGitInfo(value: unknown): GitInfo | undefined {
  if (
    !isRecord(value) ||
    typeof value.repo !== 'boolean' ||
    !isGitOptionKey(value.quick) ||
    typeof value.version !== 'string' ||
    !Array.isArray(value.entries) || !value.entries.every(isDetailsEntry) ||
    !Array.isArray(value.files) || !value.files.every(isDetailsDiffFile)
  ) {
    return undefined
  }
  if (!value.repo) {
    // Preserve GitNonRepoStatus ({ repo: false, quick: 'init', version, entries: [], files: [] })
    // and normalize empty fields expected by DetailsView's GitInfo contract.
    return {
      ...value,
      repo: false,
      quick: value.quick,
      version: value.version,
      entries: value.entries,
      files: value.files,
      dirty: typeof value.dirty === 'number' ? value.dirty : 0,
      branch: typeof value.branch === 'string' ? value.branch : '',
      compare: typeof value.compare === 'string' ? value.compare : '',
      refs: isStringArray(value.refs) ? value.refs : [],
      count: typeof value.count === 'number' ? value.count : 0,
      added: typeof value.added === 'number' ? value.added : 0,
      deleted: typeof value.deleted === 'number' ? value.deleted : 0,
    }
  }
  if (
    typeof value.dirty !== 'number' ||
    typeof value.branch !== 'string' ||
    typeof value.compare !== 'string' ||
    !isStringArray(value.refs) ||
    typeof value.count !== 'number' ||
    typeof value.added !== 'number' ||
    typeof value.deleted !== 'number'
  ) {
    return undefined
  }
  return {
    ...value,
    repo: true,
    quick: value.quick,
    version: value.version,
    entries: value.entries,
    files: value.files,
    dirty: value.dirty,
    branch: value.branch,
    compare: value.compare,
    refs: value.refs,
    count: value.count,
    added: value.added,
    deleted: value.deleted,
  }
}

function isDetailsScript(value: unknown): value is DetailsScript {
  return isRecord(value) && typeof value.name === 'string' && typeof value.command === 'string' && isScriptIcon(value.icon)
}

function isDetailsUsage(value: unknown): value is DetailsUsage {
  return isRecord(value)
}

function isDetailsRepository(value: unknown): value is DetailsRepository {
  return isRecord(value) && typeof value.name === 'string' && typeof value.branch === 'string' && typeof value.dirty === 'number'
}

function isDetailsServer(value: unknown): value is DetailsServer {
  return isRecord(value) &&
    typeof value.pid === 'number' &&
    typeof value.port === 'number' &&
    typeof value.host === 'string' &&
    typeof value.name === 'string' &&
    typeof value.source === 'string' &&
    typeof value.url === 'string'
}

function isDetailsJob(value: unknown): value is DetailsJob {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string'
}

function parseDetailsResponse(raw: unknown): DetailsResponse {
  if (!isRecord(raw)) return {}
  const git = parseGitInfo(raw.git)
  return {
    ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {}),
    ...(typeof raw.tree === 'boolean' ? { tree: raw.tree } : {}),
    ...(git ? { git } : {}),
    ...(typeof raw.gitError === 'string' ? { gitError: raw.gitError } : {}),
    ...(Array.isArray(raw.scripts) && raw.scripts.every(isDetailsScript) ? { scripts: raw.scripts } : {}),
    ...(isDetailsUsage(raw.usage) ? { usage: raw.usage } : {}),
    ...(Array.isArray(raw.repositories) && raw.repositories.every(isDetailsRepository) ? { repositories: raw.repositories } : {}),
    ...(Array.isArray(raw.servers) && raw.servers.every(isDetailsServer) ? { servers: raw.servers } : {}),
    ...(Array.isArray(raw.jobs) && raw.jobs.every(isDetailsJob) ? { jobs: raw.jobs } : {}),
    ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
    ...(typeof raw.truncated === 'boolean' ? { truncated: raw.truncated } : {}),
    ...(typeof raw.preview === 'string' ? { preview: raw.preview } : {}),
    ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
  }
}

function toDetailsView(view: WorkspaceView) {
  return view.git.currentBranch === null
    ? { ...view, git: { ...view.git, currentBranch: undefined } }
    : { ...view, git: { ...view.git, currentBranch: view.git.currentBranch } }
}

const composer = createComposer({
  ...workspace,
  providers: async input => parseProvidersTextReply(await workspace.providers(input)),
}, {
  refresh: () => renderControls(workspace.view()),
  fit: fitDraft,
  submit: followUps.submit,
  newSession,
  reveal: timeline.reveal,
  openSpell: focus => inlineSpellForge.start(focus),
})
function parseSpellReply(raw: unknown): { spells?: unknown; candidate?: ForgeCandidateInput } | undefined {
  if (!isRecord(raw)) return undefined
  const candidate = isRecord(raw.candidate) ? raw.candidate : undefined
  return {
    ...(Object.hasOwn(raw, 'spells') ? { spells: raw.spells } : {}),
    ...(candidate ? { candidate } : {}),
  }
}

const inlineSpellForge = createInlineSpellForge({
  view: workspace.view,
  spells: async input => parseSpellReply(await workspace.spells(input)),
}, { focusComposer: () => composer.focus() })
const modelPicker = createModelPicker(workspace)
const branchToolbar = createBranchToolbar(workspace, modelPicker)
const details = createThreadDetails({
  ...workspace,
  view: () => toDetailsView(workspace.view()),
  details: async input => parseDetailsResponse(await workspace.details(input)),
}, branchToolbar, timeline)
const sidebar = createSidebar(workspace, { select, newSession, drawer })
const beforePanel = (): void => {
  sidebar.close()
  modelPicker.close()
  branchToolbar.close()
  if (document.body.classList.contains('show-nav')) drawer(false)
}
const newThreadPicker = createNewThreadPicker(workspace, beforePanel, newSession)
const settings = createWorkSettings(workspace, beforePanel, settledRetention)
const usage = createUsage(workspace, beforePanel)
const issues = createIssues(workspace, {
  render,
  drawer,
  jump: sidebar.reveal,
  beforePage() {
    monitorPage.close({ restoreFocus: false, rerender: false })
    beforePanel()
    timeline.dismissSelection()
  },
})
const monitorPage = createMonitorPage(workspace, {
  beforeOpen() {
    timeline.capture()
    issues.close()
    inspector.close()
    beforePanel()
    timeline.dismissSelection()
  },
  drawer,
  onAfterOpen: () => render(),
  onAfterClose() {
    render('monitor-return')
    queueMicrotask(markVisibleRead)
  },
})

enhanceSelects()
// Keep the bell and project heading as the visible, focusable menu buttons.
for (const host of [get('reminder'), document.querySelector('.project-picker')]) {
  const trigger = host?.querySelector('.cf-dropdown-trigger')
  if (host && trigger) trigger.replaceChildren(...host.querySelectorAll(':scope > span, :scope > svg'))
}

function syncShortcutLabels(): void {
  const newTip = t('sidebar.newThreadTooltip', {
    newKey: shortcutLabel('⌘N'),
    currentKey: shortcutLabel('⇧⌘N'),
    scratchKey: shortcutLabel('⌥⌘N'),
  })
  reqEl('new').title = newTip
  reqEl('quickNew').title = newTip
  reqEl('toggleDetails').title = t('header.detailsTitle', { key: shortcutLabel('⌘⇧B') })
  reqEl('draftScratch').title = t('draft.startWithoutProjectTitle', { key: shortcutLabel('⌥⌘N') })
  const hint = get('followUpHint')
  if (hint) hint.textContent = t('settings.chat.enterHint', { mod: shortcutLabel('⌘Enter').replace('Enter', '') })
}
onLocaleChange(syncShortcutLabels)

// 定位只交给原生面板，无需工作进程回执。空白草稿落盘后才有可恢复的会话 ID。
function rememberSelection({ ready, project, thread, persisted }: WorkspaceView): void {
  if (!ready || !bridge) return
  const projectId = project?.id ?? null
  const threadId = persisted && thread ? thread.id : null
  if (lastSelection?.projectId === projectId && lastSelection?.threadId === threadId) return
  try {
    bridge.postMessage({ type: 'rememberSelection', projectId, threadId })
    lastSelection = { projectId, threadId }
  } catch { /* 原生面板已关闭时，不影响当前工作记录的显示和保存。 */ }
}

function markVisibleRead(): void {
  if (document.hidden || !document.hasFocus() || !reqEl('issuePage').hidden || !reqEl('monitorPage').hidden ||
      reqEl('conversation').hidden || document.body.classList.contains('show-nav')) return
  workspace.markRead()
}
window.addEventListener('focus', markVisibleRead)
document.addEventListener('visibilitychange', markVisibleRead)

function drawer(open: boolean): void {
  if (open && monitorPage.isOpen()) return
  sidebar.close()
  if (open) {
    modelPicker.close()
    branchToolbar.close()
  }
  document.body.classList.toggle('show-nav', open)
  reqEl('menu').setAttribute('aria-expanded', String(open))
  monitorPage.syncDrawer(open)
  const main = document.querySelector('main')
  if (main) main.inert = open
  if (open) reqEl('findThread').focus()
  else if (monitorPage.isOpen()) monitorPage.focusDrawerTrigger()
  else if (reqEl('menu').offsetWidth) reqEl('menu').focus()
  if (!open) queueMicrotask(markVisibleRead)
}

function select(projectId: string, threadId: string): void {
  const closedMonitor = monitorPage.close({ restoreFocus: false, rerender: false })
  issues.close()
  if (document.body.classList.contains('show-nav')) drawer(false)
  workspace.select(projectId, threadId)
  if (closedMonitor) render()
}

function requestNew(event: MouseEvent | KeyboardEvent, fromSidebar = false): void {
  const view = workspace.view()
  if (!view.ready || document.querySelector('dialog:modal')) return
  if (event.altKey) {
    newSession('scratch')
    return
  }
  const scoped = fromSidebar && sidebar.singleScope && !event.shiftKey
  const target = scoped ? sidebar.target(view) : view.project
  if (target && !target.unavailable && (scoped || event.shiftKey || view.state.projects.length === 1)) {
    newSession(target.id)
    return
  }
  newThreadPicker.show()
}

function newSession(id: string | { readonly fromThreadId: string; readonly expectedWorktreePath: string } | undefined): void {
  const closedMonitor = monitorPage.close({ restoreFocus: false, rerender: false })
  issues.close()
  sidebar.close()
  sidebar.resetSearch()
  if (document.body.classList.contains('show-nav')) drawer(false)
  if (id === 'scratch') workspace.action('openScratch')
  else if (id === 'add') workspace.action('chooseProject')
  else workspace.action('newSession', id)
  if (closedMonitor) render()
}

function renderDraft(view: WorkspaceView): void {
  const { thread, project, state, ready, busy, pendingMessage } = view
  const draft = Boolean(thread?.isDraft && !pendingMessage)
  document.body.classList.toggle('draft-mode', draft)
  const draftHeading = reqEl('draftHeading')
  const draftScratch = reqButton('draftScratch')
  draftHeading.hidden = !draft
  draftScratch.hidden = !draft || Boolean(project?.scratch)
  if (!draft || !project) return
  draftScratch.disabled = busy || !ready || Boolean(state.projects.find(p => p.scratch)?.unavailable)
  reqEl('scratchHeading').hidden = !project.scratch
  const selectEl = reqSelect('draftProject')
  reqEl('projectName').textContent = projectDisplayName(project)
  draftHeading.classList.toggle('scratch-draft', Boolean(project.scratch))
  if (selectEl.parentElement) {
    selectEl.parentElement.title = project.scratch ? t('draft.scratchTooltip') : (project.path ?? '')
  }
  selectEl.disabled = !ready || busy
  const locale = currentLocale()
  const signature = JSON.stringify([locale, Boolean(project.scratch), state.projects])
  if (selectEl.dataset.projects !== signature) {
    selectEl.dataset.projects = signature
    const names = new Set<string>()
    const repeated = new Set<string>()
    for (const item of state.projects) {
      const label = projectDisplayName(item)
      if (names.has(label)) repeated.add(label)
      names.add(label)
    }
    const choices = state.projects
      .filter(item => !item.scratch || project.scratch)
      .map(item => {
        const label = projectDisplayName(item)
        const option = new Option(repeated.has(label) ? (item.path ?? label) : label, item.id)
        option.disabled = Boolean(item.unavailable)
        option.title = item.path ?? ''
        return option
      })
    selectEl.replaceChildren(...choices, new Option(t('draft.addProjectOption'), 'add'))
  }
  selectEl.value = project.id
}

function renderRailReminder({ state, ready, busy }: WorkspaceView): void {
  const notice = reqSelect('notice')
  const reminder = reqEl('reminder')
  reminder.hidden = !state.noticeEnabled
  notice.disabled = !ready || busy
  notice.value = state.noticeLevel || 'off'
  reminder.title = t('notice.tooltip', { label: notice.selectedOptions[0]?.textContent || '' })
  reminder.classList.toggle('muted', notice.value === 'off')
}

function renderHealth(view: WorkspaceView): void {
  const { state, ready, busy, thread, project, running } = view
  const provider = thread?.provider || 'codex'
  const health = state.providers?.[provider]
  const displayName = health?.displayName || health?.name || providerLabel[provider] || provider
  const available = health?.available === true
  const directory = reqEl('directory')
  directory.textContent = projectDisplayName(project)
  directory.title = workspacePath(project, thread) || ''
  const handoff = !running && thread?.lastProvider && thread.lastProvider !== provider
  const hints: string[] = []
  if (!running && thread?.worktreeCleaned) hints.push(t('health.worktreeCleaned'))
  if (handoff) hints.push(t('health.handoff', { provider: displayName }))
  const handoffEl = reqEl('handoff')
  handoffEl.hidden = !hints.length
  handoffEl.textContent = hints.join(' ')
  const api = provider.startsWith('api.')
  const privacy = reqEl('privacy')
  privacy.dataset.i18n = api ? 'models.apiPrivacy' : 'composer.privacy'
  privacy.textContent = t(privacy.dataset.i18n)
  const ownPermissions = provider.split('.')[0] === 'dsh'
  const permission = reqEl('permission')
  permission.textContent = (available || health?.checking) && ready
    ? api ? t('models.textOnly') : ownPermissions ? t('health.permDsh') : t('health.permFull')
    : t('health.permDraftOnly')
  permission.title = api ? t('models.textOnlyHelp') : ownPermissions ? t('health.permDshTitle') : t('health.permFullTitle')
  let reason = ''
  if (project?.scratch && (project.unavailable || thread?.worktreeUnavailable)) reason = t('health.scratchUnavailable')
  else if (project?.unavailable) reason = t('health.projectUnavailable')
  else if (thread?.worktreeUnavailable) reason = t('health.worktreeUnavailable')
  else if (thread?.reconfirm || (thread?.modelGeneration !== undefined && thread.modelGeneration !== health?.generation)) reason = t('models.reconfirm')
  else if ((thread?.model && health?.removed?.includes(thread.model)) || (api && (!available || !health?.models?.some(item => item.id === thread?.model)))) reason = t('models.choose')
  else if (health?.checking) reason = t('health.verifying', { provider: displayName })
  else if (!available) reason = health?.reason ? localizeHealthReason(health.reason) : t('health.enableExecutor', { provider: displayName })
  reqEl('readiness').hidden = !reason || !ready
  reqEl('reason').textContent = reason
  const retry = reqButton('retry')
  retry.disabled = busy
  retry.textContent = project?.unavailable && !project.scratch ? t('composer.rechooseFolder') : t('composer.retry')
  retry.hidden = Boolean(health?.checking) && !project?.unavailable
  renderRailReminder(view)
}

function renderAttention({ state, thread, project, ready, busy, canRetry }: WorkspaceView): void {
  pruneQuestions(state.threads)
  const approvals = ready && thread?.status === 'waiting' ? (thread.approvals ?? []) : []
  const identity = { threadId: thread?.id, turnId: thread?.turnId }
  const error = thread?.error || (thread?.canRetry ? (thread.retrySuggested ? t('composer.retrySuggested') : t('composer.turnFailed')) : '')
  reqEl('attention').hidden = !approvals.length && !error
  reqEl('turnFailure').hidden = !error
  const retry = reqButton('retryTurn')
  retry.hidden = !thread?.canRetry
  retry.disabled = !canRetry
  retry.onclick = () => workspace.action('retryTurn', identity)
  const turnError = reqEl('turnError')
  if (turnError.textContent !== error) turnError.textContent = error
  const list = reqEl('approvals')
  if (!approvals.length) {
    if (lastApprovals) {
      lastApprovals = ''
      list.replaceChildren()
    }
    return
  }
  const cwd = workspacePath(project, thread)
  const key = JSON.stringify([currentLocale(), identity, approvals, cwd])
  if (key !== lastApprovals) {
    lastApprovals = key
    list.replaceChildren()
    for (const request of approvals) {
      if (request.questions?.length) {
        list.append(questionCard({ id: request.id, questions: request.questions }, draftEl.maxLength, answers => workspace.action('answerQuestions', {
          ...identity, approvalId: request.id, answers,
        })))
        continue
      }
      const card = element('section', '', 'approval')
      card.append(element('strong', request.title || t('composer.waitingApproval')))
      if (request.detail) card.append(request.detail.startsWith('--- ') ? patch(request.detail, cwd) : element('pre', request.detail))
      const actions = element('div', '', 'options')
      for (const option of request.options) {
        const button = element('button', option.label ?? '', 'cf-btn is-ghost is-sm')
        button.addEventListener('click', () => workspace.action('answer', {
          ...identity, approvalId: request.id, optionId: option.id,
        }))
        actions.append(button)
      }
      card.append(actions)
      list.append(card)
    }
  }
  for (const control of list.querySelectorAll('button, input')) {
    if (control instanceof HTMLButtonElement || control instanceof HTMLInputElement) control.disabled = busy
  }
}

function renderControls(view: FollowUpsView): void {
  const full = workspace.view()
  const { ready, busy, thread, running, sending } = full
  const status = composer.invalid ? t('composer.commentUnsaved') : sending ? t('composer.sending') : ''
  const saveStatus = reqEl('saveStatus')
  if (saveStatus.textContent !== status) saveStatus.textContent = status
  saveStatus.classList.toggle('problem', composer.invalid)
  const editorDraft = view.editorDraft ?? view.draft
  const controls = editorDraft === view.draft ? view : { ...view, draft: editorDraft }
  followUps.render(controls)
  composer.render({
    ...full,
    draft: editorDraft,
  })
  const cancel = reqButton('cancel')
  cancel.hidden = !running || !reqEl('send').hidden
  cancel.disabled = !ready || busy || thread?.status === 'cancelling'
  cancel.onclick = () => workspace.action('cancel', { threadId: thread?.id, turnId: thread?.turnId })
}

function render(reason?: string, fromWorkspace = false): void {
  const view = workspace.view()
  syncLocale(view.state)
  if (monitorPage.isOpen()) {
    rememberSelection(view)
    renderRailReminder(view)
    monitorPage.sync()
    settings.sync(view)
    usage.sync(view)
    details.sync({ ...toDetailsView(view), ready: false })
    const root = document.documentElement
    const launch = workLaunchState(view)
    if (root.dataset.workLaunch !== launch) root.dataset.workLaunch = launch
    return
  }
  const { ready, busy, project, thread, editorDraft, disconnected } = view
  if (reason === 'status') {
    renderControls(view)
    return
  }
  rememberSelection(view)
  if (reason !== 'monitor-return') timeline.capture()
  renderDraft(view)
  renderAttention(view)
  renderHealth(view)
  renderControls(view)
  modelPicker.sync(view)
  branchToolbar.sync(view)
  issues.sync(view)
  monitorPage.sync()
  sidebar.sync(view)
  newThreadPicker.sync(view)
  settings.sync(view)
  usage.sync(view)
  reqEl('feedback').hidden = !view.error && !disconnected
  reqEl('error').textContent = view.error || (disconnected ? t('composer.reconnecting') : '')
  const reconnect = reqButton('reconnect')
  reconnect.hidden = !disconnected || !bridge
  reconnect.disabled = busy
  const earlier = reqButton('earlier')
  earlier.hidden = !thread?.historyTruncated
  earlier.disabled = !ready || busy
  const titleEl = reqEl('title')
  titleEl.textContent = thread?.isDraft ? t('header.newSession') : thread?.title || projectDisplayName(project) || t('header.work')
  const locationEl = reqEl('location')
  locationEl.textContent = project?.unavailable ? t('header.folderUnavailable') : ''
  const cwd = workspacePath(project, thread)
  titleEl.title = [titleEl.textContent, cwd].filter(Boolean).join(' · ')
  locationEl.title = cwd || ''
  locationEl.classList.toggle('unavailable', Boolean(project?.unavailable))
  const status = thread?.status
  const statusEl = reqEl('status')
  statusEl.hidden = !status || status === 'idle'
  statusEl.className = 'cf-pill ' + (status ? (TONES[status] ?? '') : '')
  const statusText = thread?.backgroundStopping ? t('status.stopping') :
    thread?.backgroundWaiting && (!view.running || (thread.backgroundHolding && status === 'running')) ? t('status.waitingBg') :
    thread?.preparingWorktree ? t('status.preparingWorktree') : (status ? (statusLabel[status] ?? '') : '')
  statusEl.title = statusText
  if (statusEl.textContent !== statusText) statusEl.textContent = statusText
  const quickNew = reqButton('quickNew')
  quickNew.hidden = !project
  quickNew.disabled = reqButton('new').disabled
  const remove = reqButton('remove')
  remove.hidden = !view.persisted
  remove.disabled = !view.canRemove
  const removal = thread?.isDraft ? t('header.discardDraft') : t('header.deleteThread')
  remove.title = view.canRemove ? removal : t('header.cannotRemoveRunning')
  remove.setAttribute('aria-label', removal)
  const start = reqButton('start')
  start.hidden = Boolean(project) || busy || !bridge || disconnected
  start.textContent = ready ? t('empty.addProject') : t('empty.reload')
  reqEl('startScratch').hidden = !ready || start.hidden
  if (!ready && !project) {
    reqEl('heading').textContent = view.error ? t('empty.readFailed') : t('empty.reading')
    reqEl('hint').textContent = bridge ? '' : t('empty.openFromApp')
  } else if (!project) {
    reqEl('heading').textContent = t('empty.whereToStart')
    reqEl('hint').textContent = t('empty.whereToStartHint')
  } else if (!thread && project.unavailable) {
    reqEl('heading').textContent = t('empty.projectUnavailable')
    reqEl('hint').textContent = t('empty.projectUnavailableHint')
  } else {
    reqEl('heading').textContent = view.running ? statusText : t('empty.whatToDo')
    reqEl('hint').textContent = view.running ? t('empty.runningHint') : t('empty.idleHint')
  }
  reqEl('composer').hidden = !thread
  reqEl('draftBox').hidden = !thread
  const text = composer.text(editorDraft)
  if (lastThread !== thread?.id || (!composing && draftEl.value !== text)) {
    if (lastThread && lastThread !== thread?.id) bloodlust.clear(lastThread)
    lastThread = thread?.id
    draftEl.value = text
    draftEl.scrollTop = 0
    fitDraft()
  }
  // Restore the thread's panel width before measuring wrapped messages.
  inspector.sync(view, cwd, issues.pageId)
  background.sync(view)
  const nextTimeline: SendStartSnapshot = {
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
  inlineSpellForge.sync(view)
  lastTimeline = nextTimeline
  if (thread?.unread) markVisibleRead()
  const inIssue = !reqEl('issuePage').hidden
  const detailsView = toDetailsView(view)
  details.sync(inIssue ? { ...detailsView, ready: false } : detailsView)
  if (!inIssue && reason === 'focus' && thread && !reqEl('conversation').hidden && !composing) composer.focus()
  // The welcome script runs in an isolated world on macOS. Publish only the
  // render result, after restoring the selection, sidebar, timeline and editor.
  const root = document.documentElement
  const launch = workLaunchState(view)
  if (root.dataset.workLaunch !== launch) root.dataset.workLaunch = launch
}

reqEl('menu').addEventListener('click', () => drawer(!document.body.classList.contains('show-nav')))
reqEl('scrim').addEventListener('click', () => drawer(false))
document.addEventListener('keydown', event => {
  if (event.metaKey && !event.ctrlKey && (event.code === 'KeyN' || event.key.toLowerCase() === 'n') &&
      !event.defaultPrevented && !event.repeat && !event.isComposing && !composing &&
      !monitorPage.isOpen() && !document.querySelector('dialog:modal')) {
    event.preventDefault()
    requestNew(event)
  }
  if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) {
    if (document.body.classList.contains('show-nav')) {
      event.preventDefault()
      drawer(false)
    } else {
      monitorPage.handleEscape(event)
    }
  }
})
window.matchMedia('(max-width: 720px)').addEventListener('change', () => {
  if (document.body.classList.contains('show-nav')) drawer(false)
})
reqEl('start').addEventListener('click', () => workspace.action(workspace.view().ready ? 'chooseProject' : 'snapshot'))
reqEl('draftScratch').addEventListener('click', () => workspace.action('openScratch', 'move'))
reqEl('startScratch').addEventListener('click', () => newSession('scratch'))
for (const id of ['new', 'quickNew']) reqEl(id).addEventListener('click', event => requestNew(event, true))
reqEl('remove').addEventListener('click', () => workspace.action('deleteThread'))
reqSelect('draftProject').addEventListener('change', event => {
  if (!(event.target instanceof HTMLSelectElement)) return
  const target = event.target.value
  event.target.value = workspace.view().project?.id ?? ''
  if (target === 'add') workspace.action('chooseProject', 'move')
  else workspace.action('moveSessionDraft', target)
})
reqEl('sessionsNav').addEventListener('click', () => openWorkModule('sessions'))
reqEl('companion').addEventListener('click', () => workspace.action('openCompanion'))
reqEl('scheduledTasks').addEventListener('click', () => workspace.action('openScheduledTasks'))
reqEl('monitorNav').addEventListener('click', () => openWorkModule('monitor'))
reqEl('earlier').addEventListener('click', () => workspace.action('history'))
reqSelect('notice').addEventListener('change', event => {
  if (event.currentTarget instanceof HTMLSelectElement) workspace.action('setNotice', event.currentTarget.value)
})
reqEl('reconnect').addEventListener('click', () => workspace.action('snapshot'))
reqEl('retry').addEventListener('click', () => {
  const { project } = workspace.view()
  workspace.action(project?.unavailable && !project.scratch ? 'chooseProject' : 'snapshot')
})
function fitDraft(): void {
  fitTextarea(draftEl)
}
observeTextareaWidth(reqEl('draftBox'), draftEl)
bindComposerInteractions(draftEl, {
  onInput: event => composer.input(event),
  onCompositionChange(next) {
    composing = next
    renderControls(workspace.view())
  },
  onPasteOverflow(max) {
    reqEl('feedback').hidden = false
    reqEl('error').textContent = t('composer.pasteOverflow', { max })
  },
  onSubmit: alternate => composer.submit(alternate),
  shouldPreventEnter() {
    const view = workspace.view()
    if (view.sending || view.canSend || view.editing) return true
    return Boolean(view.ready && !view.busy && isSpellDraft(view.editorDraft))
  },
})
reqEl('send').addEventListener('click', event => composer.submit(event.metaKey))
window.addEventListener('pagehide', event => {
  if (!event.persisted) {
    bloodlust.dispose()
    inlineSpellForge.dispose()
    inspector.dispose()
  }
})

function openWorkModule(target: unknown): boolean {
  if (target !== 'monitor' && target !== 'sessions') return false
  if (target === 'monitor') {
    monitorPage.open()
    return true
  }
  monitorPage.close({ restoreFocus: false })
  if (document.body.classList.contains('show-nav')) drawer(false)
  return true
}

window.receiveWork = reply => workspace.receive(reply)
window.flushWorkDrafts = () => Promise.resolve(true)
globalThis.openWorkModule = openWorkModule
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
  monitorPage.close({ restoreFocus: false, rerender: false })
  reqEl('issuePage').hidden = true
  issues.close?.()
  sidebar.reveal(result.thread)
  if (turnId && typeof timeline.revealTurn === 'function') {
    void timeline.revealTurn(turnId)
  }
  return { ok: true }
}

reqEl('work-surf').addEventListener('retry', workspace.retryInitialSnapshot)
workspace.action('snapshot')
