import { GhosttyTerminalSurface } from './ghostty/surface.ts'
import type { GhosttyColor, GhosttyTheme } from './ghostty/core.ts'
import { trackKeyboardLayout } from './ghostty/keyboardLayout.ts'
import { decodeAsset } from './ghostty/asset.ts'
import { TERMINAL_PALETTES } from './palette.ts'
import { referenceHref } from '../markdown/algorithms/destination.ts'
import { getMessageHandler, message } from '../inspector-tools.tsx'

export interface TerminalTab {
  readonly key: string
  readonly terminal: true
  readonly number: number
  readonly cwd?: string
  readonly title: string
  ended?: boolean
}

export interface TerminalViewerHandle {
  dispose(): void
}

export interface TerminalManager {
  mount(tab: TerminalTab, parent: HTMLElement): TerminalViewerHandle
  close(tab: Pick<TerminalTab, 'key'>): void
  dispose(): void
}

type TerminalBridgeRequest =
  | { readonly action: 'open'; readonly tab: string; readonly cols: number; readonly rows: number; readonly cwd?: string }
  | { readonly action: 'resize'; readonly tab: string; readonly cols: number; readonly rows: number }
  | { readonly action: 'write'; readonly tab: string; readonly text: string; readonly binary: boolean }
  | { readonly action: 'close'; readonly tab: string }

interface TerminalSessionEntry {
  readonly node: HTMLDivElement
  start(): Promise<void>
  attach(): void
  detach(): void
  receive(chunk: unknown): void
  paint(): void
  dispose(): void
}

function parseRgb(value: string, fallback: GhosttyColor): GhosttyColor {
  const match = /^rgba?\((\d+), (\d+), (\d+)/.exec(value)
  return match ? { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]) } : fallback
}

function themeFor(mount: HTMLElement): GhosttyTheme {
  const dark = document.documentElement.dataset.fish === 'dark'
  const style = getComputedStyle(mount)
  const foreground = parseRgb(style.color, dark ? { r: 237, g: 241, b: 247 } : { r: 28, g: 33, b: 41 })
  return {
    foreground,
    cursor: foreground,
    background: parseRgb(style.backgroundColor, dark ? { r: 14, g: 18, b: 24 } : { r: 255, g: 255, b: 255 }),
    palette: TERMINAL_PALETTES[dark ? 'dark' : 'light'],
    selectionBackground: dark ? 'rgba(180,203,255,.25)' : 'rgba(37,63,99,.2)',
  }
}

// The session owns the canvas and PTY. The active tab only borrows its DOM.
export function startTerminals(openLink: (href: string) => void): TerminalManager {
  const port = getMessageHandler('workTerminal')
  const post = (body: TerminalBridgeRequest): Promise<unknown> =>
    port ? port.postMessage(body) : Promise.reject(new Error('终端插件未启用'))
  const sessions = new Map<string, TerminalSessionEntry>()
  const stopLayout = trackKeyboardLayout()
  let disposed = false
  const output = (key: unknown, chunk: unknown): void => {
    if (typeof key === 'string') sessions.get(key)?.receive(chunk)
  }
  Reflect.set(window, 'workTerminalOutput', output)

  function create(tab: TerminalTab): TerminalSessionEntry {
    const node = document.createElement('div')
    const mount = document.createElement('div')
    node.className = 'terminal-panel'
    mount.className = 'terminal-surface'
    node.append(mount)
    const decoder = new TextDecoder()
    let surface: GhosttyTerminalSurface | undefined
    let started = false
    let closed = false
    function status(text: string): void {
      if (closed) return
      const note = node.querySelector('[role=status]') || document.createElement('div')
      note.className = 'tree-note'
      note.setAttribute('role', 'status')
      note.textContent = text
      node.append(note)
    }
    function send(
      body:
        | { readonly action: 'open'; readonly cols: number; readonly rows: number; readonly cwd?: string }
        | { readonly action: 'resize'; readonly cols: number; readonly rows: number }
        | { readonly action: 'write'; readonly text: string; readonly binary: boolean },
    ): void {
      if (closed || tab.ended) return
      const action = body.action
      post({ ...body, tab: tab.key }).catch(error => {
        if (action === 'open') tab.ended = true
        status(message(error))
      })
    }
    const input = (text: string, binary = false): void => send({ action: 'write', text, binary })
    function paint(): void {
      surface?.setTheme(themeFor(mount))
    }
    return {
      node,
      async start() {
        try {
          const created = await GhosttyTerminalSurface.create(mount, {
            theme: themeFor(mount),
            linkFolder: tab.cwd,
            get visible() { return mount.isConnected && !closed },
            onData: input,
            onBinary: text => input(text, true),
            onReply: input,
            onResize(cols, rows) {
              if (closed) return
              if (started) send({ action: 'resize', cols, rows })
              else { started = true; send({ action: 'open', cols, rows, cwd: tab.cwd }) }
            },
            beforeKey: event => !event.defaultPrevented,
            onSelectionChange() {},
            onLinkActivate: (value, event) => {
              if (event.metaKey && mount.isConnected) openLink(referenceHref(value) || value)
            },
          })
          if (closed) { created.dispose(); return }
          surface = created
          if (mount.isConnected) surface.focus()
        } catch (error) {
          status('终端加载失败 · ' + message(error))
        }
      },
      attach() {
        if (!surface || closed) return
        paint()
        surface.setVisible(true)
        surface.fit()
        surface.focus()
      },
      detach() { surface?.setVisible(false) },
      receive(chunk) {
        if (!surface || closed) return
        if (chunk) {
          if (typeof chunk !== 'string') return
          try {
            surface.write(decoder.decode(decodeAsset(chunk), { stream: true }))
          } catch (error) {
            status(message(error))
          }
        } else {
          tab.ended = true
          surface.write(decoder.decode())
          status('终端已退出')
        }
      },
      paint,
      dispose() {
        if (closed) return
        closed = true
        const current = surface
        surface = undefined
        current?.dispose()
        if (started && !tab.ended) post({ action: 'close', tab: tab.key }).catch(() => {})
        node.remove()
      },
    }
  }
  const appearance = new MutationObserver(() => {
    for (const entry of sessions.values()) if (entry.node.isConnected) entry.paint()
  })
  appearance.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-fish'] })
  return {
    mount(tab, parent) {
      if (disposed) return { dispose() {} }
      const existing = sessions.get(tab.key)
      const session = existing || create(tab)
      parent.append(session.node)
      if (existing) existing.attach()
      else { sessions.set(tab.key, session); void session.start() }
      return { dispose: () => session.detach() }
    },
    close(tab) {
      sessions.get(tab.key)?.dispose()
      sessions.delete(tab.key)
    },
    dispose() {
      if (disposed) return
      disposed = true
      appearance.disconnect()
      stopLayout()
      for (const entry of sessions.values()) entry.dispose()
      sessions.clear()
      if (Reflect.get(window, 'workTerminalOutput') === output) Reflect.deleteProperty(window, 'workTerminalOutput')
    },
  }
}
