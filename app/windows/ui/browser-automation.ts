export interface WebViewMessageEvent {
  readonly data?: unknown
}

export interface WebViewChannel {
  addEventListener(type: 'message', listener: (event: WebViewMessageEvent) => void | Promise<void>): void
  postMessage(message: unknown): void
}

export interface WorkReply extends Record<string, unknown> {
  readonly ok?: boolean
  readonly error?: string
  readonly data?: unknown
  readonly entries?: unknown
  readonly text?: unknown
  readonly kind?: unknown
  readonly quickDecision?: unknown
}

export type WorkRequestFn = (type: string, fields: Record<string, unknown>) => Promise<WorkReply>

export interface BrowserAutomationHandler {
  readonly multiple: true
  isFront(tab: unknown): boolean
  postMessage(body: Record<string, unknown>): Promise<unknown>
}

interface FloatingShowBody extends Record<string, unknown> {
  readonly action: 'show'
  readonly floating: true
  readonly tab: string
  readonly url: string
  readonly owner?: unknown
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

interface FloatingPlayer {
  readonly element: HTMLElement
  readonly heading: HTMLElement
  readonly control: HTMLButtonElement
  title: string
  body: FloatingShowBody
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const isFloatingShowBody = (value: Record<string, unknown>): value is FloatingShowBody =>
  value.action === 'show' &&
  value.floating === true &&
  typeof value.tab === 'string' &&
  typeof value.url === 'string' &&
  typeof value.x === 'number' &&
  typeof value.y === 'number' &&
  typeof value.width === 'number' &&
  typeof value.height === 'number'

const ownerLabel = (owner: unknown): string => owner === 'human' ? '交还控制' : '接管'

function lastValue<T>(map: Map<string, T>): T | undefined {
  let last: T | undefined
  for (const value of map.values()) last = value
  return last
}

// workBrowserTarget lives in the trusted work document, never in websites.
// It alone knows which tabs belong to a thread and which surface is visible.
export function installAutomation(request: WorkRequestFn, webview: WebViewChannel): BrowserAutomationHandler {
  // Only the top preview occupies the native HWND rectangle. Covered views
  // stay prepared in their own WebView2, with accessible titles above it.
  const players = new Map<string, FloatingPlayer>()
  let stack: HTMLDivElement | undefined
  let top: FloatingPlayer | undefined
  let bounds: string | undefined

  function layout(): Promise<WorkReply> | undefined {
    if (!players.size) {
      stack?.remove()
      stack = top = bounds = undefined
      return undefined
    }
    const active = lastValue(players)
    if (!active || !stack) return undefined
    top = active
    const { x, y, width, height } = active.body
    const w = Math.min(420, width - 16)
    const left = x + width - w - 8
    const cap = Math.max(44, Math.floor(height * 0.4))
    Object.assign(stack.style, { left: left + 'px', top: y + 8 + 'px', width: w + 'px', maxHeight: cap + 'px' })
    const single = players.size === 1
    for (const player of players.values()) {
      player.element.classList.toggle('is-covered', player !== active)
      player.heading.textContent = single ? '网页操作' : player.title
    }
    stack.scrollTop = stack.scrollHeight
    const bottom = Math.ceil(stack.getBoundingClientRect().bottom)
    const next: Record<string, unknown> = {
      ...active.body,
      x: left,
      y: bottom,
      width: w,
      height: Math.min(Math.floor(height * 0.55), 255, y + height - bottom),
    }
    if (w <= 0 || Number(next.height) <= 0) {
      bounds = undefined
      return request('browser', { action: 'hide', floating: true, tab: active.body.tab })
    }
    const key = JSON.stringify(next)
    if (key === bounds) return undefined
    bounds = key
    return request('browser', next).catch((error: unknown) => {
      if (key === bounds) bounds = undefined
      throw error
    })
  }

  function display(body: FloatingShowBody): Promise<WorkReply> | undefined {
    const { tab } = body
    let player = players.get(tab)
    let initialTitle = ''
    if (!player) {
      // Validate the URL before creating/appending DOM nodes so malformed URLs leave no orphans.
      initialTitle = new URL(body.url).host
    }
    if (!stack) {
      stack = document.createElement('div')
      stack.className = 'win-web-stack'
      document.body.append(stack)
    }
    if (!player) {
      const element = document.createElement('section')
      element.className = 'win-web-player'
      const heading = document.createElement('strong')
      heading.tabIndex = 0
      heading.setAttribute('role', 'button')
      const created: FloatingPlayer = { element, heading, control: document.createElement('button'), title: initialTitle, body: { ...body } }
      heading.onclick = () => {
        if (top === created || !players.has(tab)) return
        players.delete(tab)
        players.set(tab, created)
        stack?.append(element)
        layout()?.catch(() => {})
      }
      heading.onkeydown = event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          heading.click()
        }
      }
      element.append(heading)
      const makeButton = (node: HTMLButtonElement, text: string, action: string): HTMLButtonElement => {
        node.type = 'button'
        node.textContent = text
        node.className = 'cf-btn is-sm is-ghost'
        node.onclick = () => {
          const handler: unknown = Reflect.get(window, 'workMiniPlayerAction')
          if (typeof handler === 'function') Reflect.apply(handler, window, [tab, action])
        }
        element.append(node)
        return node
      }
      makeButton(created.control, '接管', 'control')
      makeButton(document.createElement('button'), '在侧栏打开', 'dock')
      makeButton(document.createElement('button'), '收起', 'dismiss')
      stack.append(element)
      player = created
      players.set(tab, player)
    }
    player.body = { ...body }
    player.control.textContent = ownerLabel(body.owner)
    return layout()
  }

  webview.addEventListener('message', async event => {
    const data = isRecord(event) ? event.data : null
    if (!isRecord(data)) return
    if (data.type === 'browserChanged' && typeof data.tab === 'string' && typeof data.title === 'string' && data.title) {
      const player = players.get(data.tab)
      if (player) {
        player.title = data.title
        if (players.size > 1) player.heading.textContent = player.title
      }
    }
    if (data.type !== 'browser') return
    const { id, threadId, turnId, command, foreground } = data
    let state: unknown
    try {
      const target: unknown = Reflect.get(window, 'workBrowserTarget')
      if (typeof target !== 'function') throw new Error('Browser not ready')
      state = await Reflect.apply(target, window, [{ threadId, turnId, command }, foreground])
    } catch {
      state = { error: 'Browser not ready or unavailable.' }
    }
    webview.postMessage({ type: 'browserTarget', id, state })
  })

  return {
    multiple: true,
    isFront: tab => top?.body.tab === tab,
    async postMessage(body: Record<string, unknown>): Promise<unknown> {
      // The work document and all native tabs share a single workspace lifetime.
      if (body.action === 'restore') return []
      if (isFloatingShowBody(body)) return display(body)
      const tab = typeof body.tab === 'string' ? body.tab : undefined
      const player = tab === undefined ? undefined : players.get(tab)
      if (player && body.action === 'control') {
        player.control.textContent = ownerLabel(body.owner)
        player.body = { ...player.body, owner: body.owner }
      }
      if (player && tab !== undefined && (
        body.action === 'close' ||
        (body.action === 'hide' && body.floating) ||
        (body.action === 'show' && !body.floating)
      )) {
        player.element.remove()
        players.delete(tab)
        const [result] = await Promise.all([request('browser', body), layout()])
        return result
      }
      return request('browser', body)
    },
  }
}
