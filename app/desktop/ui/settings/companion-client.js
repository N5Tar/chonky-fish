import { DESKTOP, LIMITS, ROUTES } from '../../../../core/contracts/spec.js'
import { companionSettingsRoutes } from '../../modules/companion-settings-routes.js'
import { cuaRoutes } from '../../modules/cua-routes.js'
import { mcpRoutes } from '../../modules/mcp-routes.js'
import { mountCuaPanel, petCuaRequest } from '../cua-panel.js'
import cuaCss from '../cua-panel.css'
import { syncLocale, t } from '../i18n.js'
import { mountMcpPanel, petMcpRequest } from '../mcp-panel.js'
import mcpCss from '../mcp-panel.css'
import {
  mountCompanionFeatures,
  mountCompanionLocaleCard,
  mountCompanionStorage,
  mountCompanionTransfer,
  mountCompanionVoice,
  mountKeepAwakeCard,
} from './companion-panels.js'
import panelsCss from './companion-panels.css'
import storageCss from '../work/storage-settings.css'
import { createSettingsShell } from './shell.js'
import { providerPanel } from '../work/provider-panel.jsx'
import codexIcon from '../work/codex.svg'
import providerCss from '../work/provider-panel.css'
import shellCss from './shell.css'

// Unified settings entry mounted on all Companion pages (even when desktop.appearance
// and work.workspace are disabled).
// - When the native openSettings bridge exists (work.workspace enabled), clicking
//   the gear or pressing ⌘,/Ctrl+, opens the single real #workSettings overlay
//   without navigating away, reloading, or exposing any Workbench bridge.
// - Otherwise (work.workspace disabled or browser preview), it opens the exact
//   same createSettingsShell dialog locally with available Shared + Companion panes.

const NAV_SETTINGS_SECTIONS = new Set(['general', 'companionMcp', 'companionCua'])

function adoptCss(texts) {
  const sheets = texts.map(css => {
    const s = new CSSStyleSheet()
    s.replaceSync(css)
    return s
  })
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, ...sheets]
}

function makeGearIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', 'm9.6 2-.5 2.3-2.4 1.4-2.2-.8L2 9.1l1.8 1.6v2.6L2 14.9l2.5 4.2 2.2-.8 2.4 1.4.5 2.3h4.8l.5-2.3 2.4-1.4 2.2.8 2.5-4.2-1.8-1.6v-2.6L22 9.1l-2.5-4.2-2.2.8-2.4-1.4-.5-2.3Z')
  const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
  circle.setAttribute('cx', '12')
  circle.setAttribute('cy', '12')
  circle.setAttribute('r', '3.5')
  svg.append(path, circle)
  return svg
}

function createHttpApi() {
  return {
    async http(op, input, extra) {
      const route = companionSettingsRoutes[op]
      if (!route) throw new Error('Invalid settings operation')
      const [method, path] = route
      let url = path
      if (op === 'migrationStatus' && input != null) {
        const keys = Object.keys(input)
        if (typeof input !== 'object' || Array.isArray(input) || keys.some(key => key !== 'id')) {
          throw new Error('Invalid migration id')
        }
        if (keys.length) {
          const { id } = input
          if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
            throw new Error('Invalid migration id')
          }
          url = `${path}?id=${id}`
        }
      }
      const headers = {}
      if (extra?.expectedRevision) headers['x-config-revision'] = extra.expectedRevision
      if (method !== 'GET' && method !== 'HEAD') headers['content-type'] = 'application/json'
      const response = await fetch(url, {
        method,
        cache: 'no-store',
        headers,
        ...(method !== 'GET' && method !== 'HEAD' ? { body: JSON.stringify(input ?? {}) } : {}),
      })
      let data = null
      try { data = await response.json() } catch { data = null }
      return { ok: response.ok, status: response.status, data }
    },
    async migrationDownload(exportId) {
      const res = await fetch(`${ROUTES.migrationExport}?id=${encodeURIComponent(exportId)}`, { cache: 'no-store' })
      if (!res.ok) throw new Error('download-failed')
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'chonkyfish.fishpack'
      document.body.append(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    },
    async voiceSynthesize(input, signal) {
      const response = await fetch(ROUTES.voicePreview, {
        method: 'POST',
        cache: 'no-store',
        signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input ?? {}),
      })
      if (!response.ok || !response.body) {
        let data = null
        try { data = await response.json() } catch { data = null }
        return { ok: false, status: response.status, data }
      }
      const reader = response.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      let total = 0
      let errorCode = null
      const parts = []
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        buf += dec.decode(chunk.value, { stream: true })
        let sep
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, sep)
          buf = buf.slice(sep + 2)
          for (const line of block.split('\n')) {
            if (!line.startsWith('data:')) continue
            try {
              const evt = JSON.parse(line.slice(5).trim())
              if (evt.type === 'audio' && evt.data && evt.format?.codec === 'wav') {
                const bin = atob(evt.data)
                total += bin.length
                if (total > LIMITS.voiceWavBytes) return { ok: false, status: 413, error: '试听音频超过大小限制。' }
                const bytes = new Uint8Array(bin.length)
                for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
                parts.push(bytes)
              } else if (evt.type === 'error') {
                errorCode = evt.code || 'TTS_FAILED'
              }
            } catch { /* ignore malformed SSE frame */ }
          }
        }
      }
      if (!parts.length) return { ok: !errorCode, status: response.status, error: errorCode || undefined }
      const merged = new Uint8Array(total)
      let offset = 0
      for (const p of parts) {
        merged.set(p, offset)
        offset += p.length
      }
      let bin = ''
      for (let i = 0; i < merged.length; i += 0x8000) {
        bin += String.fromCharCode(...merged.subarray(i, i + 0x8000))
      }
      return { ok: !errorCode, status: response.status, wavBase64: btoa(bin), error: errorCode || undefined }
    },
    migrationInspectPick() {
      return new Promise(resolve => {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = '.fishpack,.zip'
        input.addEventListener('change', async () => {
          const file = input.files?.[0]
          if (!file) return resolve({ cancelled: true })
          if (file.size > LIMITS.migrationArchiveBytes) {
            return resolve({ ok: false, error: '资料包超过大小限制。' })
          }
          try {
            const res = await fetch(ROUTES.migrationImportInspect, {
              method: 'POST',
              cache: 'no-store',
              headers: { 'content-type': 'application/zip' },
              body: file,
            })
            let data = null
            try { data = await res.json() } catch { data = null }
            resolve({ ok: res.ok, status: res.status, data })
          } catch {
            resolve({ ok: false, error: '上传检查失败。' })
          }
        }, { once: true })
        input.addEventListener('cancel', () => resolve({ cancelled: true }), { once: true })
        input.click()
      })
    },
  }
}

function readMeta(railBottom) {
  const raw = railBottom?.dataset.cfSettingsMeta
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}

function mountEntry() {
  const sidebar = document.querySelector('.cf-window > .cf-sidebar')
  const railBottom = sidebar?.querySelector('.activity-rail > .rail-bottom')
  const toolbar = document.querySelector('.desktop-right')
  if (!sidebar && !toolbar) return null
  let entry = document.querySelector('.companion-preferences')
  if (!entry) {
    entry = document.createElement('button')
    entry.type = 'button'
    entry.className = 'companion-preferences rail-btn'
    entry.setAttribute('aria-label', t('sidebar.settings'))
    entry.title = /Win/i.test(navigator.platform || navigator.userAgent || '')
      ? `${t('sidebar.settings')}（Ctrl+,）`
      : `${t('sidebar.settings')}（⌘,）`
    entry.append(makeGearIcon())
    if (!railBottom) entry.append(document.createTextNode(t('sidebar.settings')))
  }
  const narrow = matchMedia('(max-width: 960px)')
  function place() {
    if (railBottom) railBottom.append(entry)
    else if ((!sidebar || narrow.matches) && toolbar) toolbar.prepend(entry)
    else sidebar.append(entry)
  }
  narrow.addEventListener('change', place)
  place()
  return { entry, railBottom }
}

function start() {
  if (
    globalThis.__cfCompanionSettingsStarted ||
    document.getElementById('workSettings') ||
    document.getElementById('companionSettings') ||
    document.documentElement.dataset.cfSettingsHost
  ) return
  globalThis.__cfCompanionSettingsStarted = true
  const mounted = mountEntry()
  if (!mounted) return
  const { entry, railBottom } = mounted
  const meta = readMeta(railBottom) || {}
  if (meta.locale) syncLocale({ resolvedLocale: meta.locale })
  globalThis.__cfFocusSettingsEntry = () => {
    entry.focus({ preventScroll: true })
    document.dispatchEvent(new Event('cf-models-changed'))
  }

  const isWin = /Win/i.test(navigator.platform || navigator.userAgent || '')
  const macOpen = window.webkit?.messageHandlers?.openSettings
  const winOpen = typeof window.chrome?.webview?.postMessage === 'function' && Boolean(meta.workActive)
  const shortcut = document.querySelector('[data-open-settings]')
  const deepLink = shortcut?.dataset.openSettings
  const useOverlay = Boolean(meta.workActive && (macOpen || winOpen))
  const bindOpeners = openSettings => {
    if (shortcut && deepLink) {
      shortcut.addEventListener('click', () => openSettings(shortcut.dataset.openSettings || deepLink))
      openSettings(deepLink)
    }
    document.addEventListener('click', event => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) return
      const link = event.target?.closest?.('a[data-settings-section]')
      const section = link?.dataset?.settingsSection
      if (!section || !NAV_SETTINGS_SECTIONS.has(section)) return
      event.preventDefault()
      openSettings(section)
    })
  }

  if (useOverlay) {
    entry.hidden = false
    entry.setAttribute('aria-haspopup', 'dialog')
    entry.setAttribute('aria-controls', 'workSettings')
    const openOverlay = section => {
      if (macOpen) macOpen.postMessage(section ? { action: 'open', section } : { action: 'open' })
      else if (winOpen) window.chrome.webview.postMessage({ type: 'settings.open', ...(section ? { section } : {}) })
    }
    entry.addEventListener('click', () => openOverlay())
    bindOpeners(openOverlay)
    document.addEventListener('keydown', event => {
      const primaryMod = isWin ? (event.ctrlKey && !event.metaKey) : (event.metaKey && !event.ctrlKey)
      if (!event.repeat && primaryMod && (event.key === ',' || (event.altKey && event.code === 'KeyA'))) {
        event.preventDefault()
        openOverlay(event.altKey ? 'appearance' : undefined)
      }
    }, true)
    // Suppress standalone appearance dialog creation across WKContentWorld and same-world scripts.
    document.documentElement.dataset.cfSettingsHost = 'overlay'
    globalThis.__cfSettingsHost = { mode: 'overlay' }
    document.dispatchEvent(new CustomEvent('cf-settings-host-ready', { detail: { mode: 'overlay' } }))
    return
  }

  adoptCss([shellCss, panelsCss, storageCss, mcpCss, cuaCss, providerCss])
  const api = createHttpApi()
  const active = meta.active || {}
  const dialog = document.createElement('dialog')
  dialog.id = 'companionSettings'
  entry.setAttribute('aria-haspopup', 'dialog')
  entry.setAttribute('aria-controls', 'companionSettings')

  const general = document.createElement('section')
  general.dataset.panel = 'general'
  general.dataset.available = 'true'
  const localeHost = document.createElement('div')
  const localeCard = mountCompanionLocaleCard(localeHost, api, {
    initialLocale: meta.localePref || 'system',
    onChanged: () => window.location.reload(),
  })
  general.append(localeHost)
  let keepAwake = null
  if (active.preferences) {
    const keepHost = document.createElement('div')
    keepAwake = mountKeepAwakeCard(keepHost, api, { sleepDescription: meta.sleepDescription || '' })
    general.append(keepHost)
  }
  dialog.append(general)

  const appearancePane = document.createElement('section')
  appearancePane.dataset.panel = 'appearance'
  appearancePane.dataset.available = 'false'
  dialog.append(appearancePane)

  let models
  if (active.models) {
    const pane = document.createElement('section')
    pane.dataset.panel = 'providers'
    dialog.append(pane)
    const template = document.createElement('template')
    template.id = 'sidebar-codex'
    const icon = document.createElement('img')
    icon.src = codexIcon
    template.content.append(icon)
    dialog.append(template)
    models = providerPanel(pane, {
      async providers(input) {
        const response = await fetch(ROUTES.desktopModelSettings, { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
        const body = await response.json()
        if (!response.ok) throw new Error(body.message || t('companion.model.switchFailed'))
        if (['connect','remove'].includes(input.op) || ['save','delete','add','refresh'].includes(input.action)) document.dispatchEvent(new Event('cf-models-changed'))
        return body.data
      },
    })
    models.sync(true, { projects: [], providers: {}, standalone: true, providerSettings: true, textGeneration: {} })
  }

  let storageCtrl = null
  if (active.preferences) {
    const storagePane = document.createElement('section')
    storagePane.dataset.panel = 'storage'
    storagePane.dataset.available = 'true'
    storageCtrl = mountCompanionStorage(storagePane, api)
    dialog.append(storagePane)
  }

  const featureKeys = ['proactive', 'diary', 'skills', 'perception', 'memory']
  let featuresCtrl = null
  if (featureKeys.some(key => active[key])) {
    const featuresPane = document.createElement('section')
    featuresPane.dataset.panel = 'companionFeatures'
    featuresPane.dataset.available = 'true'
    featuresCtrl = mountCompanionFeatures(featuresPane, api, { active })
    dialog.append(featuresPane)
  }

  let voiceCtrl = null
  if (active.voice) {
    const voicePane = document.createElement('section')
    voicePane.dataset.panel = 'companionVoice'
    voicePane.dataset.available = 'true'
    voiceCtrl = mountCompanionVoice(voicePane, api)
    dialog.append(voicePane)
  }

  let transferCtrl = null
  if (active.migration) {
    const transferPane = document.createElement('section')
    transferPane.dataset.panel = 'companionTransfer'
    transferPane.dataset.available = 'true'
    transferCtrl = mountCompanionTransfer(transferPane, api)
    dialog.append(transferPane)
  }

  if (active.mcp) {
    const mcpPane = document.createElement('section')
    mcpPane.dataset.panel = 'companionMcp'
    mcpPane.dataset.available = 'true'
    dialog.append(mcpPane)
    mcpPane.addEventListener('settings-selected', mountMcpPanel(mcpPane, petMcpRequest(mcpRoutes)))
  }

  if (active.cua) {
    const cuaPane = document.createElement('section')
    cuaPane.dataset.panel = 'companionCua'
    cuaPane.dataset.available = 'true'
    dialog.append(cuaPane)
    cuaPane.addEventListener('settings-selected', mountCuaPanel(cuaPane, petCuaRequest(cuaRoutes)))
  }

  document.body.append(dialog)
  const shell = createSettingsShell({
    dialog,
    entry,
    beforeOpen() {
      if (active.state) {
        fetch(ROUTES.state, { cache: 'no-store' })
          .then(res => (res.ok ? res.json() : null))
          .then(json => {
            const name = json?.state?.name
            if (typeof name === 'string') shell.setCompanionName(name)
          })
          .catch(() => {})
      }
    },
    onSelect(id, requested) {
      models?.show(id === 'providers', requested)
      if (id === 'storage') storageCtrl?.load()
      else storageCtrl?.hide?.()
      if (id === 'general') { localeCard.load(); keepAwake?.load() }
      else if (id === 'companionFeatures') featuresCtrl?.load()
      else if (id === 'companionVoice') voiceCtrl?.load()
      else if (id === 'companionTransfer') transferCtrl?.load()
    },
  })
  dialog.addEventListener('close', () => { models?.show(false); storageCtrl?.hide?.() })

  bindOpeners(section => shell.open(section))
  document.documentElement.dataset.cfSettingsHost = 'local'
  globalThis.__cfSettingsHost = {
    mode: 'local',
    dialog,
    appearancePane,
    sync() { shell.sync() },
  }
  document.dispatchEvent(new CustomEvent('cf-settings-host-ready', { detail: { mode: 'local' } }))
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true })
else start()
