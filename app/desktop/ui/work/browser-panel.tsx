import React, { useLayoutEffect, useRef, useState } from 'react'
import { ArrowRight, ChevronLeft, ChevronRight, ExternalLink, Globe, RotateCcw, RotateCw, X } from 'lucide-react'
import type { BrowserSlotTab } from './algorithms/browser-slots.ts'
import { browserAddress, type BrowserBounds } from './algorithms/inspector.ts'
import { Tool, InspectorTools, getMessageHandler, message, urlHost } from './inspector-tools.tsx'
import { trackViewport } from './native-viewport.ts'

declare const __WORK_BROWSER_URL__: number

export type BrowserOwner = 'human' | 'agent' | 'unclaimed'

export interface BrowserViewportSetting {
  readonly mode?: string
  readonly width?: number
  readonly height?: number
}

export interface BrowserPrepareTarget {
  readonly threadId: string
  readonly turnId: string
  readonly localPointer?: true
  readonly generation: number
  readonly viewport: BrowserViewportSetting | null
  readonly colorScheme: string
}

export type BrowserBridgeRequest =
  | { readonly action: 'restore' }
  | { readonly action: 'close'; readonly tab: string }
  | { readonly action: 'hide'; readonly tab: string; readonly floating?: boolean }
  | ({
      readonly action: 'show'
      readonly tab: string
      readonly url: string
      readonly owner: BrowserOwner
      readonly floating: boolean
      readonly colorScheme: string
      readonly source: BrowserViewportSetting | null
    } & BrowserBounds)
  | {
      readonly action: 'control'
      readonly tab: string
      readonly owner: BrowserOwner
      readonly release?: boolean
      readonly idle?: boolean
    }
  | {
      readonly action: 'prepare'
      readonly tab: string
      readonly url: string
      readonly navigate: boolean
      readonly source: BrowserViewportSetting | null
      readonly colorScheme: string
      readonly target: BrowserPrepareTarget
      readonly owner: BrowserOwner
    }
  | { readonly action: 'navigate'; readonly tab: string; readonly url: string }
  | { readonly action: 'back' | 'forward' | 'reload' | 'stop'; readonly tab: string }

export interface BrowserTab extends BrowserSlotTab {
  url: string
  key: string
  mounted?: boolean
  mountError?: string
  mountRevision?: number
  slot?: symbol
  viewport?: BrowserViewportSetting
  colorScheme?: string
  human?: boolean
  agent?: string | null
  pinned?: boolean
  dismissed?: boolean
  sleeping?: boolean
  prepared?: boolean
  generation?: number
  loading?: boolean
  canGoBack?: boolean
  canGoForward?: boolean
  error?: string
  title?: string
}

export function postBrowser(body: BrowserBridgeRequest): Promise<unknown> {
  const port = ('floating' in body && body.floating) ||
    body.action === 'control' || body.action === 'prepare' || body.action === 'restore'
    ? 'workAutomation'
    : 'workBrowser'
  const handler = getMessageHandler(port)
  return handler ? handler.postMessage(body) : Promise.reject(new Error('浏览器插件未启用'))
}

export const browserOwner = (tab?: Pick<BrowserTab, 'human' | 'agent'> | null): BrowserOwner =>
  tab?.human ? 'human' : tab?.agent ? 'agent' : 'unclaimed'

// Both presentations own the same native document. Scope cleanup to the
// originating slot so a late React unmount cannot hide the other surface.
export function trackBrowser(
  tab: BrowserTab,
  area: HTMLElement,
  changed: ((error: string) => void) | null,
  floating = false,
): () => void {
  const slot = Symbol()
  tab.slot = slot
  tab.mounted = false
  tab.mountError = ''
  const alternatives = floating
    ? [document.getElementById('changes'), document.getElementById('inspectorBody')].filter(
      (node): node is HTMLElement => node !== null,
    )
    : []
  return trackViewport(area, (bounds: BrowserBounds) => {
    // A fill-mode panel describes the slot, not the desktop page the agent
    // previews. Only an explicit viewport follows the tab across surfaces.
    const source = tab.viewport?.width ? tab.viewport : null
    return postBrowser({
      action: 'show',
      tab: tab.key,
      url: tab.url,
      owner: browserOwner(tab),
      floating,
      colorScheme: tab.colorScheme || 'system',
      ...bounds,
      source,
    })
  }, () => {
    if (tab.slot === slot) tab.mounted = false
    postBrowser({ action: 'hide', tab: tab.key, floating }).catch(() => {})
  }, (error: string) => {
    if (tab.slot !== slot) return
    tab.mounted = !error
    tab.mountError = error
    changed?.(error)
  }, alternatives)
}

export function toggleControl(tab: BrowserTab, update: () => void): void {
  tab.pinned = true
  tab.human = !tab.human
  tab.generation = (tab.generation || 0) + 1
  update()
}

export interface BrowserProps {
  readonly tab: BrowserTab
  readonly update: () => void
  readonly automation?: boolean
}

export function Browser({ tab, update, automation }: BrowserProps) {
  const area = useRef<HTMLDivElement | null>(null)
  const field = useRef<HTMLInputElement | null>(null)
  const [edit, setEdit] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [mountError, setMountError] = useState('')
  const [retry, remount] = useState(0)
  const loaded = !!tab.url
  const command = (
    action: 'back' | 'forward' | 'reload' | 'stop' | 'navigate' | 'control',
    fields?: { readonly url?: string; readonly owner?: BrowserOwner },
  ): void => {
    setError('')
    const request: BrowserBridgeRequest = action === 'navigate'
      ? { action, tab: tab.key, url: fields?.url ?? '' }
      : action === 'control'
        ? { action, tab: tab.key, owner: fields?.owner ?? browserOwner(tab) }
        : { action, tab: tab.key }
    postBrowser(request).catch(e => setError(message(e)))
  }
  useLayoutEffect(() => {
    if (!loaded) { field.current?.focus(); return }
    if (!area.current) return
    return trackBrowser(tab, area.current, setMountError)
  }, [tab.key, loaded, retry, tab.mountRevision, tab.viewport, tab.colorScheme])
  // A takeover or a turn ending must also update a stationary pointer.
  // Keep the actual web view mounted so focus and playback survive.
  useLayoutEffect(() => {
    if (automation && tab.mounted) command('control', { owner: browserOwner(tab) })
  }, [automation, tab.key, tab.agent, tab.human])
  function go(): void {
    const next = browserAddress(edit ?? tab.url)
    if (!next) { setError('请输入有效的 HTTP 或 HTTPS 地址'); return }
    setEdit(null)
    setError('')
    field.current?.blur()
    if (loaded && !tab.mountError) command('navigate', { url: next })
    else {
      tab.url = next
      if (mountError) remount(n => n + 1)
      update()
    }
  }
  const owner = tab.human ? '你正在操作网页' : tab.agent ? tab.agent + ' 正在操作网页' : ''
  const reset = Boolean(tab.viewport?.width || (tab.colorScheme && tab.colorScheme !== 'system'))
  const size = tab.viewport?.width ? tab.viewport.width + ' × ' + tab.viewport.height + ' · ' : ''
  return <>
    <InspectorTools className="web-tools">
      <Tool label="后退" icon={ChevronLeft} disabled={!tab.canGoBack} onClick={() => command('back')} />
      <Tool label="前进" icon={ChevronRight} disabled={!tab.canGoForward} onClick={() => command('forward')} />
      <Tool label={tab.loading ? '停止载入' : '重新载入'} icon={tab.loading ? X : RotateCw}
        disabled={!loaded} onClick={() => command(tab.loading ? 'stop' : 'reload')} />
      <div className="inspector-input web-address" title={[tab.title, tab.url].filter(Boolean).join(' · ')}>
        <input ref={field} type="url" value={edit ?? tab.url} aria-label="网页地址" placeholder="输入网址"
          autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={__WORK_BROWSER_URL__}
          onFocus={e => e.target.select()} onChange={e => setEdit(e.target.value)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') { e.preventDefault(); go() }
            if (e.key === 'Escape') { e.stopPropagation(); setEdit(null); setError(''); field.current?.blur() }
          }} />
        {edit !== null ? <Tool label="前往" icon={ArrowRight} onClick={go} /> : loaded && <>
          <span className="web-host truncate" aria-hidden="true">{urlHost(tab.url)}</span>
        </>}
      </div>
      {(owner || reset) && <div className="browser-control" data-human={!!tab.human}>
        {reset && <Tool label="恢复窗口大小和系统外观" title={size + '恢复窗口大小和系统外观'} icon={RotateCcw} onClick={() => {
          tab.viewport = undefined
          tab.colorScheme = 'system'
          update()
        }} />}
        {tab.agent && !tab.human && <span className="operator">{tab.agent}</span>}
        {owner && <button type="button" className="takeover" title={owner}
          aria-label={owner + (tab.human ? '，交还控制' : '，接管')}
          onClick={() => toggleControl(tab, update)}>{tab.human ? '交还控制' : '接管'}</button>}
      </div>}
      <Tool label="在默认浏览器中打开" disabled={!loaded} icon={ExternalLink} data-external-href={tab.url} />
    </InspectorTools>
    {(error || mountError || tab.error) && <div className="web-error" role="alert">{error || mountError || tab.error}</div>}
    <div className="web-viewport" ref={area}>
      {!loaded && <div className="web-start"><Globe /><strong>浏览器</strong><span>在地址栏输入网址，或点击对话中的链接</span></div>}
    </div>
  </>
}
