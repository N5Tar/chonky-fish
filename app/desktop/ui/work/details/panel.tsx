import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'
import {
  Bug, ChartPie, Check, ChevronDown, ChevronRight, Copy, ExternalLink, FileDown, FlaskConical, Folder,
  FolderGit2, Gauge, GitBranch, GitPullRequest, Globe, Hammer, Laptop, ListChecks, Pencil, Pin, PinOff,
  Play, Plus, RefreshCw, Square, Terminal, Trash2, Wrench, FileDiff,
} from 'lucide-react'
import { currentLocale, t, useLocale } from '../../i18n.ts'
import { resolveAgentPersona } from '../algorithms/agent-persona.ts'
import { contextMeter } from '../algorithms/context.ts'
import { cardLayout, gitOptions, groupAgents, keyChord } from '../algorithms/details.ts'
import type { CardLayout, GitActionOp } from '../algorithms/details.ts'
import { fileManagerLabel, shortcutLabel } from '../algorithms/shortcut.ts'
import { workspacePath } from '../workspace-path.ts'
import { createDetailsCache, makeSessionKeys } from './cache.ts'
import type { DetailsCache } from './cache.ts'
import {
  actions,
  Counts,
  DetailsDialog,
  errorMessage,
  isStaleError,
  openWorkPreview,
  workDetailsPort,
  workMessageHandler,
} from './dialogs.tsx'
import type { ActionIcon } from './dialogs.tsx'
import type {
  DetailsAgentItem,
  DetailsBranches,
  DetailsEditor,
  DetailsHandle,
  DetailsMenu,
  DetailsMenuType,
  DetailsModal,
  DetailsOptionKey,
  DetailsPrefs,
  DetailsRepository,
  DetailsRequestFn,
  DetailsRequestInput,
  DetailsResponse,
  DetailsScriptIcon,
  DetailsServer,
  DetailsSettings,
  DetailsTimeline,
  DetailsView,
  DetailsWorkspace,
  SessionKeys,
  StaleError,
} from './types.ts'

const get = (id: string): HTMLElement | null => document.getElementById(id)
const isControlDisabled = (id: string): boolean => {
  const el = get(id)
  return !!el && 'disabled' in el && Boolean(el.disabled)
}
const limits = __DETAILS__
const scriptIcons: Record<DetailsScriptIcon, ActionIcon> = {
  play: Play, test: FlaskConical, build: Hammer, debug: Bug, configure: Wrench, lint: ListChecks,
}
const optionKeys: Record<DetailsOptionKey, string> = {
  environment: 'details.option.environment', openIn: 'details.option.openIn', terminal: 'details.option.terminal',
  scripts: 'details.option.scripts', branch: 'details.option.branch', gitActions: 'details.option.gitActions',
  changes: 'details.option.changes', servers: 'details.option.servers', agents: 'details.option.agents',
  usage: 'details.option.usage', context: 'details.option.context',
}
const allOptions = Object.keys(optionKeys) as DetailsOptionKey[]
const defaults: readonly DetailsOptionKey[] = ['usage']
const agentStatusKeys: Readonly<Record<string, string>> = {
  failed: 'details.agents.failed', cancelled: 'details.agents.cancelled', unknown: 'details.agents.unknown',
}
const agentLabel = (item: DetailsAgentItem): string => {
  const fallback = t('agent.defaultName')
  const name = item.agentHistory ? item.summary || fallback : item.title || item.summary || fallback
  return name.replace(/^\/root\//, '') || name
}
const agentAvatar = (
  item: DetailsAgentItem,
  persona: { readonly character: string; readonly variant: number; readonly role: string | null },
  peerSame: boolean,
) => (
  <span className="dt-agent-avatar" data-character={persona.character} data-status={item.status || ''}
    data-variant={String(persona.variant)} data-role={persona.role || undefined}
    data-peer={peerSame ? 'same' : undefined} aria-hidden="true">
    <span className="agent-avatar-art" />
  </span>
)
const native = (body: Record<string, unknown>): Promise<unknown> => {
  const port = workDetailsPort()
  return port ? port.postMessage(body) : Promise.reject(new Error('Details bridge unavailable'))
}
const asset = (editor: DetailsEditor) => <img src={editor.icon} alt="" width="16" height="16" />
const cut = (value: ReactNode) => <span className="truncate">{value}</span>
const measureBox = (box: HTMLElement | null): CardLayout =>
  box ? cardLayout(box.clientWidth, box.clientHeight, limits) : { inline: false, inset: 0 }
const agentSig = (list: readonly DetailsAgentItem[]): string =>
  list.map(m => JSON.stringify([m.id, m.title, m.summary, m.status, m.agentRevision, m.provider, m.agentInstanceId, m.agentModel, m.agentRole,m.agentAvatar])).join('')
const sameDeps = (prev: readonly unknown[] | null, next: readonly unknown[]): boolean =>
  prev !== null && prev.length === next.length && next.every((value, i) => Object.is(value, prev[i]))

function Menu({ menu, dismiss, children }: {
  readonly menu: DetailsMenu
  readonly dismiss: () => void
  readonly children: ReactNode
}) {
  const node = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const box = node.current
    if (!box) return
    const rect = menu.anchor.getBoundingClientRect()
    const x = menu.x ?? rect.right - box.offsetWidth
    const y = menu.y ?? (rect.bottom + box.offsetHeight + 8 < innerHeight ? rect.bottom + 4 : rect.top - box.offsetHeight - 4)
    box.style.left = Math.max(6, Math.min(innerWidth - box.offsetWidth - 6, x)) + 'px'
    box.style.top = Math.max(6, Math.min(innerHeight - box.offsetHeight - 6, y)) + 'px'
  })
  return createPortal(
    <div className="dt-menu" ref={node} role="menu" onKeyDown={e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const box = node.current
        if (!box) return
        const buttons = [...box.querySelectorAll<HTMLButtonElement>('button:enabled')]
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
        buttons[(index + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
      }
    }} onClick={e => {
      if (e.target instanceof Element && e.target.closest('button') && menu.type !== 'custom') dismiss()
    }}>
      {children}
    </div>,
    document.body,
  )
}

function Row({ icon: Icon, leading, label, editor, onClick, title, disabled, extra, children, hint, character }: {
  readonly icon?: ActionIcon
  readonly leading?: ReactNode
  readonly label: ReactNode
  readonly editor?: DetailsEditor
  readonly onClick?: (e: ReactMouseEvent<HTMLButtonElement>) => void
  readonly title?: string
  readonly disabled?: boolean
  readonly extra?: ReactNode
  readonly children?: ReactNode
  readonly hint?: string | null
  readonly character?: string
}) {
  return (
    <div className="dt-row" data-character={character || undefined}>
      <button title={title} disabled={disabled} onClick={onClick}>
        {leading || (editor ? asset(editor) : Icon ? <Icon /> : null)}
        {hint ? <span className="dt-server">{cut(label)}{cut(hint)}</span> : cut(label)}
        {children}
      </button>
      {extra}
    </div>
  )
}

function Servers({ items, open, execute }: {
  readonly items: readonly DetailsServer[]
  readonly open: (url: string, e?: Pick<MouseEvent, 'metaKey' | 'ctrlKey' | 'button'>) => void
  readonly execute: (input: DetailsRequestInput) => void | Promise<void>
}) {
  useLocale()
  const [count, extend] = useState(4)
  return (
    <section>
      <h4>{t('details.servers')}</h4>
      {items.slice(0, count).map(s => (
        <div className="dt-listener" key={s.port} onAuxClick={e => { if (e.button === 1) open(s.url, e) }}>
          <Row icon={Globe} label={s.host + ':' + s.port} hint={s.source + ' · ' + s.name}
            title={t('details.openExternalHint', { url: s.url, key: shortcutLabel(t('details.cmdClick')) })}
            onClick={e => open(s.url, e)}
            extra={<button className="dt-stop" title={t('details.stopServer')}
              onClick={() => execute({ action: 'stopServer', pid: s.pid, port: s.port })}><Square /></button>} />
        </div>
      ))}
      {items.length > 4 && (
        <button className="dt-more" onClick={() => extend(count < items.length ? count + 4 : 4)}>
          {count < items.length ? t('details.showMore') : t('details.collapse')}
        </button>
      )}
    </section>
  )
}

const Agents = React.memo(function Agents({ items, open }: {
  readonly items: readonly DetailsAgentItem[]
  readonly open: (trigger: HTMLElement, item: DetailsAgentItem) => void
}) {
  useLocale()
  const [expanded, setExpanded] = useState<{ running: boolean; finished: boolean }>({ running: true, finished: false })
  const groups = useMemo(() => {
    const { running, finished } = groupAgents(items)
    const build = (list: readonly DetailsAgentItem[]) => {
      const entries = list.map(item => ({ item, persona: resolveAgentPersona(item) }))
      return { entries, same: entries.length > 1 && new Set(entries.map(e => e.persona.character)).size === 1 }
    }
    const result: { key: 'running' | 'finished'; title: string; entries: ReturnType<typeof build>['entries']; same: boolean }[] = []
    if (running.length > 0) result.push({ key: 'running', title: 'details.agents.running', ...build(running) })
    if (finished.length > 0) result.push({ key: 'finished', title: 'details.agents.finished', ...build(finished) })
    return result
  }, [items])
  return (
    <section className="dt-agents">
      <h4>{t('details.option.agents')}</h4>
      {groups.map(group => {
        const isOpen = expanded[group.key]
        return (
          <div className="dt-agent-group" key={group.key} data-group={group.key}>
            <button type="button" className="dt-agent-toggle" aria-expanded={isOpen}
              onClick={() => setExpanded(prev => ({ ...prev, [group.key]: !prev[group.key] }))}>
              {isOpen ? <ChevronDown /> : <ChevronRight />}
              {cut(t(group.title))}
              <small>{group.entries.length}</small>
            </button>
            {isOpen && (
              <div className="dt-agent-list">
                {group.entries.map(({ item: m, persona }) => {
                  const label = agentLabel(m)
                  const model = m.agentModel || ''
                  return (
                    <Row leading={agentAvatar(m, persona, group.same)} character={persona.character} key={m.id}
                      label={label} title={[label, m.agentInstanceId, model].filter(Boolean).join(' · ')}
                      onClick={e => open(e.currentTarget, m)}>
                      {model && <small>{model}</small>}
                      {m.status === 'running'
                        ? <span className="dt-agent-dot" aria-hidden="true" />
                        : m.status && agentStatusKeys[m.status] && <small>{t(agentStatusKeys[m.status])}</small>}
                    </Row>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
    </section>
  )
})

function Repositories({ items, canPin, go, request, execute, busy, open, fail, subscribeRepoSeq }: {
  readonly items: readonly DetailsRepository[]
  readonly canPin?: boolean
  readonly go: (next: DetailsModal) => void
  readonly request: DetailsRequestFn
  readonly execute: (input: DetailsRequestInput) => void | Promise<void>
  readonly busy: boolean
  readonly open: (url: string, e?: Pick<MouseEvent, 'metaKey' | 'ctrlKey' | 'button'>) => void
  readonly fail: (message: string) => void
  readonly subscribeRepoSeq: (fn: () => void) => () => void
}) {
  useLocale()
  const [expanded, select] = useState('')
  const [more, show] = useState(false)
  const [current, update] = useState<DetailsResponse | null>(null)
  const state = useRef({ expanded: '', seq: 0, alive: false, request, fail })
  state.current.request = request
  state.current.fail = fail

  function loadRepo(name: string) {
    const id = ++state.current.seq
    if (!name) return
    state.current.request({ action: 'info', repository: name }).then(
      data => { if (state.current.alive && state.current.seq === id) update(data) },
      err => { if (state.current.alive && state.current.seq === id && !isStaleError(err)) state.current.fail(errorMessage(err)) },
    )
  }

  const lifeRef = useCallback((el: HTMLElement | null) => {
    if (!el) return
    state.current.alive = true
    const unsub = subscribeRepoSeq(() => {
      if (state.current.expanded) loadRepo(state.current.expanded)
    })
    return () => {
      state.current.alive = false
      state.current.seq++
      unsub()
    }
  }, [subscribeRepoSeq])

  const visible = items.filter(r => r.dirty || r.pinned || r.name === expanded || more)
  const git = current?.git
  return (
    <section ref={lifeRef} className="dt-repositories">
      <h4>{t('details.repositories')}</h4>
      {visible.map(item => (
        <React.Fragment key={item.name}>
          <Row icon={item.name === expanded ? ChevronDown : ChevronRight} label={item.name} title={item.branch}
            onClick={() => {
              const next = item.name === expanded ? '' : item.name
              state.current.expanded = next
              update(null)
              select(next)
              if (next) loadRepo(next)
              else state.current.seq++
            }}
            extra={canPin && (
              <button title={item.pinned ? t('details.unpinRepo') : t('details.pinRepo')}
                onClick={() => execute({ action: 'pin', repository: item.name, pinned: !item.pinned })}>
                {item.pinned ? <PinOff /> : <Pin />}
              </button>
            )}>
            <small>{item.dirty > 0 ? t('details.dirtyCount', { count: item.dirty }) : item.branch}</small>
          </Row>
          {item.name === expanded && git && (
            <div className="dt-repo-actions">
              <Row icon={FileDiff} label={git.branch || 'HEAD'} title={t('details.compareWith', { base: git.compare })}
                onClick={() => go({ type: 'changes', git, repository: item.name, cwd: current?.cwd })}>
                <Counts item={git} />
              </Row>
              {gitOptions(git).map(op => (
                <Row key={op} icon={actions[op][1]} label={actions[op][0]} disabled={busy}
                  onClick={() => go({ type: 'git', op, git, repository: item.name, cwd: current?.cwd })} />
              ))}
              {git.pr && <Row icon={GitPullRequest} label={git.pr.title} onClick={e => open(git.pr!.url, e)} />}
            </div>
          )}
        </React.Fragment>
      ))}
      {(items.length > visible.length || more) && (
        <button className="dt-more" onClick={() => show(!more)}>
          {more ? t('details.collapse') : t('details.otherRepositories')}
        </button>
      )}
    </section>
  )
}

interface PollScope {
  active: boolean
  hasTimer: boolean
  timer: ReturnType<typeof setTimeout> | null
  cancel(): void
}

interface ControllerSnapshot {
  readonly view: DetailsView
  readonly keys: SessionKeys
  readonly prefs: DetailsPrefs
  readonly agents: readonly DetailsAgentItem[]
  readonly settings: DetailsSettings
  readonly layout: CardLayout
  readonly popup: boolean
  readonly menu: DetailsMenu | null
  readonly modal: DetailsModal | null
  readonly error: string
  readonly busy: boolean
  readonly info: ReturnType<DetailsCache['readInfo']>
  readonly runtime: ReturnType<DetailsCache['readRuntime']>
  readonly version: number
}

function createScope(): PollScope {
  const scope: PollScope = {
    active: true,
    hasTimer: false,
    timer: null,
    cancel() {
      scope.active = false
      if (scope.timer !== null) {
        clearTimeout(scope.timer)
        scope.timer = null
      }
    },
  }
  return scope
}

function createDetailsController(
  workspace: DetailsWorkspace,
  branches: DetailsBranches,
  timeline: DetailsTimeline,
  button: HTMLElement,
  cache: DetailsCache,
) {
  let view: DetailsView = {}
  let keys: SessionKeys | null = null
  let prefs: DetailsPrefs | null = null
  let agents: readonly DetailsAgentItem[] = []
  let settings: DetailsSettings = {}
  let layout: CardLayout = measureBox(get('conversation'))
  let popup = false
  let menu: DetailsMenu | null = null
  let modal: DetailsModal | null = null
  let error = ''
  const busyKeys = new Set<string>()
  let forceTick = 0
  let version = 0
  let lastRepoSeq = -1
  let mounted = false
  let conversation: HTMLElement | null = null
  let cardEl: HTMLElement | null = null
  let observer: ResizeObserver | null = null
  let unsubCache: (() => void) | null = null
  let infoScope: PollScope | null = null
  let runtimeScope: PollScope | null = null
  let infoDeps: readonly unknown[] | null = null
  let runtimeDeps: readonly unknown[] | null = null
  let snapshot: ControllerSnapshot | null = null
  const listeners = new Set<() => void>()
  const repoListeners = new Set<() => void>()

  const isVisible = (): boolean => {
    if (!keys || !view.thread) return false
    return layout.inline ? !settings[view.thread.id] : popup
  }
  const isActive = (): boolean => !!keys && !keys.terminalOnly && (isVisible() || !!modal)

  const syncRepoSeq = () => {
    const nextSeq = cache.readRepoSeq(keys)
    if (lastRepoSeq !== -1 && nextSeq !== lastRepoSeq) {
      lastRepoSeq = nextSeq
      for (const fn of repoListeners) fn()
    } else if (lastRepoSeq === -1) {
      lastRepoSeq = nextSeq
    }
  }

  const buildSnapshot = (): ControllerSnapshot | null => {
    if (!keys || !prefs) return null
    return {
      view,
      keys,
      prefs,
      agents,
      settings,
      layout,
      popup,
      menu,
      modal,
      error,
      busy: busyKeys.has(keys.sessionKey),
      info: cache.readInfo(keys),
      runtime: cache.readRuntime(keys),
      version: ++version,
    }
  }

  const emit = () => {
    syncRepoSeq()
    snapshot = buildSnapshot()
    for (const fn of listeners) fn()
  }

  const request = (input: DetailsRequestInput, target?: SessionKeys | null): Promise<DetailsResponse> => {
    const dest = target ?? keys
    const c = workspace.view().thread
    if (!mounted || !dest || c?.projectId !== dest.projectId || c?.id !== dest.threadId ||
      (c?.workspaceId || '') !== dest.workspaceId || !!(c?.worktreeUnavailable || c?.worktreeCleaned) !== dest.terminalOnly) {
      const err: StaleError = new Error(t('details.threadSwitched'))
      err.stale = true
      return Promise.reject(err)
    }
    return workspace.details(input)
  }

  const setError = (next: string) => {
    if (error === next) return
    error = next
    emit()
  }
  const setPopup = (next: boolean) => {
    if (popup === next) return
    popup = next
    reconcilePolling()
    emit()
  }
  const setMenu = (next: DetailsMenu | null) => {
    if (menu === next) return
    menu = next
    emit()
  }
  const setModal = (next: DetailsModal | null) => {
    if (modal === next) return
    modal = next
    reconcilePolling()
    emit()
  }
  const bumpForceTick = () => {
    forceTick++
    reconcilePolling()
    emit()
  }
  const forceRefresh = (opts?: { info?: boolean; runtime?: boolean; scripts?: boolean }) => {
    if (!keys) return
    cache.forceRefresh(keys, opts)
    bumpForceTick()
  }
  const setBusy = (sessionKey: string, on: boolean) => {
    if (busyKeys.has(sessionKey) === on) return
    if (on) busyKeys.add(sessionKey)
    else busyKeys.delete(sessionKey)
    if (mounted && keys?.sessionKey === sessionKey) emit()
  }

  function save(key: string, value: unknown) {
    if (!prefs) return
    const targetKey = keys?.sessionKey
    prefs.settings = { ...prefs.settings, [key]: value }
    settings = prefs.settings
    reconcilePolling()
    emit()
    native({ action: 'save', key, value }).catch(e => {
      if (mounted && keys?.sessionKey === targetKey) setError(errorMessage(e))
    })
  }

  const dismiss = () => {
    const changed = modal !== null || error !== ''
    modal = null
    error = ''
    reconcilePolling()
    if (changed) emit()
  }
  const go = (next: DetailsModal) => {
    menu = null
    error = ''
    modal = next
    reconcilePolling()
    emit()
  }
  const toggle = () => {
    if (!view.thread) return
    menu = null
    branches.close()
    if (layout.inline) save(view.thread.id, !settings[view.thread.id])
    else {
      popup = !popup
      reconcilePolling()
      emit()
    }
  }
  const open = (url: string, e?: Pick<MouseEvent, 'metaKey' | 'ctrlKey' | 'button'>) => {
    const targetKey = keys?.sessionKey
    if (e?.metaKey || e?.ctrlKey || e?.button === 1 || !workMessageHandler('workBrowser')) {
      native({ action: 'external', url }).catch(err => {
        if (mounted && keys?.sessionKey === targetKey) setError(errorMessage(err))
      })
    } else {
      setPopup(false)
      openWorkPreview(url)
    }
  }
  const openDirectory = (id: string) => {
    const target = keys
    if (!target) return
    native({ action: 'openEditor', id, cwd: target.cwd }).catch(err => {
      if (mounted && keys?.sessionKey === target.sessionKey) setError(errorMessage(err))
    })
  }
  const editor = (app?: DetailsEditor) => {
    if (!app || !prefs) return
    const preferred = prefs.editors.find(e => e.id === settings.preferred) || prefs.editors[0]
    if (app !== preferred) save('preferred', app.id)
    openDirectory(app.id)
  }
  const openAgent = (trigger: HTMLElement, item: DetailsAgentItem) => {
    timeline.openAgent(trigger, item)
    setPopup(false)
  }
  const menuFor = (type: DetailsMenuType) => (event: Pick<MouseEvent, 'preventDefault' | 'stopPropagation' | 'currentTarget' | 'clientX' | 'clientY'>) => {
    event.preventDefault()
    event.stopPropagation()
    const anchor = event.currentTarget
    if (!(anchor instanceof HTMLElement)) return
    setMenu(menu?.type === type ? null : {
      type,
      anchor,
      ...(type === 'custom' || type === 'directory' ? { x: event.clientX, y: event.clientY } : {}),
    })
  }

  async function execute(input: DetailsRequestInput, keep = false) {
    if (!keys || busyKeys.has(keys.sessionKey)) return
    const target = keys
    const targetModal = modal
    const isCurrent = () => mounted && keys?.sessionKey === target.sessionKey
    menu = null
    error = ''
    busyKeys.add(target.sessionKey)
    emit()
    try {
      const payload = targetModal?.repository ? { ...input, repository: targetModal.repository } : input
      const result = await request(payload, target)
      if (!mounted) return
      if (isCurrent()) {
        if (input.action === 'imports') {
          const imported = result.scripts || []
          go({ type: 'script', imports: imported, script: imported[0] })
        } else if (input.action === 'run') {
          if (result.preview) open(result.preview)
          else if (result.id) {
            const scripts = cache.readInfo(target)?.scripts || []
            go({ type: 'terminal', id: result.id, name: scripts.find(s => s.id === input.id)?.name })
          }
        } else if (!keep) dismiss()
        if (input.action === 'git' && !targetModal?.repository) workspace.loadRefs(true)
      }
    } catch (e) {
      if (isCurrent() && !isStaleError(e)) setError(errorMessage(e))
    } finally {
      setBusy(target.sessionKey, false)
      const prevTick = forceTick
      cache.invalidateAction(target, input.action, !!targetModal?.repository)
      if (input.action !== 'imports' && isCurrent() && forceTick === prevTick) bumpForceTick()
    }
  }

  function startInfoPolling(scopeKeys: SessionKeys, active: boolean) {
    infoScope?.cancel()
    infoScope = null
    if (!mounted || scopeKeys.terminalOnly) return
    if (!active) {
      if (cache.needsShortcuts(scopeKeys) && !cache.getInflight('shortcuts', scopeKeys.projectId)) {
        const tok = cache.begin('shortcuts', scopeKeys, scopeKeys.projectId, true)
        cache.attachInflight(tok, request({ action: 'shortcuts' }, scopeKeys).then(data => {
          const res = cache.finish(tok, data)
          if (mounted && res.scriptsUpdated && keys?.projectId === scopeKeys.projectId) emit()
          return res.scriptsUpdated
        }, () => { cache.fail(tok); return false }))
      }
      return
    }
    const scope = infoScope = createScope()
    const schedule = (ms: number) => {
      if (!scope.active) return
      scope.hasTimer = true
      scope.timer = setTimeout(read, ms)
    }
    async function read() {
      if (!scope.active) return
      if (scope.hasTimer && document.hidden) { schedule(limits.statusIntervalMs); return }
      const waitMs = cache.infoDelay(scopeKeys, limits.statusIntervalMs)
      if (waitMs > 0) { schedule(waitMs); return }
      const pending = cache.getInflight('info', scopeKeys.sessionKey)
      if (pending?.promise) {
        pending.promise.then(ok => {
          schedule(ok ? Math.max(0, cache.infoDelay(scopeKeys, limits.statusIntervalMs)) : limits.statusIntervalMs)
        })
        return
      }
      const tok = cache.begin('info', scopeKeys, scopeKeys.sessionKey, true)
      const p = request({ action: 'info' }, scopeKeys).then(next => {
        const res = cache.finish(tok, next)
        if (mounted && res.applied && (keys?.sessionKey === scopeKeys.sessionKey ||
          (res.gitUpdated && keys?.gitKey === scopeKeys.gitKey) ||
          (res.scriptsUpdated && keys?.projectId === scopeKeys.projectId))) emit()
        return true
      }, e => {
        if (cache.fail(tok) && scope.active && !isStaleError(e)) setError(errorMessage(e))
        return false
      })
      cache.attachInflight(tok, p)
      await p
      schedule(limits.statusIntervalMs)
    }
    const waitMs = cache.infoDelay(scopeKeys, limits.statusIntervalMs)
    if (waitMs > 0) schedule(waitMs)
    else void read()
  }

  function startRuntimePolling(scopeKeys: SessionKeys, active: boolean, activeModal: DetailsModal | null) {
    runtimeScope?.cancel()
    runtimeScope = null
    if (!mounted || !active) return
    const scope = runtimeScope = createScope()
    const modalId = activeModal?.type === 'terminal' ? activeModal.id : ''
    const isTerminal = !!modalId
    const schedule = (ms: number) => {
      if (!scope.active) return
      scope.hasTimer = true
      scope.timer = setTimeout(tick, ms)
    }
    async function tick() {
      if (!scope.active) return
      if (scope.hasTimer && document.hidden) {
        schedule(isTerminal ? limits.terminalIntervalMs : limits.statusIntervalMs)
        return
      }
      const waitMs = isTerminal ? 0 : cache.runtimeDelay(scopeKeys, limits.statusIntervalMs)
      if (waitMs > 0) { schedule(waitMs); return }
      const logOnly = Date.now() - cache.lastScanAt(scopeKeys) < limits.statusIntervalMs
      if (!isTerminal && !logOnly) {
        const pending = cache.getInflight('runtime', scopeKeys.sessionKey)
        if (pending?.promise) {
          pending.promise.then(ok => {
            schedule(ok ? Math.max(0, cache.runtimeDelay(scopeKeys, limits.statusIntervalMs)) : limits.statusIntervalMs)
          })
          return
        }
      }
      const tok = cache.begin('runtime', scopeKeys, isTerminal ? '' : scopeKeys.sessionKey, !isTerminal)
      const p = request({ action: 'runtime', id: modalId, logOnly }, scopeKeys).then(next => {
        const res = cache.finish(tok, next, { logOnly })
        if (mounted && res.applied && keys?.sessionKey === scopeKeys.sessionKey) emit()
        return true
      }, e => {
        if (cache.fail(tok) && scope.active && !isStaleError(e)) setError(errorMessage(e))
        return false
      })
      if (!isTerminal) cache.attachInflight(tok, p)
      await p
      schedule(isTerminal ? limits.terminalIntervalMs : limits.statusIntervalMs)
    }
    const waitMs = isTerminal ? 0 : cache.runtimeDelay(scopeKeys, limits.statusIntervalMs)
    if (waitMs > 0) schedule(waitMs)
    else void tick()
  }

  function reconcilePolling() {
    if (!mounted || !keys) return
    const active = isActive()
    const nextInfoDeps = [
      keys.sessionKey, keys.gitKey, keys.projectId, active, keys.terminalOnly,
      forceTick, view.state?.panelRevision, view.git?.currentBranch, view.thread?.status, view.thread?.turnId,
    ]
    if (!sameDeps(infoDeps, nextInfoDeps)) {
      infoDeps = nextInfoDeps
      startInfoPolling(keys, active)
    }
    const nextRuntimeDeps = [
      keys.sessionKey, active, modal?.type === 'terminal' ? modal.id : '', modal?.type ?? '',
      forceTick, view.state?.panelRevision, view.thread?.status, view.thread?.turnId,
    ]
    if (!sameDeps(runtimeDeps, nextRuntimeDeps)) {
      runtimeDeps = nextRuntimeDeps
      startRuntimePolling(keys, active, modal)
    }
  }

  const measure = () => {
    const next = measureBox(conversation)
    if (layout.inline === next.inline && layout.inset === next.inset) return
    const inlineChanged = layout.inline !== next.inline
    layout = next
    if (inlineChanged) {
      popup = false
      menu = null
      reconcilePolling()
    }
    emit()
  }
  const onVisibility = () => {
    if (!document.hidden && isActive()) forceRefresh({ info: true, runtime: true, scripts: true })
  }
  const onCustomMenu = (e: Event) => menuFor('custom')(e as MouseEvent)
  const onOutside = (e: PointerEvent) => {
    const target = e.target
    if (!(target instanceof Node)) return
    if (target instanceof Element && target.closest('.dt-menu,.dt-dialog,#workspaceMenu,#branchMenu')) return
    let changed = false
    if (menu && !menu.anchor.contains(target)) { menu = null; changed = true }
    if (popup && !button.contains(target) && !cardEl?.contains(target)) { popup = false; changed = true }
    if (changed) {
      reconcilePolling()
      emit()
    }
  }
  const onKey = (e: KeyboardEvent) => {
    if (document.querySelector('dialog:modal') || e.isComposing || e.repeat || e.defaultPrevented || !keys || !prefs) return
    const chord = keyChord(e)
    if (chord === 'cmd+shift+b') toggle()
    else if (chord === 'cmd+o' && !keys.terminalOnly) {
      editor(prefs.editors.find(app => app.id === settings.preferred) || prefs.editors[0])
    } else if (e.key === 'Escape' && (menu || popup) && get('branchMenu')?.hidden && get('workspaceMenu')?.hidden) {
      if (menu) { menu.anchor.focus(); setMenu(null) }
      else setPopup(false)
    } else {
      const script = cache.readInfo(keys)?.scripts.find(s => s.shortcut === chord)
      if (!script) return
      void execute({ action: 'run', id: script.id })
    }
    e.preventDefault()
    e.stopPropagation()
  }

  function update(nextView: DetailsView, nextKeys: SessionKeys, nextPrefs: DetailsPrefs, nextAgents: readonly DetailsAgentItem[]) {
    const switched = keys?.sessionKey !== nextKeys.sessionKey
    view = nextView
    keys = nextKeys
    prefs = nextPrefs
    agents = nextAgents
    settings = nextPrefs.settings
    if (switched) {
      popup = false
      menu = null
      modal = null
      error = ''
      lastRepoSeq = cache.readRepoSeq(nextKeys)
    }
    if (mounted) {
      reconcilePolling()
      emit()
    } else {
      snapshot = buildSnapshot()
    }
  }

  function mount() {
    if (mounted) return
    mounted = true
    conversation = get('conversation')
    layout = measureBox(conversation)
    if (conversation && typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(measure)
      observer.observe(conversation)
    }
    document.addEventListener('visibilitychange', onVisibility)
    button.addEventListener('click', toggle)
    button.addEventListener('contextmenu', onCustomMenu)
    document.addEventListener('pointerdown', onOutside, true)
    document.addEventListener('keydown', onKey, true)
    unsubCache = cache.subscribe(ev => {
      if (ev?.type !== 'invalidate' || !keys) return
      if (ev.sessionKey === keys.sessionKey || (ev.gitKey && ev.gitKey === keys.gitKey) ||
        (ev.projectId === keys.projectId && !ev.gitKey)) bumpForceTick()
    })
    reconcilePolling()
    emit()
  }

  function unmount() {
    if (!mounted) return
    mounted = false
    infoScope?.cancel()
    runtimeScope?.cancel()
    infoScope = runtimeScope = null
    infoDeps = runtimeDeps = null
    observer?.disconnect()
    observer = null
    unsubCache?.()
    unsubCache = null
    document.removeEventListener('visibilitychange', onVisibility)
    button.removeEventListener('click', toggle)
    button.removeEventListener('contextmenu', onCustomMenu)
    document.removeEventListener('pointerdown', onOutside, true)
    document.removeEventListener('keydown', onKey, true)
    conversation?.style.removeProperty('--details-inset')
    conversation = null
    cardEl = null
    popup = false
    menu = null
    modal = null
    error = ''
    lastRepoSeq = -1
  }

  return {
    update,
    mount,
    unmount,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    subscribeRepoSeq: (fn: () => void) => { repoListeners.add(fn); return () => { repoListeners.delete(fn) } },
    getSnapshot: () => snapshot,
    setCardEl: (el: HTMLElement | null) => { cardEl = el },
    button,
    branches,
    workspace,
    request,
    save,
    dismiss,
    go,
    open,
    openDirectory,
    editor,
    openAgent,
    menuFor,
    execute,
    forceRefresh,
    setError,
    setPopup,
    setMenu,
  }
}

type DetailsController = ReturnType<typeof createDetailsController>

const STATUS_GIT_OPS: ReadonlySet<string> = new Set(['clean', 'conflict', 'diverged', 'detached'])
const isGitActionOp = (op: string): op is GitActionOp => !STATUS_GIT_OPS.has(op)

function ThreadDetails({ controller }: { readonly controller: DetailsController }) {
  useLocale()
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  if (!snap || !snap.view.thread || !snap.view.project || !snap.view.state) return null
  return <ThreadDetailsView controller={controller} snap={snap} />
}

function ThreadDetailsView({ controller, snap }: {
  readonly controller: DetailsController
  readonly snap: ControllerSnapshot
}) {
  const { view, keys, prefs, agents, settings, layout, popup, menu, modal, error, busy, info, runtime } = snap
  const thread = view.thread!
  const project = view.project!
  const state = view.state!
  const { sessionKey, cwd, terminalOnly } = keys
  const { button, branches, workspace } = controller
  const closed = Boolean(settings[thread.id])
  const visible = layout.inline ? !closed : popup
  const hidden = settings.hidden || defaults
  const has = (key: DetailsOptionKey) => (!terminalOnly || key === 'terminal') && !hidden.includes(key)
  const { editors } = prefs
  const preferred = editors.find(e => e.id === settings.preferred) || editors[0]
  const terminal = editors.find(e => e.terminal || e.id === 'com.apple.Terminal')
  const showEditor = has('openIn') && !!preferred
  const showTerminal = has('terminal') && !!terminal && !(showEditor && preferred === terminal)
  const git = info?.git
  const scripts = info?.scripts || []
  const mainScript = scripts[0]
  const jobs = runtime.jobs
  const base = thread.envMode === 'worktree' && !thread.worktreePath
  const changes = !!git?.repo && has('changes')
  const root = useRef<HTMLElement | null>(null)
  const cardRef = useCallback((el: HTMLElement | null) => {
    root.current = el
    controller.setCardEl(el)
  }, [controller])
  const densityKey = visible && layout.inline ? JSON.stringify([
    hidden, info?.cwd, git?.repo, git?.branch, git?.dirty, git?.pr?.number, info?.repositories?.length,
    scripts.length, jobs.filter(j => !j.finished).length, runtime.servers.length, agents.length,
    thread.contextUsage?.used, thread.contextUsage?.size, info?.usage?.total, info?.usage?.primary, info?.gitError, error,
  ]) : ''
  useLayoutEffect(() => {
    button.setAttribute('aria-expanded', String(visible))
    get('conversation')?.style.setProperty('--details-inset', (layout.inline && visible ? layout.inset : 0) + 'px')
    const card = root.current
    if (!card) return
    card.dataset.density = 'full'
    if (layout.inline && card.scrollHeight > card.clientHeight + 1) {
      card.dataset.density = 'compact'
      if (card.scrollHeight > card.clientHeight + 1) card.dataset.density = 'essential'
    }
  }, [button, visible, layout.inline, layout.inset, densityKey])

  const extra = (type: DetailsMenuType, label: string) => (
    <button title={label} aria-label={label} aria-expanded={menu?.type === type} onClick={controller.menuFor(type)}>
      <ChevronDown />
    </button>
  )
  const choices = useMemo(() => (git ? gitOptions(git) : []), [git])
  const gitAction = (op: GitActionOp) => {
    if (git) controller.go({ type: 'git', op, git })
  }
  const quick = git ? actions[git.quick] : undefined
  const quickOp = git && isGitActionOp(git.quick) ? git.quick : null
  const usage = info?.usage
  const meter = useMemo(() => contextMeter(thread.contextUsage), [thread.contextUsage?.used, thread.contextUsage?.size])
  const run = (s: { readonly id?: string }) => controller.execute({ action: 'run', id: s.id })
  const canBranch = !!git?.repo && !isControlDisabled('branchPicker') && !get('branchToolbar')?.hidden
  const nested = (info?.repositories?.length ?? 0) > 0 && has('gitActions')
  const showGit = !!git && (git.repo || !nested) && ((git.repo && has('branch')) || changes || has('gitActions'))
  const activeJobs = jobs.filter(j => !j.finished)
  const requestForModal: DetailsRequestFn = input => controller.request(
    modal?.repository ? { ...input, repository: modal.repository } : input,
    keys,
  )
  return <>
    {visible && (
      <aside aria-label={t('details.panel')} ref={cardRef} onContextMenu={controller.menuFor('custom')}
        className={'dt-card ' + (layout.inline ? 'inline' : 'popover')}>
        {(has('environment') || showEditor || showTerminal || has('scripts')) && (
          <section>
            {has('environment') && (
              <div className="dt-environment" onContextMenu={controller.menuFor('directory')}>
                <Row icon={Laptop} label={state.deviceName || t('details.localDevice')} title={cwd}
                  disabled={isControlDisabled('workspacePicker') || !!get('branchToolbar')?.hidden}
                  onClick={e => branches.openWorkspace(e.currentTarget)}
                  extra={<button title={(prefs.folderLabel || fileManagerLabel()) + ' ' + cwd}
                    onClick={() => controller.openDirectory(prefs.folderId || 'com.apple.finder')}>
                    {thread.worktreePath && !project.scratch ? <FolderGit2 /> : <Folder />}
                  </button>} />
              </div>
            )}
            {showEditor && preferred && (
              <div className="dt-open">
                <Row editor={preferred}
                  label={preferred === terminal ? t('details.openInTerminal') : t('details.openInEditor', { editor: preferred.label })}
                  title={preferred === terminal ? cwd : t('details.openWorkdir', { key: shortcutLabel('⌘O') })}
                  onClick={() => controller.editor(preferred)} extra={extra('editors', t('details.chooseEditor'))} />
              </div>
            )}
            {showTerminal && terminal && (
              <Row icon={Terminal} label={t('details.openInTerminal')} title={cwd}
                hint={terminalOnly ? t('details.projectRoot') : null} onClick={() => controller.openDirectory(terminal.id)} />
            )}
            {has('scripts') && (mainScript ? (
              <Row icon={scriptIcons[mainScript.icon] ?? Play} label={mainScript.name} title={mainScript.command}
                disabled={busy} onClick={() => run(mainScript)} extra={extra('scripts', t('details.manageScripts'))} />
            ) : (
              <Row icon={Plus} label={t('details.addScript')} onClick={() => controller.go({ type: 'script' })}
                extra={<button className="dt-import" title={t('details.importT3')}
                  onClick={() => controller.execute({ action: 'imports' })}><FileDown /></button>} />
            ))}
          </section>
        )}
        {showGit && git && (
          <section>
            {git.repo && has('branch') && (
              <Row icon={GitBranch} label={base ? get('branchLabel')?.textContent : git.branch || 'HEAD'}
                title={canBranch ? t('details.switchBranchTitle', { key: shortcutLabel('⌘⇧G') }) : t('details.currentBranch')}
                disabled={!canBranch} onClick={e => branches.openBranch(e.currentTarget)}>
                {(!!git.ahead || !!git.behind) && (
                  <small>{[git.ahead ? '↑' + git.ahead : '', git.behind ? '↓' + git.behind : ''].join(' ')}</small>
                )}
                <ChevronDown />
              </Row>
            )}
            {has('gitActions') && quick && (
              <Row label={quick[0]} icon={quick[1]}
                disabled={busy || base || !quickOp || !choices.includes(quickOp)}
                onClick={() => { if (quickOp) gitAction(quickOp) }}
                extra={!base && extra('git', t('details.moreGit'))} />
            )}
            {changes && (
              <Row icon={FileDiff}
                label={<>{t('details.changes')} <small>{git.compare === 'HEAD' ? t('details.workingTree') : t('details.compareWith', { base: git.compare })}</small></>}
                title={t('details.changesTooltip', { count: git.count, base: git.compare }) + (git.partial ? t('details.changesPartial') : '')}
                onClick={() => controller.go({ type: 'changes', git })}>
                <Counts item={git} />
              </Row>
            )}
            {git.pr && has('branch') && (
              <Row icon={GitPullRequest} label={'#' + git.pr.number + ' ' + git.pr.title}
                onClick={e => controller.open(git.pr!.url, e)}><ExternalLink /></Row>
            )}
          </section>
        )}
        {nested && info?.repositories && (
          <Repositories key={'r:' + sessionKey} items={info.repositories} canPin={view.persisted}
            go={controller.go} request={input => controller.request(input, keys)} execute={controller.execute}
            busy={busy} open={controller.open} fail={controller.setError} subscribeRepoSeq={controller.subscribeRepoSeq} />
        )}
        {has('scripts') && activeJobs.length > 0 && (
          <section>
            {activeJobs.map(job => (
              <Row key={job.id} icon={Terminal} label={job.name}
                onClick={() => controller.go({ type: 'terminal', id: job.id, name: job.name })}
                extra={<button title={t('details.stopScript')}
                  onClick={() => controller.execute({ action: 'stopJob', id: job.id })}><Square /></button>} />
            ))}
          </section>
        )}
        {has('servers') && runtime.servers.length > 0 && (
          <Servers key={'s:' + sessionKey} items={runtime.servers} open={controller.open} execute={controller.execute} />
        )}
        {has('agents') && agents.length > 0 && (
          <Agents key={'a:' + sessionKey} items={agents} open={controller.openAgent} />
        )}
        {(usage || meter) && (
          <section className="dt-stats">
            {has('context') && meter && (
              <div className="dt-context" title={meter.title} data-tone={meter.tone}>
                <ChartPie size={16} />{t('details.context')}
                {meter.percent != null ? <><span><i style={{ width: meter.percent + '%' }} /></span>{meter.percent}%</> : meter.label}
              </div>
            )}
            {has('usage') && usage?.total != null && (
              <Row icon={Gauge} label={t('details.usage')} disabled><small>{usage.total.toLocaleString() + ' tokens'}</small></Row>
            )}
            {has('usage') && usage?.primary != null && (
              <Row icon={Gauge} label={t('details.quotaUsed')} disabled>
                <small>{[usage.primary, usage.secondary].filter(n => n != null).map(n => n + '%').join(' · ')}</small>
              </Row>
            )}
          </section>
        )}
        {!terminalOnly && !info?.cwd && !error && <p className="dt-muted">{t('details.loadingProject')}</p>}
        {info?.gitError && (
          <button className="dt-error" title={t('details.reloadGit')} onClick={() => controller.forceRefresh({ info: true, scripts: false })}>
            <RefreshCw />{info.gitError}
          </button>
        )}
        {error && !modal && (
          <button className="dt-error" onClick={() => { controller.setError(''); controller.forceRefresh({ info: true, runtime: true, scripts: true }) }}>
            <RefreshCw />{error}
          </button>
        )}
        {(terminalOnly ? !has('terminal') : allOptions.every(k => !has(k))) && (
          <button className="dt-more" onClick={controller.menuFor('custom')}>{t('details.customize')}</button>
        )}
      </aside>
    )}
    {menu && (
      <Menu menu={menu} dismiss={() => controller.setMenu(null)}>
        {menu.type === 'directory' && (
          <button onClick={() => navigator.clipboard.writeText(cwd).catch(e => controller.setError(errorMessage(e)))}>
            <Copy />{t('details.copyPath')}
          </button>
        )}
        {menu.type === 'custom' && <>
          {(terminalOnly ? (['terminal'] as const) : allOptions).map(k => (
            <button role="menuitemcheckbox" aria-checked={has(k)} key={k}
              onClick={() => controller.save('hidden', has(k) ? [...hidden, k] : hidden.filter(x => x !== k))}>
              {has(k) ? <Check /> : <span className="dt-gap" />}{t(optionKeys[k])}
            </button>
          ))}
          <hr />
          <button onClick={() => { controller.save('hidden', defaults); controller.setMenu(null) }}>{t('details.restoreDefaults')}</button>
        </>}
        {menu.type === 'editors' && editors.map(app => (
          <button key={app.id} onClick={() => controller.editor(app)}>
            {asset(app)}{cut(app.label)}{app.id === preferred?.id && <Check />}
          </button>
        ))}
        {menu.type === 'git' && <>
          {choices.map(op => {
            const [label, Icon] = actions[op]
            return <button key={op} disabled={busy} onClick={() => gitAction(op)}><Icon />{label}</button>
          })}
          <hr />
          <button onClick={() => { workspace.loadRefs(true); controller.forceRefresh({ info: true, scripts: false }) }}>
            <RefreshCw />{t('details.refreshGit')}
          </button>
        </>}
        {menu.type === 'scripts' && <>
          {scripts.map(s => (
            <div className="dt-line" key={s.id}>
              <button title={s.command} onClick={() => run(s)}><Play />{cut(s.name)}<small>{s.shortcut}</small></button>
              <button title={t('details.editScript')} onClick={() => controller.go({ type: 'script', script: s })}><Pencil /></button>
              <button title={t('details.deleteScript')} onClick={() => controller.go({ type: 'delete', script: s })}><Trash2 /></button>
            </div>
          ))}
          <hr />
          <button onClick={() => controller.go({ type: 'script' })}><Plus />{t('details.addScript')}</button>
          <button onClick={() => controller.execute({ action: 'imports' })}><FileDown />{t('details.importT3')}</button>
          {jobs.length > 0 && <hr />}
          {jobs.slice().reverse().map(j => (
            <button key={j.id} onClick={() => controller.go({ type: 'terminal', id: j.id, name: j.name })}>
              <Terminal />{cut(j.name)}
              <small>{j.finished ? t('details.exitCode', { code: j.code ?? '' }) : t('details.running')}</small>
            </button>
          ))}
        </>}
      </Menu>
    )}
    {modal && (
      <DetailsDialog modal={modal} execute={controller.execute} busy={busy} dismiss={controller.dismiss} error={error}
        runtime={runtime} info={modal.cwd && info ? { ...info, cwd: modal.cwd } : modal.cwd ? { cwd: modal.cwd, scripts: [] } : info}
        request={requestForModal} />
    )}
  </>
}

const isDetailsPrefs = (value: unknown): value is DetailsPrefs =>
  Boolean(value && typeof value === 'object' && 'settings' in value && value.settings && typeof value.settings === 'object' &&
    'editors' in value && Array.isArray(value.editors))

export function createThreadDetails(workspace: DetailsWorkspace, branches: DetailsBranches, timeline: DetailsTimeline): DetailsHandle {
  const foundButton = get('toggleDetails')
  const container = get('threadDetails')
  if (!workDetailsPort() || !foundButton || !container) return { sync() {} }
  const button: HTMLElement = foundButton
  const root = createRoot(container)
  const cache = createDetailsCache(limits)
  const controller = createDetailsController(workspace, branches, timeline, button, cache)
  let prefs: DetailsPrefs | null = null
  let loading: Promise<void> | null = null
  let latest: DetailsView = {}
  let scalarSig: string | null = null
  let scalarSigAgent = ''
  let prevMessages: readonly DetailsAgentItem[] | undefined
  let prevAgents: readonly DetailsAgentItem[] = []
  let prevAgentSig = ''
  let mounted = false

  function sync(view: DetailsView) {
    latest = view
    if (!view.state?.details || view.disconnected || !view.project || view.project.unavailable) cache.clear()
    button.hidden = !(view.ready && view.state?.details && view.thread && view.project && !view.project.unavailable &&
      workspacePath(view.project, view.thread) && !get('conversation')?.hidden)
    if (button.hidden) {
      scalarSig = null
      if (mounted) {
        mounted = false
        controller.unmount()
        root.render(null)
      }
      return
    }
    if (!prefs) {
      loading ||= native({ action: 'settings' }).then(value => {
        if (!isDetailsPrefs(value)) { loading = null; button.hidden = true; return }
        prefs = value
        sync(latest)
      }, () => { loading = null; button.hidden = true })
      return
    }
    const thread = view.thread!
    const project = view.project!
    // A removed checkout can retain its old path. Only Terminal falls back
    // to the project root. Never redirect Git actions or scripts there.
    const terminalOnly = !!(thread.worktreeUnavailable || thread.worktreeCleaned)
    const keys = makeSessionKeys(project, thread, terminalOnly ? project.path : thread.worktreePath || project.path, terminalOnly)
    cache.sync(view, keys)
    // Skip scanning streaming message bodies when the messages reference is unchanged.
    if (thread.messages !== prevMessages) {
      prevMessages = thread.messages
      const nextAgents = (thread.messages || []).filter(m => m.role === 'agent')
      const nextSig = agentSig(nextAgents)
      if (nextSig !== prevAgentSig) { prevAgentSig = nextSig; prevAgents = nextAgents }
    }
    const next = JSON.stringify([
      currentLocale(), keys.sessionKey, thread.contextUsage?.used, thread.contextUsage?.size, thread.envMode,
      thread.status, thread.turnId, thread.isDraft, view.persisted, view.state?.panelRevision, view.state?.deviceName,
      view.git?.currentBranch, get('branchLabel')?.textContent, get('branchToolbar')?.hidden,
      isControlDisabled('branchPicker'), isControlDisabled('workspacePicker'),
    ])
    if (mounted && scalarSig === next && prevAgentSig === scalarSigAgent) return
    scalarSig = next
    scalarSigAgent = prevAgentSig
    controller.update(view, keys, prefs, prevAgents)
    if (!mounted) {
      mounted = true
      controller.mount()
      root.render(<ThreadDetails controller={controller} />)
    }
  }
  return { sync }
}
