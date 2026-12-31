// Only a trusted native reply may supply image bytes. Do not fetch logos
// from tool output or put full image data in conversation history.
import type { StepMessage } from './timeline-types.ts'

declare const __WORK_APP_ICONS__: number

interface AppIconResponse {
  readonly icon?: string
  readonly name?: string
}

interface AppIconPort {
  postMessage(payload: { action: 'icon'; appId?: string; name?: string }): Promise<AppIconResponse | null | undefined>
}

interface WebkitHostWindow extends Window {
  webkit?: {
    messageHandlers?: {
      workCodexAppIcon?: AppIconPort
    }
  }
}

const icons = new Map<string, Promise<AppIconResponse | null | undefined>>()

export function showComputer(
  item: Pick<StepMessage, 'kind' | 'appId' | 'title'>,
  glyph: Element | null | undefined,
  label?: Element | null,
): void {
  const port = (window as WebkitHostWindow).webkit?.messageHandlers?.workCodexAppIcon
  if (item.kind !== 'computer' || !port || !glyph) return
  const { appId, title } = item
  if (!appId && (!title || title === 'Computer Use')) return
  const key = appId ? 'id:' + appId : 'name:' + title
  if (!icons.has(key)) {
    if (icons.size >= __WORK_APP_ICONS__) {
      const oldest = icons.keys().next().value
      if (oldest !== undefined) icons.delete(oldest)
    }
    const request = port.postMessage({ action: 'icon', ...(appId ? { appId } : { name: title }) })
    icons.set(key, request.catch(() => {
      icons.delete(key)
      return null
    }))
  }
  const pending = icons.get(key)
  if (!pending) return
  void pending.then(app => {
    // Each update creates a new glyph. A late response can only touch its own row.
    if (!glyph.isConnected || !app?.icon?.startsWith('data:image/png;base64,')) return
    const image = document.createElement('img')
    image.alt = ''
    image.className = 'work-glyph computer'
    image.src = app.icon
    image.title = app.name || title || ''
    if (label && app.name && title === 'Computer Use') label.textContent = app.name
    glyph.replaceWith(image)
  })
}
