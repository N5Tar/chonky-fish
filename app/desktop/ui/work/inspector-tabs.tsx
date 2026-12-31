import React, { useLayoutEffect, useRef, useState } from 'react'
import { DndContext, PointerSensor, closestCenter, useSensor, useSensors } from '@dnd-kit/core'
import { restrictToHorizontalAxis, restrictToFirstScrollableAncestor } from '@dnd-kit/modifiers'
import { SortableContext, horizontalListSortingStrategy, useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { ChevronLeft, ChevronRight, Files, Globe, Maximize2, Minimize2, PanelRight, Plus, SquareTerminal, X } from 'lucide-react'
import { FileIcon } from './markdown/file-icon.tsx'
import { Tool, getMessageHandler, nameOf, urlHost } from './inspector-tools.tsx'
import {
  groupSorting,
  isWebTab,
  launcherIndex,
  scrollStep,
  tabRange,
  tabScroll,
  wheelDistance,
  type InspectorTabBase,
  type TabScrollState,
} from './algorithms/inspector-tabs.ts'

export type SurfaceId = 'browser' | 'terminal' | 'files'
type TabMenuChoice = SurfaceId | 'keep' | 'copy' | 'duplicate' | 'selected' | 'close' | 'others' | 'right' | 'all'

export interface InspectorTabLike extends InspectorTabBase {
  readonly key: string
  readonly title?: string
  readonly cwd?: string
  readonly preview?: boolean
  readonly ended?: boolean
}

export interface InspectorTabActions {
  readonly browser?: (() => void) | false
  readonly terminal?: (() => void) | false
  readonly files?: (() => void) | false
}

export interface InspectorTabsState<TTab extends InspectorTabLike = InspectorTabLike> {
  readonly active?: TTab
  readonly tabs: readonly TTab[]
  readonly full?: boolean
  readonly visible?: boolean
}

const surfaces = [
  { id: 'browser', name: '浏览器', key: 'B', Icon: Globe },
  { id: 'terminal', name: '终端', key: 'T', Icon: SquareTerminal },
  { id: 'files', name: '文件', key: 'F', Icon: Files },
] as const
const modifiers = [restrictToHorizontalAxis, restrictToFirstScrollableAncestor]
const blocked = (): Element | null => document.querySelector('dialog:modal,body.show-nav,#modelMenu:not([hidden]),#branchMenu:not([hidden]),#workspaceMenu:not([hidden]),.dt-menu,.sidebar-popup:not([hidden])')
const isSurfaceId = (value: string): value is SurfaceId =>
  value === 'browser' || value === 'terminal' || value === 'files'

export function Launcher({ actions }: { readonly actions: InspectorTabActions }) {
  const available = surfaces.filter(s => actions[s.id] && (s.id !== 'files' || (!actions.browser && !actions.terminal)))
  const [highlight, setHighlight] = useState(-1)
  const ref = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => { ref.current?.focus({ preventScroll: true }) }, [])
  useLayoutEffect(() => {
    function shortcut(e: KeyboardEvent): void {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat || e.isComposing ||
          (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable],[role=textbox]')) || blocked()) return
      const action = available.find(s => e.key.toUpperCase() === s.key || (e.code === 'Key' + s.key && /[^\x00-\x7f]/.test(e.key)))
      const run = action ? actions[action.id] : false
      if (run) { e.preventDefault(); e.stopPropagation(); run() }
    }
    window.addEventListener('keydown', shortcut, true)
    return () => window.removeEventListener('keydown', shortcut, true)
  })
  return <div className="inspector-launcher" tabIndex={0} ref={ref} aria-label="打开面板"
    onKeyDown={e => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.nativeEvent.isComposing) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        e.preventDefault()
        setHighlight(launcherIndex(highlight, available.length, e.key))
      } else if (e.key === 'Enter' && e.target === ref.current && available[highlight]) {
        const run = actions[available[highlight].id]
        if (run) { e.preventDefault(); run() }
      }
    }}>
    <div><h3>打开面板</h3>
      {available.map(({ id, name, key, Icon }, i) => {
        const run = actions[id]
        return <button type="button" key={id} data-surface={id} aria-keyshortcuts={key} data-highlighted={highlight === i}
          onMouseEnter={() => setHighlight(i)} onMouseLeave={() => setHighlight(-1)} onClick={run || undefined}>
          <Icon />{name}<kbd>{key}</kbd>
        </button>
      })}
    </div>
  </div>
}

interface TabProps {
  readonly tab: InspectorTabLike
  readonly active: boolean
  readonly selected: boolean
  readonly list: React.RefObject<HTMLDivElement | null>
  readonly activate: (shift: boolean) => void
  readonly keep: () => void
  readonly menu: (event: React.MouseEvent<HTMLDivElement>) => void
  readonly close: () => void
}

function Tab({ tab, active, selected, list, activate, keep, menu, close }: TabProps) {
  const { listeners, setNodeRef, transform, transition, isDragging, isOver } = useSortable({ id: tab.key })
  const translation = CSS.Translate.toString(transform)
  const group = selected && isDragging ? translation : null
  useLayoutEffect(() => {
    if (!group || !list.current) return
    const strip = list.current
    strip.style.setProperty('--tab-drag', group)
    return () => { strip.style.removeProperty('--tab-drag') }
  }, [group, list])
  const name = tab.path ? nameOf(tab.path) : tab.title || (tab.url ? urlHost(tab.url) : '浏览器')
  const middle = (e: React.MouseEvent<HTMLDivElement>): void => { if (e.button === 1) e.preventDefault() }
  return <div ref={setNodeRef} {...listeners} className="inspector-tab" data-tab-id={tab.key}
    data-active={active} data-range={selected} data-preview={!!tab.preview} data-dragging={isDragging} data-over={isOver || undefined}
    style={{ transform: translation, transition }} title={tab.path || tab.url || tab.cwd || name}
    onMouseDown={middle} onMouseUp={middle} onAuxClick={e => {
      if (e.button === 1) { e.preventDefault(); close() }
    }} onContextMenu={menu}>
    <button className="tab-close" type="button" aria-label={'关闭 ' + name} title={'关闭 ' + name}
      onClick={close}>
      {tab.path ? <FileIcon path={tab.path}/> : tab.tree ? <Files/> : tab.terminal ? <SquareTerminal/> : <Globe/>}
      <X className="tab-x"/>
    </button>
    <button className="tab-title" type="button" aria-pressed={active || selected}
      onClick={e => activate(e.shiftKey)} onDoubleClick={e => { if (tab.preview && !e.shiftKey) keep() }}>
      <span className="truncate" dir="auto">{name}</span>
    </button>
  </div>
}

function useTabScroll(
  viewport: React.RefObject<HTMLDivElement | null>,
  outer: React.RefObject<HTMLDivElement | null>,
  active: InspectorTabLike | undefined,
  order: string,
) {
  const [scroll, setScroll] = useState<TabScrollState>({ overflow: false, left: false, right: false })
  useLayoutEffect(() => {
    const view = viewport.current
    const strip = outer.current
    if (!view || !strip) return
    const measure = (): void => {
      const next = tabScroll(view, strip.clientWidth)
      setScroll(old => old.overflow === next.overflow && old.left === next.left && old.right === next.right ? old : next)
    }
    const wheel = (e: WheelEvent): void => {
      const dx = wheelDistance(e, view.clientWidth)
      if (!dx) return
      const before = view.scrollLeft
      view.scrollLeft += dx
      if (view.scrollLeft !== before) e.preventDefault()
    }
    const resize = new ResizeObserver(measure)
    for (const node of [strip, view, view.firstElementChild]) if (node) resize.observe(node)
    view.addEventListener('scroll', measure, { passive: true })
    view.addEventListener('wheel', wheel, { passive: false })
    measure()
    return () => {
      resize.disconnect()
      view.removeEventListener('scroll', measure)
      view.removeEventListener('wheel', wheel)
    }
  }, [viewport, outer])
  useLayoutEffect(() => {
    viewport.current?.querySelector('[data-active=true]')?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [active, order, scroll.overflow, viewport])
  function step(direction: number): void {
    const view = viewport.current
    if (!view) return
    view.scrollBy({
      left: scrollStep(view.clientWidth, direction),
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    })
  }
  return scroll.overflow && <>
    <Tool label="向左滚动标签页" icon={ChevronLeft} disabled={!scroll.left} onClick={() => step(-1)} />
    <Tool label="向右滚动标签页" icon={ChevronRight} disabled={!scroll.right} onClick={() => step(1)} />
  </>
}

export interface TabsProps<TTab extends InspectorTabLike = InspectorTabLike> {
  readonly state: InspectorTabsState<TTab>
  readonly actions: InspectorTabActions
  readonly select: (tab: TTab) => void
  readonly remove: (targets: TTab[], owner: InspectorTabsState<TTab>) => void
  readonly close: () => void
  readonly toggle: () => void
  readonly duplicate: (tab: TTab) => void
  readonly keep: (tab: TTab) => void
  readonly move: (moving: TTab[], target: TTab) => void
}

export function Tabs<TTab extends InspectorTabLike>({
  state,
  actions,
  select,
  remove,
  close,
  toggle,
  duplicate,
  keep,
  move,
}: TabsProps<TTab>) {
  const { active, tabs, full } = state
  const viewport = useRef<HTMLDivElement | null>(null)
  const outer = useRef<HTMLDivElement | null>(null)
  const add = useRef<HTMLButtonElement | null>(null)
  const [end, setEnd] = useState<TTab | null>(null)
  const selected = active && end ? tabRange(tabs, active, end) : []
  const ids = tabs.map(tab => tab.key)
  const arrows = useTabScroll(viewport, outer, active, ids.join('/'))
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }))
  useLayoutEffect(() => { setEnd(null) }, [active])
  async function removeTabs(targets: TTab[]): Promise<void> {
    const live = targets.filter(t => t.terminal && !t.ended)
    if (live.length) {
      const handler = getMessageHandler('workTerminal')
      const ok = handler
        ? await handler.postMessage({ action: 'confirmClose', count: live.length }).catch(() => false)
        : false
      if (!ok || !viewport.current || !state.visible) return
    }
    setEnd(null)
    remove(targets, state)
  }
  async function menu(event: React.MouseEvent<HTMLElement>, tab?: TTab): Promise<void> {
    event.preventDefault()
    event.stopPropagation()
    const node = event.currentTarget
    const rect = node.getBoundingClientRect()
    const items: TabMenuChoice[] = []
    const disabled: TabMenuChoice[] = []
    if (tab) {
      if (tab.preview) items.push('keep')
      if (tab.path) items.push('copy')
      if (isWebTab(tab)) items.push('duplicate')
      items.push(selected.includes(tab) ? 'selected' : 'close', 'others', 'right', 'all')
      if (tabs.length < 2) disabled.push('others')
      if (tab === tabs.at(-1)) disabled.push('right')
    } else {
      for (const s of surfaces) if (actions[s.id]) items.push(s.id)
    }
    const position = tab ? { x: event.clientX, y: event.clientY } : { x: rect.left, y: rect.bottom + 5 }
    const handler = getMessageHandler('workTabMenu')
    if (!handler) return
    const choice = await handler.postMessage({
      action: 'menu', items, disabled, path: tab?.path || '', ...position,
    }).catch(() => '')
    if (!node.isConnected || !state.visible || typeof choice !== 'string') return
    const allowed = items.find(item => item === choice)
    if (!allowed || disabled.includes(allowed)) return
    if (!tab) {
      if (isSurfaceId(allowed)) {
        const run = actions[allowed]
        if (run) run()
      }
      return
    }
    if (!state.tabs.includes(tab)) return
    switch (allowed) {
      case 'keep': return keep(tab)
      case 'duplicate': return duplicate(tab)
      case 'close': return void removeTabs([tab])
      case 'selected': return void removeTabs(selected)
      case 'others': return void removeTabs(tabs.filter(t => t !== tab))
      case 'right': return void removeTabs(tabs.slice(tabs.indexOf(tab) + 1))
      case 'all': return void removeTabs([...tabs])
    }
  }
  useLayoutEffect(() => {
    const keydown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.shiftKey || blocked()) return
      if (e.key === 'Escape' && selected.length) { e.preventDefault(); setEnd(null); return }
      if (!e.metaKey || e.repeat) return
      if (e.key.toLowerCase() === 't' && add.current) {
        e.preventDefault()
        add.current.scrollIntoView({ inline: 'nearest', block: 'nearest' })
        add.current.click()
      } else if (e.key.toLowerCase() === 'w' && active && e.target instanceof Element && e.target.closest('#inspector')) {
        e.preventDefault()
        void removeTabs(selected.length ? selected : [active])
      }
    }
    document.addEventListener('keydown', keydown, true)
    return () => document.removeEventListener('keydown', keydown, true)
  })
  const hasActions = Boolean(actions.browser || actions.terminal || actions.files)
  return <>
    <div className="tab-strip" ref={outer}>
      <div className="tab-viewport" ref={viewport}>
        <div className="tab-track" role="group" aria-label="侧栏标签页">
          <DndContext sensors={sensors} modifiers={modifiers} collisionDetection={closestCenter}
            onDragStart={({ active: dragged }) => { if (!selected.some(t => t.key === dragged.id)) setEnd(null) }}
            onDragEnd={({ active: dragged, over }) => {
              if (!viewport.current || !over) return
              const from = tabs.find(t => t.key === dragged.id)
              const target = tabs.find(t => t.key === over.id)
              if (from && target && from !== target) move(selected.includes(from) ? selected : [from], target)
            }}>
            <SortableContext items={ids} strategy={groupSorting(selected.length ? tabs.indexOf(selected[0]) : -1, selected.length, horizontalListSortingStrategy)}>
              {tabs.map(tab => <Tab key={tab.key} tab={tab} active={tab === active} selected={selected.includes(tab)}
                list={viewport} activate={shift => {
                  setEnd(shift && active !== tab ? tab : null)
                  if (!shift) select(tab)
                }} menu={e => void menu(e, tab)} close={() => void removeTabs([tab])} keep={() => keep(tab)} />)}
            </SortableContext>
          </DndContext>
          {hasActions && <button type="button" className="tool-icon" title="新建标签页 (⌘T)" aria-label="新建标签页" aria-haspopup="menu"
            data-action="new" ref={add} onClick={e => void menu(e)}><Plus/></button>}
        </div>
      </div>
      {arrows}
    </div>
    <Tool label={full ? '恢复并排' : '展开侧栏'} icon={full ? Minimize2 : Maximize2} data-action="expand" onClick={toggle} />
    <Tool label="关闭侧栏" icon={PanelRight} aria-pressed="true" onClick={close} />
  </>
}
