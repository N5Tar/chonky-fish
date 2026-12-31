import { MAX_TIME_SCALE } from '../abs/clock.ts'
import { ABS_DEFAULTS } from '../abs/config.ts'
import { validRestTime } from '../abs/rest.ts'
import { DEFAULT_CONFIG } from '../../contracts/spec.ts'
import { isValidCalendarDateText } from '../diary/date.ts'
import { SKILL_ID_PATTERN, SKILL_LIMITS, validateSkillArchive, type SkillState } from '../skills/core.ts'

export const MIGRATION_FORMAT = 'chonkyfish-fishpack'
export const MIGRATION_VERSION = 1
export const MIGRATION_SECTIONS = Object.freeze(['identity', 'wallet', 'profile', 'diaries', 'skills', 'preferences', 'memory'] as const)

export type MigrationSection = (typeof MIGRATION_SECTIONS)[number]

export interface MigrationError extends Error {
  code: string
}

export interface MigrationIdentity {
  name: string
  prompt: string
}

export interface MigrationLedgerEntry {
  id: string | number
  title: string
  amount: number
  date: string
}

export interface MigrationWallet {
  balance: number
  ledger: MigrationLedgerEntry[]
}

export interface MigrationDrivePreferences {
  initialSatisfaction: number
  setpoint: number
  decayPerHour: number
}

export interface MigrationPreferences {
  diary: { enabled: boolean; maxContentChars: number }
  skills: { enabled: boolean }
  perception: { enabled: boolean; rawTtlMs: number; summaryTtlMs: number }
  abs: {
    timeScale: number
    restHours: { enabled: boolean; start: string; end: string }
    reviewIntervalMinutes: number
    reviewMinRealGapMinutes: number
    activationCooldownMinutes: number
    feedback: { ownerMessageGain: number; explorationGain: number | undefined }
    drives: { social: MigrationDrivePreferences }
  }
}

const IDENTITY_KEYS = new Set(['name', 'prompt'])
const WALLET_KEYS = new Set(['balance', 'ledger'])
const PREF_KEYS = ['diary', 'skills', 'perception', 'abs'] as const
const DIARY_KEYS = ['enabled', 'maxContentChars'] as const
const SKILL_KEYS = ['enabled'] as const
const PERCEPTION_KEYS = ['enabled', 'rawTtlMs', 'summaryTtlMs'] as const
const ABS_KEYS = ['timeScale', 'restHours', 'reviewIntervalMinutes', 'reviewMinRealGapMinutes', 'activationCooldownMinutes', 'feedback', 'drives'] as const
const REST_KEYS = ['enabled', 'start', 'end'] as const
const DRIVE_KEYS = ['initialSatisfaction', 'setpoint', 'decayPerHour'] as const
const DIARY_FILE_RE = /^\d{4}-\d{2}-\d{2}\.md$/

function asObject(value: unknown): Record<string, unknown> | null {
  return isObjectRecord(value) ? value : null
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(code: string, message = code): never {
  const error: MigrationError = Object.assign(new Error(message), { code })
  throw error
}

function own(target: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(target, key)
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key in value) {
    if (own(value, key) && !allowed.has(key)) return false
  }
  return true
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown> | null, expected: readonly string[]): value is Record<string, unknown> {
  if (!value) return false
  let count = 0
  for (const key in value) {
    if (own(value, key)) count += 1
  }
  if (count !== expected.length) return false
  for (const key of expected) {
    if (!own(value, key)) return false
  }
  return true
}

function numberIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function readGroup(owner: Record<string, unknown>, key: string, fallback: object): Record<string, unknown> {
  const value = asObject(own(owner, key) ? owner[key] : fallback)
  if (!value) fail('INVALID_DATA')
  return value
}

function readBoolean(value: Record<string, unknown>, key: string, fallback: boolean): boolean {
  if (!own(value, key)) return fallback
  const entry = value[key]
  if (typeof entry !== 'boolean') fail('INVALID_DATA')
  return entry
}

function readNumber(value: Record<string, unknown>, key: string, fallback: number, min: number, max: number, integer = false): number {
  if (!own(value, key)) return fallback
  const entry = value[key]
  if (typeof entry !== 'number' || !Number.isFinite(entry) || (integer && !Number.isSafeInteger(entry)) || entry < min || entry > max) {
    fail('INVALID_DATA')
  }
  return entry
}

function readOptionalNumber(value: Record<string, unknown>, key: string, fallback: number | undefined, min: number, max: number): number | undefined {
  if (!own(value, key)) return fallback
  const entry = value[key]
  if (typeof entry !== 'number' || !Number.isFinite(entry) || entry < min || entry > max) {
    fail('INVALID_DATA')
  }
  return entry
}

export function projectPreferences(config: unknown): MigrationPreferences {
  const source = asObject(config)
  if (!source) fail('INVALID_DATA')
  const diary = readGroup(source, 'diary', DEFAULT_CONFIG.diary)
  const skills = readGroup(source, 'skills', DEFAULT_CONFIG.skills)
  const perception = readGroup(source, 'perception', DEFAULT_CONFIG.perception)
  const rawAbs = readGroup(source, 'abs', ABS_DEFAULTS)
  const rest = readGroup(rawAbs, 'restHours', ABS_DEFAULTS.restHours)
  const feedback = readGroup(rawAbs, 'feedback', ABS_DEFAULTS.feedback)
  const rawDrives = readGroup(rawAbs, 'drives', ABS_DEFAULTS.drives)
  const socialDefault = ABS_DEFAULTS.drives.social
  const socialDrive = readGroup(rawDrives, 'social', socialDefault)
  const start = own(rest, 'start') ? rest.start : ABS_DEFAULTS.restHours.start
  const end = own(rest, 'end') ? rest.end : ABS_DEFAULTS.restHours.end
  if (typeof start !== 'string' || typeof end !== 'string' || !validRestTime(start) || !validRestTime(end) || start === end) {
    fail('INVALID_DATA')
  }
  return {
    diary: {
      enabled: readBoolean(diary, 'enabled', DEFAULT_CONFIG.diary.enabled),
      maxContentChars: readNumber(diary, 'maxContentChars', DEFAULT_CONFIG.diary.maxContentChars, 1000, 200000, true),
    },
    skills: { enabled: readBoolean(skills, 'enabled', DEFAULT_CONFIG.skills.enabled) },
    perception: {
      enabled: readBoolean(perception, 'enabled', DEFAULT_CONFIG.perception.enabled),
      rawTtlMs: readNumber(perception, 'rawTtlMs', DEFAULT_CONFIG.perception.rawTtlMs, 930000, 3600000, true),
      summaryTtlMs: readNumber(perception, 'summaryTtlMs', DEFAULT_CONFIG.perception.summaryTtlMs, 60000, 604800000, true),
    },
    abs: {
      timeScale: readNumber(rawAbs, 'timeScale', ABS_DEFAULTS.timeScale, 0, MAX_TIME_SCALE),
      restHours: {
        enabled: readBoolean(rest, 'enabled', ABS_DEFAULTS.restHours.enabled),
        start,
        end,
      },
      reviewIntervalMinutes: readNumber(rawAbs, 'reviewIntervalMinutes', ABS_DEFAULTS.reviewIntervalMinutes, 10, 120, true),
      reviewMinRealGapMinutes: readNumber(rawAbs, 'reviewMinRealGapMinutes', ABS_DEFAULTS.reviewMinRealGapMinutes, 0, 1440),
      activationCooldownMinutes: readNumber(rawAbs, 'activationCooldownMinutes', ABS_DEFAULTS.activationCooldownMinutes, 0, 1440),
      feedback: {
        ownerMessageGain: readNumber(feedback, 'ownerMessageGain', ABS_DEFAULTS.feedback.ownerMessageGain, 0, 0.3),
        explorationGain: readOptionalNumber(feedback, 'explorationGain', undefined, 0, 0.3),
      },
      drives: {
        social: {
          initialSatisfaction: readNumber(socialDrive, 'initialSatisfaction', socialDefault.initialSatisfaction, 0, 1),
          setpoint: readNumber(socialDrive, 'setpoint', socialDefault.setpoint, 0.01, 1),
          decayPerHour: readNumber(socialDrive, 'decayPerHour', socialDefault.decayPerHour, 0, 1),
        },
      },
    },
  }
}

export function validateIdentity(value: unknown): MigrationIdentity {
  const data = asObject(value)
  if (!data || !hasOnlyKeys(data, IDENTITY_KEYS)) fail('INVALID_DATA')
  if (typeof data.name !== 'string' || data.name.length > 200 || typeof data.prompt !== 'string' || data.prompt.length > 50000) {
    fail('INVALID_DATA')
  }
  return { name: data.name, prompt: data.prompt }
}

function hasOnlyLedgerKeys(value: Record<string, unknown>): boolean {
  for (const key in value) {
    if (key !== 'id' && key !== 'title' && key !== 'amount' && key !== 'date' && own(value, key)) return false
  }
  return true
}

export function validateWallet(value: unknown): MigrationWallet {
  const data = asObject(value)
  if (!data || !hasOnlyKeys(data, WALLET_KEYS)) fail('INVALID_DATA')
  if (typeof data.balance !== 'number' || !Number.isFinite(data.balance) || data.balance < 0 || !isUnknownArray(data.ledger) || data.ledger.length > 100000) {
    fail('INVALID_DATA')
  }
  const seen = new Set<string>()
  const ledger: MigrationLedgerEntry[] = []
  for (let i = 0; i < data.ledger.length; i += 1) {
    const item: unknown = data.ledger[i]
    if (!isObjectRecord(item) || !hasOnlyLedgerKeys(item)) fail('INVALID_DATA')
    const id = item.id
    let idKey: string
    if (typeof id === 'string') idKey = id
    else if (typeof id === 'number' && Number.isSafeInteger(id)) idKey = String(id)
    else fail('INVALID_DATA')
    if (seen.has(idKey)) fail('INVALID_DATA')
    seen.add(idKey)
    if (
      typeof item.title !== 'string' ||
      item.title.length > 500 ||
      typeof item.amount !== 'number' ||
      !Number.isFinite(item.amount) ||
      typeof item.date !== 'string' ||
      item.date.length > 200
    ) {
      fail('INVALID_DATA')
    }
    ledger.push({ id, title: item.title, amount: item.amount, date: item.date })
  }
  return { balance: data.balance, ledger }
}

export function validatePreferences(value: unknown): MigrationPreferences {
  const raw = asObject(value)
  // Older v1 archives include a retired preference. Keep all other keys strict.
  const data: Record<string, unknown> = { ...raw }
  delete data.eventEngine
  if (!hasExactKeys(data, PREF_KEYS)) fail('INVALID_DATA')

  const diary = asObject(data.diary)
  if (!hasExactKeys(diary, DIARY_KEYS) || typeof diary.enabled !== 'boolean') fail('INVALID_DATA')
  if (typeof diary.maxContentChars !== 'number' || !Number.isSafeInteger(diary.maxContentChars) || diary.maxContentChars < 1000 || diary.maxContentChars > 200000) {
    fail('INVALID_DATA')
  }

  const skills = asObject(data.skills)
  if (!hasExactKeys(skills, SKILL_KEYS) || typeof skills.enabled !== 'boolean') fail('INVALID_DATA')

  const perception = asObject(data.perception)
  if (!hasExactKeys(perception, PERCEPTION_KEYS) || typeof perception.enabled !== 'boolean') fail('INVALID_DATA')
  if (
    typeof perception.rawTtlMs !== 'number' || !Number.isSafeInteger(perception.rawTtlMs) || perception.rawTtlMs < 930000 || perception.rawTtlMs > 3600000 ||
    typeof perception.summaryTtlMs !== 'number' || !Number.isSafeInteger(perception.summaryTtlMs) || perception.summaryTtlMs < 60000 || perception.summaryTtlMs > 604800000
  ) {
    fail('INVALID_DATA')
  }

  const abs = asObject(data.abs)
  if (
    !hasExactKeys(abs, ABS_KEYS) ||
    !numberIn(abs.timeScale, 0, MAX_TIME_SCALE) ||
    typeof abs.reviewIntervalMinutes !== 'number' || !Number.isSafeInteger(abs.reviewIntervalMinutes) || abs.reviewIntervalMinutes < 10 || abs.reviewIntervalMinutes > 120 ||
    !numberIn(abs.reviewMinRealGapMinutes, 0, 1440) ||
    !numberIn(abs.activationCooldownMinutes, 0, 1440)
  ) {
    fail('INVALID_DATA')
  }

  const restHours = asObject(abs.restHours)
  if (
    !hasExactKeys(restHours, REST_KEYS) ||
    typeof restHours.enabled !== 'boolean' ||
    typeof restHours.start !== 'string' || !validRestTime(restHours.start) ||
    typeof restHours.end !== 'string' || !validRestTime(restHours.end) ||
    restHours.start === restHours.end
  ) {
    fail('INVALID_DATA')
  }

  const feedback = asObject(abs.feedback)
  if (!feedback || !numberIn(feedback.ownerMessageGain, 0, 0.3)) fail('INVALID_DATA')

  const drives = asObject(abs.drives)
  const social = drives ? asObject(drives.social) : null
  if (
    !hasExactKeys(social, DRIVE_KEYS) ||
    !numberIn(social.initialSatisfaction, 0, 1) ||
    !numberIn(social.setpoint, 0.01, 1) ||
    !numberIn(social.decayPerHour, 0, 1)
  ) {
    fail('INVALID_DATA')
  }

  return projectPreferences({
    ...data,
    abs: {
      ...abs,
      feedback: { ownerMessageGain: feedback.ownerMessageGain },
      drives: { social },
    },
  })
}

export function mergeMigrationPreferences(current: unknown, incoming: unknown): Record<string, unknown> {
  const target = asObject(current) || {}
  const incomingObj = asObject(incoming) || {}
  const next: Record<string, unknown> = { ...target }
  for (const key of ['diary', 'skills', 'perception'] as const) {
    next[key] = { ...(asObject(target[key]) || {}), ...(asObject(incomingObj[key]) || {}) }
  }
  const nextPerception = asObject(next.perception) || {}
  nextPerception.enabled = false
  next.perception = nextPerception
  const oldAbs = asObject(target.abs) || {}
  const newAbs = asObject(incomingObj.abs) || {}
  next.abs = { ...oldAbs, ...newAbs, mode: 'shadow' }
  next.proactive = { ...(asObject(target.proactive) || {}), enabled: false }
  return next
}

/** 已整理记忆的相对路径。根上的 sessions 是本机索引，不能当记忆迁入。 */
export function validateMemoryRelative(name: unknown): string {
  if (typeof name !== 'string' || name.length === 0 || name.length > 1024 || name.includes('\\') || name.includes('\0')) {
    fail('UNSAFE_PATH')
  }
  const parts = name.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || part.startsWith('.'))) fail('UNSAFE_PATH')
  const first = parts[0]
  if (!first || first.toLowerCase() === 'sessions') fail('UNSAFE_PATH')
  return name
}

export function validateDiaryPath(name: unknown): string {
  if (typeof name !== 'string' || !DIARY_FILE_RE.test(name)) fail('UNSAFE_PATH')
  const date = name.slice(0, 10)
  if (!isValidCalendarDateText(date, true)) fail('INVALID_DATA')
  return date
}

export function assertSkillArchive(value: unknown): SkillState {
  const data = asObject(value)
  if (
    !data ||
    typeof data.format !== 'number' || !Number.isSafeInteger(data.format) ||
    typeof data.skillId !== 'string' || !SKILL_ID_PATTERN.test(data.skillId) ||
    !isUnknownArray(data.snapshots) || data.snapshots.length > SKILL_LIMITS.maxRevisions
  ) {
    fail('INVALID_DATA')
  }
  if (Buffer.byteLength(JSON.stringify(data), 'utf8') > SKILL_LIMITS.maxFileBytes) fail('LIMIT_EXCEEDED')
  try {
    return validateSkillArchive(data)
  } catch {
    fail('INVALID_DATA')
  }
}

export { fail as migrationFail }
