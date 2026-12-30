/**
 * 桌面启动欢迎与加载幕算法（纯函数，不直接碰 DOM / 存储 / 平台桥）。
 */

const VALID_SURFACES = new Set(['companion', 'work'])
const VALID_MODES = new Set(['first', 'loading', 'handoff'])

export function normalizeSurface(value, fallback = 'companion') {
  return VALID_SURFACES.has(value) ? value : fallback
}

export function normalizeLocale(value) {
  return typeof value === 'string' && /^en(?:-|$)/i.test(value.trim()) ? 'en' : 'zh-CN'
}

export function resolveWelcomePlan(snapshot, spec, { reducedMotion = false } = {}) {
  if (!snapshot || typeof snapshot !== 'object' || snapshot.active !== true) {
    return { show: false }
  }
  const mode = VALID_MODES.has(snapshot.mode) ? snapshot.mode : 'loading'
  const surface = normalizeSurface(snapshot.surface, 'companion')
  const locale = normalizeLocale(snapshot.locale)
  const minLoadingMs = reducedMotion ? 140 : (mode === 'handoff' ? 320 : (spec?.minLoadingMs ?? 1150))
  const maxLoadingMs = spec?.maxLoadingMs ?? 3600
  const fadeOutMs = reducedMotion ? 120 : (spec?.fadeOutMs ?? 280)

  return {
    show: true,
    mode,
    surface,
    locale,
    reducedMotion: Boolean(reducedMotion),
    timings: { minLoadingMs, maxLoadingMs, fadeOutMs },
  }
}

export function welcomeCopy(locale, mode, surface) {
  const en = normalizeLocale(locale) === 'en'
  if (mode === 'first') {
    return {
      title: en ? 'Little Pond is ready — where to first?' : '小鱼塘已就绪，今天先去哪边？',
    }
  }
  const isWork = surface === 'work'
  return {
    title: en
      ? (isWork ? 'Preparing Workbench…' : 'Waking up Little Pond…')
      : (isWork ? '正在准备独立工作台…' : '正在唤醒小鱼塘…'),
  }
}

export function workLaunchState({ ready, disconnected, error }) {
  if (disconnected) return 'error'
  if (ready) return 'ready'
  return error ? 'error' : 'loading'
}

export function isHostPageReady(doc, surface) {
  if (!doc || !doc.body) return false
  if (surface === 'work') return doc.documentElement?.dataset.workLaunch === 'ready'
  if (doc.readyState !== 'complete') return false
  if (doc.getElementById('chat-input') || doc.querySelector('.home-card, .plugin-row, .cf-hello, .cf-page, .doors')) {
    return true
  }
  const text = doc.body.textContent || ''
  if (text.includes('正在读取首次状态')) return false
  return doc.body.children.length > 0
}
