/**
 * 桌面启动欢迎与加载幕算法（纯函数，不直接碰 DOM / 存储 / 平台桥）。
 */

export type WelcomeSurface = 'companion' | 'work'
export type WelcomeMode = 'first' | 'loading' | 'handoff'
export type WelcomeLocale = 'zh-CN' | 'en'

export interface WelcomeSpec {
  readonly minLoadingMs?: number
  readonly maxLoadingMs?: number
  readonly fadeOutMs?: number
  readonly maxElapsedMs?: number
}

export interface WelcomeTimings {
  readonly minLoadingMs: number
  readonly maxLoadingMs: number
  readonly fadeOutMs: number
}

export interface WelcomePlanHidden {
  readonly show: false
}

export interface WelcomePlanVisible {
  readonly show: true
  readonly mode: WelcomeMode
  readonly surface: WelcomeSurface
  readonly locale: WelcomeLocale
  readonly reducedMotion: boolean
  readonly elapsedMs: number
  readonly timings: WelcomeTimings
}

export type WelcomePlan = WelcomePlanHidden | WelcomePlanVisible

export interface WelcomeCopy {
  readonly title: string
}

export interface WorkLaunchInput {
  readonly ready?: boolean
  readonly disconnected?: boolean
  readonly error?: string | boolean
}

export type WorkLaunchState = 'ready' | 'error' | 'loading'

export interface ReadyDocumentLike {
  readonly readyState?: string
  readonly body?: {
    readonly textContent?: string | null
    readonly children?: { readonly length: number }
  } | null
  readonly documentElement?: {
    readonly dataset?: { readonly workLaunch?: string }
  } | null
  getElementById(id: string): unknown
  querySelector(selector: string): unknown
}

export function normalizeSurface(value: unknown, fallback: WelcomeSurface = 'companion'): WelcomeSurface {
  return value === 'companion' || value === 'work' ? value : fallback
}

export function normalizeLocale(value: unknown): WelcomeLocale {
  return typeof value === 'string' && /^en(?:-|$)/i.test(value.trim()) ? 'en' : 'zh-CN'
}

export function resolveWelcomePlan(
  snapshot: unknown,
  spec: WelcomeSpec | null | undefined,
  { reducedMotion = false, loadMs = 0 }: { readonly reducedMotion?: boolean, readonly loadMs?: number } = {},
): WelcomePlan {
  if (!snapshot || typeof snapshot !== 'object' || !('active' in snapshot) || snapshot.active !== true) {
    return { show: false }
  }
  const rawMode = 'mode' in snapshot ? snapshot.mode : undefined
  const rawSurface = 'surface' in snapshot ? snapshot.surface : undefined
  const rawLocale = 'locale' in snapshot ? snapshot.locale : undefined
  const mode: WelcomeMode = rawMode === 'first' || rawMode === 'loading' || rawMode === 'handoff' ? rawMode : 'loading'
  const surface = normalizeSurface(rawSurface, 'companion')
  const locale = normalizeLocale(rawLocale)
  const maxElapsedMs = spec?.maxElapsedMs
  const rawElapsed = 'elapsedMs' in snapshot ? snapshot.elapsedMs : undefined
  // The native runner advances while the WebView waits to process the load reply.
  const replyDelay = Number.isFinite(loadMs) ? Math.max(0, loadMs) : 0
  const elapsedMs =
    !reducedMotion && surface === 'work' && mode === 'loading' &&
    typeof maxElapsedMs === 'number' && Number.isFinite(maxElapsedMs) && maxElapsedMs > 0 &&
    typeof rawElapsed === 'number' && Number.isFinite(rawElapsed) && rawElapsed > 0
      ? Math.min(rawElapsed + replyDelay, maxElapsedMs)
      : 0
  const minLoadingMs = reducedMotion ? 140 : (spec?.minLoadingMs ?? 320)
  const maxLoadingMs = spec?.maxLoadingMs ?? 3600
  const fadeOutMs = reducedMotion ? 120 : (spec?.fadeOutMs ?? 180)

  return {
    show: true,
    mode,
    surface,
    locale,
    reducedMotion: Boolean(reducedMotion),
    elapsedMs,
    timings: { minLoadingMs, maxLoadingMs, fadeOutMs },
  }
}

export function welcomeCopy(locale: unknown, mode: WelcomeMode, surface: WelcomeSurface): WelcomeCopy {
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

export function workLaunchState({ ready, disconnected, error }: WorkLaunchInput): WorkLaunchState {
  if (disconnected) return 'error'
  if (ready) return 'ready'
  return error ? 'error' : 'loading'
}

export function isHostPageReady(doc: ReadyDocumentLike | null | undefined, surface: WelcomeSurface): boolean {
  if (!doc || !doc.body) return false
  if (surface === 'work') return doc.documentElement?.dataset?.workLaunch === 'ready'
  if (doc.readyState !== 'complete') return false
  if (doc.getElementById('chat-input') || doc.querySelector('.home-card, .plugin-row, .cf-hello, .cf-page, .doors')) {
    return true
  }
  const text = doc.body.textContent || ''
  if (text.includes('正在读取首次状态')) return false
  return Boolean(doc.body.children && doc.body.children.length > 0)
}
