import { currentLocale, t } from '../i18n.ts'
import { newThreadProjects, filterProjectRows } from './algorithms/new-thread.ts'
import type { NewThreadProject, NewThreadRow } from './algorithms/new-thread.ts'
import { sidebarFilter } from './algorithms/sidebar.ts'
import { projectMark } from './thread-item.ts'
import { get, element } from './timeline.ts'
import type { WorkspaceController, WorkspaceProject, WorkspaceView } from './workspace.ts'

export interface NewThreadPicker {
  show(): void
  sync(view: WorkspaceView): void
}

function reqEl(id: string): HTMLElement {
  const node = get(id)
  if (!node) throw new Error('Missing element: #' + id)
  return node
}

function reqDialog(id: string): HTMLDialogElement {
  const node = reqEl(id)
  if (!(node instanceof HTMLDialogElement)) throw new Error('Expected dialog: #' + id)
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

export function createNewThreadPicker(
  workspace: WorkspaceController,
  beforeOpen: () => void,
  newSession: (id: string) => void,
): NewThreadPicker {
  const dialog = reqDialog('newThreadPicker')
  const search = reqInput('threadProjectSearch')
  const list = reqEl('threadProjectList')
  const back = reqEl('threadProjectBack')
  let current: WorkspaceProject | undefined
  let ordered: (WorkspaceProject | NewThreadProject)[] = []
  let signature = ''
  let rows: NewThreadRow<WorkspaceProject | NewThreadProject>[] = []
  let active = -1
  let root = false

  function commands(): NewThreadRow<WorkspaceProject | NewThreadProject>[] {
    const actions: NewThreadRow<WorkspaceProject | NewThreadProject>[] = [
      { id: 'projects', name: '在项目中新建会话…', shortcut: '⌘N' },
    ]
    if (current && !current.unavailable) {
      actions.unshift({ id: current.id, name: '在「' + (current.scratch ? t('sidebar.scratch') : (current.name ?? '')) + '」新建会话', shortcut: '⇧⌘N' })
    }
    if (ordered.some(p => p.scratch)) {
      actions.push({ id: 'scratch', name: t('empty.startScratch'), shortcut: '⌥⌘N' })
    }
    actions.push({ id: 'add', name: '添加项目…' })
    const match = sidebarFilter(search.value)
    return actions.filter(row => match([row.name]))
  }

  function select(index: number, scroll = false): void {
    if (active >= 0) list.children[active]?.setAttribute('aria-selected', 'false')
    active = index
    const item = index >= 0 ? list.children[index] : undefined
    if (!item) {
      search.removeAttribute('aria-activedescendant')
      return
    }
    item.setAttribute('aria-selected', 'true')
    search.setAttribute('aria-activedescendant', item.id)
    if (scroll) item.scrollIntoView({ block: 'nearest' })
  }

  function choose(id: string | undefined): void {
    if (!id) return
    if (id === 'projects') {
      page(false)
      return
    }
    dialog.close()
    newSession(id)
  }

  function pin(project: NewThreadProject | undefined): void {
    if (!project || project.scratch) return
    workspace.action('pinProject', { projectId: project.id, pinned: !project.pinned })
  }

  function option({ id, name, detail, project, shortcut }: NewThreadRow<WorkspaceProject | NewThreadProject>, index: number): HTMLDivElement {
    const row = element('div', '', 'new-thread-option')
    row.id = 'thread-project-' + index
    row.setAttribute('role', 'option')
    row.setAttribute('aria-selected', 'false')
    if (project) row.append(projectMark(project))
    const label = element('div', '', 'new-thread-label')
    label.append(element('div', name, 'truncate'))
    if (detail) {
      label.append(element('div', detail, 'new-thread-detail truncate'))
      row.title = detail
    }
    row.append(label)
    if (project && !project.scratch) {
      const button = element('button', '', 'new-thread-pin')
      button.append(reqTemplate('project-pin-icon').content.cloneNode(true))
      button.tabIndex = -1
      button.title = (project.pinned ? '取消置顶' : '置顶项目') + '（⇧⌘P）'
      button.setAttribute('aria-label', button.title)
      button.setAttribute('aria-pressed', String(Boolean(project.pinned)))
      button.onclick = event => { event.stopPropagation(); pin(project) }
      row.append(button)
    }
    if (shortcut) row.append(element('span', shortcut, 'new-thread-shortcut'))
    row.onmousedown = event => event.preventDefault()
    row.onpointermove = () => { if (index !== active) select(index) }
    row.onclick = () => choose(id)
    return row
  }

  function render(keepSelection = false): void {
    const previous = keepSelection ? rows[active]?.id : undefined
    rows = root ? commands() : filterProjectRows(ordered, current?.id, search.value, t('sidebar.scratch'))
    if (!root && !ordered.some(p => !p.scratch) && sidebarFilter(search.value)(['添加项目'])) {
      rows.push({ id: 'add', name: '添加项目…' })
    }
    const fragment = document.createDocumentFragment()
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i]
      if (item) fragment.append(option(item, i))
    }
    list.replaceChildren(fragment)
    select(rows.length ? Math.max(0, rows.findIndex(row => row.id === previous)) : -1)
    if (!rows.length) list.append(element('div', '未找到匹配项', 'new-thread-none'))
    if (!keepSelection && list.parentElement) list.parentElement.scrollTop = 0
  }

  function page(isRoot: boolean): void {
    root = isRoot
    search.value = ''
    search.setAttribute('aria-label', root ? '搜索命令' : '搜索项目')
    back.hidden = reqEl('threadBackHint').hidden = root
    reqEl('threadProjectGroup').textContent = root ? '操作' : '项目'
    render()
    search.focus()
  }

  function show(): void {
    beforeOpen()
    const { state, project } = workspace.view()
    current = project
    ordered = newThreadProjects(state, project?.id)
    signature = JSON.stringify([currentLocale(), state.projects])
    dialog.showModal()
    page(false)
  }

  // A live pin or a streaming update must not move the row under the pointer.
  function sync({ ready, state }: WorkspaceView): void {
    if (!dialog.open) return
    if (!ready) {
      dialog.close()
      return
    }
    const key = JSON.stringify([currentLocale(), state.projects])
    if (key === signature) return
    signature = key
    current = state.projects.find(p => p.id === current?.id)
    const order = new Map(ordered.map((p, index) => [p.scratch ? 'scratch' : p.id, index]))
    const rank = (p: NewThreadProject): number => order.get(p.scratch ? 'scratch' : p.id) ?? order.size
    ordered = newThreadProjects(state, current?.id).sort((a, b) => rank(a) - rank(b))
    render(true)
  }

  search.oninput = () => render()
  back.onclick = () => page(true)
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return
    const rect = dialog.getBoundingClientRect()
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
      dialog.close()
    }
  })
  dialog.addEventListener('keydown', event => {
    event.stopPropagation()
    if (event.isComposing || event.keyCode === 229 || event.ctrlKey) return
    const key = event.key.toLowerCase()
    const movement = key === 'arrowdown' ? 1 : key === 'arrowup' ? -1 : 0
    if (event.metaKey) {
      if (event.code === 'KeyN' || key === 'n') {
        if (event.altKey) choose(ordered.find(p => p.scratch)?.id)
        else if (event.shiftKey && !current?.unavailable) choose(current?.id)
        else page(false)
      } else if (event.shiftKey && key === 'p') pin(rows[active]?.project)
      else if (/^[1-9]$/.test(key)) choose(rows.find(r => r.shortcut === '⌘' + key)?.id)
      else return
    } else if (key === 'escape') dialog.close()
    else if (key === 'backspace' && !search.value && !root) page(true)
    else if (movement && rows.length) select((active + movement + rows.length) % rows.length, true)
    else if (key === 'enter' && event.target === back) page(true)
    else if (key === 'enter') choose(rows[active]?.id)
    else return
    event.preventDefault()
  })
  return { show, sync }
}
