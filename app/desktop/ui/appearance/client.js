import React from 'react'
import { createRoot } from 'react-dom/client'
import { defaultAvatarLayerCss, sanitizeAvatarManifest } from './algorithms/avatars.js'
import { readSnapshot, resolveTheme, variables } from './algorithms/theme.js'
import { Settings } from './settings.jsx'
import panel from './panel.css'
import controls from './settings.css'

const spec = __APPEARANCE__
const catalog = __APPEARANCE_CATALOG__
const avatarManifest = sanitizeAvatarManifest(__APPEARANCE_AVATARS__)
const system = matchMedia('(prefers-color-scheme: dark)')
const root = document.documentElement
const request = (action, data = {}) => window.webkit.messageHandlers.fishAppearance.postMessage({ action, ...data })
const sheet = css => {
  const style = new CSSStyleSheet()
  style.replaceSync(css)
  return style
}
let saved, builtin, dialog, editor, pane, lastChrome, timer, error = '', stylesApplied = false, themeReady = false
const image = id => {
  const revision = builtin.find(theme => theme.asset === id)?.revision || ''
  return spec.scheme + '://image/' + id + '?v=' + revision
}
function setTop(px) {
  if (Number.isFinite(px)) root.style.setProperty('--fish-top', px + 'px')
}
function paint(state) {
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
      root.style.setProperty(property, value)
    }
  }
  const chrome = state.mode + mode
  if (lastChrome !== chrome) {
    lastChrome = chrome
    request('chrome', { dark: mode === 'dark', system: state.mode === 'system' })
      .then(setTop, () => { lastChrome = null }) // retained, inactive WKWebView
  }
}

function receive(snapshot) {
  setTop(snapshot.top)
  if (timer) return
  const next = readSnapshot(snapshot, catalog, spec)
  saved = next.state
  builtin = next.builtin
  lastChrome = null
  paint(saved)
  render()
}

function render() {
  if (!editor || !saved || !builtin) return
  editor.render(React.createElement(Settings, {
    state: saved, builtin, change, error, request, system, spec, image, dialog, pane,
  }))
}
function flush() {
  if (!timer) return
  clearTimeout(timer)
  timer = null
  const state = saved
  request('save', { state }).catch(e => {
    if (state !== saved) return
    error = e.message || String(e)
    render()
  })
}
function change(state, continuous = false) {
  clearTimeout(timer)
  saved = state
  error = ''
  paint(saved)
  render()
  timer = setTimeout(flush, 150)
  if (!continuous) flush()
}

function applyStyles() {
  if (stylesApplied) return
  stylesApplied = true
  const defaultsCss = defaultAvatarLayerCss(spec.scheme)
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet(defaultsCss ? defaultsCss + '\n' + panel : panel)]
}

function bindDialog(targetDialog, targetPane) {
  if (!targetDialog || !targetPane) return
  if (pane === targetPane || targetPane.dataset.cfAppearanceBound === 'true') return
  dialog = targetDialog
  pane = targetPane
  pane.dataset.cfAppearanceBound = 'true'
  pane.dataset.available = 'true'
  pane.addEventListener('settings-selected', async event => {
    flush()
    if (!editor) {
      const shadow = pane.shadowRoot || pane.attachShadow({ mode: 'open' })
      shadow.adoptedStyleSheets = [sheet(controls)]
      editor = createRoot(shadow)
    }
    render()
    const query = event.detail || ''
    const next = await request('load')
    if (!editor || pane.hidden) return
    receive(next)
    requestAnimationFrame(() => {
      const target = /背景|壁纸|图片|遮罩/.test(query) ? 'background' : /透明|玻璃|模糊|材质/.test(query) ? 'materials' : 'modes'
      if (pane.shadowRoot) pane.scrollTop = pane.shadowRoot.getElementById(target)?.offsetTop || 0
    })
  })
  if (dialog.dataset.cfAppearanceCloseBound !== 'true') {
    dialog.dataset.cfAppearanceCloseBound = 'true'
    dialog.addEventListener('close', () => {
      flush()
      if (editor) request('finish').catch(console.error)
      editor?.unmount()
      editor = null
      dialog.classList.remove('peek')
    })
  }
  dialog.dispatchEvent(new Event('settings-update'))
}

// Appearance never creates its own settings gear, dialog, or hotkey.
// It only delegates its pane into the single host dialog owned by Workbench or
// the unified Companion settings module, coordinating via DOM so WKContentWorld
// isolation and arbitrary script load orders never spawn duplicate entries.
function attach() {
  const workDialog = document.getElementById('workSettings')
  if (workDialog) {
    applyStyles()
    bindDialog(workDialog, workDialog.querySelector('[data-panel=appearance]'))
    return
  }
  if (root.dataset.cfSettingsHost === 'overlay') return
  const companionDialog = document.getElementById('companionSettings')
  if (companionDialog) {
    applyStyles()
    bindDialog(companionDialog, companionDialog.querySelector('[data-panel=appearance]'))
  }
}

const earlyLoad = request('load')

async function startEarly() {
  const snapshot = await earlyLoad
  applyStyles()
  receive(snapshot)
  themeReady = true
  globalThis.fishApplyAppearance = receive
  globalThis.fishSetInset = setTop
  system.addEventListener('change', () => { paint(saved); render() })
}

const domReady = document.readyState === 'loading'
  ? new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }))
  : Promise.resolve()

document.addEventListener('cf-settings-host-ready', () => {
  if (document.readyState !== 'loading') attach()
  else domReady.then(attach)
})

Promise.all([startEarly(), domReady]).then(attach).catch(console.error)
domReady.then(() => { if (!themeReady) attach() })
