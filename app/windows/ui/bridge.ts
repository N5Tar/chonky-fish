import {
  createInspectorAdapter,
  showInspectorMenu,
  type WorkState,
} from './inspector-adapter.ts'
import { installWindowsSettings } from './settings-adapter.ts'
import { isRecord, type WebViewChannel, type WorkReply } from './browser-automation.ts'
import { normalizeThreadMenuRequest } from '../../desktop/ui/work/algorithms/worktree-session.ts'

interface PendingRequest {
  resolve(reply: WorkReply): void
  reject(reason: unknown): void
}

interface WorkbenchBootConfig {
  readonly grants: readonly string[]
  readonly smoke: boolean
}

const SELECTION_ID_RE = /^[a-z0-9_.:-]+$/i
const DRIVE_PATH_RE = /^[a-z]:[\\/]/i
const MAC_GLYPHS_RE = /[⌥⇧⌘]+/g
const CTRL_CODES = new Set(['KeyN', 'KeyO', 'KeyS'])
const CTRL_SHIFT_CODES = new Set(['KeyB', 'KeyD', 'KeyG', 'KeyL', 'KeyX', 'Enter'])
const PICKER_CODE_RE = /^(KeyP|Digit[1-9])$/
const FINDER_LABEL = '在访达中显示'
const EXPLORER_LABEL = '在资源管理器中显示'

function isWebViewChannel(value: unknown): value is WebViewChannel {
  return isRecord(value) &&
    typeof value.addEventListener === 'function' &&
    typeof value.postMessage === 'function'
}

function readBootConfig(): WorkbenchBootConfig {
  const raw: unknown = Reflect.get(window, 'windowsWorkbench')
  Reflect.deleteProperty(window, 'windowsWorkbench')
  if (!isRecord(raw) || !Array.isArray(raw.grants) || !raw.grants.every((item: unknown) => typeof item === 'string')) {
    throw new Error('工作台桥接初始化参数无效。')
  }
  return { grants: raw.grants, smoke: Boolean(raw.smoke) }
}

const optString = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined

function selection(raw: unknown): { projectId: string | null; threadId: string | null } {
  const id = (value: unknown): string | null =>
    typeof value === 'string' && SELECTION_ID_RE.test(value) ? value : null
  if (!isRecord(raw)) return { projectId: null, threadId: null }
  return { projectId: id(raw.projectId), threadId: id(raw.threadId) }
}

function displayPath(path: string): string {
  return DRIVE_PATH_RE.test(path) ? '/' + path.replaceAll('\\', '/') : path
}

// The document is served from an isolated WebView2 profile. No work ports are
// registered in the companion window, a preview frame or a browser tab.
if (!('chrome' in window) || !isRecord(window.chrome) || !isWebViewChannel(window.chrome.webview)) {
  throw new Error('WebView2 通道不可用。')
}
const webview = window.chrome.webview
const { grants, smoke } = readBootConfig()
const pending = new Map<string, PendingRequest>()
let latest: WorkState | undefined
let loaded = false
let disconnected = false

function request(type: string, fields: Record<string, unknown>): Promise<WorkReply> {
  if (disconnected) return Promise.reject(new Error('工作台连接已断开'))
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    try {
      webview.postMessage({ ...fields, type, requestId })
    } catch (error) {
      pending.delete(requestId)
      reject(error)
    }
  })
}

try {
  Reflect.set(window, 'initialWorkSelection', selection(JSON.parse(localStorage.getItem('selection') || '{}')))
} catch { /* The page can still open the default project if storage is unavailable. */ }

function postMessage(message: unknown): void {
  if (isRecord(message) && message.type === 'rememberSelection') {
    localStorage.setItem('selection', JSON.stringify(selection(message)))
    return
  }
  webview.postMessage(message)
}

const existingWebkit: unknown = Reflect.get(window, 'webkit')
const existingHandlers = isRecord(existingWebkit) && isRecord(existingWebkit.messageHandlers)
  ? existingWebkit.messageHandlers
  : undefined
const ports: Record<string, unknown> = { ...existingHandlers, work: { postMessage } }
Reflect.set(window, 'webkit', { messageHandlers: ports })

Object.assign(ports, createInspectorAdapter({ request, getState: () => latest, grants, webview }))
ports.workThreadMenu = {
  postMessage: (body: unknown): Promise<string> => {
    const raw = isRecord(body) ? body : {}
    const { items, disabled, labels } = normalizeThreadMenuRequest(raw, document.documentElement.lang === 'en')
    return showInspectorMenu({
      items,
      disabled,
      x: typeof raw.x === 'number' ? raw.x : 0,
      y: typeof raw.y === 'number' ? raw.y : 0,
    }, labels)
  },
}

function nativePort(type: string): { postMessage(input: unknown): Promise<unknown> } {
  return {
    async postMessage(input: unknown): Promise<unknown> {
      const reply = await request(type, { input })
      if (!reply.ok) throw new Error(typeof reply.error === 'string' ? reply.error : '无法完成此操作。')
      return reply.data
    },
  }
}

if (grants.includes('work.terminal')) ports.workTerminal = nativePort('terminal')
if (grants.includes('work.visual')) ports.workVisual = nativePort('visual')
if (grants.includes('work.attachments')) {
  const picker = nativePort('attachment')
  ports.workAttachments = {
    async postMessage(input: unknown): Promise<unknown> {
      if (!isRecord(input)) throw new Error('附件请求无效。')
      if (input.action === 'pick') {
        const attach = document.getElementById('attach')
        if (!attach) return []
        const { left, bottom } = attach.getBoundingClientRect()
        const choice = await showInspectorMenu(
          { items: ['file', 'folder'], x: left, y: bottom },
          { file: '添加文件', folder: '添加文件夹' },
        )
        return choice ? picker.postMessage({ action: 'pick', folder: choice === 'folder' }) : []
      }
      if (input.action !== 'suggest') return picker.postMessage(input)
      const project = Array.isArray(latest?.projects)
        ? latest.projects.find(item => isRecord(item) && !item.scratch && !item.unavailable && item.path === input.root)
        : undefined
      const source = project || (Array.isArray(latest?.threads)
        ? latest.threads.find(item => isRecord(item) && item.worktreePath === input.root && !item.worktreeUnavailable && !item.worktreeCleaned)
        : undefined)
      if (!source || typeof source.id !== 'string') return []
      const reply = await request('suggestFiles', { projectId: source.id, trigger: input.trigger, query: input.query })
      if (!reply.ok) throw new Error(typeof reply.error === 'string' ? reply.error : '无法完成此操作。')
      return reply.data
    },
  }
}
if (grants.includes('work.cua')) ports.workCua = nativePort('cua')
if (grants.includes('work.dictation')) ports.workDictation = nativePort('dictation')
if (grants.includes('work.mcp')) ports.workMcp = nativePort('mcp')
ports.workCompanionSettings = nativePort('companionSettings')
if (grants.includes('work.browser.automation')) {
  ports.workQuickDecision = {
    async postMessage(raw: unknown): Promise<unknown> {
      if (!isRecord(raw)) throw new Error('无法读取快速决策状态。')
      const { action, mode, idleMinutes, parallelism } = raw
      const reply = await request('quickDecision', { action, mode, idleMinutes, parallelism })
      if (!reply.ok || !reply.quickDecision) {
        throw new Error(typeof reply.error === 'string' && reply.error ? reply.error : '无法读取快速决策状态。')
      }
      return reply.quickDecision
    },
  }
}
const details = installWindowsSettings(grants, nativePort('local'))
if (grants.includes('work.details') && details) ports.workDetails = details

// The workbench resolves Markdown links as absolute POSIX paths. Keep drive
// letters for display/preview, while the host still uses native paths and IDs.
function prepare(state: WorkState): void {
  if (Array.isArray(state.projects)) {
    for (const project of state.projects) {
      if (isRecord(project) && typeof project.path === 'string') project.path = displayPath(project.path)
    }
  }
  if (Array.isArray(state.threads)) {
    for (const thread of state.threads) {
      if (isRecord(thread) && typeof thread.worktreePath === 'string' && thread.worktreePath) {
        thread.worktreePath = displayPath(thread.worktreePath)
      }
    }
  }
  latest = state
}

webview.addEventListener('message', async event => {
  const data = event?.data
  if (!isRecord(data)) return
  if (data.type === 'speech') {
    if ('workSpeechEvent' in window && typeof window.workSpeechEvent === 'function') window.workSpeechEvent(data)
    return
  }
  if (data.type === 'terminalOutput') {
    if ('workTerminalOutput' in window && typeof window.workTerminalOutput === 'function') {
      window.workTerminalOutput(data.tab, data.chunk)
    }
    return
  }
  if (data.type === 'browser' || data.type === 'appearance') return
  if (data.type === 'flush') {
    try {
      const ok = 'flushWorkDrafts' in window && typeof window.flushWorkDrafts === 'function' && Boolean(await window.flushWorkDrafts())
      webview.postMessage({ type: ok ? 'flushed' : 'flushFailed' })
    } catch {
      webview.postMessage({ type: 'flushFailed' })
    }
    return
  }
  if (data.type === 'browserShortcut') {
    if ('windowsBrowserShortcut' in window && typeof window.windowsBrowserShortcut === 'function') {
      window.windowsBrowserShortcut(data.key)
    }
    return
  }
  if (data.type === 'browserChanged') {
    if ('workBrowserChanged' in window && typeof window.workBrowserChanged === 'function') {
      const { type: _type, ...change } = data
      window.workBrowserChanged(change)
    }
    return
  }
  if (data.type === 'openScheduledWorkRun') {
    const unavailable = { ok: false, reason: 'work_unavailable' }
    let result: unknown = unavailable
    try {
      if ('openScheduledWorkRun' in window && typeof window.openScheduledWorkRun === 'function') {
        result = (await window.openScheduledWorkRun({
          projectId: optString(data.projectId),
          threadId: optString(data.threadId),
          turnId: optString(data.turnId),
        })) || unavailable
      }
    } catch {
      result = unavailable
    }
    const payload = isRecord(result) ? result : null
    webview.postMessage({
      type: 'scheduledWorkRunOpened',
      requestId: data.requestId,
      ok: Boolean(payload?.ok),
      reason: payload?.reason || null,
    })
    return
  }
  if (data.type === 'disconnected') {
    disconnected = true
    for (const task of pending.values()) task.reject(new Error('工作台连接已断开'))
    pending.clear()
  }
  if (typeof data.requestId === 'string') {
    const task = pending.get(data.requestId)
    if (task) {
      pending.delete(data.requestId)
      task.resolve(data)
      return
    }
  }
  if (isRecord(data.state)) {
    if (data.ok) disconnected = false
    prepare(data.state)
  }
  if ('receiveWork' in window && typeof window.receiveWork === 'function') window.receiveWork(data)
  if (!loaded && data.ok && data.state) {
    loaded = true
    webview.postMessage({ type: 'loaded' })
  }
})

if (smoke) {
  const report = (error: unknown): void => webview.postMessage({ type: 'pageError', message: String(error).slice(0, 300) })
  window.addEventListener('error', event => report(event.message))
  window.addEventListener('unhandledrejection', event => report(event.reason))
}

// Only translate shortcuts handled by the workbench. Preserve Windows editing,
// IME composition, and the distinct Ctrl+Enter queue action.
window.addEventListener('keydown', event => {
  if (event.metaKey || event.isComposing || event.keyCode === 229 || event.getModifierState('AltGraph')) return
  const target = isRecord(event.target) ? event.target : null
  const targetId = typeof target?.id === 'string' ? target.id : ''
  if (event.key === 'Enter' && event.altKey && !event.ctrlKey && !event.shiftKey && (targetId === 'draft' || targetId === 'citedDraft')) {
    Object.defineProperties(event, { metaKey: { value: true }, altKey: { value: false } })
    return
  }
  const inTerminal = typeof target?.closest === 'function' && Boolean(target.closest('.terminal-panel'))
  if (!event.ctrlKey || inTerminal) return
  const draftPaste = event.shiftKey && event.code === 'KeyV' && targetId === 'draft'
  const pickerEl = document.getElementById('newThreadPicker')
  const pickerOpen = isRecord(pickerEl) && Boolean(pickerEl.open)
  if (
    CTRL_CODES.has(event.code) ||
    (event.shiftKey && CTRL_SHIFT_CODES.has(event.code)) ||
    draftPaste ||
    (pickerOpen && PICKER_CODE_RE.test(event.code))
  ) {
    Object.defineProperties(event, { metaKey: { value: true }, ctrlKey: { value: false } })
  }
}, true)

const send = document.getElementById('send')
if (send) {
  send.addEventListener('click', event => {
    if (event.ctrlKey) Object.defineProperty(event, 'metaKey', { value: true })
  }, true)
  new MutationObserver(() => {
    if (send.title.includes('⌘')) {
      send.title = send.title.replace('⌘Enter', 'Alt+Enter').replace('⌘点击', 'Ctrl+点击')
    }
  }).observe(send, { attributes: true, attributeFilter: ['title'] })
}
const followUp = document.querySelector('#followUpSetting small')
if (followUp) followUp.textContent = 'Alt+Enter 使用另一种方式'
for (const input of document.querySelectorAll('textarea[aria-description*="⌘"]')) {
  const description = input.getAttribute('aria-description')
  if (description !== null) input.setAttribute('aria-description', description.replace('⌘ ', 'Ctrl+'))
}

const shortcuts = (value: string): string => value.replace(MAC_GLYPHS_RE, symbols =>
  'Ctrl+' + (symbols.includes('⇧') ? 'Shift+' : '') + (symbols.includes('⌥') ? 'Alt+' : ''))

for (const button of document.querySelectorAll('#new,#quickNew,#draftScratch,#toggleDetails,#sidebarBranch')) {
  if ('title' in button && typeof button.title === 'string') button.title = shortcuts(button.title)
  const keys = button.getAttribute('aria-keyshortcuts')
  if (keys !== null) button.setAttribute('aria-keyshortcuts', keys.replaceAll('Meta+', 'Control+'))
}

// The workbench's own full-access label now describes the Windows CLI too.
const picker = document.getElementById('newThreadPicker')
if (picker) {
  new MutationObserver(() => {
    for (const label of picker.querySelectorAll('.new-thread-shortcut')) {
      if (label.textContent?.includes('⌘')) label.textContent = shortcuts(label.textContent)
    }
    for (const button of picker.querySelectorAll('button[title*="⇧⌘P"]')) {
      if ('title' in button && typeof button.title === 'string') button.title = shortcuts(button.title)
    }
  }).observe(picker, { childList: true, subtree: true })
}

const inspector = document.getElementById('inspector')
if (inspector) {
  const external = new MutationObserver(() => {
    for (const button of document.querySelectorAll('#inspector [data-external-href]')) {
      if (!('title' in button && typeof button.title === 'string')) continue
      if (button.title === FINDER_LABEL) button.title = EXPLORER_LABEL
      if (button.getAttribute('aria-label') === FINDER_LABEL) button.setAttribute('aria-label', EXPLORER_LABEL)
      if (button.textContent === FINDER_LABEL) button.textContent = EXPLORER_LABEL
    }
  })
  external.observe(inspector, { childList: true, subtree: true })
}
