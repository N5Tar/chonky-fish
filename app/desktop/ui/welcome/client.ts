import css from './welcome.css'
import { mountSurf } from './surf.ts'
import { resolveWelcomePlan, welcomeCopy, type WelcomePlanVisible, type WelcomeSpec, type WelcomeSurface } from './algorithms/choreography.ts'

declare const __WELCOME__: WelcomeSpec

interface WelcomeMessageHandler {
  postMessage(message: Record<string, unknown>): Promise<unknown>
}

function getWelcomeHandler(): WelcomeMessageHandler | null {
  const webkit: unknown = Reflect.get(window, 'webkit')
  if (!webkit || typeof webkit !== 'object') return null
  const handlers: unknown = Reflect.get(webkit, 'messageHandlers')
  if (!handlers || typeof handlers !== 'object') return null
  const handler: unknown = Reflect.get(handlers, 'fishWelcome')
  if (!handler || typeof handler !== 'object') return null
  const post: unknown = Reflect.get(handler, 'postMessage')
  if (typeof post !== 'function') return null
  return { postMessage: message => Promise.resolve(post.call(handler, message)) }
}

const spec = __WELCOME__

function detectSurface(): WelcomeSurface {
  return document.getElementById('workSettings') || document.getElementById('conversation') ? 'work' : 'companion'
}

function request(action: string, data: Record<string, unknown> = {}): Promise<unknown> {
  const handler = getWelcomeHandler()
  if (!handler) return Promise.resolve(null)
  try {
    return handler.postMessage({ action, ...data }).catch(() => null)
  } catch {
    return Promise.resolve(null)
  }
}

function createSheet(text: string): CSSStyleSheet {
  const style = new CSSStyleSheet()
  style.replaceSync(text)
  return style
}

function mountCurtain(plan: WelcomePlanVisible): void {
  if (document.getElementById('cf-launch-curtain')) return
  if (plan.surface !== 'work' || !document.getElementById('work-surf') || !document.querySelector('.workspace')) {
    void request('dismiss', { surface: plan.surface })
    return
  }
  const copy = welcomeCopy(plan.locale, plan.mode, plan.surface)
  const host = document.createElement('div')
  host.id = 'cf-launch-curtain'
  host.setAttribute('role', 'region')
  host.setAttribute('aria-label', copy.title)
  const shadow = host.attachShadow({ mode: 'open' })
  shadow.adoptedStyleSheets = [createSheet(css)]

  document.body.append(host)
  mountSurf(shadow, plan, () => {
    host.remove()
    void request('dismiss', { surface: plan.surface })
    const editor = document.getElementById('draft')
    if ((editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) && !editor.disabled && editor.offsetParent !== null) {
      editor.focus()
    }
  }, () => {
    void request('painted', { surface: plan.surface })
  })
}

async function boot(): Promise<void> {
  const surface = detectSurface()
  const requestedAt = performance.now()
  const snapshot = await request('load', { surface })
  const reducedMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  const plan = resolveWelcomePlan(snapshot, spec, { reducedMotion, loadMs: performance.now() - requestedAt })
  if (!plan.show) return
  mountCurtain(plan)
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { boot().catch(() => {}) }, { once: true })
} else {
  boot().catch(() => {})
}
