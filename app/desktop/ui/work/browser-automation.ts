import { browserOwner, postBrowser, toggleControl, trackBrowser, type BrowserTab, type BrowserViewportSetting } from './browser-panel.tsx'
import { isWebTab } from './algorithms/inspector-tabs.ts'
import { getMessageHandler, isRecord, message } from './inspector-tools.tsx'
import { pageId, workSlots, type WorkSlots } from './algorithms/browser-slots.ts'

declare const __WORK_BROWSER_TABS__: number

export interface AutomationOwnerTab extends Omit<BrowserTab, 'url'> {
  url?: string
  readonly path?: string
  readonly tree?: boolean
  readonly terminal?: boolean
}

export interface AutomationOwner<TTab extends AutomationOwnerTab = AutomationOwnerTab> {
  tabs: TTab[]
  active?: TTab
  visible?: boolean
  turn?: string | null
  provider?: string
  target?: BrowserTab | null
  lastWeb?: BrowserTab
  targets?: Set<BrowserTab>
  workSlots?: WorkSlots<BrowserTab> | null
  dockedTurn?: string
}

export interface BrowserAutomationOptions<TOwner extends AutomationOwner = AutomationOwner> {
  current(): TOwner | null | undefined
  session(threadId: string): TOwner | null | undefined
  show(): void
  select(tab: BrowserTab): void
  add(values: Partial<BrowserTab> & { url: string }, reveal?: boolean, owner?: TOwner): BrowserTab
  remove?(tab: BrowserTab, owner: TOwner): void
}

export interface BrowserAutomationController {
  sync(active: BrowserTab | null | undefined): void
  releaseTarget(owner: AutomationOwner): void
  isFloating(tab: BrowserTab): boolean
  dispose(): void
}

interface AutomationCommand {
  readonly operation?: string
  readonly tabId?: string
  readonly url?: string
  readonly poll?: boolean
  readonly retire?: boolean
  readonly reuseExistingTab?: boolean
  readonly parallelTask?: boolean
  readonly keepTab?: boolean
  readonly action?: string
  readonly dock?: boolean
  readonly viewport?: BrowserViewportSetting
  readonly colorScheme?: string
  readonly readiness?: string
}

interface AutomationPlayer {
  owner: string
  revision: number | undefined
  viewport: BrowserViewportSetting | undefined
  scheme: string | undefined
  stop(): void
}

function isRestoredTab(value: unknown): value is { threadId: string; turnId: string; key?: string; url: string } & Partial<BrowserTab> {
  return isRecord(value) && typeof value.threadId === 'string' && typeof value.turnId === 'string' && typeof value.url === 'string'
}

function isAutomationCommand(value: unknown): value is AutomationCommand {
  return isRecord(value)
}

// The selected thread owns the surfaces. Each live turn owns its own target.
export function startBrowserAutomation<TOwner extends AutomationOwner = AutomationOwner>({
  current,
  session,
  show,
  select,
  add,
  remove,
}: BrowserAutomationOptions<TOwner>): BrowserAutomationController {
  let disposed = false
  const targets = (owner: TOwner): Set<BrowserTab> => (owner.targets ??= new Set())
  // A workbench content-process reload loses the UI projection, but the
  // native website is still alive. Rebind only to the same running turn.
  const restored = postBrowser({ action: 'restore' }).then(rawTabs => {
    if (disposed || !Array.isArray(rawTabs)) return
    for (const item of rawTabs) {
      if (!isRestoredTab(item)) continue
      const { threadId, turnId, ...saved } = item
      const owner = session(threadId)
      if (!owner?.turn || owner.turn !== turnId) {
        if (typeof saved.key === 'string') postBrowser({ action: 'close', tab: saved.key }).catch(() => {})
        continue
      }
      const tab = add({ ...saved, prepared: true, agent: owner.provider }, false, owner)
      targets(owner).add(tab)
      owner.target = owner.lastWeb = tab
      if (!owner.visible) owner.active = tab
      if (owner === current()) show()
    }
  }).catch(() => {})
  const automationPort = getMessageHandler('workAutomation')
  const multiple = Boolean(automationPort?.multiple ?? Reflect.get(window, 'workBrowserMultiple'))
  const players = new Map<BrowserTab, AutomationPlayer>()
  const isFront = (key: string): boolean => {
    if (automationPort?.isFront) return automationPort.isFront(key)
    let last: BrowserTab | undefined
    for (const tab of players.keys()) last = tab
    return last?.key === key
  }
  function releaseTarget(owner: AutomationOwner): void {
    owner.target = null
    owner.workSlots = null
    const owned = owner.targets
    if (!owned) return
    for (const tab of owned) {
      tab.worker = false
      tab.pageId = undefined
      tab.agent = null
      tab.prepared = false
      postBrowser({ action: 'control', tab: tab.key, owner: browserOwner(tab), release: true }).catch(() => {})
    }
    owned.clear()
  }
  // Display selection and automation ownership are independent. A later page
  // update never raises a covered preview or retires its control channel.
  function syncPlayer(active: BrowserTab | null | undefined): void {
    const owner = current()
    const visible = new Set<BrowserTab>(
      owner ? [...targets(owner)].filter(t => t.url && t !== active && !t.dismissed && !t.sleeping) : [],
    )
    for (const [tab, player] of players) {
      if (!visible.has(tab) || player.viewport !== tab.viewport ||
          player.scheme !== tab.colorScheme || player.revision !== tab.mountRevision) {
        player.stop()
        players.delete(tab)
      }
    }
    const feed = document.getElementById('feed')
    for (const tab of visible) {
      const nextOwner = browserOwner(tab)
      const player = players.get(tab)
      if (!player) {
        if (!feed) continue
        players.set(tab, {
          owner: nextOwner,
          revision: tab.mountRevision,
          viewport: tab.viewport,
          scheme: tab.colorScheme,
          stop: trackBrowser(tab, feed, null, true),
        })
      } else if (player.owner !== nextOwner) {
        player.owner = nextOwner
        postBrowser({ action: 'control', tab: tab.key, owner: nextOwner }).catch(() => {})
      }
    }
  }
  const actionForPlayer = (key: unknown, action: unknown): void => {
    if (typeof key !== 'string' || typeof action !== 'string') return
    let tab: BrowserTab | undefined
    for (const item of players.keys()) {
      if (item.key === key) { tab = item; break }
    }
    if (!tab || !current()?.targets?.has(tab)) return
    if (action === 'dock') select(tab)
    if (action === 'control') toggleControl(tab, show)
    if (action === 'dismiss') { tab.dismissed = true; show() }
  }
  // Resolve only this turn's tab. The agent cannot address a workbench view,
  // select a different conversation, or reclaim a tab the user took over.
  const targetForCommand = async (request: unknown, foreground = true): Promise<Record<string, unknown>> => {
    await restored
    if (disposed) return { error: 'This work turn has ended.' }
    if (!isRecord(request) || typeof request.threadId !== 'string' || !isAutomationCommand(request.command)) {
      return { error: 'This work turn has ended.' }
    }
    const { threadId, turnId, command: c } = request
    const owner = session(threadId)
    if (!owner?.turn || owner.turn !== turnId) return { error: 'This work turn has ended.' }
    const activeOwner = owner
    const tabs = owner.tabs.filter(isWebTab)
    const op = c.operation
    const controlled = targets(owner)
    if (!c.tabId && controlled.size > 1 && op !== 'status' && !(op === 'open' && c.reuseExistingTab === false)) {
      return { error: 'Multiple active tabs. Specify tabId.' }
    }
    const pool = multiple ? (owner.workSlots ??= workSlots<BrowserTab>()) : null
    let tab: BrowserTab | undefined = c.tabId ? tabs.find(t => pageId(t) === c.tabId) : (owner.target || owner.lastWeb)
    const saved = !tab && c.tabId ? pool?.archive.get(c.tabId) : undefined
    if (c.tabId && !tab && !saved) return { error: 'Browser tab closed. Check status.' }
    if (saved && pool && c.tabId) {
      if (op === 'close') {
        pool.archive.delete(c.tabId)
        return { closed: true, tabId: c.tabId }
      }
      if (op === 'status') return { ...saved, tabId: c.tabId, archived: true }
      if (op !== 'snapshot') return { error: 'Page archived. Take a fresh snapshot before acting.' }
    }
    const identity = (): { tabId: string | null; slot?: string } => ({
      tabId: pageId(tab) || null,
      ...(tab?.pageId && tab.pageId !== tab.key ? { slot: tab.key } : {}),
    })
    function status(): Record<string, unknown> {
      const displayed = Boolean(foreground && activeOwner === current() && !document.hidden)
      return {
        available: true,
        ...identity(),
        title: tab?.title || '',
        url: tab?.url || '',
        viewportSetting: tab?.viewport || { mode: 'fill' },
        colorScheme: tab?.colorScheme || 'system',
        loading: !!tab?.loading,
        loadError: tab?.error || (displayed && tab?.mountError) || null,
        control: { owner: browserOwner(tab), generation: tab?.generation || 0 },
        tabs: activeOwner.tabs.filter(isWebTab).map(t => ({
          tabId: pageId(t),
          url: t.url,
          title: t.title || '',
          sleeping: !!t.sleeping,
          visible: displayed && !!t.mounted && ((activeOwner.visible && t === activeOwner.active) ||
            (players.has(t) && (!multiple || isFront(t.key)))),
          floating: displayed && !!t.mounted && players.has(t),
        })),
      }
    }
    if (op === 'status' && c.retire && tab && controlled.has(tab) && !tab.human) {
      if (pool) pool.retire(tab)
      else tab.retired = true
      if (current() === owner) show()
      await postBrowser({ action: 'control', tab: tab.key, owner: browserOwner(tab), idle: true })
      return { ...identity(), ...(pool ? { tabPool: { ...pool.stats, live: tabs.length } } : {}) }
    }
    if (op === 'status' && !c.poll) return status()
    if (op === 'open' && !c.tabId && (c.reuseExistingTab === false ||
        (pool && !owner.target && c.reuseExistingTab !== true))) {
      tab = undefined
    }
    const worker = Boolean(pool && (saved || (op === 'open' && !c.tabId && c.parallelTask && c.url && !c.keepTab)))
    const borrowed = pool && worker
      ? pool.acquire(controlled, owner.visible ? owner.active : null, saved?.url || c.url || '', c.tabId)
      : undefined
    if (borrowed) tab = borrowed
    if (tab?.human && op !== 'snapshot' && op !== 'status' && op !== 'wait_for') {
      return { error: 'User has control. Wait until they return it.' }
    }
    const created = (op === 'open' || Boolean(saved)) && !tab
    if (created) {
      if (!multiple && tabs.length >= __WORK_BROWSER_TABS__) return { error: 'Close a browser tab first.' }
      tab = add({ url: '' }, false, owner)
      if (pool) {
        pool.assign(tab, worker && (controlled.size > 0 || Boolean(saved)), c.tabId)
        pool.stats.peak = Math.max(pool.stats.peak, tabs.length + 1)
      }
    }
    if (!tab) return { error: 'Open a browser tab first.' }
    if (op === 'close') { remove?.(tab, owner); return { closed: true, tabId: pageId(tab) } }
    if (saved && pool && c.tabId) {
      pool.stats.restored++
      pool.archive.delete(c.tabId)
    }
    if (c.keepTab || op === 'handoff' || op === 'evaluate' || op === 'resize' || op === 'set_appearance' ||
        (op === 'act' && c.action !== 'hover' && c.action !== 'scroll')) {
      tab.pinned = true
    }
    if (tab.retired || borrowed) {
      tab.retired = false
      await postBrowser({ action: 'control', tab: tab.key, owner: browserOwner(tab), idle: false })
      if ((borrowed && (tab.human || tab.pinned)) || session(threadId) !== owner || owner.turn !== turnId || !controlled.has(tab)) {
        return { error: 'Work tab changed.' }
      }
    }
    if ((op === 'open' || saved) && !c.poll) {
      tab.dismissed = false
      // Retry only on a fresh request. Polls must observe the failed attempt
      // instead of spinning or dispatching the same navigation repeatedly.
      if (tab.mountError) {
        tab.mountError = ''
        tab.mountRevision = (tab.mountRevision || 0) + 1
      }
    } else if (!controlled.has(tab) && owner.lastWeb !== tab) {
      return { error: 'Selected tab changed. Check status or reopen the tab.' }
    }
    // The local runner can request a persistent sidebar for its first open.
    // Snapshot reads, polling and later actions must never reclaim focus.
    const dock = op === 'open' && c.dock === true && !c.parallelTask && !c.poll && !owner.target && owner.dockedTurn !== turnId
    if (dock) owner.dockedTurn = turnId
    const reveal = dock && foreground && owner === current() && !document.hidden
    if (!controlled.has(tab)) {
      if (!multiple) releaseTarget(owner)
      controlled.add(tab)
      owner.target = tab
      owner.lastWeb = tab
      if (!owner.visible && (!owner.active || controlled.size === 1)) owner.active = tab
    }
    if (op === 'handoff') { tab.human = true; tab.generation = (tab.generation || 0) + 1 }
    if (!tab.agent) tab.agent = c.dock ? 'JEV' : (owner.provider ?? null)
    const active = owner.active
    const visible = owner.visible
    if (op === 'resize') tab.viewport = c.viewport
    if (op === 'set_appearance') tab.colorScheme = c.colorScheme
    const destination = saved?.url || c.url || (op === 'open' && tab.error && tab.url ? tab.url : undefined)
    const navigate = Boolean((saved || op === 'open' || op === 'navigate') && destination && (destination !== tab.url || tab.error))
    // Prepare the document independently of React layout. Showing it later
    // attaches the same WKWebView, without replaying a navigation or action.
    if (navigate || (tab.url && (!tab.prepared || op === 'resize' || op === 'set_appearance'))) {
      const previous = { url: tab.url, loading: tab.loading, error: tab.error }
      const generation = tab.generation
      if (navigate && destination) Object.assign(tab, { url: destination, loading: true, error: '', mountError: '' })
      try {
        await postBrowser({
          action: 'prepare',
          tab: tab.key,
          url: tab.url,
          navigate,
          source: tab.viewport?.width ? tab.viewport : null,
          colorScheme: tab.colorScheme || 'system',
          target: {
            threadId,
            turnId,
            ...(tab.agent === 'JEV' ? { localPointer: true as const } : {}),
            generation: generation || 0,
            viewport: tab.viewport || null,
            colorScheme: tab.colorScheme || 'system',
          },
          owner: browserOwner(tab),
        })
      } catch (e) {
        if (saved && pool && c.tabId) pool.archive.set(c.tabId, saved)
        if (navigate && tab.url === destination && tab.loading) Object.assign(tab, previous)
        if (created && owner.tabs.includes(tab) && !tab.human) remove?.(tab, owner)
        return { error: message(e) }
      }
      if (session(threadId) !== owner || owner.turn !== turnId || !controlled.has(tab) || tab.generation !== generation) {
        return { error: 'Work tab changed.' }
      }
      tab.prepared = true
      tab.sleeping = false
    }
    if (current() === owner) {
      // Preparation is asynchronous. A new selection, takeover or dismissal wins.
      if (reveal && !document.hidden && !tab.human && !tab.dismissed &&
          owner.active === active && owner.visible === visible) select(tab)
      else show()
    }
    if (tab.error) return { error: tab.error }
    if (op === 'handoff' || (!tab.url && op === 'open')) return status()
    if (!tab.url) return { error: 'Navigate to a URL first.' }
    if (op === 'resize' || op === 'set_appearance' || (tab.loading && c.readiness !== 'none')) return { ...identity(), pending: true }
    return status()
  }
  Reflect.set(window, 'workMiniPlayerAction', actionForPlayer)
  Reflect.set(window, 'workBrowserTarget', targetForCommand)
  return {
    sync: syncPlayer,
    releaseTarget,
    isFloating: tab => players.has(tab),
    dispose() {
      disposed = true
      for (const player of players.values()) player.stop()
      players.clear()
      if (Reflect.get(window, 'workMiniPlayerAction') === actionForPlayer) Reflect.deleteProperty(window, 'workMiniPlayerAction')
      if (Reflect.get(window, 'workBrowserTarget') === targetForCommand) Reflect.deleteProperty(window, 'workBrowserTarget')
    },
  }
}
