import { browserBounds, type BrowserBounds } from './algorithms/inspector.ts'

// WebKit and Quick Look occupy a native rectangle above the page. Keep the
// toolbar and modal dialogs usable even when the panel is being dragged.
const get = (id: string): HTMLElement | null => document.getElementById(id)
const BLOCKING_SELECTOR =
  'dialog:modal,body.show-nav,#modelMenu:not([hidden]),#branchMenu:not([hidden]),#workspaceMenu:not([hidden]),.table-copy-menu,.cf-dropdown-menu[role=listbox],.dt-menu,.dt-card.popover'

export function trackViewport(
  area: Element,
  show: (bounds: BrowserBounds) => Promise<unknown>,
  hide: () => unknown,
  changed: (message: string) => void,
  alternatives: readonly Element[] = [],
): () => void {
  const areas = [area, ...alternatives]
  let prev = ''
  let disposed = false
  let sequence = 0
  function place(): void {
    if (disposed) return
    const rect = (areas.find(node => node.clientWidth && node.clientHeight) || area).getBoundingClientRect()
    const blocked = !rect.width || !rect.height || document.hidden || Boolean(document.querySelector(BLOCKING_SELECTOR))
    const bounds = browserBounds(rect, innerWidth, innerHeight)
    const next = blocked ? 'hide' : JSON.stringify(bounds)
    if (prev === next) return
    prev = next
    // A hidden and then restored slot may have exactly the same dimensions.
    const request = ++sequence
    if (blocked) {
      hide()
    } else {
      show(bounds).then(() => {
        if (!disposed && request === sequence) changed('')
      }, (error: unknown) => {
        if (!disposed && request === sequence) {
          changed(error instanceof Error ? error.message : String(error))
        }
      })
    }
  }
  const observer = new ResizeObserver(place)
  for (const node of areas) observer.observe(node)
  const menus = new MutationObserver(place)
  for (const node of [document.body, get('modelMenu'), get('branchMenu'), get('workspaceMenu'), get('feedback'), get('threadDetails')]) {
    if (node) menus.observe(node, { attributes: true, attributeFilter: ['class', 'hidden'], childList: true })
  }
  menus.observe(document.documentElement, { subtree: true, attributeFilter: ['open'] })
  const refocus = (): void => { prev = ''; place() }
  document.addEventListener('visibilitychange', place)
  window.addEventListener('focus', refocus)
  window.addEventListener('resize', place)
  place()
  return () => {
    disposed = true
    menus.disconnect()
    observer.disconnect()
    document.removeEventListener('visibilitychange', place)
    window.removeEventListener('focus', refocus)
    window.removeEventListener('resize', place)
    hide()
  }
}
