import { workspacePath } from './workspace-path.ts'
import React from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { Tabs, Launcher, type InspectorTabActions } from './inspector-tabs.tsx'
import { afterClosing, isWebTab, moveTabs, nextTerminalNumber } from './algorithms/inspector-tabs.ts'
import type { WorkSlots } from './algorithms/browser-slots.ts'
import { destination } from './markdown/algorithms/destination.ts'
import {
  inspectorFocusWidth,
  inspectorWidth,
  resolveWorkZone,
  stepInspectorSpring,
  type WorkZone,
} from './algorithms/inspector.ts'
import { startTerminals, type TerminalTab, type TerminalViewerHandle } from './terminal/session.ts'
import { FileExplorer, FileTools, mountFile } from './file-panel.tsx'
import { Browser, postBrowser, type BrowserTab } from './browser-panel.tsx'
import { startBrowserAutomation } from './browser-automation.ts'
import type { PreviewViewerHandle } from './preview-content.tsx'
import { getMessageHandler, hasMessageHandler, isRecord } from './inspector-tools.tsx'

declare const __WORK_BROWSER_TABS__: number

interface InspectorProject {
  readonly id: string
  readonly path?: string
  readonly unavailable?: boolean
}

interface InspectorThread {
  readonly id: string
  readonly projectId?: string
  readonly provider?: string
  readonly status?: string
  readonly turnId?: string | null
  readonly worktreeUnavailable?: boolean
  readonly worktreeCleaned?: boolean
}

interface InspectorSnapshot {
  readonly threads: readonly InspectorThread[]
  readonly projects: readonly InspectorProject[]
}

export interface InspectorView {
  readonly ready?: boolean
  readonly disconnected?: boolean
  readonly project?: InspectorProject | null
  readonly thread?: InspectorThread | null
  readonly state: InspectorSnapshot
  readonly localDrafts?: readonly InspectorThread[]
}

export interface InspectorController {
  close(): void
  dispose(): void
  sync(view: InspectorView, cwd: string | undefined, issueId?: number | null): void
}

interface InspectorTab extends Omit<BrowserTab, 'url'> {
  url?: string
  path?: string
  href?: string
  line?: number
  preview?: boolean
  tree?: boolean
  terminal?: boolean
  number?: number
  cwd?: string
  ended?: boolean
}

interface InspectorSession {
  readonly key: string
  cwd?: string
  terminalCwd?: string
  provider?: string
  turn?: string | null
  issue?: boolean
  unavailable?: boolean
  tabs: InspectorTab[]
  expanded?: Set<string>
  active?: InspectorTab
  visible?: boolean
  full?: boolean
  target?: BrowserTab | null
  lastWeb?: BrowserTab
  targets?: Set<BrowserTab>
  workSlots?: WorkSlots<BrowserTab> | null
  dockedTurn?: string
}

interface InspectorInstance {
  readonly key: string
  close(): void
  dispose(): void
  sync(view: InspectorView, cwd: string | undefined, issueId?: number | null): void
}

interface SpringState {
  value: number | null
  velocity: number
  target: number | null
  raf: number
  fallback: ReturnType<typeof setTimeout> | 0
  lastTime: number
}

const get = (id: string): HTMLElement | null => document.getElementById(id)

function requireElement(id: string): HTMLElement {
  const node = get(id)
  if (!node) throw new Error('Missing inspector element #' + id)
  return node
}

function requireButton(id: string): HTMLButtonElement {
  const node = requireElement(id)
  if (!(node instanceof HTMLButtonElement)) throw new Error('Expected button #' + id)
  return node
}

function isWebInspectorTab(tab: InspectorTab | null | undefined): tab is BrowserTab {
  return isWebTab(tab)
}

function isTerminalInspectorTab(tab: InspectorTab): tab is InspectorTab & TerminalTab {
  return Boolean(tab.terminal && typeof tab.number === 'number' && typeof tab.title === 'string')
}

function isFileInspectorTab(tab: InspectorTab): tab is InspectorTab & { readonly path: string; readonly href: string } {
  return Boolean(tab.path && typeof tab.href === 'string')
}

function isPreviewViewer(viewer: TerminalViewerHandle | PreviewViewerHandle | undefined): viewer is PreviewViewerHandle {
  return Boolean(viewer && 'refresh' in viewer && 'goToLine' in viewer)
}

// Native contributions have separate ports. No page listeners, globals or
// React roots exist until at least one panel plugin has actually started.
export function createInspector(): InspectorController {
  let instance: InspectorInstance | null = null
  function dispose(): void {
    instance?.dispose()
    instance = null
  }
  return {
    close: () => instance?.close(),
    dispose,
    sync(view, cwd, issueId) {
      const files = hasMessageHandler('workFiles')
      const browser = hasMessageHandler('workBrowser')
      const terminal = hasMessageHandler('workTerminal')
      const automation = browser && hasMessageHandler('workAutomation')
      const key = [files, browser, automation, terminal].join('/')
      if (instance?.key !== key || view.disconnected) dispose()
      if (!view.ready || view.disconnected || (!files && !browser && !terminal)) return
      instance ??= startInspector({
        key,
        withFiles: files,
        withBrowser: browser,
        withAutomation: automation,
        withTerminal: terminal,
      })
      instance.sync(view, cwd, issueId)
    },
  }
}

const liveTurn = (thread: InspectorThread | null | undefined): string | null =>
  thread?.status && (thread.status === 'starting' || thread.status === 'running' || thread.status === 'waiting')
    ? (thread.turnId ?? null)
    : null

interface StartInspectorOptions {
  readonly key: string
  readonly withFiles: boolean
  readonly withBrowser: boolean
  readonly withAutomation: boolean
  readonly withTerminal: boolean
}

function startInspector({ key, withFiles, withBrowser, withAutomation, withTerminal }: StartInspectorOptions): InspectorInstance {
  const panel = requireElement('inspector')
  const body = requireElement('inspectorBody')
  const grip = requireElement('inspectorGrip')
  const inspectorNote = requireElement('inspectorNote')
  const inspectButtons = requireElement('inspectButtons')
  const inspectorActions = requireElement('inspectorActions')
  const toggle = requireButton('toggleInspector')
  const files = requireButton('showFiles')
  const web = requireButton('showBrowser')
  const threadArea = document.querySelector('.thread-area')
  const issuePage = get('issuePage')
  const tabs = createRoot(requireElement('inspectorTabs'))
  const sessions = new Map<string, InspectorSession>()
  let state: InspectorSession | undefined
  let current: InspectorSession | InspectorTab | undefined
  let root: Root | undefined
  let viewer: TerminalViewerHandle | PreviewViewerHandle | undefined
  let focusZone: WorkZone | null = null
  let manualPinned = false
  let manualZone: WorkZone | null = null
  const spring: SpringState = { value: null, velocity: 0, target: null, raf: 0, fallback: 0, lastTime: 0 }
  const lifetime = new AbortController()
  const terminals = withTerminal ? startTerminals(open) : null
  const automation = withAutomation
    ? startBrowserAutomation<InspectorSession>({
        current: () => state,
        session: id => sessions.get(id),
        show,
        select,
        add,
        remove: (tab, owner) => remove(tab, owner),
      })
    : null
  files.hidden = !withFiles
  web.hidden = !withBrowser
  function applyWidth(w: number): number | null {
    const available = panel.parentElement?.clientWidth || 0
    if (available <= 0) return null
    const width = inspectorWidth(w, available)
    panel.style.setProperty('--inspector-width', width + 'px')
    grip.setAttribute('aria-valuenow', String(width))
    return width
  }
  function stopAnimation(): void {
    if (spring.raf) {
      cancelAnimationFrame(spring.raf)
      spring.raf = 0
    }
    if (spring.fallback) {
      clearTimeout(spring.fallback)
      spring.fallback = 0
    }
    spring.velocity = 0
    spring.lastTime = 0
    delete panel.dataset.resizing
  }
  function canAutoSize(): boolean {
    if (!state?.visible || state.full || panel.hidden || window.innerWidth <= 1040) return false
    const available = panel.parentElement?.clientWidth || 0
    if (available <= 650) return false
    if (panel.querySelector('[data-dragging=true]')) return false
    return true
  }
  function animateTo(targetWidth: number): void {
    const available = panel.parentElement?.clientWidth || 0
    const clampedTarget = inspectorWidth(targetWidth, available)
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      stopAnimation()
      spring.value = clampedTarget
      spring.target = clampedTarget
      applyWidth(clampedTarget)
      return
    }
    const measured = panel.getBoundingClientRect().width
    const startValue = spring.raf && spring.value !== null && Number.isFinite(spring.value)
      ? spring.value
      : (measured > 0 ? measured : clampedTarget)
    if (Math.abs(startValue - clampedTarget) < 1 && Math.abs(spring.velocity) < 8) {
      stopAnimation()
      spring.value = clampedTarget
      spring.target = clampedTarget
      applyWidth(clampedTarget)
      return
    }
    spring.value = startValue
    spring.target = clampedTarget
    panel.dataset.resizing = 'true'
    if (spring.raf || spring.fallback) return
    spring.lastTime = performance.now()
    const schedule = (): void => {
      spring.raf = requestAnimationFrame(() => tick())
      // Offscreen or background WebViews throttle rAF; advance safely if a frame stalls.
      spring.fallback = setTimeout(() => tick(), 40)
    }
    const tick = (): void => {
      if (spring.raf) { cancelAnimationFrame(spring.raf); spring.raf = 0 }
      if (spring.fallback) { clearTimeout(spring.fallback); spring.fallback = 0 }
      if (!canAutoSize() || spring.value === null || spring.target === null) { stopAnimation(); return }
      const now = performance.now()
      const dt = (now - spring.lastTime) / 1000
      spring.lastTime = now
      const next = stepInspectorSpring({ value: spring.value, velocity: spring.velocity, target: spring.target, dt })
      spring.value = next.value
      spring.velocity = next.velocity
      applyWidth(next.value)
      if (next.done) {
        delete panel.dataset.resizing
        return
      }
      schedule()
    }
    schedule()
  }
  function focusZoneTo(zone: WorkZone, { force = false }: { readonly force?: boolean } = {}): void {
    if (manualPinned && !force && zone === manualZone) return
    if (manualPinned && (force || zone !== manualZone)) {
      manualPinned = false
      manualZone = null
    }
    focusZone = zone
    if (!canAutoSize() || !panel.parentElement) return
    animateTo(inspectorFocusWidth(zone, panel.parentElement.clientWidth))
  }
  function clear(): void {
    viewer?.dispose()
    root?.unmount()
    body.replaceChildren()
    current = root = viewer = undefined
  }
  function show(): void {
    const active = state?.visible ? state.active : null
    inspectorNote.hidden = true
    panel.hidden = !state?.visible
    panel.classList.toggle('is-wide', !!state?.full)
    toggle.setAttribute('aria-expanded', String(!panel.hidden))
    files.setAttribute('aria-pressed', String(!!active?.tree))
    web.setAttribute('aria-pressed', String(isWebInspectorTab(active)))
    const docking = isWebInspectorTab(active) && Boolean(automation?.isFloating(active))
    if (!docking) automation?.sync(isWebInspectorTab(active) ? active : null)
    if (panel.hidden || !state) { stopAnimation(); clear(); tabs.render(null); return }
    const owner = state
    if (owner.full) stopAnimation()
    const actions: InspectorTabActions = {
      browser: withBrowser && (() => openBrowser('')),
      files: withFiles && !owner.issue && !owner.unavailable && openFiles,
      terminal: withTerminal && !owner.issue && (() => {
        const number = nextTerminalNumber(owner.tabs)
        add({ terminal: true, number, cwd: owner.terminalCwd, title: '终端 ' + number })
      }),
    }
    tabs.render(<Tabs<InspectorTab>
      key={owner.key}
      state={owner}
      actions={actions}
      select={select}
      remove={(targets, targetOwner) => remove(targets, targetOwner === owner ? owner : state)}
      close={close}
      duplicate={tab => openBrowser(tab.url || '', true)}
      toggle={() => { owner.full = !owner.full; show() }}
      keep={tab => { tab.preview = false; show() }}
      move={(moving, target) => {
        owner.tabs = moveTabs(owner.tabs, moving, target)
        for (const tab of moving) tab.preview = false
        show()
      }}
    />)
    if (!active) {
      if (current !== owner) {
        clear()
        current = owner
        root = createRoot(body)
      }
      root?.render(<Launcher actions={actions} />)
      return
    }
    if (current !== active) {
      clear()
      current = active
      const node = document.createElement('div')
      node.className = 'preview-body'
      body.append(node)
      if (isTerminalInspectorTab(active)) viewer = terminals?.mount(active, node)
      else if (isFileInspectorTab(active)) {
        root = createRoot(inspectorActions)
        viewer = mountFile(node, active, open)
      } else root = createRoot(node)
    }
    if (active.terminal) return
    if (active.tree && owner.cwd && owner.expanded) {
      root?.render(<FileExplorer state={{ cwd: owner.cwd, expanded: owner.expanded }} open={open} />)
    } else if (isFileInspectorTab(active)) {
      root?.render(<FileTools active={active} state={owner} viewer={isPreviewViewer(viewer) ? viewer : undefined} />)
    } else if (isWebInspectorTab(active)) {
      const browser = <Browser tab={active} update={show} automation={withAutomation && !owner.issue} />
      if (docking) {
        // Move the native view before retiring its old tracker. Detaching
        // first would pause playback and cancel any pointer movement.
        flushSync(() => root?.render(browser))
        automation?.sync(active)
      } else root?.render(browser)
    }
  }
  function close(): void {
    if (state?.visible) { state.visible = false; show() }
  }
  function select(tab: InspectorTab): void {
    if (!state?.tabs.includes(tab)) return
    const review = get('review')
    const conversation = get('conversation')
    if (!state.issue && review && conversation && !review.hidden && conversation.hidden) get('return')?.click()
    state.active = tab
    state.visible = true
    if (isWebInspectorTab(tab)) {
      tab.pinned = true
      state.lastWeb = tab
      tab.dismissed = false
    }
    show()
  }
  function release(tab: InspectorTab): void {
    if (tab.terminal) terminals?.close(tab)
    if (isWebTab(tab)) postBrowser({ action: 'close', tab: tab.key }).catch(() => {})
  }
  function remove(value: InspectorTab | readonly InspectorTab[], owner = state): void {
    if (!owner) return
    const removedSet = Array.isArray(value) ? new Set(value) : null
    const removed = owner.tabs.filter(t => removedSet ? removedSet.has(t) : t === value)
    if (!removed.length) return
    const selected = owner.active !== undefined && removed.includes(owner.active)
    Object.assign(owner, afterClosing(owner.tabs, owner.active, removed))
    for (const tab of removed) {
      if (isWebInspectorTab(tab)) owner.targets?.delete(tab)
    }
    if (owner.target && removed.includes(owner.target)) {
      owner.target = owner.targets?.values().next().value ?? null
    }
    if (owner.lastWeb && removed.includes(owner.lastWeb)) {
      owner.lastWeb = owner.tabs.findLast(isWebInspectorTab)
    }
    if (!owner.tabs.length) { owner.visible = false; owner.full = false }
    if (owner === state) {
      if (selected && owner.visible && owner.active) select(owner.active)
      else show()
    }
    removed.forEach(release)
  }
  function add(values: Partial<InspectorTab> & { url: string }, reveal?: boolean, owner?: InspectorSession): BrowserTab
  function add(values: Partial<InspectorTab>, reveal?: boolean, owner?: InspectorSession): InspectorTab
  function add(values: Partial<InspectorTab>, reveal = true, owner = state): InspectorTab {
    const tab: InspectorTab = { key: crypto.randomUUID(), ...values }
    if (!owner) return tab
    const index = tab.preview ? owner.tabs.findIndex(t => t.preview) : -1
    if (index >= 0) owner.tabs[index] = tab
    else owner.tabs.push(tab)
    if (!reveal && owner === state && owner.visible) show()
    if (reveal && owner === state) select(tab)
    return tab
  }
  function openFiles(): void {
    if (!state) return
    const tree = state.tabs.find(t => t.tree)
    if (tree) select(tree)
    else add({ tree: true, title: '文件', key: 'files' })
  }
  function openBrowser(url: string, duplicate = false): void {
    if (!state) return
    const existing = !duplicate && url && state.tabs.find(t => t.url === url)
    if (existing) return select(existing)
    // Never evict another thread's live page or unsent form.
    if (!getMessageHandler('workAutomation')?.multiple && state.tabs.filter(isWebTab).length >= __WORK_BROWSER_TABS__) {
      if (state.lastWeb) select(state.lastWeb)
      inspectorNote.hidden = false
      return
    }
    add({ url })
  }
  function open(href: string, line?: number, preview = false): void {
    if (!state) return
    const target = destination(href, state.cwd)
    if (!target || ('path' in target ? !withFiles : !withBrowser)) return
    // The native click can come from a modal issue preview. Dismiss it
    // only once the linked destination has a panel to open in.
    const issueDialog = document.querySelector('dialog.issue-dialog:modal')
    if (issueDialog instanceof HTMLDialogElement) issueDialog.close()
    if (!('path' in target)) return openBrowser(target.href)
    const at = Number.isSafeInteger(line) && line !== undefined && line > 0 ? line : target.line
    const existing = state.tabs.find(t => t.path === target.path)
    if (!existing) { add({ ...target, line: at, preview }); return }
    if (!preview) existing.preview = false
    if (at) existing.line = at
    select(existing)
    if (at && isPreviewViewer(viewer)) viewer.goToLine(at)
  }
  Reflect.set(window, 'openWorkPreview', open)
  const browserChanged = (details: unknown): void => {
    if (!isRecord(details) || typeof details.tab !== 'string') return
    if (details.clicked) {
      if (state?.visible && !state.full && state.active?.key === details.tab) focusZoneTo('inspector')
      return
    }
    for (const saved of sessions.values()) {
      const tab = saved.tabs.find(t => t.key === details.tab && isWebTab(t))
      if (!tab || !isWebInspectorTab(tab)) continue
      const { key: _key, slot: _slot, ...patch } = details
      Object.assign(tab, { error: '', ...patch })
      if (details.sleeping) {
        tab.prepared = false
        tab.mounted = false
        tab.generation = (tab.generation || 0) + 1
      }
      if (saved === state && (state.visible || state.targets?.has(tab))) show()
      break
    }
  }
  if (withBrowser) Reflect.set(window, 'workBrowserChanged', browserChanged)
  if (withFiles) files.onclick = () => {
    if (!state || state.issue) return
    if (state.visible && state.active?.tree) return close()
    openFiles()
    focusZoneTo('inspector', { force: true })
  }
  if (withBrowser) web.onclick = () => {
    if (!state) return
    const preferred = state.target || state.lastWeb
    if (preferred && state.visible && state.active === preferred) return close()
    if (preferred) select(preferred)
    else openBrowser('')
    focusZoneTo('inspector', { force: true })
  }
  toggle.onclick = () => {
    if (!state) return
    if (state.visible) return close()
    if (state.tabs.length) select(state.active || state.tabs[0])
    else {
      const review = get('review')
      const conversation = get('conversation')
      if (!state.issue && review && conversation && !review.hidden && conversation.hidden) get('return')?.click()
      state.visible = true
      show()
    }
    focusZoneTo('inspector', { force: true })
  }
  document.addEventListener('keydown', event => {
    if (panel.hidden || event.defaultPrevented || event.key !== 'Escape' || event.isComposing || document.querySelector('dialog:modal') ||
        document.body.classList.contains('show-nav') || !get('modelMenu')?.hidden || !get('branchMenu')?.hidden ||
        !get('workspaceMenu')?.hidden ||
        (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable]'))) return
    event.preventDefault()
    close()
  }, { signal: lifetime.signal })
  function resize(w: number): void {
    stopAnimation()
    manualPinned = true
    manualZone = focusZone
    const width = applyWidth(w)
    if (width != null) {
      spring.value = width
      spring.target = width
    }
  }
  const zoneContext = { panel, threadArea, issuePage, grip, inspectButtons }
  document.addEventListener('click', event => {
    if (panel.hidden || state?.full || event.button !== 0 || event.detail === 0) return
    if (!(event.target instanceof Node) || inspectButtons.contains(event.target)) return
    const zone = resolveWorkZone(event.target, zoneContext)
    if (zone) focusZoneTo(zone)
  }, { capture: true, signal: lifetime.signal })
  window.addEventListener('resize', () => {
    if (!manualPinned && focusZone && canAutoSize() && panel.parentElement) {
      const target = inspectorFocusWidth(focusZone, panel.parentElement.clientWidth)
      stopAnimation()
      spring.value = target
      spring.target = target
      applyWidth(target)
    }
  }, { signal: lifetime.signal })
  grip.onpointerdown = e => {
    if (e.button === 0) {
      stopAnimation()
      grip.setPointerCapture(e.pointerId)
    }
  }
  grip.onpointermove = e => {
    if (grip.hasPointerCapture(e.pointerId) && panel.parentElement) {
      resize(panel.parentElement.getBoundingClientRect().right - e.clientX)
    }
  }
  grip.onkeydown = e => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      resize(panel.clientWidth + (e.key === 'ArrowLeft' ? 24 : -24))
    }
  }
  grip.ondblclick = () => {
    stopAnimation()
    manualPinned = false
    manualZone = null
    focusZone = null
    panel.style.removeProperty('--inspector-width')
  }
  function dispose(): void {
    stopAnimation()
    lifetime.abort()
    automation?.dispose()
    clear()
    for (const entry of sessions.values()) entry.tabs.forEach(release)
    terminals?.dispose()
    sessions.clear()
    state = undefined
    tabs.unmount()
    if (Reflect.get(window, 'workBrowserChanged') === browserChanged) Reflect.deleteProperty(window, 'workBrowserChanged')
    if (Reflect.get(window, 'openWorkPreview') === open) Reflect.deleteProperty(window, 'openWorkPreview')
    files.onclick = web.onclick = toggle.onclick = null
    grip.onpointerdown = grip.onpointermove = grip.onkeydown = grip.ondblclick = null
    panel.hidden = inspectButtons.hidden = true
  }
  function sync({ project, thread, state: snapshot, localDrafts = [] }: InspectorView, cwd: string | undefined, issueId?: number | null): void {
    const key = thread?.id || project?.id
    const enabled = Boolean(key && cwd)
    inspectButtons.hidden = !enabled
    files.disabled = Boolean(project?.unavailable || thread?.worktreeUnavailable || thread?.worktreeCleaned)
    // A running thread may never have been selected (e.g. a queued turn).
    // Reconcile all live owners from the same snapshot, independently of focus.
    const threads = new Map([...localDrafts, ...snapshot.threads].map(t => [t.id, t]))
    const projects = new Map(snapshot.projects.map(p => [p.id, p]))
    // Issue links are already absolute. Keep their tabs separate from the
    // underlying thread and never launch a terminal in an unrelated project.
    const issueKey = issueId ? 'issue:' + issueId : undefined
    if (state?.issue && state.key !== issueKey) {
      state.tabs.forEach(release)
      sessions.delete(state.key)
    }
    const owners = new Set(sessions.keys())
    if (issueKey) owners.delete(issueKey)
    if (enabled && key) owners.add(key)
    if (automation) for (const t of threads.values()) if (liveTurn(t)) owners.add(t.id)
    const previousTurn = state?.turn
    for (const id of owners) {
      const t = id === key ? thread : threads.get(id)
      const p = id === key ? project : projects.get(t?.projectId || id)
      const path = id === key ? cwd : workspacePath(p, t)
      const unavailable = Boolean(p?.unavailable || t?.worktreeUnavailable || t?.worktreeCleaned)
      let entry = sessions.get(id)
      if (entry && (entry.cwd !== path || entry.unavailable !== unavailable)) {
        entry.tabs.forEach(release)
        sessions.delete(id)
        entry = undefined
      }
      if (!path) continue
      if (!entry) {
        entry = { key: id, cwd: path, unavailable, tabs: [], expanded: new Set() }
        sessions.set(id, entry)
      }
      entry.terminalCwd = unavailable ? p?.path : path
      entry.provider = t?.provider && t.provider !== 'codex' ? t.provider : 'Codex'
      const turn = liveTurn(t)
      if (entry.turn === turn) continue
      entry.turn = turn
      automation?.releaseTarget(entry)
      for (const tab of entry.tabs) tab.generation = (tab.generation || 0) + 1
    }
    if (issueKey && !sessions.has(issueKey)) {
      sessions.set(issueKey, { key: issueKey, issue: true, tabs: [] })
    }
    const next = issueKey ? sessions.get(issueKey) : enabled && key ? sessions.get(key) : undefined
    if (state !== next || previousTurn !== next?.turn) {
      state = next
      show()
    }
  }
  return { key, close, sync, dispose }
}
