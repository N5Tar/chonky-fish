// Pure locale resolution and message formatting helpers (shared by Node & browser).
export const LOCALE_OPTIONS = Object.freeze(['system', 'zh-CN', 'en'] as const)
export const SUPPORTED_LOCALES = Object.freeze(['zh-CN', 'en'] as const)

export type LocalePreference = (typeof LOCALE_OPTIONS)[number]
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]
export type TemplateParams = Readonly<Record<string, unknown>> | null | undefined

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g

function toLocaleText(value: unknown): string {
  if (typeof value === 'string') return value
  if (!value) return ''
  try {
    return String(value)
  } catch {
    return ''
  }
}

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === 'system' || value === 'zh-CN' || value === 'en'
}

export function resolveLocale(preference: unknown, systemLocale: unknown = 'zh-CN'): SupportedLocale {
  if (preference === 'zh-CN' || preference === 'en') return preference
  const trimmed = toLocaleText(systemLocale).trimStart()
  if (trimmed.length < 2) return 'en'
  const c0 = trimmed.charCodeAt(0)
  const c1 = trimmed.charCodeAt(1)
  return (c0 === 0x7a || c0 === 0x5a) && (c1 === 0x68 || c1 === 0x48) ? 'zh-CN' : 'en'
}

export function formatTemplate(template: string, params?: TemplateParams): string
export function formatTemplate(template: unknown, params?: TemplateParams): unknown
export function formatTemplate(template: unknown, params?: TemplateParams): unknown {
  if (!params || typeof template !== 'string' || template.indexOf('{') === -1) return template
  return template.replace(PLACEHOLDER_RE, (match, key: string) => {
    if (!Object.hasOwn(params, key)) return match
    const value = params[key]
    return value != null ? String(value) : match
  })
}

export function extractPlaceholders(template: unknown): string[] {
  if (typeof template !== 'string' || template.indexOf('{') === -1) return []
  PLACEHOLDER_RE.lastIndex = 0
  const names = new Set<string>()
  for (const match of template.matchAll(PLACEHOLDER_RE)) names.add(match[1])
  return [...names].sort()
}
