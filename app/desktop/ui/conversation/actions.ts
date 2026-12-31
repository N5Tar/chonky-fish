// Clipboard writes originate only in the renderer's own copy controls.
export async function copyText(text: string, html?: string): Promise<boolean> {
  try {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (html && typeof window !== 'undefined' && typeof window.ClipboardItem === 'function' && clipboard?.write) {
      await clipboard.write([
        new window.ClipboardItem({
          'text/plain': new Blob([text], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' }),
        }),
      ])
      return true
    }
    if (clipboard?.writeText) {
      await clipboard.writeText(text)
      return true
    }
    if (typeof document === 'undefined') return false
    const copy = (event: ClipboardEvent) => {
      event.preventDefault()
      event.clipboardData?.setData('text/plain', text)
      if (html) event.clipboardData?.setData('text/html', html)
    }
    document.addEventListener('copy', copy, true)
    try {
      return document.execCommand('copy')
    } finally {
      document.removeEventListener('copy', copy, true)
    }
  } catch {
    return false
  }
}
