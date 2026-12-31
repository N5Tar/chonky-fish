import zhCN from './messages/zh-CN.ts'
import en from './messages/en.ts'
import { formatTemplate, resolveLocale, type SupportedLocale, type TemplateParams } from './algorithms/locale.ts'

export {
  isLocalePreference,
  resolveLocale,
  formatTemplate,
  extractPlaceholders,
  LOCALE_OPTIONS,
  SUPPORTED_LOCALES,
} from './algorithms/locale.ts'
export type { LocalePreference, SupportedLocale, TemplateParams } from './algorithms/locale.ts'
export type { MessageKey } from './messages/zh-CN.ts'

export interface I18nInstance {
  readonly locale: SupportedLocale
  readonly t: (key: string, params?: TemplateParams) => string
  readonly has: (key: string) => boolean
}

export const dictionaries = Object.freeze({
  'zh-CN': zhCN,
  en,
})

const zhRecord: Readonly<Record<string, string>> = zhCN
const enRecord: Readonly<Record<string, string>> = en

let zhInstance: I18nInstance | undefined
let enInstance: I18nInstance | undefined

function buildInstance(active: SupportedLocale): I18nInstance {
  const primary = active === 'en' ? enRecord : zhRecord
  const fallback = active === 'zh-CN' ? undefined : zhRecord

  function t(key: string, params?: TemplateParams): string
  function t(key: unknown, params?: TemplateParams): unknown
  function t(key: unknown, params?: TemplateParams): unknown {
    if (typeof key === 'symbol') return key
    const lookup = typeof key === 'string' ? key : String(key)
    const raw = Object.hasOwn(primary, lookup)
      ? primary[lookup]
      : fallback !== undefined && Object.hasOwn(fallback, lookup)
        ? fallback[lookup]
        : undefined
    if (raw !== undefined) return params ? formatTemplate(raw, params) : raw
    return params && typeof key === 'string' ? formatTemplate(key, params) : key
  }

  function has(key: unknown): boolean {
    if (typeof key === 'symbol') return false
    const lookup = typeof key === 'string' ? key : String(key)
    return Object.hasOwn(primary, lookup) || (fallback !== undefined && Object.hasOwn(fallback, lookup))
  }

  return Object.freeze({
    locale: active,
    t,
    has,
  })
}

export function createI18n(locale: unknown = 'zh-CN'): I18nInstance {
  const active = resolveLocale(locale, 'zh-CN')
  if (active === 'en') {
    if (enInstance === undefined) enInstance = buildInstance('en')
    return enInstance
  }
  if (zhInstance === undefined) zhInstance = buildInstance('zh-CN')
  return zhInstance
}
