import { LIMITS, ROUTES } from '../../../../core/contracts/spec.ts'
import { companionSettingsRoutes } from '../../modules/companion-settings-routes.ts'
import { cuaRoutes } from '../../modules/cua-routes.ts'
import { mcpRoutes } from '../../modules/mcp-routes.ts'
import { petCuaRequest } from '../cua-panel.ts'
import cuaCss from '../cua-panel.css'
import { syncLocale, t } from '../i18n.ts'
import { petMcpRequest } from '../mcp-panel.ts'
import mcpCss from '../mcp-panel.css'
import {
  mountCompanionLocaleCard,
  mountCompanionStorage,
  mountKeepAwakeCard,
  mountOwnerAvatarCard,
  type CompanionPanelHandle,
  type CompanionSettingsApi,
  type CompanionStorageHandle,
} from './companion-panels.ts'
import { createCompanionSections } from './companion-sections.ts'
import panelsCss from './companion-panels.css'
import storageCss from '../work/storage-settings.css'
import { createSettingsShell } from './shell.ts'
import { providerPanel, type ProviderPanelHandle } from '../work/provider-panel.tsx'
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

interface SettingsHostRecord {
  readonly mode: 'overlay' | 'local'
  readonly dialog?: HTMLDialogElement
  readonly appearancePane?: HTMLElement
  sync?(): void
}

declare const globalThis: {
  __cfCompanionSettingsStarted?: boolean
  __cfFocusSettingsEntry?: () => void
  __cfSettingsHost?: SettingsHostRecord
}

interface CompanionClientWindow extends Window {
  readonly webkit?: {
    readonly messageHandlers?: {
      readonly openSettings?: { postMessage(message: Record<string, unknown>): unknown }
    }
  }
  readonly chrome?: {
    readonly webview?: {
      postMessage(message: Record<string, unknown>): unknown
    }
  }
}

interface CompanionSettingsMeta {
  readonly workActive?: boolean
  readonly locale?: string
  readonly localePref?: string
  readonly sleepDescription?: string
  readonly active?: Readonly<Record<string, unknown>>
}

const NAV_SETTINGS_SECTIONS = new Set(['general', 'companionMcp', 'companionCua'])
const MODEL_CHANGE_OPS = new Set(['connect', 'remove'])
const MODEL_CHANGE_ACTIONS = new Set(['save', 'delete', 'add', 'refresh'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function adoptCss(texts: readonly string[]): void {
  const sheets = texts.map(css => {
    const s = new CSSStyleSheet()
    s.replaceSync(css)
    return s
  })
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, ...sheets]
}

function makeGearIcon(): SVGSVGElement {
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

function createHttpApi(): CompanionSettingsApi {
  return {
    async http(op: string, input?: unknown, extra?: { readonly expectedRevision?: string }): Promise<unknown> {
      const routes: Readonly<Record<string, readonly string[]>> = companionSettingsRoutes
      const route = Object.hasOwn(routes, op) ? routes[op] : undefined
      if (!route || typeof route[0] !== 'string' || typeof route[1] !== 'string') throw new Error('Invalid settings operation')
      const [method, path] = route
      let url = path
      if (op === 'migrationStatus' && input != null) {
        if (typeof input !== 'object' || Array.isArray(input)) {
          throw new Error('Invalid migration id')
        }
        const keys = Object.keys(input)
        if (keys.some(key => key !== 'id')) {
          throw new Error('Invalid migration id')
        }
        if (keys.length) {
          const id: unknown = 'id' in input ? input.id : undefined
          if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
            throw new Error('Invalid migration id')
          }
          url = `${path}?id=${id}`
        }
      }
      const headers: Record<string, string> = {}
      if (extra?.expectedRevision) headers['x-config-revision'] = extra.expectedRevision
      if (method !== 'GET' && method !== 'HEAD') headers['content-type'] = 'application/json'
      const response = await fetch(url, {
        method,
        cache: 'no-store',
        headers,
        ...(method !== 'GET' && method !== 'HEAD' ? { body: JSON.stringify(input ?? {}) } : {}),
      })
      let data: unknown = null
      try { data = await response.json() } catch { data = null }
      return { ok: response.ok, status: response.status, data }
    },
    async migrationDownload(exportId: string): Promise<void> {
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
    async voiceSynthesize(input: unknown, signal?: AbortSignal): Promise<unknown> {
      const safeCodeRe = /^[A-Z][A-Z0-9_]{1,63}$/
      const safeRequestIdRe = /^[\w-]{1,128}$/
      const base64AudioRe = /^[A-Za-z0-9+/]+={0,2}$/
      const isAbort = (err: unknown): boolean =>
        (err instanceof Error && err.name === 'AbortError')
        || (typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError')
      let response: Response
      try {
        response = await fetch(ROUTES.voicePreview, {
          method: 'POST',
          cache: 'no-store',
          signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input ?? {}),
        })
      } catch (err) {
        if (signal?.aborted || isAbort(err)) throw err
        return { ok: false, status: 0, error: 'TTS_NETWORK_ERROR' }
      }
      const contentType = response.headers?.get?.('content-type') ?? ''
      const notSse = contentType !== '' && !contentType.toLowerCase().includes('text/event-stream')
      if (!response.ok || !response.body || notSse) {
        let data: unknown = null
        try { data = await response.json() } catch { data = null }
        return { ok: false, status: response.status, data }
      }
      const reader = response.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      let total = 0
      let errorCode: string | null = null
      let errorRequestId = ''
      let sawUnsupportedAudio = false
      let sawBadAudio = false
      let overflow = false
      const parts: Uint8Array[] = []
      const processBlock = (block: string): void => {
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue
          try {
            const evt: unknown = JSON.parse(line.slice(5).trim())
            if (typeof evt !== 'object' || evt === null || Array.isArray(evt)) continue
            const type: unknown = 'type' in evt ? evt.type : undefined
            if (type === 'audio' && 'format' in evt) {
              const format: unknown = evt.format
              const codec: unknown = typeof format === 'object' && format !== null && 'codec' in format ? format.codec : undefined
              if (codec !== 'wav') {
                sawUnsupportedAudio = true
                continue
              }
              const trimmed = ('data' in evt && typeof evt.data === 'string') ? evt.data.trim() : ''
              if (!trimmed || trimmed.length % 4 !== 0) {
                sawBadAudio = true
                continue
              }
              const pad = trimmed.endsWith('==') ? 2 : trimmed.endsWith('=') ? 1 : 0
              const decodedBytes = (trimmed.length / 4) * 3 - pad
              if (decodedBytes <= 0) {
                sawBadAudio = true
                continue
              }
              if (total + decodedBytes > LIMITS.voiceWavBytes) {
                overflow = true
                return
              }
              if (!base64AudioRe.test(trimmed)) {
                sawBadAudio = true
                continue
              }
              let bin: string
              try {
                bin = atob(trimmed)
              } catch {
                sawBadAudio = true
                continue
              }
              if (!bin.length) {
                sawBadAudio = true
                continue
              }
              total += bin.length
              if (total > LIMITS.voiceWavBytes) {
                overflow = true
                return
              }
              const bytes = new Uint8Array(bin.length)
              for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
              parts.push(bytes)
            } else if (type === 'error') {
              const rawCode: unknown = 'code' in evt ? evt.code : undefined
              const rawReqId: unknown = 'requestId' in evt ? evt.requestId : undefined
              errorCode = typeof rawCode === 'string' && safeCodeRe.test(rawCode) ? rawCode : 'TTS_FAILED'
              errorRequestId = typeof rawReqId === 'string' && safeRequestIdRe.test(rawReqId) ? rawReqId : ''
            }
          } catch { /* ignore malformed SSE frame */ }
        }
      }
      try {
        while (true) {
          const chunk = await reader.read()
          if (chunk.done) break
          buf = (buf + dec.decode(chunk.value, { stream: true })).replace(/\r\n/g, '\n')
          let sep: number
          while ((sep = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, sep)
            buf = buf.slice(sep + 2)
            processBlock(block)
            if (overflow) {
              await reader.cancel?.().catch(() => {})
              return { ok: false, status: 413, error: 'TTS_LIMIT_EXCEEDED' }
            }
          }
        }
        buf = (buf + dec.decode()).replace(/\r\n/g, '\n')
        if (buf.trim()) {
          processBlock(buf)
          if (overflow) return { ok: false, status: 413, error: 'TTS_LIMIT_EXCEEDED' }
        }
      } catch (err) {
        if (signal?.aborted || isAbort(err)) throw err
        return { ok: false, status: 0, error: 'TTS_NETWORK_ERROR' }
      }
      if (errorCode) {
        return {
          ok: false,
          status: response.status,
          error: errorCode,
          ...(errorRequestId ? { data: { error: { code: errorCode, requestId: errorRequestId } } } : {}),
        }
      }
      if (!parts.length) {
        return {
          ok: false,
          status: response.status,
          error: sawUnsupportedAudio ? 'TTS_FORMAT_UNSUPPORTED' : sawBadAudio ? 'TTS_INVALID_AUDIO' : 'TTS_EMPTY_AUDIO',
        }
      }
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
      return { ok: true, status: response.status, wavBase64: btoa(bin) }
    },
    migrationInspectPick(): Promise<unknown> {
      return new Promise(resolve => {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = '.fishpack,.zip'
        input.addEventListener('change', async () => {
          const file = input.files?.[0]
          if (!file) {
            resolve({ cancelled: true })
            return
          }
          if (file.size > LIMITS.migrationArchiveBytes) {
            resolve({ ok: false, error: '资料包超过大小限制。' })
            return
          }
          try {
            const res = await fetch(ROUTES.migrationImportInspect, {
              method: 'POST',
              cache: 'no-store',
              headers: { 'content-type': 'application/zip' },
              body: file,
            })
            let data: unknown = null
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

function readMeta(railBottom: HTMLElement | null): CompanionSettingsMeta | null {
  const raw = railBottom?.dataset.cfSettingsMeta
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return null
    return {
      workActive: parsed.workActive === true,
      locale: typeof parsed.locale === 'string' ? parsed.locale : undefined,
      localePref: typeof parsed.localePref === 'string' ? parsed.localePref : undefined,
      sleepDescription: typeof parsed.sleepDescription === 'string' ? parsed.sleepDescription : undefined,
      active: isRecord(parsed.active) ? parsed.active : undefined,
    }
  } catch {
    return null
  }
}

function mountEntry(): { entry: HTMLButtonElement; railBottom: HTMLElement | null } | null {
  const sidebar = document.querySelector('.cf-window > .cf-sidebar')
  const rawRailBottom = sidebar?.querySelector('.activity-rail > .rail-bottom')
  const railBottom = rawRailBottom instanceof HTMLElement ? rawRailBottom : null
  const toolbar = document.querySelector('.desktop-right')
  if (!sidebar && !toolbar) return null
  const existing = document.querySelector('.companion-preferences')
  let entry: HTMLButtonElement
  if (existing instanceof HTMLButtonElement) {
    entry = existing
  } else {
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
  function place(): void {
    if (railBottom) railBottom.append(entry)
    else if ((!sidebar || narrow.matches) && toolbar) toolbar.prepend(entry)
    else sidebar?.append(entry)
  }
  narrow.addEventListener('change', place)
  place()
  return { entry, railBottom }
}

function start(): void {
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
  const meta: CompanionSettingsMeta = readMeta(railBottom) ?? {}
  if (meta.locale) syncLocale({ resolvedLocale: meta.locale })
  globalThis.__cfFocusSettingsEntry = () => {
    entry.focus({ preventScroll: true })
    document.dispatchEvent(new Event('cf-models-changed'))
    document.dispatchEvent(new Event('cf-preferences-changed'))
  }

  const hostWindow: CompanionClientWindow = window
  const isWin = /Win/i.test(navigator.platform || navigator.userAgent || '')
  const macOpen = hostWindow.webkit?.messageHandlers?.openSettings
  const winWebview = hostWindow.chrome?.webview
  const winOpen = typeof winWebview?.postMessage === 'function' && Boolean(meta.workActive)
  const rawShortcut = document.querySelector('[data-open-settings]')
  const shortcut = rawShortcut instanceof HTMLElement ? rawShortcut : null
  const deepLink = shortcut?.dataset.openSettings
  const useOverlay = Boolean(meta.workActive && (macOpen || winOpen))

  const bindOpeners = (openSettings: (section?: string) => void): void => {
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
      const target = event.target
      const link = target instanceof Element ? target.closest('a[data-settings-section]') : null
      const section = link instanceof HTMLElement ? link.dataset.settingsSection : undefined
      if (!section || !NAV_SETTINGS_SECTIONS.has(section)) return
      event.preventDefault()
      openSettings(section)
    })
  }

  if (useOverlay) {
    entry.hidden = false
    entry.setAttribute('aria-haspopup', 'dialog')
    entry.setAttribute('aria-controls', 'workSettings')
    const openOverlay = (section?: string): void => {
      if (macOpen) macOpen.postMessage(section ? { action: 'open', section } : { action: 'open' })
      else if (winOpen && winWebview) winWebview.postMessage({ type: 'settings.open', ...(section ? { section } : {}) })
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
  const active = meta.active ?? {}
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
  let ownerAvatar: CompanionPanelHandle | null = null
  let keepAwake: CompanionPanelHandle | null = null
  if (active.preferences) {
    const avatarHost = document.createElement('div')
    ownerAvatar = mountOwnerAvatarCard(avatarHost, api, {
      onChanged(nextAvatar) {
        document.dispatchEvent(new CustomEvent('cf-owner-avatar-changed', { detail: { ownerAvatar: nextAvatar } }))
      },
    })
    general.append(avatarHost)
    const keepHost = document.createElement('div')
    keepAwake = mountKeepAwakeCard(keepHost, api, { sleepDescription: meta.sleepDescription || '' })
    general.append(keepHost)
  }
  dialog.append(general)

  const appearancePane = document.createElement('section')
  appearancePane.dataset.panel = 'appearance'
  appearancePane.dataset.available = 'false'
  dialog.append(appearancePane)

  let models: ProviderPanelHandle | undefined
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
      async providers(input: Record<string, unknown>): Promise<unknown> {
        const response = await fetch(ROUTES.desktopModelSettings, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        })
        const body: unknown = await response.json()
        const msg = isRecord(body) && typeof body.message === 'string' ? body.message : ''
        if (!response.ok) throw new Error(msg || t('companion.model.switchFailed'))
        const op = typeof input.op === 'string' ? input.op : ''
        const action = typeof input.action === 'string' ? input.action : ''
        if (MODEL_CHANGE_OPS.has(op) || MODEL_CHANGE_ACTIONS.has(action)) {
          document.dispatchEvent(new Event('cf-models-changed'))
        }
        return isRecord(body) ? body.data : undefined
      },
    })
    models.sync(true, { projects: [], providers: {}, standalone: true, providerSettings: true, textGeneration: {} })
  }

  let storageCtrl: CompanionStorageHandle | null = null
  if (active.preferences) {
    const storagePane = document.createElement('section')
    storagePane.dataset.panel = 'storage'
    storagePane.dataset.available = 'true'
    storageCtrl = mountCompanionStorage(storagePane, api)
    dialog.append(storagePane)
  }

  const companionSections = createCompanionSections(dialog, api, {
    mcpRequest: petMcpRequest(mcpRoutes),
    cuaRequest: petCuaRequest(cuaRoutes),
    createMissing: true,
  })
  companionSections.sync(active)

  document.body.append(dialog)
  const shell = createSettingsShell({
    dialog,
    entry,
    beforeOpen() {
      if (active.state) {
        fetch(ROUTES.state, { cache: 'no-store' })
          .then(res => (res.ok ? res.json() : null))
          .then((json: unknown) => {
            const st = isRecord(json) && isRecord(json.state) ? json.state : null
            if (typeof st?.name === 'string') shell.setCompanionName(st.name)
          })
          .catch(() => {})
      }
    },
    onSelect(id: string, requested?: string) {
      models?.show(id === 'providers', requested)
      if (id === 'storage') storageCtrl?.load()
      else storageCtrl?.hide()
      if (id === 'general') {
        void localeCard.load()
        void ownerAvatar?.load()
        void keepAwake?.load()
      } else {
        companionSections.select(id)
      }
    },
  })
  dialog.addEventListener('close', () => {
    models?.show(false)
    storageCtrl?.hide()
  })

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
