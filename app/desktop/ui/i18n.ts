import { useSyncExternalStore } from 'react'
import { createI18n, resolveLocale } from '../../shared/i18n/index.ts'

export type SupportedLocale = 'zh-CN' | 'en'
export type TranslationParams = Readonly<Record<string, unknown>> | null | undefined
export type LocaleListener = (locale: SupportedLocale) => void

export interface LocaleSyncState {
  readonly resolvedLocale?: string | null
  readonly locale?: string | null
}

interface I18nElementLike {
  readonly dataset: Record<string, string | undefined>
  readonly childNodes: ArrayLike<{ readonly nodeType: number; data?: string }>
  textContent: string | null
  title: string
  placeholder: string
  setAttribute(name: string, value: string): void
  append(...nodes: string[]): void
}

interface I18nRootLike {
  querySelectorAll(selector: string): Iterable<I18nElementLike>
}

interface I18nInstance {
  readonly locale: SupportedLocale
  t(key: string, params?: TranslationParams): string
}

const normalizeSupportedLocale = (value: string): SupportedLocale => (value === 'en' ? 'en' : 'zh-CN')

function createTypedI18n(locale: SupportedLocale): I18nInstance {
  const instance = createI18n(locale)
  return {
    locale: normalizeSupportedLocale(instance.locale),
    t(key: string, params?: TranslationParams): string {
      return instance.t(key, params ?? undefined)
    },
  }
}

let active: I18nInstance = createTypedI18n('zh-CN')
const listeners = new Set<LocaleListener>()

export function currentLocale(): SupportedLocale {
  return active.locale
}

export function t(key: string, params?: TranslationParams): string {
  return active.t(key, params)
}

export function applyI18n(root: I18nRootLike = document): void {
  if (!root?.querySelectorAll) return
  for (const el of root.querySelectorAll('[data-i18n]')) {
    const text = active.t(el.dataset.i18n ?? '')
    if (el.dataset.i18nTarget === 'text-node') {
      let updated = false
      for (let i = 0; i < el.childNodes.length; i++) {
        const node = el.childNodes[i]
        if (node && node.nodeType === 3 && typeof node.data === 'string' && /\S/.test(node.data)) {
          node.data = text
          updated = true
          break
        }
      }
      if (!updated) el.append(text)
    } else {
      el.textContent = text
    }
  }
  for (const el of root.querySelectorAll('[data-i18n-aria]')) {
    el.setAttribute('aria-label', active.t(el.dataset.i18nAria ?? ''))
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    el.title = active.t(el.dataset.i18nTitle ?? '')
  }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    el.placeholder = active.t(el.dataset.i18nPlaceholder ?? '')
  }
  for (const el of root.querySelectorAll('[data-i18n-tooltip]')) {
    el.dataset.linkTooltip = active.t(el.dataset.i18nTooltip ?? '')
  }
}

export function syncLocale(state?: LocaleSyncState | null): boolean {
  // Keep synthetic test fixtures without locale fields pinned to zh-CN.
  const next = state?.resolvedLocale
    ? normalizeSupportedLocale(resolveLocale(state.resolvedLocale, 'zh-CN'))
    : state?.locale
      ? normalizeSupportedLocale(resolveLocale(state.locale, typeof navigator !== 'undefined' ? navigator.language : 'zh-CN'))
      : 'zh-CN'
  if (next === active.locale) return false
  active = createTypedI18n(next)
  if (typeof document !== 'undefined') {
    document.documentElement.lang = next
    document.title = active.t('app.title')
    applyI18n(document)
    document.dispatchEvent(new CustomEvent('fish-locale-change', { detail: { locale: next } }))
  }
  for (const fn of listeners) fn(next)
  return true
}

export function onLocaleChange(listener: LocaleListener): () => void {
  if (typeof listener !== 'function') return () => {}
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useLocale(): SupportedLocale {
  return useSyncExternalStore(onLocaleChange, currentLocale, currentLocale)
}
