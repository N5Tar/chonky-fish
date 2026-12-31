import { parseCallMonitorData } from './monitor-data.ts'
import { mountMonitor } from './monitor.tsx'
import type { MonitorHandle, MonitorOptions, MonitorProject, MonitorWorkspace } from './monitor.tsx'
import type { MonitorQuery } from '../../work/call-monitor-types.ts'

export interface MonitorPageProject {
  readonly id: string
  readonly name?: string | null
}

export interface MonitorPageWorkspace {
  callMonitor(input?: MonitorQuery): Promise<unknown>
  view(): { readonly state: { readonly projects: readonly MonitorPageProject[] } }
}

export interface MonitorPageCloseOptions {
  readonly restoreFocus?: boolean
  readonly rerender?: boolean
}

export interface MonitorPageOptions {
  readonly beforeOpen: () => void
  readonly drawer: (open: boolean) => void
  readonly onAfterOpen?: () => void
  readonly onAfterClose?: () => void
  readonly mount?: (pane: HTMLElement, workspace: MonitorWorkspace, options: MonitorOptions) => MonitorHandle
}

export interface MonitorPageController {
  open(): boolean
  close(options?: MonitorPageCloseOptions): boolean
  sync(): void
  syncDrawer(open: boolean): void
  focusDrawerTrigger(): boolean
  isOpen(): boolean
  handleEscape(event: KeyboardEvent): boolean
}

const POPUP_IDS = ['modelMenu', 'branchMenu', 'workspaceMenu', 'projectScope', 'citationComment'] as const

const get = (id: string): HTMLElement | null => document.getElementById(id)

function normalizeProjects(projects: readonly MonitorPageProject[]): readonly MonitorProject[] {
  return projects.map(project => ({ id: project.id, name: project.name ?? '' }))
}

function setNavActive(button: HTMLElement | null, active: boolean): void {
  if (!button) return
  button.classList.toggle('is-active', active)
  if (active) button.setAttribute('aria-current', 'page')
  else button.removeAttribute('aria-current')
}

function isFocusableButton(node: HTMLElement | null): node is HTMLButtonElement {
  return Boolean(node && node instanceof HTMLButtonElement && !node.disabled && node.offsetWidth > 0)
}

function isEditableTarget(target: EventTarget | null): boolean {
  return Boolean(target && typeof target === 'object' && 'closest' in target &&
    typeof target.closest === 'function' &&
    target.closest('input,textarea,select,[contenteditable]'))
}

function hasOpenPopup(): boolean {
  return POPUP_IDS.some(id => {
    const node = get(id)
    return Boolean(node && !node.hidden)
  })
}

export function createMonitorPage(
  workspace: MonitorPageWorkspace,
  options: MonitorPageOptions,
): MonitorPageController {
  const container = get('monitorPage')
  if (!container) throw new Error('Missing element: #monitorPage')
  const page = container
  const nav = get('monitorNav')
  const sessionsNav = get('sessionsNav')
  const issuePage = get('issuePage')
  const main = page.parentElement
  const mount = options.mount ?? mountMonitor
  let active = false

  const monitor = mount(page, {
    callMonitor: async input => parseCallMonitorData(await workspace.callMonitor(input)),
    view: () => ({ state: { projects: normalizeProjects(workspace.view().state.projects) } }),
  }, {
    onBack: () => close(),
  })

  function sync(): void {
    page.hidden = !active
    main?.classList.toggle('monitor-mode', active)
    document.body?.classList?.toggle('monitor-mode', active)
    const sidebarPane = get('sidebar')?.querySelector?.('.sidebar-pane')
    if (sidebarPane instanceof HTMLElement) sidebarPane.inert = active
    const threadArea = main?.querySelector('.thread-area')
    if (threadArea instanceof HTMLElement) {
      threadArea.inert = active || Boolean(issuePage && !issuePage.hidden)
    }
    setNavActive(nav, active)
    setNavActive(sessionsNav, !active)
    if (active) monitor.sync?.()
  }

  function syncDrawer(open: boolean): void {
    if (active) return
    const trigger = page.querySelector('.monitor-nav-btn')
    if (trigger instanceof HTMLElement) trigger.setAttribute('aria-expanded', String(open))
  }

  function focusDrawerTrigger(): boolean {
    if (!active) {
      const trigger = page.querySelector('.monitor-nav-btn')
      if (trigger instanceof HTMLElement && trigger.offsetWidth > 0) {
        trigger.focus({ preventScroll: true })
        return true
      }
    }
    if (isFocusableButton(nav)) {
      nav.focus({ preventScroll: true })
      return true
    }
    return false
  }

  function open(): boolean {
    if (active) {
      if (document.body.classList.contains('show-nav')) options.drawer(false)
      return false
    }
    active = true
    options.beforeOpen()
    sync()
    monitor.show(true)
    options.onAfterOpen?.()
    page.focus({ preventScroll: true })
    return true
  }

  function close({ restoreFocus = true, rerender = true }: MonitorPageCloseOptions = {}): boolean {
    if (!active) return false
    active = false
    monitor.show(false)
    sync()
    if (rerender) options.onAfterClose?.()
    if (restoreFocus) {
      const target = isFocusableButton(nav) ? nav : isFocusableButton(sessionsNav) ? sessionsNav : null
      target?.focus({ preventScroll: true })
    }
    return true
  }

  function handleEscape(event: KeyboardEvent): boolean {
    if (!active || event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) {
      return false
    }
    if (document.querySelector('dialog:modal') || document.body.classList.contains('show-nav') ||
        hasOpenPopup() || isEditableTarget(event.target)) {
      return false
    }
    if (monitor.backFromDetail?.()) {
      event.preventDefault()
      return true
    }
    event.preventDefault()
    close()
    return true
  }

  return {
    open,
    close,
    sync,
    syncDrawer,
    focusDrawerTrigger,
    isOpen: () => active,
    handleEscape,
  }
}
