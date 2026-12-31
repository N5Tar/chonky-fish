import { currentLocale, t } from '../i18n.ts'
import { element, get } from './timeline.ts'
import { projectDisplayName, projectMark, threadItem, updateClock } from './thread-item.ts'
import { threadRename } from './thread-rename.ts'
import { sidebarFilter, sidebarSections } from './algorithms/sidebar.ts'
import type { SidebarSectionKey, SidebarSections } from './algorithms/sidebar.ts'
import type { IssueSummary } from './timeline-types.ts'
import type { WorkspaceController, WorkspaceProject, WorkspaceThread, WorkspaceView } from './workspace.ts'

const HEADING_KEYS: Partial<Record<SidebarSectionKey, string>> = {
  attention: 'sidebar.group.attention',
  running: 'sidebar.group.running',
  active: 'sidebar.group.active',
  settled: 'sidebar.group.settled',
}
const SECTION_ORDER: readonly SidebarSectionKey[] = ['drafts', 'attention', 'running', 'active', 'settled']
const LOCKED_STATUSES = new Set(['starting', 'running', 'waiting', 'cancelling'])

type PendingSnap = readonly [id: string, settled: boolean, startedAt: string]
type DraftSnap = readonly [id: string, projectId: string, title: string]
type ProjectSnap = readonly [id: string, name: string | undefined, path: string | undefined, unavailable: boolean, scratch: boolean, pinned: boolean]
type IssueSnap = readonly [id: number, title: string, threadIds: readonly string[]]
type ThreadSnap = readonly [
  id: string, projectId: string, title: string | undefined, provider: string,
  lastProvider: string | undefined, usedProviders: readonly string[] | undefined,
  status: string, unread: boolean | undefined, approvalCount: number | undefined,
  hasBackground: boolean, backgroundWaiting: boolean | undefined,
  backgroundHolding: boolean | undefined, backgroundStopping: boolean | undefined,
  worktreePath: string | undefined, branch: string | undefined,
  preparingWorktree: boolean | undefined, worktreeCleaned: boolean | undefined,
  updatedAt: string | undefined, startedAt: string | undefined, settledAt: string | null | undefined,
]

interface SidebarSnap {
  readonly locale: string
  readonly ready: boolean
  readonly threadId: string | undefined
  readonly inConversation: boolean
  readonly deviceName: string | undefined
  readonly supportsSettlement: boolean | undefined
  readonly pending: readonly PendingSnap[]
  readonly drafts: readonly DraftSnap[]
  readonly projects: readonly ProjectSnap[]
  readonly issues: readonly IssueSnap[]
  readonly threads: readonly ThreadSnap[]
}

export interface SidebarOptions {
  readonly select: (projectId: string, threadId: string) => void
  readonly newSession: (target: string | { readonly fromThreadId: string; readonly expectedWorktreePath: string }) => void
  readonly drawer: (open: boolean) => void
}

export interface SidebarController {
  sync(view: WorkspaceView): void
  close(): void
  target(view?: WorkspaceView): WorkspaceProject | undefined
  resetSearch(): void
  reveal(thread: { readonly id: string; readonly projectId: string }): void
  readonly singleScope: boolean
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

function reqInput(id: string): HTMLInputElement {
  const node = reqEl(id)
  if (!(node instanceof HTMLInputElement)) throw new Error('Expected input: #' + id)
  return node
}

function reqTemplate(id: string): HTMLTemplateElement {
  const node = reqEl(id)
  if (!(node instanceof HTMLTemplateElement)) throw new Error('Expected template: #' + id)
  return node
}

function projectAction(
  className: string,
  title: string,
  iconId: string,
  disabled: boolean,
  click: (event: MouseEvent) => void,
): HTMLButtonElement {
  const button = element('button', '', className + ' tool-icon')
  button.title = title
  button.setAttribute('aria-label', title)
  const svg = reqEl(iconId).querySelector('svg')
  if (svg) button.append(svg.cloneNode(true))
  button.disabled = disabled
  button.addEventListener('click', click)
  return button
}

const EMPTY_PENDING: readonly PendingSnap[] = []
const EMPTY_DRAFTS: readonly DraftSnap[] = []
const EMPTY_PROJECTS: readonly ProjectSnap[] = []
const EMPTY_ISSUES: readonly IssueSnap[] = []

function sameStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function sameSidebarSnap(prev: SidebarSnap | null, view: WorkspaceView, locale: string, inConversation: boolean): boolean {
  if (!prev) return false
  const { state, thread, ready, drafts, pendingSettlements } = view
  if (prev.locale !== locale || prev.ready !== ready || prev.threadId !== thread?.id ||
      prev.inConversation !== inConversation || prev.deviceName !== state.deviceName ||
      prev.supportsSettlement !== state.supportsSettlement) return false
  const pendingSize = pendingSettlements.size
  if (prev.pending.length !== pendingSize) return false
  for (let i = 0; i < pendingSize; i++) {
    const snap = prev.pending[i]
    if (!snap) return false
    const entry = pendingSettlements.get(snap[0])
    if (!entry || entry.settled !== snap[1] || entry.startedAt !== snap[2]) return false
  }
  if (prev.drafts.length !== drafts.length) return false
  for (let i = 0; i < drafts.length; i++) {
    const a = prev.drafts[i]
    const b = drafts[i]
    if (!a || !b || a[0] !== b.id || a[1] !== b.projectId || a[2] !== b.title) return false
  }
  const projects = state.projects
  if (prev.projects.length !== projects.length) return false
  for (let i = 0; i < projects.length; i++) {
    const a = prev.projects[i]
    const b = projects[i]
    if (!a || !b || a[0] !== b.id || a[1] !== b.name || a[2] !== b.path ||
        a[3] !== Boolean(b.unavailable) || a[4] !== Boolean(b.scratch) || a[5] !== Boolean(b.pinned)) return false
  }
  const issues = state.issues ?? []
  if (prev.issues.length !== issues.length) return false
  for (let i = 0; i < issues.length; i++) {
    const a = prev.issues[i]
    const b = issues[i]
    if (!a || !b || a[0] !== b.id || a[1] !== b.title || !sameStrings(a[2], b.threadIds)) return false
  }
  const threads = state.threads
  let j = 0
  for (let i = 0; i < threads.length; i++) {
    const t = threads[i]
    if (!t || t.isDraft) continue
    const a = prev.threads[j++]
    if (!a || a[0] !== t.id || a[1] !== t.projectId || a[2] !== t.title || a[3] !== t.provider ||
        a[4] !== t.lastProvider || !sameStrings(a[5], t.usedProviders) || a[6] !== t.status ||
        a[7] !== t.unread || a[8] !== t.approvals?.length || a[9] !== Boolean(t.background) ||
        a[10] !== t.backgroundWaiting || a[11] !== t.backgroundHolding || a[12] !== t.backgroundStopping ||
        a[13] !== t.worktreePath || a[14] !== t.branch || a[15] !== t.preparingWorktree ||
        a[16] !== t.worktreeCleaned || a[17] !== t.updatedAt || a[18] !== t.startedAt || a[19] !== t.settledAt) {
      return false
    }
  }
  return j === prev.threads.length
}

function captureSidebarSnap(view: WorkspaceView, locale: string, inConversation: boolean): SidebarSnap {
  const { state, thread, ready, drafts, pendingSettlements } = view
  const threads: ThreadSnap[] = []
  for (const t of state.threads) {
    if (t.isDraft) continue
    threads.push([
      t.id, t.projectId, t.title, t.provider, t.lastProvider,
      t.usedProviders ? t.usedProviders.slice() : t.usedProviders,
      t.status, t.unread, t.approvals?.length, Boolean(t.background),
      t.backgroundWaiting, t.backgroundHolding, t.backgroundStopping,
      t.worktreePath, t.branch, t.preparingWorktree, t.worktreeCleaned,
      t.updatedAt, t.startedAt, t.settledAt,
    ])
  }
  return {
    locale,
    ready,
    threadId: thread?.id,
    inConversation,
    deviceName: state.deviceName,
    supportsSettlement: state.supportsSettlement,
    pending: pendingSettlements.size ? Array.from(pendingSettlements, ([id, v]) => [id, v.settled, v.startedAt]) : EMPTY_PENDING,
    drafts: drafts.length ? drafts.map(d => [d.id, d.projectId, d.title]) : EMPTY_DRAFTS,
    projects: state.projects.length ? state.projects.map(p => [p.id, p.name, p.path, Boolean(p.unavailable), Boolean(p.scratch), Boolean(p.pinned)]) : EMPTY_PROJECTS,
    issues: state.issues?.length ? state.issues.map(i => [i.id, i.title, i.threadIds.slice()]) : EMPTY_ISSUES,
    threads,
  }
}

export function createSidebar(
  workspace: WorkspaceController,
  { select, newSession, drawer }: SidebarOptions,
): SidebarController {
  const list = reqEl('projects')
  const search = reqInput('findThread')
  const rows = document.createElement('div')
  list.append(rows)
  const rename = threadRename(list, workspace, newSession)
  const menu = reqEl('projectScope')
  const filter = reqInput('findProject')
  const chooseBtn = reqButton('choose')
  const newBtn = reqButton('new')
  const addProjectBtn = reqButton('addProject')
  const scopeOptions = reqEl('scopeOptions')
  const issuePage = reqEl('issuePage')
  const isInConversation = (): boolean => Boolean(issuePage.hidden)
  const scope = new Set<string>()
  const collapsed = new Set<SidebarSectionKey>()
  const restore = reqEl('restoreIssueFilters')
  let priorFilters: { readonly scope: readonly string[]; readonly search: string } | null = null
  let limit = Number(list.dataset.page)
  let prevSnap: SidebarSnap | null = null
  let selected: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let listDisabled: boolean | null = null
  let menuDisabled: boolean | null = null
  let optionButtons: { readonly button: HTMLButtonElement; readonly locked: boolean }[] = []

  function close(): void {
    menu.hidden = true
    chooseBtn.setAttribute('aria-expanded', 'false')
  }

  function target(view: WorkspaceView = workspace.view()): WorkspaceProject | undefined {
    if (!scope.size || (view.project && scope.has(view.project.id))) return view.project
    const scoped = view.state.projects.filter(p => scope.has(p.id))
    return scoped.find(p => !p.unavailable) || scoped[0]
  }

  function resetSearch(): void {
    prevSnap = null
    search.value = ''
    limit = Number(list.dataset.page)
  }

  function sectionFor(
    groups: SidebarSections<WorkspaceThread, WorkspaceProject>,
    id: string,
  ): SidebarSectionKey | undefined {
    for (const key of SECTION_ORDER) {
      if (groups[key].some(row => row.item.id === id)) return key
    }
    return undefined
  }

  const toDraftThreads = (drafts: WorkspaceView['drafts']): WorkspaceThread[] =>
    drafts.map(d => ({ id: d.id, projectId: d.projectId, title: d.title, provider: '', status: 'idle', messages: [] }))

  // A link in an issue is a shortcut to the original thread. Only lift
  // filters if needed, and keep a one-click way back to the previous view.
  function reveal(thread: { readonly id: string; readonly projectId: string }): void {
    const view = workspace.view()
    const scratchLabel = t('sidebar.scratch')
    const filterView = { state: view.state, drafts: toDraftThreads(view.drafts), pendingSettlements: view.pendingSettlements }
    let section = sectionFor(sidebarSections(filterView, scope, search.value, scratchLabel), thread.id)
    if (!section) {
      priorFilters = { scope: [...scope], search: search.value }
      restore.hidden = false
      scope.clear()
      resetSearch()
      section = sectionFor(sidebarSections(filterView, scope, '', scratchLabel), thread.id)
    }
    if (section) collapsed.delete(section)
    prevSnap = null
    select(thread.projectId, thread.id)
    list.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
  }

  restore.addEventListener('click', () => {
    if (!priorFilters) return
    scope.clear()
    for (const id of priorFilters.scope) scope.add(id)
    search.value = priorFilters.search
    restore.hidden = true
    priorFilters = null
    redraw()
  })

  function open(projectId: string, threadId: string): void {
    close()
    resetSearch()
    select(projectId, threadId)
  }

  function settle(threadId: string, settled: boolean): void {
    workspace.action('setSettled', { threadId, settled })
  }

  function heading(section: SidebarSectionKey, count: number): HTMLButtonElement {
    const key = HEADING_KEYS[section] ?? 'sidebar.group.active'
    const button = element('button', t(key), 'inbox-heading')
    button.dataset.group = section
    button.setAttribute('aria-expanded', String(!collapsed.has(section)))
    button.append(element('span', String(count)), reqTemplate('sidebar-chevron').content.cloneNode(true))
    button.addEventListener('click', () => {
      if (collapsed.has(section)) collapsed.delete(section)
      else collapsed.add(section)
      redraw()
    })
    return button
  }

  function tick(): void {
    clearTimeout(timer)
    if (document.hidden) return
    const now = Date.now()
    const clocks = list.getElementsByTagName('time')
    let seconds = false
    for (let i = 0; i < clocks.length; i++) {
      const node = clocks[i]
      if (!node) continue
      updateClock(node, now)
      if (node.hasAttribute('data-duration') && now - Date.parse(node.dateTime) < 60000) seconds = true
    }
    if (clocks.length) timer = setTimeout(tick, seconds ? 1000 : 15000)
  }
  document.addEventListener('visibilitychange', tick)

  function renderList(view: WorkspaceView): void {
    const groups = sidebarSections(
      { state: view.state, drafts: toDraftThreads(view.drafts), pendingSettlements: view.pendingSettlements },
      scope,
      search.value,
      t('sidebar.scratch'),
    )
    const searching = Boolean(search.value.trim())
    const fragment = document.createDocumentFragment()
    let owners: Map<string, IssueSummary> | null = null
    if (view.state.issues?.length) {
      owners = new Map()
      for (const issue of view.state.issues) {
        for (const id of issue.threadIds) owners.set(id, issue)
      }
    }
    const now = Date.now()
    const inConversation = isInConversation()
    for (const section of SECTION_ORDER) {
      const entries = groups[section]
      if (!entries.length) continue
      if (!searching && HEADING_KEYS[section]) fragment.append(heading(section, entries.length))
      const folded = !searching && collapsed.has(section)
      const paged = !searching && section === 'settled'
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index]
        if (!entry) continue
        if ((folded || (paged && index >= limit)) && !entry.pendingSettle && entry.item.id !== view.thread?.id && entry.item.id !== rename.threadId) {
          continue
        }
        fragment.append(threadItem(entry, view, open, settle, owners?.get(entry.item.id), now, inConversation))
      }
      if (paged && !folded) {
        let hasHidden = false
        for (let i = limit; i < entries.length; i++) {
          if (entries[i]?.item.id !== view.thread?.id) {
            hasHidden = true
            break
          }
        }
        if (hasHidden) {
          const more = element('button', t('sidebar.showMoreButton'), 'inbox-more')
          more.addEventListener('click', () => {
            limit += Number(list.dataset.more)
            redraw()
          })
          fragment.append(more)
        }
      }
    }
    if (!fragment.childElementCount && view.ready) {
      fragment.append(element('p', !view.state.projects.length ? t('sidebar.emptyNoProjects') : search.value ? t('sidebar.emptyNoMatch') : t('sidebar.emptyNoThreads')))
    }
    const scroll = list.scrollTop
    const previous = list.querySelector('[aria-current]')
    const previousEl = previous instanceof HTMLElement ? previous : null
    const previousParent = previousEl?.parentElement ?? null
    const follow = Boolean(
      previousEl &&
      previousParent &&
      previousParent.offsetTop + previousEl.offsetHeight >= scroll &&
      previousParent.offsetTop < scroll + list.clientHeight,
    )
    const activeDataset = document.activeElement instanceof HTMLElement ? document.activeElement.dataset : undefined
    const activeGroup = activeDataset?.group
    const activeThreadId = activeDataset?.threadId
    rows.replaceChildren(fragment)
    list.scrollTop = scroll
    rename.position()
    if (activeGroup || activeThreadId) {
      const buttons = list.getElementsByTagName('button')
      for (let i = 0; i < buttons.length; i++) {
        const b = buttons[i]
        if (!b) continue
        if (activeGroup ? b.dataset.group === activeGroup : b.dataset.threadId === activeThreadId) {
          b.focus({ preventScroll: true })
          break
        }
      }
    }
    const current = list.querySelector('[aria-current]')
    const currentParent = current?.parentElement ?? null
    if (selected !== view.thread?.id || (follow && previousParent?.dataset.section !== currentParent?.dataset.section)) {
      current?.scrollIntoView({ block: 'nearest' })
    }
    selected = view.thread?.id
    listDisabled = !view.ready || view.busy
    tick()
  }

  function chooseScope(id: string | undefined, multiple: boolean): void {
    if (!id || !multiple) scope.clear()
    if (id && scope.has(id)) scope.delete(id)
    else if (id) scope.add(id)
    if (!multiple) {
      close()
      chooseBtn.focus()
    }
    redraw()
    list.scrollTop = 0
  }

  function projectOption(project: WorkspaceProject | null, checked: boolean): HTMLButtonElement {
    const button = element('button', '', 'scope-option')
    button.setAttribute('aria-pressed', String(checked))
    if (project) {
      button.title = (project.path ?? '') + (project.unavailable ? t('sidebar.folderUnavailableSuffix') : '') + '\n' + t('sidebar.shiftMultiSelect')
      button.append(projectMark(project), element('span', projectDisplayName(project), 'truncate'))
    } else {
      button.append(reqTemplate('folder-icon').content.cloneNode(true), element('span', t('sidebar.allProjects'), 'truncate'))
    }
    if (checked) button.append(reqTemplate('sidebar-settle').content.cloneNode(true))
    button.addEventListener('click', event => chooseScope(project?.id, event.shiftKey))
    return button
  }

  function syncOptionDisabled(disabled: boolean): void {
    for (const entry of optionButtons) entry.button.disabled = disabled || entry.locked
    addProjectBtn.disabled = disabled
    menuDisabled = disabled
  }

  function renderOptions(view: WorkspaceView): void {
    const match = sidebarFilter(filter.value)
    const fragment = document.createDocumentFragment()
    const disabled = !view.ready || view.busy
    const buttons: { readonly button: HTMLButtonElement; readonly locked: boolean }[] = []
    const lockedProjects = new Set<string>()
    for (const thread of view.state.threads) {
      if (thread.background || LOCKED_STATUSES.has(thread.status)) lockedProjects.add(thread.projectId)
    }
    if (!filter.value.trim()) fragment.append(projectOption(null, !scope.size))
    for (const project of view.state.projects) {
      const name = projectDisplayName(project)
      if (!match([project.name, project.scratch ? name : '', project.path])) continue
      const { id } = project
      const row = element('div', '', 'scope-row')
      const locked = lockedProjects.has(id)
      const create = projectAction('project-new', t('sidebar.newThreadInProject', { name }), 'new', disabled || Boolean(project.unavailable), () => {
        if (scope.size && !scope.has(id)) scope.clear()
        newSession(id)
      })
      buttons.push({ button: create, locked: Boolean(project.unavailable) })
      row.append(projectOption(project, scope.has(id)), create)
      if (!project.scratch) {
        const remove = projectAction('project-remove', t('sidebar.removeNamedProject', { name }), 'remove', disabled || locked, () => {
          close()
          workspace.action('removeProject', id)
        })
        buttons.push({ button: remove, locked })
        row.append(remove)
      }
      fragment.append(row)
    }
    if (!fragment.childElementCount) fragment.append(element('p', t('sidebar.projectNotFound')))
    scopeOptions.replaceChildren(fragment)
    optionButtons = buttons
    addProjectBtn.disabled = disabled
    menuDisabled = disabled
  }

  function sync(view: WorkspaceView): void {
    const { state, thread, ready, busy } = view
    if (!state.issues) restore.hidden = true
    if (scope.size) {
      if (scope.size === 1) {
        for (const id of scope) if (!state.projects.some(p => p.id === id)) scope.delete(id)
      } else {
        const projectIds = new Set(state.projects.map(p => p.id))
        for (const id of scope) if (!projectIds.has(id)) scope.delete(id)
      }
    }
    if (selected !== thread?.id && scope.size && (!view.project || !scope.has(view.project.id))) scope.clear()
    const disabled = !ready || busy
    chooseBtn.classList.toggle('filtered', Boolean(scope.size))
    chooseBtn.disabled = disabled
    newBtn.disabled = !ready
    // Streaming output changes messages constantly, but rarely changes a row.
    // Busy only toggles action disabled states; patch them in place instead of rebuilding rows.
    const locale = currentLocale()
    const inConversation = isInConversation()
    if (sameSidebarSnap(prevSnap, view, locale, inConversation)) {
      if (listDisabled !== disabled) {
        listDisabled = disabled
        for (const node of rows.querySelectorAll('.settle-thread')) {
          if (node instanceof HTMLButtonElement) node.disabled = disabled || Boolean(node.dataset.pending)
        }
      }
      if (!menu.hidden && menuDisabled !== disabled) syncOptionDisabled(disabled)
      return
    }
    prevSnap = captureSidebarSnap(view, locale, inConversation)
    if (!menu.hidden) renderOptions(view)
    renderList(view)
  }

  function redraw(): void {
    prevSnap = null
    sync(workspace.view())
  }

  function addProject(): void {
    close()
    drawer(false)
    workspace.action('chooseProject')
  }
  addProjectBtn.addEventListener('click', addProject)
  chooseBtn.addEventListener('click', () => {
    const view = workspace.view()
    if (!view.state.projects.length) {
      addProject()
      return
    }
    const show = menu.hidden
    close()
    if (!show) return
    filter.value = ''
    renderOptions(view)
    menu.hidden = false
    chooseBtn.setAttribute('aria-expanded', 'true')
    filter.focus()
  })
  function dismiss(event: Event): void {
    const targetNode = event.target instanceof Element ? event.target : null
    if (!menu.hidden && (!targetNode || !targetNode.closest('.sidebar-popup, #choose'))) close()
  }
  document.addEventListener('pointerdown', dismiss)
  document.addEventListener('focusin', dismiss)
  filter.addEventListener('input', () => renderOptions(workspace.view()))
  search.addEventListener('input', () => {
    limit = Number(list.dataset.page)
    redraw()
    list.scrollTop = 0
  })
  reqEl('sidebar').addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      if (!menu.hidden) {
        close()
        chooseBtn.focus()
      } else if (search.value) {
        resetSearch()
        redraw()
        search.focus()
      } else return
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if ((event.target !== search && event.target !== filter) ||
        (event.key !== 'ArrowUp' && event.key !== 'ArrowDown' && event.key !== 'Enter')) return
    event.preventDefault()
    const root = event.target === filter ? scopeOptions : list
    const items = Array.from(root.querySelectorAll('.scope-option, [data-thread-id]'))
    if (!items.length) return
    const index = items.findIndex(row => row.classList.contains('highlighted'))
    if (event.key === 'Enter') {
      const row = items[Math.max(0, index)]
      row?.dispatchEvent(new MouseEvent('click', { shiftKey: event.shiftKey }))
      return
    }
    const next = event.key === 'ArrowDown' ? index + 1 : index < 0 ? items.length - 1 : index - 1
    items[index]?.classList.remove('highlighted')
    const row = items[(next + items.length) % items.length]
    if (row) {
      row.classList.add('highlighted')
      row.scrollIntoView({ block: 'nearest' })
    }
  })
  return {
    sync,
    close,
    target,
    resetSearch,
    reveal,
    get singleScope() { return scope.size === 1 },
  }
}
