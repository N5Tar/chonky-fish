import { onLocaleChange, t } from '../i18n.ts'
import { element, get } from './timeline.ts'
import { shortcutLabel } from './algorithms/shortcut.ts'
import { isReusableWorktreeThread } from './algorithms/worktree-session.ts'
import type { GitRefEntry, GitRepoInfo, WorkspaceController, WorkspaceProject, WorkspaceState, WorkspaceThread, WorkspaceView } from './workspace.ts'

type WorkspaceMode = 'local' | 'current' | 'worktree'

interface BranchContextInput {
  readonly thread: WorkspaceThread
  readonly project: WorkspaceProject
  readonly state: WorkspaceState
  readonly git: GitRepoInfo & { readonly busy?: boolean }
}

interface BranchContext {
  readonly base: boolean
  readonly current: 'local' | 'current'
  readonly refs: readonly GitRefEntry[]
  readonly branch: string | null | undefined
  readonly checkout: string | null | undefined
  readonly mode: WorkspaceMode
  readonly remote: boolean
  readonly previous: WorkspaceThread | undefined
  readonly workspaceLabel: string
  readonly branchLabel: string
}

interface BranchSignature {
  readonly search: string
  readonly base: boolean
  readonly branch: string | null | undefined
  readonly checkout: string | null | undefined
  readonly remote: boolean
  readonly refs: readonly GitRefEntry[]
  readonly refsSnapshot: readonly {
    readonly name: string
    readonly isRemote?: boolean
    readonly isDefault?: boolean
    readonly worktreePath?: string
  }[]
  readonly busy: boolean
  readonly loading: boolean
  readonly error: string | undefined
}

export interface BranchToolbar {
  sync(view: WorkspaceView): void
  close(focus?: boolean): void
  openBranch(anchor?: HTMLElement): void
  openWorkspace(anchor?: HTMLElement): void
}

const ICONS: Record<WorkspaceMode, string> = { local: 'folder-icon', current: 'worktree-icon', worktree: 'new-worktree-icon' }
const modeLabel = (mode: WorkspaceMode): string => t(`workspace.mode.${mode}`)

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

const icon = (mode: WorkspaceMode): Node => reqTemplate(ICONS[mode]).content.cloneNode(true)
const tail = (path: string): string => path.split('/').filter(Boolean).at(-1) ?? path
const fold = (text: string): string => text.normalize('NFD').toLowerCase().replace(/ς/g, 'σ')

function sameRefs(prev: BranchSignature, refs: readonly GitRefEntry[]): boolean {
  if (prev.refsSnapshot.length !== refs.length) return false
  for (let i = 0; i < refs.length; i++) {
    const a = prev.refsSnapshot[i]
    const b = refs[i]
    if (!a || !b || a.name !== b.name || a.isRemote !== b.isRemote ||
        a.isDefault !== b.isDefault || a.worktreePath !== b.worktreePath) return false
  }
  return true
}

// Match T3's context strip: workspace controls which checkout is used,
// whereas a branch choice in a new-worktree draft selects only the base.
function context({ thread, project, state, git }: BranchContextInput): BranchContext {
  const path = thread.worktreePath
  const base = thread.envMode === 'worktree' && !path
  const current = path ? 'current' : 'local'
  const allRefs = git.refs ?? []
  const refs = thread.worktreeUnavailable || thread.worktreeCleaned
    ? allRefs.filter(ref => ref.worktreePath && ref.worktreePath !== path)
    : allRefs
  const checkout = path ? git.worktrees?.find(tree => tree.path === path)?.branch : git.currentBranch
  const branch = base ? thread.branch || git.defaultBranch || git.currentBranch : checkout === undefined ? thread.branch : checkout
  const mode: WorkspaceMode = base ? 'worktree' : current
  const remote = thread.startFromOrigin !== false
  const selected = refs.find(ref => ref.name === branch)
  const previous = state.threads.find(item => item.projectId === project.id &&
    !item.isDraft && item.worktreePath !== path && isReusableWorktreeThread(item))
  return {
    base,
    current,
    refs,
    branch,
    checkout,
    mode,
    remote,
    previous,
    workspaceLabel: thread.isDraft || base ? modeLabel(mode) : path ? tail(path) : t('workspace.localCopy'),
    branchLabel: !branch ? t('branch.selectRef') : base
      ? t(remote && selected && !selected.isRemote ? 'branch.basedOnRemote' : 'branch.basedOn', { branch }) : branch,
  }
}

export function createBranchToolbar(
  workspace: WorkspaceController,
  modelPicker: { close(): void },
): BranchToolbar {
  const strip = reqEl('branchToolbar')
  const scope = reqButton('workspacePicker')
  const branch = reqButton('branchPicker')
  const modes = reqEl('workspaceMenu')
  const picker = reqEl('branchMenu')
  const search = reqInput('branchSearch')
  const list = reqEl('branchList')
  const origin = reqInput('startFromOrigin')
  const originOption = reqEl('originOption')
  const previousNode = modes.querySelector('[data-mode="previous"]')
  if (!(previousNode instanceof HTMLButtonElement)) throw new Error('Missing previous workspace button')
  const previous = previousNode
  let current: string | null = null
  let menu: HTMLElement | null = null
  let trigger: HTMLElement | null = null
  let active: HTMLButtonElement | null = null
  let signature: BranchSignature | null = null
  let rows: HTMLButtonElement[] = []

  function syncStaticLabels(): void {
    strip.setAttribute('aria-label', t('workspace.toolbarLabel'))
    picker.setAttribute('aria-label', t('branch.selectRef'))
    list.setAttribute('aria-label', t('branch.listLabel'))
    originOption.title = t('branch.startFromOriginTitle')
    origin.setAttribute('aria-label', t('branch.startFromOriginLabel'))
  }
  syncStaticLabels()

  function place(): void {
    if (!menu || !trigger) return
    const rect = trigger.getBoundingClientRect()
    const left = trigger === scope ? rect.left : rect.right - menu.offsetWidth
    menu.style.left = Math.max(8, Math.min(left, innerWidth - menu.offsetWidth - 8)) + 'px'
    const anchored = Boolean(trigger.closest('#threadDetails')) && rect.bottom + menu.offsetHeight + 8 < innerHeight
    menu.style.top = (anchored ? rect.bottom + 4 : Math.max(8, rect.top - menu.offsetHeight - 5)) + 'px'
  }

  function close(focus = false): void {
    if (!menu) return
    const prevTrigger = trigger
    prevTrigger?.setAttribute('aria-expanded', 'false')
    menu.hidden = true
    menu = null
    signature = null
    if (focus) prevTrigger?.focus({ preventScroll: true })
  }

  function chooseMode(value: string | undefined): void {
    if (scope.disabled || strip.hidden) return
    const view = workspace.view()
    const { thread, project, git, state } = view
    if (!thread || !project) return
    const ctx = context({ thread, project, git, state })
    if (value === 'previous' && !ctx.previous) return
    if ((value === 'worktree' && ctx.base) || (value === 'local' && !ctx.base && !thread.worktreePath)) {
      close(true)
      return
    }
    close()
    if (value === 'previous' && ctx.previous) {
      workspace.action('setWorkspace', {
        envMode: 'local', branch: ctx.previous.branch || '', worktreePath: ctx.previous.worktreePath,
      })
    } else if (value === 'worktree') {
      workspace.action('setWorkspace', { envMode: 'worktree', startFromOrigin: true })
    } else {
      workspace.action('setWorkspace', { envMode: 'local' })
    }
    get('draft')?.focus({ preventScroll: true })
  }

  function populateModes(view: WorkspaceView, ctx: BranchContext): void {
    for (const node of modes.querySelectorAll('[role="menuitemradio"]')) {
      if (!(node instanceof HTMLButtonElement)) continue
      const mode: WorkspaceMode = node.dataset.mode === 'local' ? 'local' : 'worktree'
      const selected = mode === ctx.mode
      node.disabled = mode === 'worktree' && !ctx.refs.length
      node.setAttribute('aria-checked', String(selected))
      node.classList.toggle('is-selected', selected)
      node.replaceChildren(icon(mode), element('span', modeLabel(mode), 'truncate'), reqTemplate('check-icon').content.cloneNode(true))
      node.title = mode === 'worktree' ? modeLabel('worktree') : (view.project?.path ?? '')
    }
    previous.hidden = !ctx.previous
    previous.title = ctx.previous ? (ctx.previous.worktreePath ?? '') + ' · ' + shortcutLabel('⌘⇧L') : ''
    reqEl('previousBranch').textContent = ctx.previous?.branch || ''
    place()
  }

  function highlight(button: HTMLButtonElement | null | undefined, scroll = false): void {
    active?.classList.remove('highlight')
    active = button ?? null
    if (!button) {
      search.removeAttribute('aria-activedescendant')
      return
    }
    button.classList.add('highlight')
    search.setAttribute('aria-activedescendant', button.id)
    if (scroll) button.scrollIntoView({ block: 'nearest' })
  }

  function populateBranches(view: WorkspaceView, ctx: BranchContext): void {
    const { git, project, thread } = view
    const { base, refs, checkout, branch: currentBranch, remote } = ctx
    const busy = Boolean(git.busy)
    const loading = Boolean(git.loading)
    if (
      signature &&
      signature.search === search.value &&
      signature.base === base &&
      signature.branch === currentBranch &&
      signature.checkout === checkout &&
      signature.remote === remote &&
      signature.busy === busy &&
      signature.loading === loading &&
      signature.error === git.error &&
      sameRefs(signature, refs)
    ) {
      return
    }
    signature = {
      search: search.value,
      base,
      branch: currentBranch,
      checkout,
      remote,
      refs,
      refsSnapshot: refs.map(ref => ({
        name: ref.name,
        isRemote: ref.isRemote,
        isDefault: ref.isDefault,
        worktreePath: ref.worktreePath,
      })),
      busy,
      loading,
      error: git.error,
    }
    const selectedBefore = active?.dataset.ref
    const query = search.value.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '').replace(/[ \t\n\r\f\v]+/g, '-')
    const needle = fold(query)
    const fragment = document.createDocumentFragment()
    rows = []
    const add = (ref: GitRefEntry, create = false): void => {
      const button = element('button', '', 'cf-dropdown-option')
      button.type = 'button'
      button.tabIndex = -1
      button.id = 'git-ref-' + rows.length
      button.dataset.ref = ref.name
      button.setAttribute('role', 'option')
      button.setAttribute('aria-selected', String(!create && ref.name === currentBranch))
      button.title = [ref.name, ref.worktreePath].filter(Boolean).join('\n')
      if (create) button.dataset.create = 'true'
      const name = create ? t('branch.createRef', { name: ref.name }) : ref.name
      button.append(element('span', name, 'truncate'))
      const badge = create ? '' : ref.name === checkout && !ref.isRemote ? t('branch.badge.current') :
        ref.worktreePath && ref.worktreePath !== project?.path ? t('branch.badge.worktree') :
          ref.isRemote ? t('branch.badge.remote') : ref.isDefault ? t('branch.badge.default') : ''
      if (badge) button.append(element('small', badge))
      rows.push(button)
      fragment.append(button)
    }
    for (const ref of refs) if (fold(ref.name).includes(needle)) add(ref)
    if (query && !base && !thread?.worktreeUnavailable && !thread?.worktreeCleaned &&
        !git.loading && !git.error && !refs.some(ref => ref.name === query)) {
      add({ name: query }, true)
    }
    list.replaceChildren(fragment)
    list.hidden = !rows.length
    const note = reqEl('branchNotice')
    note.textContent = git.error || (git.loading ? t('branch.loading') : rows.length ? '' : t('branch.empty'))
    note.hidden = !note.textContent
    originOption.hidden = !base
    origin.checked = remote
    if (git.busy && document.activeElement === origin) search.focus({ preventScroll: true })
    origin.disabled = busy
    place()
    const selected = rows.find(row => row.dataset.ref === selectedBefore) || rows.find(row => row.dataset.ref === currentBranch)
    highlight(selected || rows[0], true)
  }

  function chooseBranch(row: HTMLButtonElement | null): void {
    if (!row || !rows.includes(row) || menu !== picker || branch.disabled) return
    const view = workspace.view()
    if (!view.thread || !view.project) return
    const ctx = context({ thread: view.thread, project: view.project, git: view.git, state: view.state })
    const name = row.dataset.ref
    if (!name) return
    const ref = ctx.refs.find(item => item.name === name)
    const create = Boolean(row.dataset.create)
    if (!ref && !create) return
    close()
    if (ctx.base) {
      workspace.action('setWorkspace', { envMode: 'worktree', branch: name, startFromOrigin: ctx.remote, isRemote: Boolean(ref?.isRemote) })
    } else if (name !== ctx.checkout || ref?.isRemote) {
      workspace.action('switchBranch', { branch: name, create, isRemote: Boolean(ref?.isRemote) })
    }
    get('draft')?.focus({ preventScroll: true })
  }

  function toggle(button: HTMLButtonElement, anchor: HTMLElement = button): void {
    if (strip.hidden || button.disabled) return
    if (menu && trigger === anchor) {
      close(true)
      return
    }
    close()
    modelPicker.close()
    trigger = anchor
    menu = button === scope ? modes : picker
    trigger.setAttribute('aria-expanded', 'true')
    menu.hidden = false
    active = null
    search.value = ''
    const view = workspace.view()
    if (!view.thread || !view.project) {
      close()
      return
    }
    const ctx = context({ thread: view.thread, project: view.project, git: view.git, state: view.state })
    if (menu === modes) {
      populateModes(view, ctx)
      const selected = modes.querySelector('[aria-checked="true"]:enabled') || modes.querySelector('button:enabled')
      if (selected instanceof HTMLElement) selected.focus({ preventScroll: true })
    } else {
      populateBranches(view, ctx)
      search.focus({ preventScroll: true })
    }
    workspace.loadRefs(true)
  }

  function sync(view: WorkspaceView): void {
    const { project, thread, state, ready, running, git } = view
    const owner = ready && state.supportsWorktrees && thread && project && !project.scratch && !project.unavailable
      ? project.id + '/' + thread.id : null
    if (current !== owner) {
      close()
      current = owner
      if (owner) queueMicrotask(() => { if (current === owner) workspace.loadRefs() })
    }
    strip.hidden = !owner || !(git.isRepo || thread?.worktreePath || thread?.envMode === 'worktree')
    if (strip.hidden || !thread || !project) {
      close()
      return
    }
    const ctx = context({ thread, project, state, git })
    const locked = !ready || running || Boolean(thread.background) || Boolean(thread.preparingWorktree)
    scope.disabled = locked || view.busy || Boolean(git.busy)
    branch.disabled = locked || view.busy || Boolean(git.busy) || !git.isRepo
    if (scope.dataset.mode !== ctx.mode) {
      scope.dataset.mode = ctx.mode
      reqEl('workspaceIcon').replaceChildren(icon(ctx.mode))
    }
    reqEl('workspaceLabel').textContent = ctx.workspaceLabel
    reqEl('branchLabel').textContent = ctx.branchLabel
    scope.title = [ctx.workspaceLabel, !ctx.base && (thread.worktreePath || project.path), shortcutLabel('⌘⇧X')].filter(Boolean).join(' · ')
    scope.setAttribute('aria-label', t('workspace.pickerLabel', { label: ctx.workspaceLabel }))
    branch.title = [
      ctx.branchLabel,
      thread.worktreeUnavailable ? t('branch.worktreeUnavailable') : locked ? t('branch.stopTurnToSwitch') : shortcutLabel('⌘⇧G'),
    ].join(' · ')
    branch.setAttribute('aria-label', t('branch.pickerLabel', { label: ctx.branchLabel }))
    if (locked || (menu === modes && scope.disabled)) {
      close()
      return
    }
    if (menu === modes) populateModes(view, ctx)
    if (menu === picker) populateBranches(view, ctx)
  }

  scope.addEventListener('click', () => toggle(scope))
  branch.addEventListener('click', () => toggle(branch))
  modes.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target.closest('button') : null
    if (target instanceof HTMLButtonElement && !target.disabled && !modes.hidden && !target.hidden) {
      chooseMode(target.dataset.mode)
    }
  })
  origin.addEventListener('change', () => {
    if (menu !== picker || branch.disabled) return
    const view = workspace.view()
    if (!view.thread || !view.project) return
    const ctx = context({ thread: view.thread, project: view.project, git: view.git, state: view.state })
    if (ctx.base) {
      workspace.action('setWorkspace', {
        envMode: 'worktree',
        branch: ctx.branch,
        startFromOrigin: origin.checked,
        isRemote: ctx.refs.some(r => r.name === ctx.branch && r.isRemote),
      })
    }
  })
  search.addEventListener('input', () => {
    active = null
    const view = workspace.view()
    if (!view.thread || !view.project) return
    populateBranches(view, context({ thread: view.thread, project: view.project, git: view.git, state: view.state }))
  })
  list.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target.closest('button') : null
    chooseBranch(target instanceof HTMLButtonElement ? target : null)
  })
  list.addEventListener('pointermove', event => {
    const target = event.target instanceof Element ? event.target.closest('button') : null
    if (target instanceof HTMLButtonElement && target !== active) highlight(target)
  })
  const outside = (event: Event): void => {
    const target = event.target instanceof Node ? event.target : null
    if (menu && trigger && target && !menu.contains(target) && !trigger.contains(target)) close()
  }
  document.addEventListener('pointerdown', outside, true)
  document.addEventListener('focusin', outside)
  document.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || strip.hidden || document.body.classList.contains('show-nav') || get('monitorPage')?.hidden === false) return
    const key = event.key.toLowerCase()
    if (event.metaKey && event.shiftKey && !event.altKey && !event.ctrlKey && !event.repeat) {
      const action = key === 'x' ? () => toggle(scope)
        : key === 'g' ? () => toggle(branch)
          : key === 'l' ? () => chooseMode('previous')
            : undefined
      if (action) {
        event.preventDefault()
        action()
      }
    }
  })
  for (const popup of [modes, picker]) {
    popup.addEventListener('keydown', event => {
      event.stopPropagation()
      if (event.isComposing || event.keyCode === 229 || menu !== popup) return
      const key = event.key
      if (key === 'Escape') {
        event.preventDefault()
        close(true)
        return
      }
      if (key === 'Enter' && event.target === search) {
        event.preventDefault()
        if (!event.repeat) chooseBranch(active)
        return
      }
      if (key !== 'ArrowDown' && key !== 'ArrowUp') return
      event.preventDefault()
      const options: HTMLButtonElement[] = menu === modes
        ? Array.from(modes.querySelectorAll('button:enabled:not([hidden])')).filter((el): el is HTMLButtonElement => el instanceof HTMLButtonElement)
        : rows
      if (!options.length) return
      const currentTarget = menu === modes ? (event.target instanceof HTMLButtonElement ? event.target : null) : active
      const index = currentTarget ? options.indexOf(currentTarget) : -1
      const next = options[(index + (key === 'ArrowDown' ? 1 : -1) + options.length) % options.length]
      if (menu === modes) next?.focus()
      else highlight(next, true)
    })
  }
  window.addEventListener('resize', place)
  window.addEventListener('blur', () => close())
  get('conversation')?.addEventListener('scroll', place)
  new ResizeObserver(place).observe(strip)
  onLocaleChange(() => {
    syncStaticLabels()
    signature = null
    if (!strip.hidden) sync(workspace.view())
  })
  return {
    sync,
    close,
    openBranch: anchor => toggle(branch, anchor),
    openWorkspace: anchor => toggle(scope, anchor),
  }
}
