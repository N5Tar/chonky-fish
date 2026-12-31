import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import {
  isLocalePreference,
  resolveLocale,
  type LocalePreference,
  type SupportedLocale,
} from './algorithms/locale.ts'

const POSIX_LOCALE_RE = /^(?:c|posix)(?:\.|$)/i
const DEFAULT_PREFERENCE: LocalePreference = isLocalePreference(DESKTOP.locale.defaultPreference)
  ? DESKTOP.locale.defaultPreference
  : 'system'
const FALLBACK_LOCALE: SupportedLocale = resolveLocale(DESKTOP.locale.fallback, 'zh-CN')

export interface ResolvedLocale {
  locale: LocalePreference
  resolvedLocale: SupportedLocale
}

function formatInvalidLocale(value: unknown): string {
  try {
    return String(value)
  } catch {
    return Object.prototype.toString.call(value)
  }
}

export function detectSystemLocale(): string {
  const hostLocale = process.env.CHONKYFISH_SYSTEM_LOCALE || ''
  if (hostLocale && !POSIX_LOCALE_RE.test(hostLocale)) return hostLocale
  const envLocale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || ''
  if (envLocale && !POSIX_LOCALE_RE.test(envLocale)) return envLocale
  return FALLBACK_LOCALE
}

export function readLocalePreference(file: string): LocalePreference {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (
      raw !== null &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      Object.hasOwn(raw, 'locale') &&
      'locale' in raw &&
      isLocalePreference(raw.locale)
    ) {
      return raw.locale
    }
  } catch { /* missing or malformed: fall back to default */ }
  return DEFAULT_PREFERENCE
}

export function writeLocalePreference(file: string, locale: unknown): LocalePreference {
  if (!isLocalePreference(locale)) {
    throw new Error('Invalid locale preference: ' + formatInvalidLocale(locale))
  }
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, locale }) + '\n')
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* best-effort cleanup */ }
    throw error
  }
  return locale
}

export function readResolvedLocale(file: string, systemLocale?: unknown): ResolvedLocale {
  const locale = readLocalePreference(file)
  const resolvedLocale = locale === 'system'
    ? resolveLocale(locale, systemLocale === undefined ? detectSystemLocale() : systemLocale)
    : locale
  return { locale, resolvedLocale }
}
