// Injected into the two trusted desktop pages before the shared welcome client.
;(() => {
  interface WelcomePendingEntry {
    resolve(value: unknown): void
    reject(reason: unknown): void
  }

  interface WelcomeChannel {
    addEventListener(type: 'message', listener: (event: { readonly data?: unknown }) => void): void
    postMessage(message: unknown): void
  }

  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null

  const isChannel = (value: unknown): value is WelcomeChannel =>
    isObj(value) &&
    typeof value.addEventListener === 'function' &&
    typeof value.postMessage === 'function'

  if (!('chrome' in window) || !isObj(window.chrome) || !isChannel(window.chrome.webview)) return
  const channel = window.chrome.webview
  const pending = new Map<string, WelcomePendingEntry>()

  channel.addEventListener('message', event => {
    const data = event?.data
    if (!isObj(data) || data.type !== 'welcome' || typeof data.welcomeId !== 'string') return
    const entry = pending.get(data.welcomeId)
    if (!entry) return
    pending.delete(data.welcomeId)
    if (data.error) entry.reject(new Error(typeof data.error === 'string' ? data.error : String(data.error)))
    else entry.resolve(data.value)
  })

  const rawWebkit: unknown = Reflect.get(window, 'webkit')
  const webkit: Record<string, unknown> = isObj(rawWebkit) ? rawWebkit : { messageHandlers: {} }
  if (!isObj(rawWebkit)) Reflect.set(window, 'webkit', webkit)
  const rawHandlers: unknown = webkit.messageHandlers
  const handlers: Record<string, unknown> = isObj(rawHandlers) ? rawHandlers : {}
  if (!isObj(rawHandlers)) webkit.messageHandlers = handlers

  handlers.fishWelcome = {
    postMessage(input: unknown): Promise<unknown> {
      const welcomeId = crypto.randomUUID()
      return new Promise((resolve, reject) => {
        pending.set(welcomeId, { resolve, reject })
        try {
          channel.postMessage({ type: 'welcome', welcomeId, input })
        } catch (error) {
          pending.delete(welcomeId)
          reject(error)
        }
      })
    },
  }
})()
