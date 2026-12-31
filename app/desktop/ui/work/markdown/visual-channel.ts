interface VisualPreviewLimits {
  readonly timeoutMs: number
  readonly maxConsoleMessages: number
  readonly maxConsoleChars: number
}

interface VisualBridge {
  postMessage(message: { action: 'prepare'; html: string } | { action: 'discard'; url: string } | { action: 'save'; html: string; title: string }): Promise<unknown>
}

interface VisualWindow extends Window {
  webkit?: {
    messageHandlers?: {
      workVisual?: VisualBridge
    }
  }
}

export interface VisualChannelHandlers {
  onHeight(value: number): void
  onConsole(message: string, level: 'warn' | 'error'): void
  onEscape(): void
  onError(message: string): void
}

export interface VisualChannel {
  dispose(): void
}

declare const __VISUAL_PREVIEW__: VisualPreviewLimits
declare const __VISUAL_SCHEME__: string

const limits = __VISUAL_PREVIEW__

function bridge(): VisualBridge {
  const port = (window as VisualWindow).webkit?.messageHandlers?.workVisual
  if (!port) throw new Error('workVisual unavailable')
  return port
}

// The URL is a one-use native capability, issued only to the main document.
// Frame messages may affect their own presentation, never open files or call the host.
export function openVisual(
  frame: HTMLIFrameElement,
  html: string,
  { onHeight, onConsole, onEscape, onError }: VisualChannelHandlers,
): VisualChannel {
  let disposed = false
  let url: string | undefined
  let messages = 0
  const timeout = setTimeout(() => {
    if (!disposed) onError('页面加载超时，请刷新或查看源码。')
  }, limits.timeoutMs)
  function receive(event: MessageEvent<unknown>): void {
    if (!url || !frame.isConnected || event.source !== frame.contentWindow || event.origin !== 'null') return
    const data = event.data
    if (typeof data !== 'object' || data === null) return
    const fishVisual = 'fishVisual' in data ? data.fishVisual : undefined
    const value = 'value' in data ? data.value : undefined
    const level = 'level' in data ? data.level : undefined
    if (fishVisual === 'height' && typeof value === 'number' && Number.isFinite(value) && value > 0) {
      clearTimeout(timeout)
      onHeight(value)
    } else if (fishVisual === 'escape') {
      onEscape()
    } else if (
      fishVisual === 'console' &&
      messages < limits.maxConsoleMessages &&
      typeof value === 'string' &&
      (level === 'warn' || level === 'error')
    ) {
      messages++
      onConsole(value.slice(0, limits.maxConsoleChars), level)
    }
  }
  function discard(): void {
    if (!url) return
    const stale = url
    url = undefined
    bridge().postMessage({ action: 'discard', url: stale }).catch(() => {})
  }
  window.addEventListener('message', receive)
  let request: Promise<unknown>
  try {
    request = bridge().postMessage({ action: 'prepare', html })
  } catch (error) {
    disposed = true
    clearTimeout(timeout)
    window.removeEventListener('message', receive)
    throw error
  }
  request.then(location => {
    if (typeof location !== 'string' || !location.startsWith(__VISUAL_SCHEME__ + '://')) throw new Error()
    url = location
    if (disposed) discard()
    else frame.src = url
  }).catch(() => {
    clearTimeout(timeout)
    if (!disposed) onError('无法加载预览，请查看 HTML 源码。')
  })
  return {
    dispose() {
      if (disposed) return
      disposed = true
      clearTimeout(timeout)
      window.removeEventListener('message', receive)
      discard()
    },
  }
}

export function saveVisual(html: string, title: string): Promise<unknown> {
  return bridge().postMessage({ action: 'save', html, title })
}
