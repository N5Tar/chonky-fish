import css from './welcome.css'
import { mountSurf } from './surf.js'
import { resolveWelcomePlan, welcomeCopy } from './algorithms/choreography.js'

const spec = __WELCOME__

function detectSurface() {
  return document.getElementById('workSettings') || document.getElementById('conversation') ? 'work' : 'companion'
}

function request(action, data = {}) {
  const handler = window.webkit?.messageHandlers?.fishWelcome
  if (!handler) return Promise.resolve(null)
  return Promise.resolve(handler.postMessage({ action, ...data })).catch(() => null)
}

function createSheet(text) {
  const style = new CSSStyleSheet()
  style.replaceSync(text)
  return style
}

function mountCurtain(plan) {
  if (document.getElementById('cf-launch-curtain')) return
  if (plan.surface !== 'work' || !document.getElementById('work-surf') || !document.querySelector('.workspace')) {
    request('dismiss', { surface: plan.surface })
    return
  }
  const copy = welcomeCopy(plan.locale, plan.mode, plan.surface, plan.workAvailable)
  const host = document.createElement('div')
  host.id = 'cf-launch-curtain'
  host.setAttribute('role', 'region')
  host.setAttribute('aria-label', copy.title)
  const shadow = host.attachShadow({ mode: 'open' })
  shadow.adoptedStyleSheets = [createSheet(css)]

  document.body.append(host)
  mountSurf(shadow, plan, () => {
    host.remove()
    request('dismiss', { surface: plan.surface })
    const editor = document.getElementById('draft')
    if (editor && !editor.disabled && editor.offsetParent !== null) editor.focus()
  })
}

async function boot() {
  const surface = detectSurface()
  const snapshot = await request('load', { surface })
  const reducedMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  const plan = resolveWelcomePlan(snapshot, spec, { reducedMotion })
  if (!plan.show) return
  mountCurtain(plan)
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => boot().catch(() => {}), { once: true })
} else {
  boot().catch(() => {})
}
