import {
  installAutomation,
  isRecord,
  type BrowserAutomationHandler,
  type WebViewChannel,
  type WorkReply,
  type WorkRequestFn,
} from './browser-automation.ts'
import { copyText } from '../../desktop/ui/work/markdown/actions.ts'

export interface WorkProjectState {
  id?: string
  scratch?: boolean
  unavailable?: boolean
  path: string
}

export interface WorkThreadState {
  id?: string
  worktreePath?: string
  worktreeUnavailable?: boolean
  worktreeCleaned?: boolean
}

export interface WorkState {
  projects?: WorkProjectState[]
  threads?: WorkThreadState[]
}

export interface InspectorMenuRequest {
  readonly items: readonly string[]
  readonly disabled?: readonly string[]
  readonly x: number
  readonly y: number
}

export interface InspectorAdapterOptions {
  readonly request: WorkRequestFn
  readonly getState: () => WorkState | undefined
  readonly grants: readonly string[]
  readonly webview: WebViewChannel
}

export interface InspectorHandlers {
  workTabMenu: { postMessage(body: Record<string, unknown>): Promise<string> }
  workFiles?: {
    postMessage(input: Record<string, unknown>): Promise<unknown>
    thumbnail(href: string): Promise<unknown>
  }
  workBrowser?: BrowserAutomationHandler | { postMessage(input: Record<string, unknown>): Promise<WorkReply> }
  workAutomation?: BrowserAutomationHandler
}

const menuLabels: Readonly<Record<string, string>> = {
  browser: '浏览器',
  terminal: '终端',
  files: '文件',
  keep: '保持打开',
  copy: '复制路径',
  duplicate: '复制标签页',
  rename: '重命名',
  close: '关闭',
  selected: '关闭选中的标签页',
  others: '关闭其他标签页',
  right: '关闭右侧标签页',
  all: '全部关闭',
}

const FILE_SCHEME_RE = /^file:\/\/\//i
const HTTP_SCHEME_RE = /^https?:\/\//i
const DRIVE_URL_PREFIX_RE = /^file:\/\/\/[a-z]:\//i
const DRIVE_ROOT_RE = /^\/[a-z]:\//i
const DRIVE_PATH_RE = /^[a-z]:[\\/]/i
const UNSAFE_HREF_RE = /[\\\x00-\x1f\x7f]|%2f|%5c/i
const UNSAFE_SEGMENT_RE = /[:\\\x00-\x1f\x7f]/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const LINE_SUFFIX_RE = /#L\d+(?:C\d+)?(?:-L?\d+)?$/i
const LINK_SOURCES = '#messages,#agentFeed,#changes,#approvals,#issuePage .issue-note .chat-markdown,dialog.issue-dialog .chat-markdown'
const BLOCKED_SHORTCUT_SELECTOR = 'dialog:modal,body.show-nav,.win-inspector-menu,#modelMenu:not([hidden]),#branchMenu:not([hidden]),#workspaceMenu:not([hidden]),.dt-menu,.sidebar-popup:not([hidden])'
const BASIC_BROWSER_ACTIONS = new Set(['back', 'forward', 'reload', 'stop', 'hide', 'close'])

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  if (text) node.textContent = text
  return node
}

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback

// The page's viewport tracker hides native overlays for this same listbox.
export function showInspectorMenu(
  { items, disabled = [], x, y }: InspectorMenuRequest,
  labels: Readonly<Record<string, string>> = menuLabels,
): Promise<string> {
  return new Promise(resolve => {
    const menu = element('div', 'cf-dropdown-menu is-open win-inspector-menu')
    menu.setAttribute('role', 'listbox')
    menu.popover = 'auto'
    const disabledSet = new Set(disabled)
    const enabled: HTMLButtonElement[] = []
    let choice = ''
    for (const id of items) {
      if (typeof id !== 'string' || !Object.hasOwn(labels, id)) continue
      const button = element('button', 'cf-dropdown-option', labels[id])
      button.type = 'button'
      button.setAttribute('role', 'option')
      const isDisabled = disabledSet.has(id)
      button.disabled = isDisabled
      button.onclick = () => {
        choice = id
        menu.hidePopover()
      }
      menu.append(button)
      if (!isDisabled) enabled.push(button)
    }
    if (!enabled.length) return resolve('')
    menu.onkeydown = event => {
      event.stopPropagation()
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
      event.preventDefault()
      if (event.key === 'Home') return enabled[0]?.focus()
      if (event.key === 'End') return enabled[enabled.length - 1]?.focus()
      const offset = event.key === 'ArrowDown' ? 1 : -1
      const current = enabled.findIndex(item => item === document.activeElement)
      const index = (current + offset + enabled.length) % enabled.length
      enabled[index]?.focus()
    }
    menu.ontoggle = event => {
      if (event.newState !== 'closed') return
      menu.remove()
      resolve(choice)
    }
    document.body.append(menu)
    menu.showPopover()
    menu.style.left = Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8)) + 'px'
    menu.style.top = Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8)) + 'px'
    enabled[0]?.focus({ preventScroll: true })
  })
}

const nativePath = (path: string): string => path.replace(/^\/(?=[a-z]:\/)/i, '').replaceAll('/', '\\')
const denied = (): Error => new Error('只能预览当前项目内可读取的文件和文件夹。')

// Native paths are never submitted to the worker. It rechecks the project
// binding and Win32 handles independently for every relative path request.
function relativePath(root: string, href: unknown): string {
  if (typeof href !== 'string' || !DRIVE_URL_PREFIX_RE.test(href) || UNSAFE_HREF_RE.test(href)) throw denied()
  const url = new URL(href)
  const path = decodeURIComponent(url.pathname).replace(/\/$/, '')
  if (
    url.host ||
    url.search ||
    !DRIVE_ROOT_RE.test(root) ||
    root.toLowerCase() !== path.slice(0, root.length).toLowerCase() ||
    (path.length > root.length && path[root.length] !== '/')
  ) throw denied()
  const relative = path.slice(root.length + 1)
  if (relative && relative.split('/').some(part => !part || part === '.' || part === '..' || UNSAFE_SEGMENT_RE.test(part))) {
    throw denied()
  }
  return relative
}

function fileHandler(request: WorkRequestFn, getState: () => WorkState | undefined) {
  function current(): { path: string; id: string } {
    // The original work page updates this with workspacePath(project, thread)
    // before mounting a new inspector. Never infer a project from a link.
    const cwd = document.getElementById('directory')?.title
    const state = getState()
    const project = Array.isArray(state?.projects)
      ? state.projects.find(item => isRecord(item) && !item.scratch && !item.unavailable && item.path === cwd)
      : undefined
    if (project && typeof project.id === 'string') return { path: project.path, id: project.id }
    const thread = Array.isArray(state?.threads)
      ? state.threads.find(item => isRecord(item) && item.worktreePath === cwd && !item.worktreeUnavailable && !item.worktreeCleaned)
      : undefined
    if (!thread || typeof cwd !== 'string' || typeof thread.id !== 'string') throw denied()
    return { path: cwd, id: thread.id }
  }
  return async function postMessage(input: Record<string, unknown>): Promise<unknown> {
    const action = input.action
    const href = input.href
    const page = input.page === undefined ? 1 : input.page
    const local = async (payload: Record<string, unknown>): Promise<unknown> =>
      (await request('local', { input: payload })).data
    if (action === 'chooseFile') {
      const mode = await showInspectorMenu(
        { items: ['file', 'folder'], x: window.innerWidth - 200, y: 90 },
        { file: '打开文件', folder: '打开文件夹' },
      )
      return mode ? local({ action: 'choose', folder: mode === 'folder' }) : ''
    }
    if (action !== 'list' && action !== 'read') throw denied()
    const preview = async (): Promise<unknown> => {
      const project = current()
      const projectId = project.id
      const list = async (url: unknown): Promise<{ kind: 'directory'; entries: unknown }> => {
        if (current().id !== projectId) throw denied()
        const { entries } = await request('listFiles', { projectId, path: relativePath(project.path, url) })
        if (current().id !== projectId) throw denied()
        return { kind: 'directory', entries }
      }
      if (action === 'list') return list(href)
      const path = relativePath(project.path, href)
      if (!path || (typeof href === 'string' && new URL(href).pathname.endsWith('/'))) return list(href)
      try {
        const { text, kind, data } = await request('readFile', { projectId, path })
        if (current().id !== projectId) throw denied()
        if (kind === 'document') return local({ action: 'document', data, page })
        return kind ? { kind, data } : { kind: 'text', text }
      } catch (error) {
        // Links to directories can omit the trailing slash.
        return list(href).catch(() => { throw error })
      }
    }
    return preview().catch(() => local({ action: 'selected', href, page }))
  }
}

function isDecoratableCode(node: unknown): node is HTMLElement {
  return isRecord(node) &&
    typeof node.closest === 'function' &&
    isRecord(node.dataset)
}

function isQueryContainer(node: unknown): node is { querySelectorAll(selector: string): Iterable<unknown> } {
  return isRecord(node) && typeof node.querySelectorAll === 'function'
}

function isLinkElement(node: unknown): node is HTMLElement {
  return isRecord(node) &&
    typeof node.matches === 'function' &&
    typeof node.closest === 'function' &&
    typeof node.hasAttribute === 'function' &&
    typeof node.getAttribute === 'function' &&
    isRecord(node.dataset)
}

function installLinks(files: boolean, browser: boolean, request: WorkRequestFn): void {
  document.addEventListener('click', event => {
    const rawTarget: unknown = event.target
    if (!isRecord(rawTarget) || typeof rawTarget.closest !== 'function') return
    const link: unknown = rawTarget.closest('a[href],button[data-preview-href],button[data-external-href],code[data-win-preview]')
    if (!isLinkElement(link) || Reflect.get(link, 'target') || link.hasAttribute('download')) return
    const external = link.matches('#inspector button[data-external-href]')
    if (!external && !link.closest(LINK_SOURCES)) return
    const href = external
      ? link.dataset.externalHref
      : link.dataset.previewHref || link.dataset.winPreview || link.getAttribute('href')
    if (typeof href !== 'string') return
    const file = FILE_SCHEME_RE.test(href)
    if (!file && !HTTP_SCHEME_RE.test(href)) return
    event.preventDefault()
    if (!event.isTrusted || event.button !== 0 || !(file ? files : browser)) return
    if (external) {
      request('local', { input: file ? { action: 'reveal', href } : { action: 'external', url: href } })
        .catch((error: unknown) => { link.title = errorMessage(error, String(error)) })
    } else {
      const openPreview: unknown = Reflect.get(window, 'openWorkPreview')
      if (typeof openPreview === 'function') Reflect.apply(openPreview, window, [href, Number(link.dataset.line) || 0])
    }
  }, true)
  if (!files) return
  // The work page already renders file:///C:/... and relative Markdown links.
  // Win32 paths in inline code are left as code by the POSIX Markdown parser.
  function decorate(code: HTMLElement): void {
    const value = code.textContent ?? ''
    if (code.closest('pre') || !DRIVE_PATH_RE.test(value) || CONTROL_CHAR_RE.test(value)) {
      delete code.dataset.winPreview
      return
    }
    const url = new URL('file:///')
    const line = LINE_SUFFIX_RE.exec(value)
    url.pathname = (line ? value.slice(0, line.index) : value).replaceAll('\\', '/').replaceAll('%', '%25')
    if (line) url.hash = line[0]
    code.dataset.winPreview = url.href
  }
  const observer = new MutationObserver(records => {
    for (const { target, addedNodes } of records) {
      const base = target.nodeType === Node.TEXT_NODE ? target.parentElement : target
      if (base && isRecord(base) && typeof base.closest === 'function') {
        const code: unknown = base.closest('code')
        if (isDecoratableCode(code)) decorate(code)
      }
      for (const node of addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue
        if (isDecoratableCode(node) && typeof node.matches === 'function' && node.matches('code')) decorate(node)
        if (isQueryContainer(node)) {
          for (const inner of node.querySelectorAll('code')) {
            if (isDecoratableCode(inner)) decorate(inner)
          }
        }
      }
    }
  })
  for (const root of document.querySelectorAll('#messages,#agentFeed,#changes,#approvals')) {
    observer.observe(root, { childList: true, subtree: true, characterData: true })
  }
}

function installShortcuts(): void {
  const inspector = document.getElementById('inspector')
  if (!inspector) return
  const field = (): HTMLInputElement | null => inspector.querySelector('.web-address input')
  const blocked = (): boolean => Boolean(inspector.hidden) || Boolean(document.querySelector(BLOCKED_SHORTCUT_SELECTOR))
  function focusAddress(): void {
    const address = field()
    if (!address) return
    address.focus()
    address.select()
  }
  // Route key presses from the native, unprivileged browser to the owning
  // inspector. Keep the work page's handling of selection and close actions.
  Reflect.set(window, 'windowsBrowserShortcut', (key: unknown) => {
    if (blocked() || !field()) return
    if (key === 'l') focusAddress()
    else if (key === 't' || key === 'w') {
      field()?.dispatchEvent(new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true }))
    }
  })
  window.addEventListener('keydown', event => {
    if (
      !event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.defaultPrevented ||
      event.repeat || event.isComposing || event.keyCode === 229 || blocked()
    ) return
    const key = event.key.toLowerCase()
    if (key === 'l' && field()) {
      event.preventDefault()
      focusAddress()
    } else if (key === 't' || (key === 'w' && event.target instanceof Node && inspector.contains(event.target))) {
      Object.defineProperties(event, { metaKey: { value: true }, ctrlKey: { value: false } })
    }
  }, true)
  function label(button: Element | null, key: string): void {
    if (!button || !('title' in button) || typeof button.title !== 'string') return
    button.setAttribute('aria-keyshortcuts', 'Control+' + key)
    button.title = (button.getAttribute('aria-label') ?? '') + ' (Ctrl+' + key + ')'
  }
  const labels = new MutationObserver(() => {
    label(inspector.querySelector('#inspectorTabs [data-action=new]'), 'T')
    for (const button of inspector.querySelectorAll('.inspector-tab[data-active=false] .tab-close[aria-keyshortcuts]')) {
      button.removeAttribute('aria-keyshortcuts')
      if ('title' in button && typeof button.title === 'string') button.title = button.getAttribute('aria-label') ?? ''
    }
    label(inspector.querySelector('.inspector-tab[data-active=true] .tab-close'), 'W')
    label(field(), 'L')
  })
  for (const id of ['inspectorTabs', 'inspectorActions']) {
    const node = document.getElementById(id)
    if (node) {
      labels.observe(node, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-active', 'aria-label'],
      })
    }
  }
}

function toMenuRequest(body: Record<string, unknown>): InspectorMenuRequest {
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item: unknown): item is string => typeof item === 'string') : []
  return {
    items: strings(body.items),
    disabled: strings(body.disabled),
    x: typeof body.x === 'number' ? body.x : 0,
    y: typeof body.y === 'number' ? body.y : 0,
  }
}

export function createInspectorAdapter({ request: send, getState, grants, webview }: InspectorAdapterOptions): InspectorHandlers {
  async function request(type: string, fields: Record<string, unknown>): Promise<WorkReply> {
    const reply = await send(type, fields)
    if (reply.ok === false) {
      throw new Error(typeof reply.error === 'string' && reply.error ? reply.error : '无法完成此操作。')
    }
    return reply
  }
  const files = grants.includes('work.files')
  const browser = grants.includes('work.browser')
  installLinks(files, browser, request)
  if (files || browser) installShortcuts()
  const handlers: InspectorHandlers = {
    workTabMenu: {
      async postMessage(body: Record<string, unknown>): Promise<string> {
        const choice = await showInspectorMenu(toMenuRequest(body))
        if (choice === 'copy' && files && typeof body.path === 'string') await copyText(nativePath(body.path))
        return choice
      },
    },
  }
  if (files) {
    const postMessage = fileHandler(request, getState)
    handlers.workFiles = {
      postMessage,
      async thumbnail(href: string): Promise<unknown> {
        const result = await postMessage({ action: 'read', href })
        if (!isRecord(result) || result.kind !== 'image') throw denied()
        return result.data
      },
    }
  }
  if (browser && grants.includes('work.browser.automation')) {
    const automation = installAutomation(request, webview)
    handlers.workBrowser = automation
    handlers.workAutomation = automation
  } else if (browser) {
    handlers.workBrowser = {
      async postMessage(input: Record<string, unknown>): Promise<WorkReply> {
        const { action, tab, url, x, y, width, height, viewportWidth, viewportHeight } = input
        if (action === 'show') {
          return request('browser', { action, tab, url, x, y, width, height, viewportWidth, viewportHeight })
        }
        if (action === 'navigate') return request('browser', { action, tab, url })
        if (typeof action === 'string' && BASIC_BROWSER_ACTIONS.has(action)) {
          return request('browser', { action, tab })
        }
        throw new Error('此浏览器操作不可用。')
      },
    }
  }
  return handlers
}
