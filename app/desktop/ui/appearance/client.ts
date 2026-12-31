import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { defaultAvatarLayerCss, isRecord, sanitizeAvatarManifest } from './algorithms/avatars.ts'
import { readSnapshot, resolveTheme, variables, type AppearanceSpec, type AppearanceState, type ThemeEntry } from './algorithms/theme.ts'
import { Settings } from './settings.tsx'
import panel from './panel.css'
import controls from './settings.css'

declare const __APPEARANCE__: AppearanceSpec
declare const __APPEARANCE_CATALOG__: readonly unknown[]
declare const __APPEARANCE_AVATARS__: unknown

interface AppearanceMessageHandler {
  postMessage(message: Record<string, unknown>): Promise<unknown>
}

declare global {
  var fishApplyAppearance: ((snapshot: unknown) => void) | undefined
  var fishSetInset: ((px: unknown) => void) | undefined
}

function getAppearanceHandler(): AppearanceMessageHandler | null {
  const webkit: unknown = Reflect.get(window, 'webkit')
  if (!webkit || typeof webkit !== 'object') return null
  const handlers: unknown = Reflect.get(webkit, 'messageHandlers')
  if (!handlers || typeof handlers !== 'object') return null
  const handler: unknown = Reflect.get(handlers, 'fishAppearance')
  if (!handler || typeof handler !== 'object') return null
  const post: unknown = Reflect.get(handler, 'postMessage')
  if (typeof post !== 'function') return null
  return { postMessage: message => Promise.resolve(post.call(handler, message)) }
}

const spec = __APPEARANCE__
const catalog = __APPEARANCE_CATALOG__
const avatarManifest = sanitizeAvatarManifest(__APPEARANCE_AVATARS__)
const system = matchMedia('(prefers-color-scheme: dark)')
const root = document.documentElement
const request = (action: string, data: Record<string, unknown> = {}): Promise<unknown> => {
  const handler = getAppearanceHandler()
  if (!handler) return Promise.reject(new Error('外观桥接不可用。'))
  return handler.postMessage({ action, ...data })
}
const sheet = (css: string): CSSStyleSheet => {
  const style = new CSSStyleSheet()
  style.replaceSync(css)
  return style
}

let saved: AppearanceState | undefined
let builtin: ThemeEntry[] | undefined
let dialog: HTMLDialogElement | undefined
let editor: Root | null = null
let pane: HTMLElement | undefined
let lastChrome: string | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let loadSeq = 0
let error = ''
let stylesApplied = false
let themeReady = false

const image = (id: string): string => {
  const revision = builtin?.find(theme => theme.asset === id)?.revision || ''
  return spec.scheme + '://image/' + id + '?v=' + revision
}

function setTop(px: unknown): void {
  if (typeof px === 'number' && Number.isFinite(px)) root.style.setProperty('--fish-top', px + 'px')
}

function paint(state: AppearanceState | undefined): void {
  if (!state || !builtin) return
  const result = resolveTheme(state, builtin, system.matches)
  const { mode, asset } = result
  if (root.dataset.fish !== mode) {
    root.dataset.fish = mode
    document.dispatchEvent(new Event('fish-appearance-change'))
  }
  root.style.colorScheme = mode
  const vars = variables(state, result, asset && image(asset), {
    avatars: avatarManifest,
    scheme: spec.scheme,
    omitDefaultAvatars: true,
  })
  for (const [name, value] of Object.entries(vars)) {
    const property = '--' + name
    if (value == null || value === '') {
      if (root.style.getPropertyValue(property)) root.style.removeProperty(property)
    } else if (root.style.getPropertyValue(property) !== String(value)) {
      root.style.setProperty(property, String(value))
    }
  }
  const chrome = state.mode + mode
  if (lastChrome !== chrome) {
    lastChrome = chrome
    request('chrome', { dark: mode === 'dark', system: state.mode === 'system' })
      .then(setTop, () => { if (lastChrome === chrome) lastChrome = null }) // retained, inactive WKWebView
  }
}

function receive(snapshot: unknown): void {
  if (!isRecord(snapshot)) return
  setTop(snapshot.top)
  if (timer) return
  const next = readSnapshot(snapshot, catalog, spec)
  saved = next.state
  builtin = next.builtin
  lastChrome = null
  paint(saved)
  render()
}

function render(): void {
  if (!editor || !saved || !builtin || !dialog || !pane) return
  editor.render(createElement(Settings, {
    state: saved,
    builtin,
    change,
    error,
    request,
    system,
    spec,
    image,
    dialog,
    pane,
  }))
}

function flush(): void {
  if (!timer) return
  clearTimeout(timer)
  timer = null
  const state = saved
  request('save', { state }).catch((e: unknown) => {
    if (state !== saved) return
    error = e instanceof Error ? e.message : String(e)
    render()
  })
}

function change(state: AppearanceState, continuous = false): void {
  if (timer) clearTimeout(timer)
  saved = state
  error = ''
  paint(saved)
  render()
  timer = setTimeout(flush, 150)
  if (!continuous) flush()
}

function applyStyles(): void {
  if (stylesApplied) return
  stylesApplied = true
  const defaultsCss = defaultAvatarLayerCss(spec.scheme)
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet(defaultsCss ? defaultsCss + '\n' + panel : panel)]
}

function bindDialog(targetDialog: HTMLElement | null, targetPane: HTMLElement | null): void {
  if (!(targetDialog instanceof HTMLDialogElement) || !targetPane) return
  if (pane === targetPane || targetPane.dataset.cfAppearanceBound === 'true') return
  dialog = targetDialog
  pane = targetPane
  pane.dataset.cfAppearanceBound = 'true'
  pane.dataset.available = 'true'
  pane.addEventListener('settings-selected', async (event: Event) => {
    flush()
    const currentPane = pane
    if (!currentPane) return
    if (!editor) {
      const shadow = currentPane.shadowRoot || currentPane.attachShadow({ mode: 'open' })
      shadow.adoptedStyleSheets = [sheet(controls)]
      editor = createRoot(shadow)
    }
    render()
    const detail = event instanceof CustomEvent ? event.detail : ''
    const query = typeof detail === 'string' ? detail : ''
    const seq = ++loadSeq
    const next = await request('load')
    if (!editor || currentPane.hidden || seq !== loadSeq) return
    receive(next)
    requestAnimationFrame(() => {
      const target = /背景|壁纸|图片|遮罩/.test(query) ? 'background' : /透明|玻璃|模糊|材质/.test(query) ? 'materials' : 'modes'
      if (currentPane.shadowRoot) currentPane.scrollTop = currentPane.shadowRoot.getElementById(target)?.offsetTop || 0
    })
  })
  if (dialog.dataset.cfAppearanceCloseBound !== 'true') {
    dialog.dataset.cfAppearanceCloseBound = 'true'
    const currentDialog = dialog
    currentDialog.addEventListener('close', () => {
      loadSeq += 1
      flush()
      if (editor) request('finish').catch(console.error)
      editor?.unmount()
      editor = null
      currentDialog.classList.remove('peek')
    })
  }
  dialog.dispatchEvent(new Event('settings-update'))
}

// Appearance never creates its own settings gear, dialog, or hotkey.
// It only delegates its pane into the single host dialog owned by Workbench or
// the unified Companion settings module, coordinating via DOM so WKContentWorld
// isolation and arbitrary script load orders never spawn duplicate entries.
function attach(): void {
  const workDialog = document.getElementById('workSettings')
  if (workDialog) {
    applyStyles()
    bindDialog(workDialog, workDialog.querySelector<HTMLElement>('[data-panel=appearance]'))
    return
  }
  if (root.dataset.cfSettingsHost === 'overlay') return
  const companionDialog = document.getElementById('companionSettings')
  if (companionDialog) {
    applyStyles()
    bindDialog(companionDialog, companionDialog.querySelector<HTMLElement>('[data-panel=appearance]'))
  }
}

const earlyLoad = request('load')

async function startEarly(): Promise<void> {
  const snapshot = await earlyLoad
  applyStyles()
  receive(snapshot)
  themeReady = true
  globalThis.fishApplyAppearance = receive
  globalThis.fishSetInset = setTop
  system.addEventListener('change', () => { paint(saved); render() })
}

const domReady = document.readyState === 'loading'
  ? new Promise<void>(resolve => document.addEventListener('DOMContentLoaded', () => resolve(), { once: true }))
  : Promise.resolve()

document.addEventListener('cf-settings-host-ready', () => {
  if (document.readyState !== 'loading') attach()
  else domReady.then(attach)
})

Promise.all([startEarly(), domReady]).then(attach).catch(console.error)
domReady.then(() => { if (!themeReady) attach() })
